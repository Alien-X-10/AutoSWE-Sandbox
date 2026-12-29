import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import session from 'express-session';
import {
  resolveLlmConfig,
  resolveAgentConfig,
  formatRpmEstimate,
  shouldFallbackModel,
  formatSandboxFeedback,
  redactSandboxResult,
  runAgentLoop,
} from '../agent.js';

const LIMIT_FILE = path.join(os.tmpdir(), 'autoswe_ratelimit.txt');

async function withBackedUpLimitFile(fn) {
  const existed = fs.existsSync(LIMIT_FILE);
  const previous = existed ? fs.readFileSync(LIMIT_FILE, 'utf8') : null;
  try {
    if (existed) fs.unlinkSync(LIMIT_FILE);
    return await fn();
  } finally {
    if (existed) {
      fs.writeFileSync(LIMIT_FILE, previous, 'utf8');
    } else if (fs.existsSync(LIMIT_FILE)) {
      fs.unlinkSync(LIMIT_FILE);
    }
  }
}

// Ensure importing server.js in tests doesn't trip db.js's fail-fast DATABASE_URL check
process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:1/test';
process.env.SESSION_SECRET ||= 'test-session-secret';

async function startMockSandboxServer(handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const payload = raw ? JSON.parse(raw) : {};
      const responseBody = handler(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responseBody));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    url: `http://127.0.0.1:${port}/api/v1/execute`,
  };
}

test('resolveLlmConfig fails fast when LLM_API_KEY is missing or blank for non-local URLs', () => {
  assert.throws(() => resolveLlmConfig({}), /LLM_API_KEY/);
  assert.throws(
    () =>
      resolveLlmConfig({
        LLM_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        LLM_API_KEY: '   ',
      }),
    /LLM_API_KEY/
  );
  assert.throws(
    () =>
      resolveLlmConfig({
        LLM_BASE_URL: 'http://localhost.attacker.example/v1',
        LLM_API_KEY: '',
      }),
    /LLM_API_KEY/
  );

  const localHost = resolveLlmConfig({
    LLM_BASE_URL: 'http://localhost:11434/v1',
    LLM_API_KEY: '',
    LLM_MODEL: 'qwen2.5-coder:14b',
    LLM_FALLBACK_MODEL: 'qwen2.5-coder:7b',
  });
  assert.equal(localHost.isLocalOllama, true);
  assert.equal(localHost.apiKey, 'ollama');
  assert.equal(localHost.model, 'qwen2.5-coder:14b');
  assert.equal(localHost.fallbackModel, 'qwen2.5-coder:7b');

  const localIp = resolveLlmConfig({
    LLM_BASE_URL: 'http://127.0.0.1:11434/v1',
    LLM_API_KEY: '',
    LLM_MODEL: 'qwen2.5-coder:14b',
    LLM_FALLBACK_MODEL: 'qwen2.5-coder:7b',
  });
  assert.equal(localIp.isLocalOllama, true);

  const remoteValid = resolveLlmConfig({
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_API_KEY: 'sk-valid-test',
    LLM_MODEL: 'gemini-3.5-flash-lite',
    LLM_FALLBACK_MODEL: 'gemini-3.1-flash-lite',
  });
  assert.equal(remoteValid.isLocalOllama, false);
  assert.equal(remoteValid.apiKey, 'sk-valid-test');
  assert.equal(remoteValid.model, 'gemini-3.5-flash-lite');
  assert.equal(remoteValid.fallbackModel, 'gemini-3.1-flash-lite');
});

test('resolveLlmConfig and resolveAgentConfig fail fast on missing or invalid required env vars', async () => {
  const validBase = {
    LLM_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    LLM_API_KEY: 'sk-test',
    LLM_MODEL: 'gemini-3.5-flash-lite',
    LLM_FALLBACK_MODEL: 'gemini-3.1-flash-lite',
    MAX_ITERATIONS: '10',
    LLM_REQUEST_GAP_MS: '4500',
  };

  assert.throws(
    () => resolveLlmConfig({ ...validBase, LLM_MODEL: undefined }),
    /LLM_MODEL/
  );
  assert.throws(
    () => resolveLlmConfig({ ...validBase, LLM_MODEL: '   ' }),
    /LLM_MODEL/
  );
  assert.throws(
    () => resolveLlmConfig({ ...validBase, LLM_FALLBACK_MODEL: undefined }),
    /LLM_FALLBACK_MODEL/
  );
  assert.throws(
    () => resolveAgentConfig({ ...validBase, LLM_MODEL: undefined }),
    /LLM_MODEL/
  );
  assert.throws(
    () => resolveAgentConfig({ ...validBase, LLM_FALLBACK_MODEL: '' }),
    /LLM_FALLBACK_MODEL/
  );
  assert.throws(
    () => resolveAgentConfig({ ...validBase, MAX_ITERATIONS: undefined }),
    /MAX_ITERATIONS/
  );
  for (const badMax of ['0', '-2', '3.5', '10abc', '']) {
    assert.throws(
      () => resolveAgentConfig({ ...validBase, MAX_ITERATIONS: badMax }),
      /MAX_ITERATIONS/,
      `Expected MAX_ITERATIONS="${badMax}" to throw`
    );
  }
  assert.throws(
    () => resolveAgentConfig({ ...validBase, LLM_REQUEST_GAP_MS: undefined }),
    /LLM_REQUEST_GAP_MS/
  );
  for (const badGap of ['-1', '12.5', '4500ms', 'abc', '']) {
    assert.throws(
      () => resolveAgentConfig({ ...validBase, LLM_REQUEST_GAP_MS: badGap }),
      /LLM_REQUEST_GAP_MS/,
      `Expected LLM_REQUEST_GAP_MS="${badGap}" to throw`
    );
  }

  const parsed = resolveAgentConfig(validBase);
  assert.deepEqual(parsed, {
    model: 'gemini-3.5-flash-lite',
    fallbackModel: 'gemini-3.1-flash-lite',
    maxIterations: 10,
    requestGapMs: 4500,
  });
  assert.equal(formatRpmEstimate(4500), '~13 RPM');
  assert.equal(formatRpmEstimate(0), 'unlimited RPM');

  // Hard cap still enforced for positive integers > 10
  assert.equal(resolveAgentConfig({ ...validBase, MAX_ITERATIONS: '25' }).maxIterations, 10);
  // Zero gap is valid
  assert.equal(resolveAgentConfig({ ...validBase, LLM_REQUEST_GAP_MS: '0' }).requestGapMs, 0);

  // runAgentLoop fails clearly when required env vars are missing and not overridden
  await assert.rejects(
    () =>
      runAgentLoop('Test prompt', () => {}, {
        env: {},
        llmClient: { chat: { completions: { create: async () => { throw new Error('should not call'); } } } },
      }),
    /LLM_MODEL/
  );
});

test('multi-case hidden-test redaction strips hidden stdin, expected output, and stdout', () => {
  const suite = [
    {
      id: 'pub-1',
      name: 'Public Case',
      stdin: '2 3',
      expected_output: '5',
      hidden: false,
    },
    {
      id: 'hid-1',
      name: 'Secret Overflow Case',
      stdin: 'HIDDEN_STDIN_SECRET_111',
      expected_output: 'HIDDEN_EXPECTED_SECRET_222',
      hidden: true,
    },
  ];

  const rawResult = {
    passed: false,
    status: 'WRONG_ANSWER',
    exit_code: 0,
    compile_time_ms: 95,
    execution_time_ms: 14,
    passed_count: 1,
    total_count: 2,
    stdout: 'HIDDEN_STDOUT_SECRET_333',
    stderr: 'mismatch near HIDDEN_STDIN_SECRET_111 / HIDDEN_EXPECTED_SECRET_222',
    results: [
      {
        id: 'pub-1',
        name: 'Public Case',
        hidden: false,
        passed: true,
        status: 'ACCEPTED',
        exit_code: 0,
        execution_time_ms: 10,
        stdout: '5\n',
        stderr: '',
      },
      {
        id: 'hid-1',
        name: 'Secret Overflow Case',
        hidden: true,
        passed: false,
        status: 'WRONG_ANSWER',
        exit_code: 0,
        execution_time_ms: 14,
        stdout: 'HIDDEN_STDOUT_SECRET_333',
        stderr: 'mismatch near HIDDEN_STDIN_SECRET_111 / HIDDEN_EXPECTED_SECRET_222',
      },
    ],
  };

  const redacted = redactSandboxResult(rawResult, suite);
  const feedbackJson = formatSandboxFeedback(redacted);
  const serializedRedacted = JSON.stringify(redacted);

  for (const secret of [
    'HIDDEN_STDIN_SECRET_111',
    'HIDDEN_EXPECTED_SECRET_222',
    'HIDDEN_STDOUT_SECRET_333',
    'Secret Overflow Case',
  ]) {
    assert.ok(!feedbackJson.includes(secret), `Leaked ${secret} in LLM feedback`);
    assert.ok(!serializedRedacted.includes(secret), `Leaked ${secret} in SSE payload`);
  }

  assert.deepEqual(redacted.suiteSummary, {
    passedCount: 1,
    totalCount: 2,
    publicPassed: 1,
    publicTotal: 1,
    hiddenPassed: 0,
    hiddenTotal: 1,
  });
  assert.equal(redacted.io.hiddenFailure, true);
});

test('runAgentLoop self-heals after hidden test failure and ignores LLM custom_tests when authoritative suite exists', async () => {
  const receivedPayloads = [];
  const { server, url } = await startMockSandboxServer((payload) => {
    receivedPayloads.push(payload);
    const hasLongLong = payload.source_code.includes('long long');
    if (!hasLongLong) {
      return {
        passed: false,
        status: 'WRONG_ANSWER',
        exit_code: 0,
        compile_time_ms: 80,
        execution_time_ms: 12,
        passed_count: 1,
        total_count: 2,
        stdout: '-294967296\n',
        stderr: '',
        results: [
          {
            id: 'pub-1',
            name: 'Small',
            hidden: false,
            passed: true,
            status: 'ACCEPTED',
            exit_code: 0,
            execution_time_ms: 10,
            stdout: '5\n',
            stderr: '',
          },
          {
            id: 'hid-1',
            name: 'Overflow',
            hidden: true,
            passed: false,
            status: 'WRONG_ANSWER',
            exit_code: 0,
            execution_time_ms: 12,
            stdout: 'SECRET_HIDDEN_OUT_999\n',
            stderr: '',
          },
        ],
      };
    }
    return {
      passed: true,
      status: 'ACCEPTED',
      exit_code: 0,
      compile_time_ms: 75,
      execution_time_ms: 11,
      passed_count: 2,
      total_count: 2,
      stdout: '4000000000\n',
      stderr: '',
      results: [
        {
          id: 'pub-1',
          name: 'Small',
          hidden: false,
          passed: true,
          status: 'ACCEPTED',
          exit_code: 0,
          execution_time_ms: 10,
          stdout: '5\n',
          stderr: '',
        },
        {
          id: 'hid-1',
          name: 'Overflow',
          hidden: true,
          passed: true,
          status: 'ACCEPTED',
          exit_code: 0,
          execution_time_ms: 11,
          stdout: '4000000000\n',
          stderr: '',
        },
      ],
    };
  });

  try {
    let callCount = 0;
    const seenToolMessages = [];
    const mockLlmClient = {
      chat: {
        completions: {
          async create(params) {
            callCount += 1;
            const toolMsgs = params.messages.filter((m) => m.role === 'tool');
            if (toolMsgs.length > 0) {
              seenToolMessages.push(...toolMsgs.map((m) => m.content));
            }
            if (callCount === 1) {
              return {
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: 'Initial 32-bit attempt',
                      tool_calls: [
                        {
                          id: 'call-1',
                          type: 'function',
                          function: {
                            name: 'execute_cpp_code',
                            arguments: JSON.stringify({
                              reasoning: 'Try int sum first',
                              cpp_source_code: '#include <iostream>\nint main(){int a,b;std::cin>>a>>b;std::cout<<a+b;}',
                              custom_tests: [{ stdin: '1 1', expected_output: '2' }],
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              };
            }
            return {
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'Hidden test failed; upgrading to long long.',
                    tool_calls: [
                      {
                        id: 'call-2',
                        type: 'function',
                        function: {
                          name: 'execute_cpp_code',
                          arguments: JSON.stringify({
                            reasoning: 'Fix 32-bit overflow with long long',
                            cpp_source_code: '#include <iostream>\nint main(){long long a,b;std::cin>>a>>b;std::cout<<a+b;}',
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            };
          },
        },
      },
    };

    const emittedEvents = [];
    const summary = await runAgentLoop(
      'Sum two integers (up to 2*10^9).',
      (ev) => emittedEvents.push(ev),
      {
        llmClient: mockLlmClient,
        sandboxUrl: url,
        disableRateLimit: true,
        model: 'mock-model',
        fallbackModel: 'mock-fallback-model',
        maxIterations: 10,
        requestGapMs: 0,
        testSuite: [
          { id: 'pub-1', name: 'Small', stdin: '2 3\n', expected_output: '5', hidden: false },
          {
            id: 'hid-1',
            name: 'Overflow',
            stdin: 'SECRET_HIDDEN_IN_888\n',
            expected_output: 'SECRET_HIDDEN_EXP_777',
            hidden: true,
          },
        ],
      }
    );

    assert.equal(summary.success, true);
    assert.equal(summary.iterationsUsed, 2);
    assert.equal(callCount, 2);

    // Authoritative suite must have been sent on both iterations (ignoring LLM custom_tests)
    assert.equal(receivedPayloads.length, 2);
    assert.equal(receivedPayloads[0].test_cases.length, 2);
    assert.equal(receivedPayloads[0].test_cases[1].id, 'hid-1');

    // Verify no hidden secrets leaked to LLM tool feedback or emitted SSE events
    const allFeedback = seenToolMessages.join('\n');
    const allEvents = JSON.stringify(emittedEvents);
    for (const secret of ['SECRET_HIDDEN_IN_888', 'SECRET_HIDDEN_EXP_777', 'SECRET_HIDDEN_OUT_999']) {
      assert.ok(!allFeedback.includes(secret), `Leaked ${secret} to LLM`);
      assert.ok(!allEvents.includes(secret), `Leaked ${secret} to SSE events`);
    }

    const finalEvent = emittedEvents.find((e) => e.type === 'FINAL_ANSWER');
    assert.ok(finalEvent);
    assert.equal(finalEvent.solved, true);
    assert.equal(emittedEvents.filter((e) => e.type === 'SANDBOX_RESULT').length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('protected endpoints enforce authentication (401) before validation (400)', async () => {
  const { createApp } = await import('../server.js');
  const mockPool = {
    query: async () => ({ rows: [], rowCount: 0 }),
  };

  const app = createApp({
    dbPool: mockPool,
    sessionStore: new session.MemoryStore(),
    sessionSecret: 'unit-test-secret',
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Missing prompt query parameter must still return 401 when unauthenticated
    const getStream = await fetch(`${baseUrl}/api/agent/stream`);
    assert.equal(getStream.status, 401);

    // Invalid/empty POST body must still return 401 when unauthenticated
    const postStream = await fetch(`${baseUrl}/api/agent/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postStream.status, 401);

    // Invalid run ID must still return 401 when unauthenticated
    const getEvents = await fetch(`${baseUrl}/api/agent/runs/not-a-number/events`);
    assert.equal(getEvents.status, 401);

    // Mock execute must return 401 when unauthenticated
    const mockExec = await fetch(`${baseUrl}/api/v1/mock-execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_code: '' }),
    });
    assert.equal(mockExec.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('LLM_REQUEST_GAP_MS overrides request delay and emits dynamic RPM estimate', async () => {
  const { server, url } = await startMockSandboxServer((payload) => {
    const passed = payload.source_code.includes('PASS_NOW');
    return {
      passed,
      status: passed ? 'ACCEPTED' : 'WRONG_ANSWER',
      exit_code: 0,
      compile_time_ms: 10,
      execution_time_ms: 5,
      passed_count: passed ? 1 : 0,
      total_count: 1,
      stdout: passed ? '5\n' : '0\n',
      stderr: '',
      results: [
        {
          id: 'pub-1',
          name: 'Sample',
          hidden: false,
          passed,
          status: passed ? 'ACCEPTED' : 'WRONG_ANSWER',
          exit_code: 0,
          execution_time_ms: 5,
          stdout: passed ? '5\n' : '0\n',
          stderr: '',
        },
      ],
    };
  });

  try {
    await withBackedUpLimitFile(async () => {
      const timestamps = [];
      let callCount = 0;
      const mockLlmClient = {
        chat: {
          completions: {
            async create() {
              timestamps.push(Date.now());
              callCount += 1;
              const code =
                callCount === 1
                  ? '#include <iostream>\nint main(){return 0;}'
                  : '// PASS_NOW\n#include <iostream>\nint main(){return 0;}';
              return {
                choices: [
                  {
                    message: {
                      role: 'assistant',
                      content: `Attempt ${callCount}`,
                      tool_calls: [
                        {
                          id: `tc-${callCount}`,
                          type: 'function',
                          function: {
                            name: 'execute_cpp_code',
                            arguments: JSON.stringify({
                              reasoning: `Try ${callCount}`,
                              cpp_source_code: code,
                            }),
                          },
                        },
                      ],
                    },
                  },
                ],
              };
            },
          },
        },
      };

      const events = [];
      const summary = await runAgentLoop('Return 5', (ev) => events.push(ev), {
        env: {
          LLM_MODEL: 'primary-test-model',
          LLM_FALLBACK_MODEL: 'fallback-test-model',
          MAX_ITERATIONS: '4',
          LLM_REQUEST_GAP_MS: '150',
        },
        llmClient: mockLlmClient,
        sandboxUrl: url,
        disableRateLimit: false,
        testSuite: [{ id: 'pub-1', name: 'Sample', stdin: '', expected_output: '5', hidden: false }],
      });

      assert.equal(summary.success, true);
      assert.equal(timestamps.length, 2);
      const elapsedMs = timestamps[1] - timestamps[0];
      assert.ok(elapsedMs >= 110, `Expected gap >= 110ms for LLM_REQUEST_GAP_MS=150, got ${elapsedMs}ms`);

      const rateLimitEvent = events.find((e) => e.type === 'THOUGHT' && e.category === 'rate_limit');
      assert.ok(rateLimitEvent, 'Expected a rate_limit THOUGHT event');
      assert.match(rateLimitEvent.summary, /~400 RPM/);
      assert.doesNotMatch(rateLimitEvent.summary, /\b5 RPM\b|4\.8 RPM/);

      const iterStarts = events.filter((e) => e.type === 'ITERATION_START');
      assert.equal(iterStarts[0].model, 'primary-test-model');
      assert.equal(iterStarts[0].maxIterations, 4);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('primary model failure (404, 503, 429, model-unavailable 400) falls back to LLM_FALLBACK_MODEL and shares rate limiter', async () => {
  assert.equal(shouldFallbackModel({ status: 404, message: 'Not found' }), true);
  assert.equal(shouldFallbackModel({ status: 503, message: 'Overloaded' }), true);
  assert.equal(shouldFallbackModel({ status: 429, message: 'Rate limited' }), true);
  assert.equal(shouldFallbackModel({ status: 400, message: 'Model gemini-x is not supported' }), true);
  assert.equal(shouldFallbackModel({ status: 400, message: 'Invalid JSON request body' }), false);
  assert.equal(shouldFallbackModel({ status: 401, message: 'Invalid API key' }), false);

  const { server, url } = await startMockSandboxServer((payload) => {
    const passed = payload.source_code.includes('PASS_ITER_2');
    return {
      passed,
      status: passed ? 'ACCEPTED' : 'WRONG_ANSWER',
      exit_code: 0,
      compile_time_ms: 10,
      execution_time_ms: 5,
      passed_count: passed ? 1 : 0,
      total_count: 1,
      stdout: passed ? '5\n' : '0\n',
      stderr: '',
      results: [
        {
          id: 'pub-1',
          name: 'Sample',
          hidden: false,
          passed,
          status: passed ? 'ACCEPTED' : 'WRONG_ANSWER',
          exit_code: 0,
          execution_time_ms: 5,
          stdout: passed ? '5\n' : '0\n',
          stderr: '',
        },
      ],
    };
  });

  const makeToolReply = (id, code) => ({
    choices: [
      {
        message: {
          role: 'assistant',
          content: `Running ${id}`,
          tool_calls: [
            {
              id,
              type: 'function',
              function: {
                name: 'execute_cpp_code',
                arguments: JSON.stringify({ reasoning: id, cpp_source_code: code }),
              },
            },
          ],
        },
      },
    ],
  });

  try {
    // 1. 404 switches on iter 1, stays on fallback for iter 2, and respects shared LIMIT_FILE pacing
    await withBackedUpLimitFile(async () => {
      const calls = [];
      const mockClient = {
        chat: {
          completions: {
            async create(params) {
              calls.push({ model: params.model, time: Date.now() });
              if (params.model === 'primary-m') {
                const err = new Error('Model primary-m not found');
                err.status = 404;
                throw err;
              }
              return makeToolReply(
                `call-${calls.length}`,
                calls.length === 2
                  ? '#include <iostream>\nint main(){return 0;}'
                  : '// PASS_ITER_2\n#include <iostream>\nint main(){return 0;}'
              );
            },
          },
        },
      };

      const events = [];
      const summary = await runAgentLoop('Solve', (ev) => events.push(ev), {
        model: 'primary-m',
        fallbackModel: 'fallback-m',
        maxIterations: 5,
        requestGapMs: 120,
        disableRateLimit: false,
        retryDelayMs: 0,
        llmClient: mockClient,
        sandboxUrl: url,
        testSuite: [{ id: 'pub-1', name: 'Sample', stdin: '', expected_output: '5', hidden: false }],
      });

      assert.equal(summary.success, true);
      assert.deepEqual(
        calls.map((c) => c.model),
        ['primary-m', 'fallback-m', 'fallback-m']
      );
      const fallbackGap = calls[1].time - calls[0].time;
      assert.ok(fallbackGap >= 90, `Expected shared rate limiter gap >= 90ms on fallback, got ${fallbackGap}ms`);

      const switchEvent = events.find((e) => e.type === 'THOUGHT' && e.category === 'model_fallback');
      assert.ok(switchEvent, 'Expected model_fallback THOUGHT event');
      assert.equal(switchEvent.fromModel, 'primary-m');
      assert.equal(switchEvent.toModel, 'fallback-m');

      const iterStarts = events.filter((e) => e.type === 'ITERATION_START');
      assert.equal(iterStarts[0].model, 'primary-m');
      assert.equal(iterStarts[1].model, 'fallback-m');
    });

    // 2. 503 switches immediately to fallback
    {
      const calledModels = [];
      const mockClient = {
        chat: {
          completions: {
            async create(params) {
              calledModels.push(params.model);
              if (params.model === 'primary-m') {
                const err = new Error('Model overloaded');
                err.status = 503;
                throw err;
              }
              return makeToolReply('ok', '// PASS_ITER_2\n#include <iostream>\nint main(){return 0;}');
            },
          },
        },
      };
      const events = [];
      const summary = await runAgentLoop('Solve', (ev) => events.push(ev), {
        model: 'primary-m',
        fallbackModel: 'fallback-m',
        maxIterations: 3,
        requestGapMs: 0,
        disableRateLimit: true,
        retryDelayMs: 0,
        llmClient: mockClient,
        sandboxUrl: url,
        testSuite: [{ id: 'pub-1', name: 'Sample', stdin: '', expected_output: '5', hidden: false }],
      });
      assert.equal(summary.success, true);
      assert.deepEqual(calledModels, ['primary-m', 'fallback-m']);
      assert.ok(events.some((e) => e.type === 'THOUGHT' && e.category === 'model_fallback'));
    }

    // 3. 429 retries primary 3 times, then switches to fallback
    {
      const calledModels = [];
      const mockClient = {
        chat: {
          completions: {
            async create(params) {
              calledModels.push(params.model);
              if (params.model === 'primary-m') {
                const err = new Error('Quota exceeded');
                err.status = 429;
                throw err;
              }
              return makeToolReply('ok', '// PASS_ITER_2\n#include <iostream>\nint main(){return 0;}');
            },
          },
        },
      };
      const events = [];
      const summary = await runAgentLoop('Solve', (ev) => events.push(ev), {
        model: 'primary-m',
        fallbackModel: 'fallback-m',
        maxIterations: 3,
        requestGapMs: 0,
        disableRateLimit: true,
        retryDelayMs: 0,
        llmClient: mockClient,
        sandboxUrl: url,
        testSuite: [{ id: 'pub-1', name: 'Sample', stdin: '', expected_output: '5', hidden: false }],
      });
      assert.equal(summary.success, true);
      assert.deepEqual(calledModels, ['primary-m', 'primary-m', 'primary-m', 'fallback-m']);
      assert.ok(events.some((e) => e.type === 'THOUGHT' && e.category === 'model_fallback'));
    }

    // 4. Unrelated 400 error does NOT switch models
    {
      const calledModels = [];
      const mockClient = {
        chat: {
          completions: {
            async create(params) {
              calledModels.push(params.model);
              const err = new Error('Malformed JSON request body');
              err.status = 400;
              throw err;
            },
          },
        },
      };
      await assert.rejects(
        () =>
          runAgentLoop('Solve', () => {}, {
            model: 'primary-m',
            fallbackModel: 'fallback-m',
            maxIterations: 3,
            requestGapMs: 0,
            disableRateLimit: true,
            retryDelayMs: 0,
            llmClient: mockClient,
            sandboxUrl: url,
            testSuite: [{ id: 'pub-1', name: 'Sample', stdin: '', expected_output: '5', hidden: false }],
          }),
        /Malformed JSON request body/
      );
      assert.deepEqual(calledModels, ['primary-m']);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
