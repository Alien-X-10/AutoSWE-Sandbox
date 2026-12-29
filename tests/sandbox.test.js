import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {
  createSandboxApp,
  startSandboxServer,
  MAX_OUTPUT_BYTES,
} from '../sandbox/sandbox-server.js';

function hasGpp() {
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function listAutosweTmpDirs() {
  return fs
    .readdirSync(os.tmpdir())
    .filter((entry) => entry.startsWith('autoswe-'))
    .sort();
}

const EXTERNAL_URL = process.env.SANDBOX_TEST_URL?.replace(/\/$/, '') || null;
const GPP_AVAILABLE = Boolean(EXTERNAL_URL) || hasGpp();
const REQUIRE_GPP = process.env.REQUIRE_GPP === 'true';

if (REQUIRE_GPP && !GPP_AVAILABLE) {
  throw new Error('REQUIRE_GPP=true but g++ is not available on PATH and SANDBOX_TEST_URL is unset.');
}

async function postExecute(baseUrl, payload) {
  const res = await fetch(`${baseUrl}/api/v1/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

test('sandbox suite', async (t) => {
  let server = null;
  let baseUrl = EXTERNAL_URL;
  const previousCanary = process.env.SECRET_CANARY;
  const previousCloud = process.env.ALLOW_CLOUD_FALLBACK;

  process.env.SECRET_CANARY = 'TOP_SECRET_CANARY_98765';
  process.env.ALLOW_CLOUD_FALLBACK = 'false';

  const initialTmpDirs = new Set(listAutosweTmpDirs());

  t.before(async () => {
    if (!baseUrl) {
      const appInstance = createSandboxApp({ allowCloudFallback: false });
      server = await startSandboxServer({ port: 0, host: '127.0.0.1', appInstance });
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
    }
  });

  t.after(async () => {
    if (previousCanary === undefined) delete process.env.SECRET_CANARY;
    else process.env.SECRET_CANARY = previousCanary;

    if (previousCloud === undefined) delete process.env.ALLOW_CLOUD_FALLBACK;
    else process.env.ALLOW_CLOUD_FALLBACK = previousCloud;

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test('GET /health returns ok status', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
    assert.equal(body.allowCloudFallback, false);
  });

  await t.test('rejects invalid empty source_code with 400', async () => {
    const { status, body } = await postExecute(baseUrl, { source_code: '   ' });
    assert.equal(status, 400);
    assert.equal(body.status, 'INVALID_REQUEST');
  });

  if (!GPP_AVAILABLE) {
    await t.test('fails closed with SANDBOX_INFRASTRUCTURE_ERROR when g++ is missing and cloud fallback is disabled', async () => {
      const { status, body } = await postExecute(baseUrl, {
        source_code: '#include <iostream>\nint main(){std::cout<<1;}',
        stdin: '',
        expected_output: '1',
      });
      assert.equal(status, 503);
      assert.equal(body.passed, false);
      assert.equal(body.status, 'SANDBOX_INFRASTRUCTURE_ERROR');
      const leaked = listAutosweTmpDirs().filter((d) => !initialTmpDirs.has(d));
      assert.deepEqual(leaked, []);
    });
  }

  const gppOpts = { skip: !GPP_AVAILABLE ? 'g++ not available on PATH (set SANDBOX_TEST_URL or run in CI/Docker)' : false };

  await t.test('ACCEPTED single-case legacy payload', gppOpts, async () => {
    const { status, body } = await postExecute(baseUrl, {
      source_code: `#include <iostream>
int main() {
  long long a, b;
  if (!(std::cin >> a >> b)) return 0;
  std::cout << (a + b) << '\\n';
  return 0;
}`,
      stdin: '2000000000 2000000000\n',
      expected_output: '4000000000',
    });
    assert.equal(status, 200);
    assert.equal(body.passed, true);
    assert.equal(body.status, 'ACCEPTED');
    assert.equal(body.exit_code, 0);
    assert.equal(body.stdout.trim(), '4000000000');
    assert.equal(body.passed_count, 1);
    assert.equal(body.total_count, 1);
    assert.equal(typeof body.compile_time_ms, 'number');
    assert.equal(body.results.length, 1);
  });

  await t.test('ACCEPTED multi-case suite compiles once and runs all cases', gppOpts, async () => {
    const { status, body } = await postExecute(baseUrl, {
      source_code: `#include <iostream>
int main() {
  long long n;
  if (!(std::cin >> n)) return 0;
  std::cout << (n * (n + 1) / 2) << '\\n';
  return 0;
}`,
      test_cases: [
        { id: 'pub-1', name: 'Small', stdin: '10\n', expected_output: '55', hidden: false },
        { id: 'hid-1', name: 'Zero', stdin: '0\n', expected_output: '0', hidden: true },
        { id: 'hid-2', name: 'Large', stdin: '100000\n', expected_output: '5000050000', hidden: true },
      ],
    });
    assert.equal(status, 200);
    assert.equal(body.passed, true);
    assert.equal(body.status, 'ACCEPTED');
    assert.equal(body.passed_count, 3);
    assert.equal(body.total_count, 3);
    assert.equal(body.results.length, 3);
    assert.equal(body.results[1].hidden, true);
    assert.equal(body.results[2].stdout.trim(), '5000050000');
  });

  await t.test('COMPILATION_ERROR on syntax error', gppOpts, async () => {
    const { status, body } = await postExecute(baseUrl, {
      source_code: '#include <iostream>\nint main() { std::cout << "oops" return 0; }',
      stdin: '',
      expected_output: 'oops',
    });
    assert.equal(status, 200);
    assert.equal(body.passed, false);
    assert.equal(body.status, 'COMPILATION_ERROR');
    assert.equal(body.exit_code, 1);
    assert.ok(body.stderr.length > 0);
  });

  await t.test('WRONG_ANSWER when public passes and hidden fails', gppOpts, async () => {
    const { status, body } = await postExecute(baseUrl, {
      source_code: `#include <iostream>
int main() {
  int a, b;
  std::cin >> a >> b;
  std::cout << (a + b) << '\\n';
  return 0;
}`,
      test_cases: [
        { id: 'pub-1', stdin: '2 3\n', expected_output: '5', hidden: false },
        { id: 'hid-1', stdin: '2000000000 2000000000\n', expected_output: '4000000000', hidden: true },
      ],
    });
    assert.equal(status, 200);
    assert.equal(body.passed, false);
    assert.equal(body.status, 'WRONG_ANSWER');
    assert.equal(body.passed_count, 1);
    assert.equal(body.total_count, 2);
    assert.equal(body.results[0].passed, true);
    assert.equal(body.results[1].passed, false);
    assert.equal(body.results[1].status, 'WRONG_ANSWER');
  });

  await t.test('RUNTIME_ERROR on SIGSEGV and non-zero exit', gppOpts, async () => {
    const segfault = await postExecute(baseUrl, {
      source_code: `#include <csignal>
int main() {
  volatile int* p = nullptr;
  return *p;
}`,
      stdin: '',
      expected_output: '0',
    });
    assert.equal(segfault.status, 200);
    assert.equal(segfault.body.passed, false);
    assert.equal(segfault.body.status, 'RUNTIME_ERROR');
    assert.notEqual(segfault.body.exit_code, 0);

    const nonZero = await postExecute(baseUrl, {
      source_code: 'int main() { return 7; }',
      stdin: '',
      expected_output: '0',
    });
    assert.equal(nonZero.status, 200);
    assert.equal(nonZero.body.passed, false);
    assert.equal(nonZero.body.status, 'RUNTIME_ERROR');
    assert.equal(nonZero.body.exit_code, 7);
  });

  await t.test('TIME_LIMIT_EXCEEDED kills infinite loop cleanly within timeout', gppOpts, async () => {
    const started = Date.now();
    const { status, body } = await postExecute(baseUrl, {
      source_code: 'int main() { volatile int x = 0; while (true) { x++; } return x; }',
      stdin: '',
      expected_output: '',
      time_limit_ms: 400,
    });
    const elapsed = Date.now() - started;
    assert.equal(status, 200);
    assert.equal(body.passed, false);
    assert.equal(body.status, 'TIME_LIMIT_EXCEEDED');
    assert.ok(elapsed < 4000, `Expected TLE to terminate quickly, took ${elapsed}ms`);
  });

  await t.test('environment secret isolation hides SECRET_CANARY from child binary', gppOpts, async () => {
    const { status, body } = await postExecute(baseUrl, {
      source_code: `#include <cstdlib>
#include <iostream>
int main() {
  const char* val = std::getenv("SECRET_CANARY");
  std::cout << (val && val[0] ? val : "EMPTY") << '\\n';
  return 0;
}`,
      stdin: '',
      expected_output: 'EMPTY',
    });
    assert.equal(status, 200);
    assert.equal(body.passed, true);
    assert.equal(body.stdout.trim(), 'EMPTY');
    assert.ok(!body.stdout.includes('TOP_SECRET_CANARY_98765'));
  });

  await t.test('output byte cap truncates runaway stdout', gppOpts, async () => {
    const { status, body } = await postExecute(baseUrl, {
      source_code: `#include <iostream>
int main() {
  std::string line(1024, 'A');
  for (int i = 0; i < 200; ++i) std::cout << line << '\\n';
  return 0;
}`,
      stdin: '',
      expected_output: 'A',
      time_limit_ms: 2000,
    });
    assert.equal(status, 200);
    assert.equal(body.passed, false);
    assert.ok(
      Buffer.byteLength(body.stdout, 'utf8') <= MAX_OUTPUT_BYTES + 128,
      `stdout exceeded cap: ${Buffer.byteLength(body.stdout, 'utf8')} bytes`
    );
    assert.ok(body.stdout.includes('[output truncated'));
  });

  await t.test('concurrent requests run cleanly without shared file races', gppOpts, async () => {
    const requests = Array.from({ length: 4 }, (_, i) =>
      postExecute(baseUrl, {
        source_code: `#include <iostream>\nint main(){ std::cout << ${i * 10} << '\\n'; return 0; }`,
        stdin: '',
        expected_output: String(i * 10),
      })
    );
    const responses = await Promise.all(requests);
    responses.forEach((resp, i) => {
      assert.equal(resp.status, 200);
      assert.equal(resp.body.passed, true);
      assert.equal(resp.body.stdout.trim(), String(i * 10));
    });
  });

  await t.test('no leaked autoswe-* temporary directories remain', gppOpts, async () => {
    if (EXTERNAL_URL) {
      return;
    }
    const leaked = listAutosweTmpDirs().filter((d) => !initialTmpDirs.has(d));
    assert.deepEqual(leaked, []);
  });
});
