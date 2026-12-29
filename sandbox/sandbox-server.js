import express from 'express';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const MAX_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_COMPILE_TIMEOUT_MS = 5000;
export const MAX_COMPILE_TIMEOUT_MS = 15000;
export const DEFAULT_TIME_LIMIT_MS = 2000;
export const MAX_TIME_LIMIT_MS = 5000;
export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_TEST_CASES = 50;
export const MAX_QUEUE_SIZE = 32;

function parseBoundedInt(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function normalizeOutput(str) {
  return String(str ?? '').replace(/\r\n/g, '\n').trim();
}

function signalToExitCode(signal) {
  if (!signal) return -1;
  const sigNum = os.constants?.signals?.[signal];
  return Number.isFinite(sigNum) ? 128 + sigNum : -1;
}

class Semaphore {
  constructor(maxConcurrency, maxQueue = MAX_QUEUE_SIZE) {
    this.maxConcurrency = maxConcurrency;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.queue = [];
  }

  get stats() {
    return {
      activeJobs: this.active,
      queuedJobs: this.queue.length,
      maxConcurrency: this.maxConcurrency,
    };
  }

  acquire() {
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueue) {
      const err = new Error('Sandbox concurrency queue is full. Please retry shortly.');
      err.code = 'SANDBOX_OVERLOADED';
      return Promise.reject(err);
    }
    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  release() {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

function createCappedCollector(maxBytes) {
  const chunks = [];
  let totalBytes = 0;
  let truncated = false;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes >= maxBytes) {
        truncated = true;
        return;
      }
      const remaining = maxBytes - totalBytes;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        truncated = true;
      } else {
        chunks.push(buf);
        totalBytes += buf.length;
      }
    },
    toString() {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (truncated) {
        return `${raw}\n[output truncated: exceeded ${maxBytes} bytes]`;
      }
      return raw;
    },
    get truncated() {
      return truncated;
    },
  };
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fall through if process group already exited or isn't permitted
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Process already exited
  }
}

function compileSource(srcPath, binPath, compileTimeoutMs, cwd) {
  return new Promise((resolve) => {
    const start = Date.now();
    execFile(
      'g++',
      ['-std=c++20', '-O2', srcPath, '-o', binPath],
      {
        cwd,
        timeout: compileTimeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_OUTPUT_BYTES * 2,
        windowsHide: true,
      },
      (error, _stdout, stderr) => {
        const compile_time_ms = Date.now() - start;
        if (!error) {
          return resolve({ ok: true, compile_time_ms, stderr: stderr || '' });
        }
        if (error.code === 'ENOENT') {
          return resolve({
            ok: false,
            notFound: true,
            compile_time_ms,
            stderr: 'g++ compiler is not installed in the sandbox environment.',
          });
        }
        const timedOut = error.killed && error.signal === 'SIGKILL';
        const message = timedOut
          ? `Compilation timed out after ${compileTimeoutMs}ms.`
          : (stderr || error.message || 'Compilation failed.').slice(0, MAX_OUTPUT_BYTES);
        return resolve({
          ok: false,
          notFound: false,
          compile_time_ms,
          stderr: message,
        });
      }
    );
  });
}

function executeBinary(binPath, stdin, timeLimitMs, cwd) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    let timedOut = false;

    const stdoutCollector = createCappedCollector(MAX_OUTPUT_BYTES);
    const stderrCollector = createCappedCollector(MAX_OUTPUT_BYTES);

    let child;
    try {
      child = spawn(binPath, [], {
        cwd,
        env: {}, // Isolate untrusted binary from orchestrator/sandbox secrets
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (spawnErr) {
      return resolve({
        exit_code: -1,
        stdout: '',
        stderr: spawnErr.message || 'Failed to spawn compiled binary.',
        execution_time_ms: Date.now() - start,
        timedOut: false,
        stdoutTruncated: false,
      });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeLimitMs);

    const finish = (code, signal, extraErr = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const execution_time_ms = Date.now() - start;
      let stdout = stdoutCollector.toString();
      let stderr = stderrCollector.toString();

      if (extraErr) {
        stderr = stderr ? `${stderr}\n${extraErr}` : extraErr;
      }

      if (timedOut) {
        const timeoutNote = `Time Limit Exceeded (${timeLimitMs}ms).`;
        stderr = stderr ? `${stderr}\n${timeoutNote}` : timeoutNote;
        return resolve({
          exit_code: -1,
          stdout,
          stderr,
          execution_time_ms,
          timedOut: true,
          stdoutTruncated: stdoutCollector.truncated,
        });
      }

      const exit_code = code !== null && code !== undefined ? code : signalToExitCode(signal);
      if (signal && !stderr) {
        stderr = `Process terminated by signal ${signal} (exit code ${exit_code}).`;
      }

      return resolve({
        exit_code,
        stdout,
        stderr,
        execution_time_ms,
        timedOut: false,
        stdoutTruncated: stdoutCollector.truncated,
      });
    };

    child.stdout.on('data', (chunk) => stdoutCollector.push(chunk));
    child.stderr.on('data', (chunk) => stderrCollector.push(chunk));

    child.on('error', (err) => {
      finish(-1, null, err.message || 'Process execution error.');
    });

    child.on('close', (code, signal) => {
      finish(code, signal);
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when the compiled binary exits or crashes before consuming stdin
    });
    child.stdin.end(String(stdin ?? ''));
  });
}

function normalizeTestCases(body) {
  if (Array.isArray(body?.test_cases) && body.test_cases.length > 0) {
    if (body.test_cases.length > MAX_TEST_CASES) {
      throw new Error(`Too many test cases (max ${MAX_TEST_CASES}).`);
    }
    return body.test_cases.map((tc, index) => {
      const hidden = Boolean(tc?.hidden);
      const id = typeof tc?.id === 'string' && tc.id.trim()
        ? tc.id.trim()
        : `case-${index + 1}`;
      const name = typeof tc?.name === 'string' && tc.name.trim()
        ? tc.name.trim()
        : hidden
          ? `Hidden Test ${index + 1}`
          : `Test ${index + 1}`;
      return {
        id,
        name,
        hidden,
        stdin: String(tc?.stdin ?? ''),
        expected_output: String(tc?.expected_output ?? tc?.expectedOutput ?? ''),
      };
    });
  }

  return [
    {
      id: 'case-1',
      name: 'Test 1',
      hidden: false,
      stdin: String(body?.stdin ?? ''),
      expected_output: String(body?.expected_output ?? body?.expectedOutput ?? ''),
    },
  ];
}

function buildSuiteResponse(results, compile_time_ms) {
  const total_count = results.length;
  const passed_count = results.filter((r) => r.passed).length;
  const passed = total_count > 0 && passed_count === total_count;
  const representative = passed
    ? results[results.length - 1]
    : results.find((r) => !r.passed) || results[0];

  return {
    passed,
    status: passed ? 'ACCEPTED' : representative?.status || 'WRONG_ANSWER',
    exit_code: representative?.exit_code ?? -1,
    stdout: representative?.stdout ?? '',
    stderr: representative?.stderr ?? '',
    execution_time_ms: representative?.execution_time_ms ?? 0,
    compile_time_ms,
    passed_count,
    total_count,
    results,
  };
}

function evaluateCaseOutput(runResult, expectedOutput) {
  if (runResult.timedOut) {
    return { passed: false, status: 'TIME_LIMIT_EXCEEDED' };
  }
  if (runResult.exit_code !== 0) {
    return { passed: false, status: 'RUNTIME_ERROR' };
  }
  if (runResult.stdoutTruncated) {
    return { passed: false, status: 'WRONG_ANSWER' };
  }
  const matched = normalizeOutput(runResult.stdout) === normalizeOutput(expectedOutput);
  return { passed: matched, status: matched ? 'ACCEPTED' : 'WRONG_ANSWER' };
}

async function runCloudCppSuite(source_code, testCases) {
  const startAll = Date.now();
  const results = [];

  for (const tc of testCases) {
    const caseStart = Date.now();
    try {
      const res = await fetch('https://wandbox.org/api/compile.json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          compiler: 'gcc-head',
          code: source_code,
          stdin: tc.stdin,
          'compiler-option-raw': '-std=c++20\n-O2',
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (!res.ok) {
        return {
          passed: false,
          status: 'SANDBOX_INFRASTRUCTURE_ERROR',
          exit_code: -1,
          stdout: '',
          stderr: `Cloud compiler returned HTTP ${res.status}.`,
          execution_time_ms: Date.now() - startAll,
          compile_time_ms: 0,
          passed_count: 0,
          total_count: testCases.length,
          results: [],
        };
      }

      const data = await res.json();
      if (data.compiler_error) {
        return {
          passed: false,
          status: 'COMPILATION_ERROR',
          exit_code: 1,
          stdout: '',
          stderr: String(data.compiler_error).slice(0, MAX_OUTPUT_BYTES),
          execution_time_ms: 0,
          compile_time_ms: Date.now() - startAll,
          passed_count: 0,
          total_count: testCases.length,
          results: [],
        };
      }

      const exit_code = Number(data.status ?? 0);
      const stdout = String(data.program_output || '').slice(0, MAX_OUTPUT_BYTES);
      const stderr = String(data.program_error || '').slice(0, MAX_OUTPUT_BYTES);
      const passed = exit_code === 0 && normalizeOutput(stdout) === normalizeOutput(tc.expected_output);

      results.push({
        id: tc.id,
        name: tc.name,
        hidden: tc.hidden,
        passed,
        status: passed ? 'ACCEPTED' : exit_code !== 0 ? 'RUNTIME_ERROR' : 'WRONG_ANSWER',
        exit_code,
        execution_time_ms: Date.now() - caseStart,
        stdout,
        stderr,
      });
    } catch (err) {
      const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
      return {
        passed: false,
        status: 'SANDBOX_INFRASTRUCTURE_ERROR',
        exit_code: -1,
        stdout: '',
        stderr: timedOut
          ? 'Cloud C++ compiler timed out after 10000ms.'
          : `Cloud C++ compiler request failed: ${err.message}`,
        execution_time_ms: Date.now() - startAll,
        compile_time_ms: 0,
        passed_count: 0,
        total_count: testCases.length,
        results: [],
      };
    }
  }

  return buildSuiteResponse(results, 0);
}

export function createSandboxApp(options = {}) {
  const maxConcurrency = parseBoundedInt(
    options.maxConcurrency ?? process.env.SANDBOX_MAX_CONCURRENCY,
    1,
    1,
    16
  );
  const compileTimeoutMs = parseBoundedInt(
    options.compileTimeoutMs ?? process.env.SANDBOX_COMPILE_TIMEOUT_MS,
    DEFAULT_COMPILE_TIMEOUT_MS,
    500,
    MAX_COMPILE_TIMEOUT_MS
  );
  const defaultTimeLimitMs = parseBoundedInt(
    options.defaultTimeLimitMs ?? process.env.SANDBOX_EXEC_TIMEOUT_MS,
    DEFAULT_TIME_LIMIT_MS,
    100,
    MAX_TIME_LIMIT_MS
  );
  const allowCloudFallback =
    options.allowCloudFallback ?? process.env.ALLOW_CLOUD_FALLBACK === 'true';

  const semaphore = new Semaphore(maxConcurrency);
  const sandboxApp = express();
  sandboxApp.use(express.json({ limit: '2mb' }));

  sandboxApp.get('/health', (_req, res) => {
    return res.status(200).json({
      status: 'ok',
      compiler: 'g++',
      allowCloudFallback,
      ...semaphore.stats,
    });
  });

  sandboxApp.post('/api/v1/execute', async (req, res) => {
    const source_code = req.body?.source_code;
    if (typeof source_code !== 'string' || !source_code.trim()) {
      return res.status(400).json({
        passed: false,
        status: 'INVALID_REQUEST',
        exit_code: -1,
        stdout: '',
        stderr: 'A non-empty "source_code" string is required.',
        execution_time_ms: 0,
      });
    }
    if (Buffer.byteLength(source_code, 'utf8') > MAX_SOURCE_BYTES) {
      return res.status(400).json({
        passed: false,
        status: 'INVALID_REQUEST',
        exit_code: -1,
        stdout: '',
        stderr: `Source code exceeds maximum size of ${MAX_SOURCE_BYTES} bytes.`,
        execution_time_ms: 0,
      });
    }

    let testCases;
    try {
      testCases = normalizeTestCases(req.body);
    } catch (err) {
      return res.status(400).json({
        passed: false,
        status: 'INVALID_REQUEST',
        exit_code: -1,
        stdout: '',
        stderr: err.message,
        execution_time_ms: 0,
      });
    }

    const timeLimitMs = parseBoundedInt(
      req.body?.time_limit_ms,
      defaultTimeLimitMs,
      100,
      MAX_TIME_LIMIT_MS
    );

    try {
      await semaphore.acquire();
    } catch (err) {
      return res.status(503).json({
        passed: false,
        status: 'SANDBOX_INFRASTRUCTURE_ERROR',
        exit_code: -1,
        stdout: '',
        stderr: err.message,
        execution_time_ms: 0,
        compile_time_ms: 0,
        passed_count: 0,
        total_count: testCases.length,
        results: [],
      });
    }

    let tmpDir = null;
    const cleanupTmpDir = async () => {
      if (!tmpDir) return;
      const dirToRemove = tmpDir;
      tmpDir = null;
      await fs.rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
    };

    try {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoswe-'));
      const srcPath = path.join(tmpDir, 'solution.cpp');
      const binPath = path.join(
        tmpDir,
        process.platform === 'win32' ? 'solution.exe' : 'solution'
      );

      await fs.writeFile(srcPath, source_code, 'utf8');

      const compileResult = await compileSource(srcPath, binPath, compileTimeoutMs, tmpDir);
      if (!compileResult.ok) {
        await cleanupTmpDir();
        if (compileResult.notFound) {
          if (allowCloudFallback) {
            const cloudResult = await runCloudCppSuite(source_code, testCases);
            return res.json(cloudResult);
          }
          return res.status(503).json({
            passed: false,
            status: 'SANDBOX_INFRASTRUCTURE_ERROR',
            exit_code: -1,
            stdout: '',
            stderr:
              'g++ compiler is not installed in the sandbox environment. ' +
              'Install g++ or run the hardened Docker sandbox container ' +
              '(or explicitly set ALLOW_CLOUD_FALLBACK=true for local dev).',
            execution_time_ms: 0,
            compile_time_ms: compileResult.compile_time_ms,
            passed_count: 0,
            total_count: testCases.length,
            results: [],
          });
        }

        return res.json({
          passed: false,
          status: 'COMPILATION_ERROR',
          exit_code: 1,
          stdout: '',
          stderr: compileResult.stderr,
          execution_time_ms: 0,
          compile_time_ms: compileResult.compile_time_ms,
          passed_count: 0,
          total_count: testCases.length,
          results: [],
        });
      }

      const results = [];
      for (const tc of testCases) {
        const runResult = await executeBinary(binPath, tc.stdin, timeLimitMs, tmpDir);
        const verdict = evaluateCaseOutput(runResult, tc.expected_output);
        results.push({
          id: tc.id,
          name: tc.name,
          hidden: tc.hidden,
          passed: verdict.passed,
          status: verdict.status,
          exit_code: runResult.exit_code,
          execution_time_ms: runResult.execution_time_ms,
          stdout: runResult.stdout,
          stderr: runResult.stderr,
        });
      }

      await cleanupTmpDir();
      return res.json(buildSuiteResponse(results, compileResult.compile_time_ms));
    } catch (err) {
      await cleanupTmpDir();
      return res.status(500).json({
        passed: false,
        status: 'SYSTEM_ERROR',
        exit_code: -1,
        stdout: '',
        stderr: err.message || 'Internal sandbox error.',
        execution_time_ms: 0,
      });
    } finally {
      await cleanupTmpDir();
      semaphore.release();
    }
  });

  return sandboxApp;
}

export const app = createSandboxApp();

export function startSandboxServer(options = {}) {
  const {
    port = Number.parseInt(process.env.SANDBOX_PORT || '8080', 10),
    host,
    appInstance = app,
    ignoreInUse = false,
  } = typeof options === 'number' ? { port: options } : options;

  return new Promise((resolve, reject) => {
    const server = host
      ? appInstance.listen(port, host)
      : appInstance.listen(port);

    const onError = (err) => {
      server.removeListener('listening', onListening);
      if (ignoreInUse && err.code === 'EADDRINUSE') {
        console.log(`ℹ️ Port ${port} already in use (external Docker/Node sandbox active).`);
        return resolve(null);
      }
      return reject(err);
    };

    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      if (port !== 0) {
        console.log(`⚡ C++20 Sandbox listening on http://localhost:${boundPort}`);
      }
      return resolve(server);
    };

    server.once('error', onError);
    server.once('listening', onListening);
  });
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  startSandboxServer({ ignoreInUse: false }).catch((err) => {
    console.error(`❌ Sandbox failed to start: ${err.message}`);
    process.exit(1);
  });
}
