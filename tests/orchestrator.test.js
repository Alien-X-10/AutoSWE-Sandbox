import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import session from 'express-session';
import {
  resolveLlmConfig,
  formatSandboxFeedback,
  redactSandboxResult,
  runAgentLoop,
} from '../agent.js';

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

  const localHost = resolveLlmConfig({ LLM_BASE_URL: 'http://localhost:11434/v1', LLM_API_KEY: '' });
  assert.equal(localHost.isLocalOllama, true);
  assert.equal(localHost.apiKey, 'ollama');

  const localIp = resolveLlmConfig({ LLM_BASE_URL: 'http://127.0.0.1:11434/v1', LLM_API_KEY: '' });
  assert.equal(localIp.isLocalOllama, true);

  const remoteValid = resolveLlmConfig({
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_API_KEY: 'sk-valid-test',
    LLM_MODEL: 'gemini-2.5-flash',
  });
  assert.equal(remoteValid.isLocalOllama, false);
  assert.equal(remoteValid.apiKey, 'sk-valid-test');
  assert.equal(remoteValid.model, 'gemini-2.5-flash');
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
