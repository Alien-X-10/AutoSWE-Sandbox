import express from 'express';
import cors from 'cors';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgentLoop, resolveLlmConfig, resolveAgentConfig } from './agent.js';
import {
  createRun,
  saveRunEvent,
  finishRun,
} from './runStore.js';
import { pool as defaultPool } from './db.js';
import { startSandboxServer } from './sandbox/sandbox-server.js';
import authRouter, { destroyStaleSession, startGuestCleanupJob } from './auth.js';

dotenv.config();

const PORT = process.env.PORT || 3001;

/**
 * Helper function to format and flush a Server-Sent Event (SSE) packet.
 */
function sendSSE(res, eventType, payload) {
  if (res.writableEnded) return;
  const data = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...payload,
  });
  res.write(`event: ${eventType}\n`);
  res.write(`data: ${data}\n\n`);
}

function buildAllowedOrigins() {
  const configuredOrigins = (process.env.CLIENT_ORIGIN || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  return Array.from(
    new Set([
      ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173']),
      ...configuredOrigins,
    ])
  );
}

export function createApp(options = {}) {
  const {
    dbPool = defaultPool,
    sessionStore: customSessionStore,
    sessionSecret = process.env.SESSION_SECRET,
    runAgent = runAgentLoop,
    runPersistence = { createRun, saveRunEvent, finishRun },
  } = options;

  if (!sessionSecret || !String(sessionSecret).trim()) {
    throw new Error('SESSION_SECRET environment variable is required.');
  }

  const app = express();
  const PgSession = connectPgSimple(session);
  const store =
    customSessionStore ||
    new PgSession({
      pool: dbPool,
      tableName: 'user_sessions',
      createTableIfMissing: true,
      pruneSessionInterval: 15 * 60,
    });

  app.set('trust proxy', 1);

  app.use(
    cors({
      origin: buildAllowedOrigins(),
      credentials: true,
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  app.use(express.json({ limit: '2mb' }));

  app.use(
    session({
      store,
      secret: sessionSecret,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 24,
      },
    })
  );

  app.use('/api/auth', authRouter);

  app.get('/api/agent/runs', async (req, res) => {
    if (!req.session?.userId) {
      return res.status(401).json({
        error: 'You must be logged in to view agent runs.',
      });
    }
    try {
      const result = await dbPool.query(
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
      console.error('[Database] Failed to fetch agent runs:', error.message);
      return res.status(500).json({
        error: 'Failed to fetch agent runs.',
      });
    }
  });

  // Get execution events for a specific run
  app.get('/api/agent/runs/:id/events', async (req, res) => {
    // 1. Verify authentication before parameter validation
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
      const runResult = await dbPool.query(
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
      const eventsResult = await dbPool.query(
        `SELECT id, event_type, payload, created_at
         FROM agent_events
         WHERE run_id = $1
         ORDER BY id ASC`,
        [runId]
      );

      return res.json({
        runId,
        events: eventsResult.rows,
      });
    } catch (error) {
      console.error('[Database] Failed to fetch agent events:', error.message);
      return res.status(500).json({
        error: 'Failed to fetch agent events.',
      });
    }
  });

  /**
   * Shared SSE Streaming Handler (POST & GET /api/agent/stream)
   * Streams real-time ReAct telemetry and persists events in strict emission order.
   */
  async function handleAgentStream(req, res) {
    // Always verify authentication (401) before query/body validation (400)
    if (!req.session?.userId) {
      return res.status(401).json({
        error: 'You must be logged in to start an agent run.',
      });
    }

    try {
      const userResult = await dbPool.query('SELECT id FROM users WHERE id = $1', [
        req.session.userId,
      ]);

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
      return res
        .status(400)
        .json({ error: 'A valid C++ problem "prompt" string is required.' });
    }

    const testSuite =
      req.method === 'POST'
        ? req.body?.testSuite ?? req.body?.test_cases ?? undefined
        : undefined;
    const stdin = req.method === 'POST' ? req.body?.stdin : undefined;
    const expectedOutput =
      req.method === 'POST'
        ? req.body?.expectedOutput ?? req.body?.expected_output
        : undefined;
    const timeLimitMs =
      req.method === 'POST' ? Number(req.body?.time_limit_ms) || undefined : undefined;

    if (testSuite !== undefined && !Array.isArray(testSuite)) {
      return res.status(400).json({ error: '"testSuite" must be an array of test cases.' });
    }

    let agentConfig;
    try {
      agentConfig = resolveAgentConfig();
    } catch (configError) {
      console.error('[Config Error]:', configError.message);
      return res.status(500).json({ error: configError.message });
    }

    // Configure strict SSE HTTP Headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    let isClientConnected = true;
    const abortController = new AbortController();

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
      model: agentConfig.model,
      fallbackModel: agentConfig.fallbackModel,
      maxIterations: agentConfig.maxIterations,
    };

    sendSSE(res, 'SYSTEM_READY', readyEvent);

    let run = null;
    let lastIteration = 0;
    let eventWriteQueue = Promise.resolve();
    const enqueueEventSave = (runId, event) => {
      eventWriteQueue = eventWriteQueue
        .then(() => runPersistence.saveRunEvent(runId, event))
        .catch((error) => {
          console.error('[Database] Failed to save agent event:', error.message);
        });
      return eventWriteQueue;
    };

    try {
      run = await runPersistence.createRun(prompt, req.session.userId);
      enqueueEventSave(run.id, readyEvent);

      const finalSummary = await runAgent(
        prompt,
        (agentEvent) => {
          if (agentEvent.iteration) lastIteration = agentEvent.iteration;

          if (isClientConnected) {
            sendSSE(res, agentEvent.type, agentEvent);
          }

          enqueueEventSave(run.id, agentEvent);
        },
        {
          signal: abortController.signal,
          testSuite,
          stdin,
          expectedOutput,
          timeLimitMs,
          model: agentConfig.model,
          fallbackModel: agentConfig.fallbackModel,
          maxIterations: agentConfig.maxIterations,
          requestGapMs: agentConfig.requestGapMs,
        }
      );

      await eventWriteQueue;

      const completeEvent = {
        schemaVersion: 2,
        type: 'STREAM_COMPLETE',
        iteration: finalSummary.iterationsUsed,
        success: finalSummary.success,
        status: finalSummary.success ? 'passed' : 'failed',
        iterationsUsed: finalSummary.iterationsUsed,
        finalAnswer: finalSummary.finalAnswer,
        ...(finalSummary.suiteSummary ? { suiteSummary: finalSummary.suiteSummary } : {}),
      };

      await enqueueEventSave(run.id, completeEvent);

      await runPersistence.finishRun(run.id, {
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
          await runPersistence.finishRun(run.id, {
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
  app.get('/api/agent/stream', handleAgentStream);

  /**
   * Built-in Mock Sandbox Endpoint (POST /api/v1/mock-execute)
   * Allows testing the ReAct loop & SSE streaming without the C++20 sandbox running.
   */
  app.post('/api/v1/mock-execute', async (req, res) => {
    if (!req.session?.userId) {
      return res.status(401).json({
        error: 'You must be logged in to execute code.',
      });
    }

    const { source_code = '', stdin = '', expected_output = '', test_cases } = req.body;
    const cases =
      Array.isArray(test_cases) && test_cases.length > 0
        ? test_cases
        : [{ id: 'case-1', name: 'Test 1', stdin, expected_output, hidden: false }];

    console.log(
      `🧪 [Mock Sandbox]: Received C++ code (${source_code.length} bytes, ${cases.length} case(s))`
    );
    await new Promise((resolve) => setTimeout(resolve, 600));

    if (!source_code.includes('#include') || !source_code.includes('main')) {
      return res.json({
        passed: false,
        status: 'COMPILATION_ERROR',
        exit_code: 1,
        stdout: '',
        stderr: 'solution.cpp:1:1: error: expected #include directive and int main() entry point.',
        execution_time_ms: 0,
        compile_time_ms: 0,
        passed_count: 0,
        total_count: cases.length,
        results: [],
      });
    }

    if (!source_code.includes('long long') && !source_code.includes('int64_t')) {
      const results = cases.map((tc, idx) => ({
        id: tc.id || `case-${idx + 1}`,
        name: tc.name || `Test ${idx + 1}`,
        hidden: Boolean(tc.hidden),
        passed: false,
        status: 'WRONG_ANSWER',
        exit_code: 0,
        execution_time_ms: 14,
        stdout: '-294967299\n',
        stderr:
          "runtime warning: signed integer overflow: 1000000000 + 1000000000 cannot be represented in type 'int'",
      }));
      return res.json({
        passed: false,
        status: 'WRONG_ANSWER',
        exit_code: 0,
        stdout: results[0].stdout,
        stderr: results[0].stderr,
        execution_time_ms: 14,
        compile_time_ms: 120,
        passed_count: 0,
        total_count: cases.length,
        results,
      });
    }

    const results = cases.map((tc, idx) => ({
      id: tc.id || `case-${idx + 1}`,
      name: tc.name || `Test ${idx + 1}`,
      hidden: Boolean(tc.hidden),
      passed: true,
      status: 'ACCEPTED',
      exit_code: 0,
      execution_time_ms: 12,
      stdout: `${String(tc.expected_output ?? '').trim()}\n`,
      stderr: '',
    }));

    return res.json({
      passed: true,
      status: 'ACCEPTED',
      exit_code: 0,
      stdout: results[results.length - 1].stdout,
      stderr: '',
      execution_time_ms: 12,
      compile_time_ms: 110,
      passed_count: cases.length,
      total_count: cases.length,
      results,
    });
  });

  // Health Check
  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      status: 'OK',
      message: 'AutoSWE Sandbox API is running',
    });
  });

  return app;
}

const isServerMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isServerMainModule) {
  if (!process.env.SESSION_SECRET || !process.env.SESSION_SECRET.trim()) {
    console.error('❌ [Startup Error]: SESSION_SECRET environment variable is required.');
    process.exit(1);
  }

  try {
    const llmConfig = resolveLlmConfig();
    resolveAgentConfig();
    if (llmConfig.isLocalOllama && !process.env.LLM_API_KEY?.trim()) {
      console.warn('ℹ️ [Config]: Using local Ollama endpoint without explicit LLM_API_KEY.');
    }
  } catch (err) {
    console.error(`❌ [Startup Error]: ${err.message}`);
    process.exit(1);
  }

  const app = createApp();

  if (process.env.DISABLE_EMBEDDED_SANDBOX !== 'true') {
    startSandboxServer({ ignoreInUse: true }).catch((err) => {
      console.error('❌ [Embedded Sandbox Error]:', err.message);
    });
  }

  app.listen(PORT, () => {
    startGuestCleanupJob();
    console.log(`\n=============================================================`);
    console.log(`⚡ AutoSWE Express SSE Server listening on http://localhost:${PORT}`);
    console.log(`   ├─ Health Check : GET  http://localhost:${PORT}/api/health`);
    console.log(`   ├─ SSE Stream   : POST http://localhost:${PORT}/api/agent/stream`);
    console.log(`   └─ Mock Sandbox : POST http://localhost:${PORT}/api/v1/mock-execute`);
    console.log(`=============================================================\n`);
  });
}
