import express from 'express';
import cors from 'cors';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import dotenv from 'dotenv';
import { runAgentLoop } from './agent.js';
import {
  createRun,
  saveRunEvent,
  finishRun,
} from './runStore.js';
import { pool } from './db.js';
import './sandbox/sandbox-server.js';

import authRouter, { destroyStaleSession, startGuestCleanupJob } from './auth.js';
dotenv.config();

if (!process.env.SESSION_SECRET || !process.env.SESSION_SECRET.trim()) {
  console.error('❌ [Startup Error]: SESSION_SECRET environment variable is required.');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 3001;
const PgSession = connectPgSimple(session);

const sessionStore = new PgSession({
  pool,
  tableName: 'user_sessions',
  createTableIfMissing: true,
  pruneSessionInterval: 15 * 60,
});

app.set('trust proxy', 1);

const configuredOrigins = (process.env.CLIENT_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const allowedOrigins = Array.from(
  new Set([
    ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173']),
    ...configuredOrigins,
  ])
);

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '2mb' }));

app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 24,
  },
}));

app.use('/api/auth', authRouter);



app.get('/api/agent/runs', async (req, res) => {
  // Verify authentication
  if (!req.session?.userId) {
    return res.status(401).json({
      error: 'You must be logged in to view agent runs.',
    });
  }
  try {
    const result = await pool.query(
      `SELECT
         id,
         problem,
         status,
         iterations,
         final_answer,
         started_at,
         completed_at
       FROM agent_runs
       WHERE user_id = $1
       ORDER BY started_at DESC
       LIMIT 50`,
      [req.session.userId]
    );

    return res.json({ runs: result.rows });

  } catch (error) {
    console.error(
      '[Database] Failed to fetch agent runs:',
      error.message
    );

    return res.status(500).json({
      error: 'Failed to fetch agent runs.',
    });
  }
});


// Get execution events for a specific run
app.get('/api/agent/runs/:id/events', async (req, res) => {

  // 1. Verify authentication
  if (!req.session?.userId) {
    return res.status(401).json({
      error: 'You must be logged in to view agent events.',
    });
  }

  // 2. Validate run ID
  const runId = req.params.id;

  if (!/^\d+$/.test(runId)) {
    return res.status(400).json({
      error: 'Invalid run ID.',
    });
  }

  try {
    // 3. Verify that this run belongs to the logged-in user
    const runResult = await pool.query(
      `SELECT id
       FROM agent_runs
       WHERE id = $1 AND user_id = $2`,
      [runId, req.session.userId]
    );

    if (runResult.rowCount === 0) {
      return res.status(404).json({
        error: 'Agent run not found.',
      });
    }

    // 4. Fetch saved events for this run
    const eventsResult = await pool.query(
      `SELECT id, event_type, payload, created_at
       FROM agent_events
       WHERE run_id = $1
       ORDER BY id ASC`,
      [runId]
    );

    // 5. Return events to frontend
    return res.json({
      runId,
      events: eventsResult.rows,
    });

  } catch (error) {
    console.error(
      '[Database] Failed to fetch agent events:',
      error.message
    );

    return res.status(500).json({
      error: 'Failed to fetch agent events.',
    });
  }
});


/**
 * Helper function to format and flush a Server-Sent Event (SSE) packet.
 * Standard SSE format:
 *   event: <EVENT_TYPE>\n
 *   data: <JSON_STRING>\n\n
 */
function sendSSE(res, eventType, payload) {
  if (res.writableEnded) return;
  const data = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...payload
  });
  res.write(`event: ${eventType}\n`);
  res.write(`data: ${data}\n\n`);
}

/**
 * 3. Shared SSE Streaming Handler (POST & GET /api/agent/stream)
 * Streams real-time ReAct telemetry and persists events in strict emission order.
 */
async function handleAgentStream(req, res) {
  if (!req.session?.userId) {
    return res.status(401).json({
      error: 'You must be logged in to start an agent run.',
    });
  }

  try {
    const userResult = await pool.query(
      'SELECT id FROM users WHERE id = $1',
      [req.session.userId]
    );

    if (userResult.rowCount === 0) {
      return destroyStaleSession(
        req,
        res,
        'Your session expired. Please sign in again.'
      );
    }
  } catch (error) {
    console.error('[Database] Failed to verify session user:', error.message);
    return res.status(500).json({
      error: 'Unable to verify your session right now.',
    });
  }

  const prompt = req.method === 'GET' ? req.query.prompt : req.body?.prompt;

  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    return res.status(400).json({ error: 'A valid C++ problem "prompt" string is required.' });
  }

  const maxIterationsCap = Math.min(
    Math.max(Number.parseInt(process.env.MAX_ITERATIONS || '10', 10) || 10, 1),
    10
  );

  // Configure strict SSE HTTP Headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Prevents proxy buffering
  res.flushHeaders();

  // Track disconnect and cancel active LLM/sandbox operations
  let isClientConnected = true;
  const abortController = new AbortController();

  // Send a heartbeat comment every 15s so inference doesn't time out the socket
  const heartbeatTimer = setInterval(() => {
    if (isClientConnected && !res.writableEnded) {
      res.write(`: heartbeat ${Date.now()}\n\n`);
    }
  }, 15000);

  res.on('close', () => {
    clearInterval(heartbeatTimer);
    if (!res.writableEnded) {
      isClientConnected = false;
      abortController.abort();
      console.log('🔌 [SSE Client Disconnected] Aborting active run.');
    }
  });

  const readyEvent = {
    schemaVersion: 2,
    type: 'SYSTEM_READY',
    iteration: 0,
    message: 'Connected to Autonomous SWE Orchestrator. Initializing ReAct loop...',
    model: process.env.LLM_MODEL || 'gpt-4o',
    maxIterations: maxIterationsCap,
  };

  // Initial Handshake Event
  sendSSE(res, 'SYSTEM_READY', readyEvent);

  let run = null;
  let lastIteration = 0;
  let eventWriteQueue = Promise.resolve();
  const enqueueEventSave = (runId, event) => {
    eventWriteQueue = eventWriteQueue
      .then(() => saveRunEvent(runId, event))
      .catch((error) => {
        console.error('[Database] Failed to save agent event:', error.message);
      });
    return eventWriteQueue;
  };

  try {
    run = await createRun(prompt, req.session.userId);

    // Persist SYSTEM_READY first in queue
    enqueueEventSave(run.id, readyEvent);

    // Execute the agent and stream + persist its events in strict order
    const finalSummary = await runAgentLoop(
      prompt,
      (agentEvent) => {
        if (agentEvent.iteration) lastIteration = agentEvent.iteration;

        if (isClientConnected) {
          sendSSE(res, agentEvent.type, agentEvent);
        }

        enqueueEventSave(run.id, agentEvent);
      },
      { signal: abortController.signal }
    );

    // Wait for all queued agent events before persisting terminal event & status
    await eventWriteQueue;

    const completeEvent = {
      schemaVersion: 2,
      type: 'STREAM_COMPLETE',
      iteration: finalSummary.iterationsUsed,
      success: finalSummary.success,
      status: finalSummary.success ? 'passed' : 'failed',
      iterationsUsed: finalSummary.iterationsUsed,
      finalAnswer: finalSummary.finalAnswer,
    };

    await enqueueEventSave(run.id, completeEvent);

    await finishRun(run.id, {
      status: finalSummary.success ? 'passed' : 'failed',
      iterations: finalSummary.iterationsUsed,
      finalAnswer: finalSummary.finalAnswer,
    });

    if (isClientConnected) {
      sendSSE(res, 'STREAM_COMPLETE', completeEvent);
    }
  } catch (error) {
    const wasAborted = error.name === 'AbortError' || abortController.signal.aborted;
    const message = wasAborted
      ? 'Agent run aborted because the client disconnected.'
      : error.message || 'Unexpected error during agent execution.';

    if (!wasAborted) {
      console.error('💥 [Orchestrator Stream Error]:', message);
    }

    const errorEvent = {
      schemaVersion: 2,
      type: 'ERROR',
      iteration: lastIteration,
      code: error.code || (wasAborted ? 'CLIENT_ABORTED' : 'AGENT_ERROR'),
      message,
    };

    if (run) {
      try {
        await eventWriteQueue;
        await enqueueEventSave(run.id, errorEvent);
        await finishRun(run.id, {
          status: 'error',
          iterations: lastIteration,
          finalAnswer: message,
        });
      } catch (dbError) {
        console.error('[Database] Failed to update run:', dbError.message);
      }
    }

    if (isClientConnected && !wasAborted) {
      sendSSE(res, 'ERROR', errorEvent);
    }
  } finally {
    clearInterval(heartbeatTimer);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

app.post('/api/agent/stream', handleAgentStream);

/**
 * 4. Optional GET SSE Endpoint (GET /api/agent/stream?prompt=...)
 * Useful for testing with native browser `new EventSource('/api/agent/stream?prompt=...')`
 */
app.get('/api/agent/stream', handleAgentStream);

/**
 * 5. Built-in Mock Sandbox Endpoint (POST /api/v1/mock-execute)
 * Allows you to test the ReAct loop & SSE streaming immediately even if the Go Docker container isn't running yet.
 * To use this mock, temporarily set SANDBOX_API_URL=/api/v1/mock-execute in your .env
 */
app.post('/api/v1/mock-execute', async (req, res) => {

  if (!req.session?.userId) {
    return res.status(401).json({
      error: 'You must be logged in to execute code.',
    });
  }

  const { source_code = '', stdin = '', expected_output = '' } = req.body;


  console.log(`🧪 [Mock Sandbox]: Received C++ code (${source_code.length} bytes)`);
  await new Promise((resolve) => setTimeout(resolve, 600)); // Simulate compile/run latency

  // Simulate Compilation Error if code is missing #include or main
  if (!source_code.includes('#include') || !source_code.includes('main')) {
    return res.json({
      passed: false,
      status: 'COMPILATION_ERROR',
      exit_code: 1,
      stdout: '',
      stderr: 'solution.cpp:1:1: error: expected #include directive and int main() entry point.',
      execution_time_ms: 0
    });
  }

  // Simulate 32-bit Integer Overflow bug detection (Self-Healing Test!)
  // If the problem requires 64-bit ints (long long) and the agent only used `int`, fail the test case:
  if (!source_code.includes('long long') && !source_code.includes('int64_t')) {
    return res.json({
      passed: false,
      status: 'WRONG_ANSWER',
      exit_code: 0,
      stdout: '-294967299\n',
      stderr: 'runtime warning: signed integer overflow: 1000000000 + 1000000000 cannot be represented in type \'int\'',
      execution_time_ms: 14
    });
  }

  // Otherwise, simulate a passing run!
  return res.json({
    passed: true,
    status: 'ACCEPTED',
    exit_code: 0,
    stdout: expected_output.trim() + '\n',
    stderr: '',
    execution_time_ms: 12
  });
});

// Health Check
app.get('/api/health', (req, res) => {
    res.status(200).json({
        status: 'OK',
        message: 'AutoSWE Sandbox API is running'
    });
});

// Start Express Server
app.listen(PORT, () => {
  startGuestCleanupJob();
  console.log(`\n=============================================================`);
  console.log(`⚡ AutoSWE Express SSE Server listening on http://localhost:${PORT}`);
  console.log(`   ├─ Health Check : GET  http://localhost:${PORT}/api/health`);
  console.log(`   ├─ SSE Stream   : POST http://localhost:${PORT}/api/agent/stream`);
  console.log(`   └─ Mock Sandbox : POST http://localhost:${PORT}/api/v1/mock-execute`);
  console.log(`=============================================================\n`);
});