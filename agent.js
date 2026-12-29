import OpenAI from 'openai';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'node:url';

const TEMPLATE_REPO_DIR = path.resolve('./repo');
if (!fs.existsSync(TEMPLATE_REPO_DIR)) {
  fs.mkdirSync(TEMPLATE_REPO_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(TEMPLATE_REPO_DIR, 'discount.cpp'),
    `#include <iostream>\nint main() {\n  int p, d; std::cin >> p >> d;\n  std::cout << (p + d) << std::endl; // BUG: should be p - d\n  return 0;\n}`
  );
}

// 1. Load environment variables
dotenv.config();

export const MAX_ITERATIONS_HARD_CAP = 10;
const SANDBOX_API_URL = process.env.SANDBOX_API_URL || 'http://localhost:8080/api/v1/execute';
const DEFAULT_RETRY_DELAY_MS = 35_000;

function requireNonEmptyValue(rawValue, name) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw new Error(
      `Missing or blank ${name} environment variable. Set ${name} in your .env file before running the agent.`
    );
  }
  return rawValue.trim();
}

function parseStrictInt(rawValue, name, { min = 0 } = {}) {
  const requirement = min >= 1 ? `a positive integer (>= ${min})` : `a non-negative integer (>= ${min})`;
  if (rawValue === undefined || rawValue === null) {
    throw new Error(
      `Missing ${name} environment variable. Set ${name} in your .env file to ${requirement}.`
    );
  }
  const normalized = typeof rawValue === 'number' ? String(rawValue) : String(rawValue).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(
      `Invalid ${name} value "${normalized}". ${name} must be ${requirement}.`
    );
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new Error(
      `Invalid ${name} value "${normalized}". ${name} must be ${requirement}.`
    );
  }
  return parsed;
}

export function formatRpmEstimate(requestGapMs) {
  if (!Number.isFinite(requestGapMs) || requestGapMs <= 0) {
    return 'unlimited RPM';
  }
  const rpm = Math.floor(60000 / requestGapMs);
  return rpm >= 1 ? `~${rpm} RPM` : '<1 RPM';
}

export function shouldFallbackModel(err) {
  if (!err) return false;
  const status = Number(err.status ?? err.statusCode ?? err.response?.status);
  if (status === 404 || status === 503 || status === 429) {
    return true;
  }
  if (status === 400) {
    const detail = [
      err.message,
      err.code,
      err.type,
      err.error?.message,
      err.error?.code,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const mentionsModel = /\bmodel\b/.test(detail);
    const modelUnavailable =
      /(not found|not supported|unsupported|unavailable|does not exist|no longer available|deprecated|unknown model|invalid model)/.test(
        detail
      );
    return mentionsModel && modelUnavailable;
  }
  return false;
}

export function resolveAgentConfig(env = process.env, overrides = {}) {
  const model =
    overrides.model !== undefined
      ? requireNonEmptyValue(overrides.model, 'LLM_MODEL')
      : requireNonEmptyValue(env?.LLM_MODEL, 'LLM_MODEL');

  const fallbackModel =
    overrides.fallbackModel !== undefined
      ? overrides.fallbackModel === null
        ? null
        : requireNonEmptyValue(overrides.fallbackModel, 'LLM_FALLBACK_MODEL')
      : requireNonEmptyValue(env?.LLM_FALLBACK_MODEL, 'LLM_FALLBACK_MODEL');

  const rawMaxIterations =
    overrides.maxIterations !== undefined
      ? parseStrictInt(overrides.maxIterations, 'MAX_ITERATIONS', { min: 1 })
      : parseStrictInt(env?.MAX_ITERATIONS, 'MAX_ITERATIONS', { min: 1 });
  const maxIterations = Math.min(rawMaxIterations, MAX_ITERATIONS_HARD_CAP);

  const requestGapMs =
    overrides.requestGapMs !== undefined
      ? parseStrictInt(overrides.requestGapMs, 'LLM_REQUEST_GAP_MS', { min: 0 })
      : parseStrictInt(env?.LLM_REQUEST_GAP_MS, 'LLM_REQUEST_GAP_MS', { min: 0 });

  return { model, fallbackModel, maxIterations, requestGapMs };
}

export function isLocalOllamaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

export function resolveLlmConfig(env = process.env) {
  const baseURL = (env?.LLM_BASE_URL || 'https://api.openai.com/v1').trim();
  const apiKey = (env?.LLM_API_KEY || '').trim();
  const localOllama = isLocalOllamaUrl(baseURL);

  if (!apiKey) {
    if (localOllama) {
      const model = requireNonEmptyValue(env?.LLM_MODEL, 'LLM_MODEL');
      const fallbackModel = requireNonEmptyValue(env?.LLM_FALLBACK_MODEL, 'LLM_FALLBACK_MODEL');
      return { baseURL, apiKey: 'ollama', model, fallbackModel, isLocalOllama: true };
    }
    throw new Error(
      'Missing LLM_API_KEY environment variable. Set LLM_API_KEY in your .env file before starting the server ' +
      '(for local Ollama, set LLM_BASE_URL to http://localhost:11434/v1 or http://127.0.0.1:11434/v1 and LLM_API_KEY=ollama).'
    );
  }

  const model = requireNonEmptyValue(env?.LLM_MODEL, 'LLM_MODEL');
  const fallbackModel = requireNonEmptyValue(env?.LLM_FALLBACK_MODEL, 'LLM_FALLBACK_MODEL');
  return { baseURL, apiKey, model, fallbackModel, isLocalOllama: localOllama };
}

let cachedOpenAI = null;
let cachedOpenAIKey = '';

// 2. Lazily initialize OpenAI Client so tests using injected mocks don't require live API keys
export function getOpenAIClient(env = process.env) {
  const config = resolveLlmConfig(env);
  const cacheSignature = `${config.baseURL}::${config.apiKey}`;
  if (!cachedOpenAI || cachedOpenAIKey !== cacheSignature) {
    cachedOpenAI = new OpenAI({
      baseURL: config.baseURL,
      apiKey: config.apiKey,
      maxRetries: 0,
    });
    cachedOpenAIKey = cacheSignature;
  }
  return cachedOpenAI;
}

// Shared rate limiter file paced by LLM_REQUEST_GAP_MS across primary and fallback models
const LIMIT_FILE = path.join(os.tmpdir(), 'autoswe_ratelimit.txt');

const MAX_LOG_LEN = 4000;
const MAX_HIDDEN_STDERR_LEN = 500;

function createAbortError(message = 'Agent execution aborted.') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(createAbortError());
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

let requestQueue = Promise.resolve();

function createRunWorkspace() {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoswe-repo-'));
  if (fs.existsSync(TEMPLATE_REPO_DIR)) {
    fs.cpSync(TEMPLATE_REPO_DIR, workspaceDir, { recursive: true });
  }
  return workspaceDir;
}

function resolveWorkspacePath(workspaceDir, userPath) {
  if (typeof userPath !== 'string' || !userPath.trim() || userPath.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  if (path.isAbsolute(userPath)) {
    throw new Error('Absolute paths are not allowed.');
  }
  const resolvedBase = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedBase, userPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Path traversal outside the run workspace is not allowed.');
  }
  if (fs.existsSync(resolvedTarget) && fs.lstatSync(resolvedTarget).isSymbolicLink()) {
    throw new Error('Symlinks are not allowed inside the run workspace.');
  }
  return {
    resolvedTarget,
    relPath: path.relative(resolvedBase, resolvedTarget).replace(/\\/g, '/'),
  };
}

function summarizeReasoning(rawText = '') {
  const cleaned = String(rawText)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```[\s\S]*?```/g, '[code block]')
    .trim();
  if (!cleaned) return '';
  const firstLines = cleaned.split('\n').filter(Boolean).slice(0, 2).join(' ');
  return firstLines.length > 260 ? `${firstLines.slice(0, 257)}...` : firstLines;
}

export function normalizeTestSuite({
  testSuite,
  test_cases,
  stdin,
  expectedOutput,
  expected_output,
} = {}) {
  const rawSuite = Array.isArray(testSuite)
    ? testSuite
    : Array.isArray(test_cases)
      ? test_cases
      : null;

  if (rawSuite && rawSuite.length > 0) {
    return rawSuite.map((tc, index) => {
      const hidden = Boolean(tc?.hidden);
      const id =
        typeof tc?.id === 'string' && tc.id.trim()
          ? tc.id.trim()
          : `case-${index + 1}`;
      const name =
        typeof tc?.name === 'string' && tc.name.trim()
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

  const singleExpected = expectedOutput ?? expected_output;
  if (singleExpected !== undefined && singleExpected !== null && String(singleExpected).trim() !== '') {
    return [
      {
        id: 'case-1',
        name: 'Provided Test',
        hidden: false,
        stdin: String(stdin ?? ''),
        expected_output: String(singleExpected),
      },
    ];
  }

  return null;
}

function sanitizeHiddenStderr(rawStderr, testCase) {
  let cleaned = String(rawStderr || '');
  if (!cleaned) return '';

  // Strip any accidental occurrence of hidden input or expected output tokens
  const secrets = [testCase?.stdin, testCase?.expected_output]
    .map((val) => String(val ?? '').trim())
    .filter((val) => val.length >= 2);

  for (const secret of secrets) {
    if (cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join('[redacted]');
    }
    for (const line of secret.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (trimmedLine.length >= 3 && cleaned.includes(trimmedLine)) {
        cleaned = cleaned.split(trimmedLine).join('[redacted]');
      }
    }
  }

  return cleaned.slice(0, MAX_HIDDEN_STDERR_LEN);
}

/**
 * Redacts hidden test inputs, expected outputs, and captured stdout so neither
 * the LLM feedback loop nor SSE clients can ever read hidden test data.
 */
export function redactSandboxResult(rawResult, suite = []) {
  const suiteById = new Map();
  for (const tc of suite || []) {
    suiteById.set(tc.id, tc);
  }

  const rawResults = Array.isArray(rawResult?.results) ? rawResult.results : [];
  const hasSuiteResults = rawResults.length > 0;

  let publicTotal = 0;
  let publicPassed = 0;
  let hiddenTotal = 0;
  let hiddenPassed = 0;

  if (!hasSuiteResults && Array.isArray(suite) && suite.length > 0) {
    for (const tc of suite) {
      if (tc.hidden) hiddenTotal += 1;
      else publicTotal += 1;
    }
  }

  const redactedResults = rawResults.map((entry, idx) => {
    const tc = suiteById.get(entry.id) || suite?.[idx] || null;
    const isHidden = Boolean(entry.hidden ?? tc?.hidden);
    const passed = Boolean(entry.passed);

    if (isHidden) {
      hiddenTotal += 1;
      if (passed) hiddenPassed += 1;
      return {
        id: entry.id || tc?.id || `case-${idx + 1}`,
        hidden: true,
        passed,
        status: entry.status || (passed ? 'ACCEPTED' : 'FAILED'),
        exit_code: entry.exit_code ?? -1,
        execution_time_ms: entry.execution_time_ms ?? 0,
        stderr: sanitizeHiddenStderr(entry.stderr, tc),
      };
    }

    publicTotal += 1;
    if (passed) publicPassed += 1;
    return {
      id: entry.id || tc?.id || `case-${idx + 1}`,
      name: entry.name || tc?.name || `Test ${idx + 1}`,
      hidden: false,
      passed,
      status: entry.status || (passed ? 'ACCEPTED' : 'FAILED'),
      exit_code: entry.exit_code ?? -1,
      execution_time_ms: entry.execution_time_ms ?? 0,
      stdin: String(tc?.stdin ?? ''),
      expected_output: String(tc?.expected_output ?? ''),
      stdout: String(entry.stdout || '').slice(0, MAX_LOG_LEN),
      stderr: String(entry.stderr || '').slice(0, MAX_LOG_LEN),
    };
  });

  const totalCount =
    rawResult?.total_count ?? (hasSuiteResults ? redactedResults.length : suite?.length || 1);
  const passedCount =
    rawResult?.passed_count ??
    (hasSuiteResults
      ? redactedResults.filter((r) => r.passed).length
      : rawResult?.passed
        ? totalCount
        : 0);

  const suiteSummary = {
    passedCount,
    totalCount,
    publicPassed,
    publicTotal,
    hiddenPassed,
    hiddenTotal,
  };

  // Pick representative case (first failing, else last passing)
  const representative = hasSuiteResults
    ? redactedResults.find((r) => !r.passed) || redactedResults[redactedResults.length - 1]
    : null;
  const representativeIsHidden = Boolean(representative?.hidden);

  const sanitizedTopStderr = representative
    ? representative.stderr
    : rawResult?.status === 'COMPILATION_ERROR' || rawResult?.status === 'SANDBOX_INFRASTRUCTURE_ERROR'
      ? String(rawResult?.stderr || '').slice(0, MAX_LOG_LEN)
      : String(rawResult?.stderr || '').slice(0, MAX_LOG_LEN);

  const sanitizedTopStdout = representative
    ? representativeIsHidden
      ? ''
      : representative.stdout
    : String(rawResult?.stdout || '').slice(0, MAX_LOG_LEN);

  const topLevelResult = {
    passed: Boolean(rawResult?.passed),
    status: rawResult?.status || (rawResult?.exit_code === 0 ? 'ACCEPTED' : 'RUNTIME_ERROR'),
    exit_code: representative?.exit_code ?? rawResult?.exit_code ?? -1,
    stdout: sanitizedTopStdout,
    stderr: sanitizedTopStderr,
    execution_time_ms: representative?.execution_time_ms ?? rawResult?.execution_time_ms ?? 0,
    compile_time_ms: rawResult?.compile_time_ms ?? 0,
    passed_count: passedCount,
    total_count: totalCount,
    results: redactedResults,
  };

  const io = representativeIsHidden
    ? {
        stdin: '',
        expectedOutput: '',
        actualOutput: '',
        stderr: sanitizedTopStderr,
        hiddenFailure: !representative.passed,
      }
    : {
        stdin: representative?.stdin ?? (!hasSuiteResults && suite?.[0] && !suite[0].hidden ? suite[0].stdin : ''),
        expectedOutput:
          representative?.expected_output ??
          (!hasSuiteResults && suite?.[0] && !suite[0].hidden ? suite[0].expected_output : ''),
        actualOutput: sanitizedTopStdout,
        stderr: sanitizedTopStderr,
        hiddenFailure: false,
      };

  return {
    result: topLevelResult,
    suiteSummary,
    testResults: redactedResults,
    io,
  };
}

async function chatCompletionWithRateLimit(params, onEvent, iteration = 0, options = {}) {
  const {
    signal,
    llmClient,
    requestGapMs,
    fallbackModel = null,
    disableRateLimit = false,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    env = process.env,
  } = options;

  const validatedGapMs = parseStrictInt(requestGapMs, 'LLM_REQUEST_GAP_MS', { min: 0 });
  const rpmLabel = formatRpmEstimate(validatedGapMs);

  const sendQueuedAttempt = (targetModel) => {
    const task = requestQueue.then(async () => {
      throwIfAborted(signal);
      if (!disableRateLimit && validatedGapMs > 0) {
        const lastTime = fs.existsSync(LIMIT_FILE)
          ? Number(fs.readFileSync(LIMIT_FILE, 'utf8'))
          : 0;
        const safeLastTime = Number.isFinite(lastTime) ? lastTime : 0;
        const waitMs = Math.max(0, validatedGapMs - (Date.now() - safeLastTime));

        if (waitMs > 0) {
          const waitSec = (waitMs / 1000).toFixed(1);
          console.log(`[Rate limiter] Waiting ${waitSec}s (gap ${validatedGapMs}ms, ${rpmLabel})`);
          onEvent?.({
            schemaVersion: 2,
            type: 'THOUGHT',
            category: 'rate_limit',
            iteration,
            model: targetModel,
            waitMs,
            requestGapMs: validatedGapMs,
            summary: `Rate limiter cooldown: waiting ${waitSec}s (${rpmLabel})`,
            content: `⏳ Rate limiter: cooling down ${waitSec}s (${validatedGapMs}ms gap, ${rpmLabel})...`,
          });
          await sleep(waitMs, signal);
        }
      }

      const client = llmClient || getOpenAIClient(env);
      let attemptedRequest = false;
      try {
        console.log(`[Rate limiter] Sending LLM request (${targetModel}, ${rpmLabel})`);
        attemptedRequest = true;
        return await client.chat.completions.create(
          { ...params, model: targetModel },
          signal ? { signal } : undefined
        );
      } finally {
        if (attemptedRequest && !disableRateLimit && validatedGapMs > 0) {
          fs.writeFileSync(LIMIT_FILE, String(Date.now()));
        }
      }
    });
    requestQueue = task.catch(() => {});
    return task;
  };

  const primaryModel = params.model;
  const modelsToTry =
    fallbackModel && fallbackModel !== primaryModel
      ? [primaryModel, fallbackModel]
      : [primaryModel];

  for (let modelIdx = 0; modelIdx < modelsToTry.length; modelIdx += 1) {
    const candidateModel = modelsToTry[modelIdx];
    const canFallbackAfterThis = modelIdx < modelsToTry.length - 1;

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      throwIfAborted(signal);
      try {
        const response = await sendQueuedAttempt(candidateModel);
        return { response, modelUsed: candidateModel };
      } catch (err) {
        if (signal?.aborted || err.name === 'AbortError') {
          throw createAbortError();
        }
        const status = Number(err.status ?? err.statusCode ?? err.response?.status);
        if (status === 429 && attempt < 3) {
          const waitSec = (retryDelayMs / 1000).toFixed(1);
          console.log(
            `[Rate limiter] 429 hit on ${candidateModel}! Cooling down ${waitSec}s (attempt ${attempt}/3, ${rpmLabel})...`
          );
          onEvent?.({
            schemaVersion: 2,
            type: 'THOUGHT',
            category: 'rate_limit',
            iteration,
            model: candidateModel,
            waitMs: retryDelayMs,
            requestGapMs: validatedGapMs,
            summary: `HTTP 429 rate limit hit on ${candidateModel} (Attempt ${attempt}/3, ${rpmLabel}). Cooling down ${waitSec}s...`,
            content: `⏳ Rate limiter: HTTP 429 hit on ${candidateModel}, cooling down ${waitSec}s before retry #${attempt + 1} (${rpmLabel})...`,
          });
          if (retryDelayMs > 0) {
            await sleep(retryDelayMs, signal);
          }
          continue;
        }

        if (canFallbackAfterThis && shouldFallbackModel(err)) {
          const nextModel = modelsToTry[modelIdx + 1];
          const statusLabel =
            Number.isFinite(status) && status > 0 ? `HTTP ${status}` : 'model error';
          console.warn(
            `[Model fallback] ${candidateModel} failed (${statusLabel}: ${err.message}). Switching to ${nextModel}.`
          );
          onEvent?.({
            schemaVersion: 2,
            type: 'THOUGHT',
            category: 'model_fallback',
            iteration,
            fromModel: candidateModel,
            toModel: nextModel,
            statusCode: Number.isFinite(status) && status > 0 ? status : undefined,
            summary: `Primary model ${candidateModel} unavailable (${statusLabel}); switching to fallback ${nextModel}.`,
            content: `↪ Model fallback: ${candidateModel} failed (${statusLabel}: ${err.message}). Switching to ${nextModel} for the rest of this run.`,
          });
          break;
        }

        throw err;
      }
    }
  }
}

// 3. Define the System Prompt for the Autonomous C++ SWE Agent
const SYSTEM_PROMPT = `You are an autonomous Principal C++ Software Engineering Agent.
Your objective is to solve algorithmic and systems programming problems by writing clean, optimal C++20 code, testing it in an isolated execution sandbox, and iteratively fixing any bugs until all public and hidden tests pass.

OPERATIONAL PROTOCOL (ReAct Pattern):
1. REASON: Before invoking any tool, analyze the problem constraints (time/space complexity, edge cases, 64-bit integer overflow, memory bounds).
2. ACT: Call the \`execute_cpp_code\` tool with a complete, self-contained C++20 source file (including all required headers and \`int main()\`). When the orchestrator supplies an authoritative test suite (including hidden cases), your code is evaluated automatically against all cases.
3. OBSERVE & SELF-CORRECT:
   - If compilation fails (status: "COMPILATION_ERROR"), read the exact line numbers and compiler diagnostics in \`stderr\`. Fix syntax or type errors immediately.
   - If a runtime crash occurs (e.g., SIGSEGV / Exit Code 139, SIGABRT, or Time Limit Exceeded), inspect pointer arithmetic, vector out-of-bounds accesses, or infinite loops/recursion.
   - If public or hidden test cases fail (status: "WRONG_ANSWER"), analyze edge cases (overflow, negatives, n=0/n=1, duplicates, boundary indices) and fix your algorithmic logic.
4. TERMINATE: Once the sandbox returns \`passed: true\` (all tests passing), stop calling tools and provide a concise final summary of your solution and its complexity.
You can also inspect and patch ./repo files using list_files, read_file, and write_file.`;

// 4. Define the JSON Schema for Tools
const tools = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in ./repo',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read file in ./repo',
      parameters: {
        type: 'object',
        properties: { filepath: { type: 'string' } },
        required: ['filepath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Write file in ./repo',
      parameters: {
        type: 'object',
        properties: {
          filepath: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['filepath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'execute_cpp_code',
      description:
        'Compiles and executes C++20 source code inside the isolated Node.js C++20 sandbox against authoritative test cases (or optional custom_tests when no authoritative suite was supplied). Returns compile/run diagnostics and pass/fail status.',
      parameters: {
        type: 'object',
        properties: {
          reasoning: {
            type: 'string',
            description:
              'Brief explanation of the approach being tested or the specific bug being fixed in this iteration.',
          },
          cpp_source_code: {
            type: 'string',
            description:
              'Complete, compilable C++20 source code including #include directives and main() function.',
          },
          custom_tests: {
            type: 'array',
            description:
              'Optional self-check test cases used ONLY when no authoritative test suite was provided by the orchestrator/preset.',
            items: {
              type: 'object',
              properties: {
                stdin: { type: 'string' },
                expected_output: { type: 'string' },
              },
              required: ['stdin', 'expected_output'],
              additionalProperties: false,
            },
          },
        },
        required: ['reasoning', 'cpp_source_code'],
        additionalProperties: false,
      },
    },
  },
];

/**
 * Dispatches C++ source code and normalized test cases to the consolidated Node.js C++20 Sandbox.
 */
async function callSandbox({ source_code, test_cases, time_limit_ms = 2000 }, signal, sandboxUrl = SANDBOX_API_URL) {
  throwIfAborted(signal);
  const timeoutBudgetMs = Math.min(
    60000,
    Math.max(15000, test_cases.length * (time_limit_ms + 1000) + 7000)
  );
  try {
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutBudgetMs)])
      : AbortSignal.timeout(timeoutBudgetMs);

    const response = await fetch(sandboxUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        language: 'cpp',
        source_code,
        test_cases,
        time_limit_ms,
        memory_limit_kb: 262144, // 256 MB
      }),
      signal: combinedSignal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Sandbox HTTP ${response.status}: ${errorText}`);
    }

    return await response.json();
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    console.error(`[Sandbox Network Error]: ${error.message}`);
    return {
      passed: false,
      status: 'SANDBOX_INFRASTRUCTURE_ERROR',
      exit_code: -1,
      stdout: '',
      stderr: `Failed to reach C++20 Execution Sandbox at ${sandboxUrl}. Error: ${error.message}`,
      execution_time_ms: 0,
      compile_time_ms: 0,
      passed_count: 0,
      total_count: test_cases.length,
      results: [],
    };
  }
}

/**
 * Formats the redacted sandbox response into structured diagnostic JSON for the LLM context window.
 * Hidden test inputs, expected outputs, and stdout are strictly omitted.
 */
export function formatSandboxFeedback(redactedInput) {
  const { result, suiteSummary, testResults } = redactedInput?.suiteSummary
    ? redactedInput
    : redactSandboxResult(redactedInput, []);

  const diagnostic = {
    passed: Boolean(result.passed),
    status: result.status || (result.exit_code === 0 ? 'FINISHED' : 'RUNTIME_ERROR'),
    exit_code: result.exit_code,
    compile_time_ms: result.compile_time_ms || 0,
    execution_time_ms: result.execution_time_ms || 0,
    suite_summary: {
      passed_count: suiteSummary.passedCount,
      total_count: suiteSummary.totalCount,
      public_passed: suiteSummary.publicPassed,
      public_total: suiteSummary.publicTotal,
      hidden_passed: suiteSummary.hiddenPassed,
      hidden_total: suiteSummary.hiddenTotal,
    },
    results: testResults.map((entry) =>
      entry.hidden
        ? {
            id: entry.id,
            hidden: true,
            passed: entry.passed,
            status: entry.status,
            exit_code: entry.exit_code,
            execution_time_ms: entry.execution_time_ms,
            stderr: entry.stderr,
          }
        : {
            id: entry.id,
            name: entry.name,
            hidden: false,
            passed: entry.passed,
            status: entry.status,
            exit_code: entry.exit_code,
            execution_time_ms: entry.execution_time_ms,
            stdout: entry.stdout,
            stderr: entry.stderr,
          }
    ),
    self_correction_directive: result.passed
      ? 'ALL TESTS PASSED. Do not call execute_cpp_code again. Present the final verified solution to the user.'
      : 'EXECUTION FAILED. Analyze the failing public/hidden test statuses, stderr, and exit codes above (hidden test inputs and expected outputs are intentionally withheld). Identify edge cases or bugs and invoke execute_cpp_code with the corrected C++20 code.',
  };

  if (result.status === 'COMPILATION_ERROR' && result.stderr) {
    diagnostic.compiler_stderr = result.stderr.slice(0, MAX_LOG_LEN);
  }

  return JSON.stringify(diagnostic, null, 2);
}

/**
 * Core Asynchronous ReAct Loop
 */
export async function runAgentLoop(problemPrompt, onEvent = () => {}, options = {}) {
  const {
    signal,
    testSuite,
    test_cases,
    stdin,
    expectedOutput,
    expected_output,
    timeLimitMs = 2000,
    llmClient,
    sandboxUrl = SANDBOX_API_URL,
    model: requestedModel,
    fallbackModel: requestedFallbackModel,
    maxIterations: requestedMaxIterations,
    requestGapMs: requestedGapMs,
    disableRateLimit = false,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    env = process.env,
  } = options;

  const agentConfig = resolveAgentConfig(env, {
    model: requestedModel,
    fallbackModel: requestedFallbackModel,
    maxIterations: requestedMaxIterations,
    requestGapMs: requestedGapMs,
  });
  const effectiveMaxIterations = agentConfig.maxIterations;
  let activeModel = agentConfig.model;
  const fallbackModel = agentConfig.fallbackModel;
  const rpmLabel = formatRpmEstimate(agentConfig.requestGapMs);

  const authoritativeSuite = normalizeTestSuite({
    testSuite,
    test_cases,
    stdin,
    expectedOutput,
    expected_output,
  });

  const workspaceDir = createRunWorkspace();
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: problemPrompt },
  ];

  let iteration = 0;
  let isSolved = false;
  let lastSuiteSummary = null;

  console.log(`\n=============================================================`);
  console.log(
    `🚀 Starting Autonomous SWE Agent | Model: ${activeModel} | Fallback: ${fallbackModel || 'none'} | Gap: ${agentConfig.requestGapMs}ms (${rpmLabel}) | Max Iterations: ${effectiveMaxIterations}`
  );
  console.log(`=============================================================\n`);

  try {
    while (iteration < effectiveMaxIterations) {
      throwIfAborted(signal);
      iteration++;
      console.log(`\n--- [Iteration ${iteration}/${effectiveMaxIterations}] Requesting LLM Reasoning (${activeModel}) ---`);
      onEvent({
        schemaVersion: 2,
        type: 'ITERATION_START',
        iteration,
        maxIterations: effectiveMaxIterations,
        model: activeModel,
        message: `Starting Iteration ${iteration} of ${effectiveMaxIterations} (${activeModel})`,
      });

      let response;
      try {
        const completionResult = await chatCompletionWithRateLimit(
          {
            model: activeModel,
            messages,
            tools,
            tool_choice: 'auto',
            temperature: 0.1,
          },
          onEvent,
          iteration,
          {
            signal,
            llmClient,
            requestGapMs: agentConfig.requestGapMs,
            fallbackModel,
            disableRateLimit,
            retryDelayMs,
            env,
          }
        );
        response = completionResult.response;
        activeModel = completionResult.modelUsed;
      } catch (llmError) {
        if (llmError.name === 'AbortError' || signal?.aborted) {
          throw createAbortError();
        }
        console.error(`❌ [LLM API Error]:`, llmError.message);
        throw llmError;
      }

      throwIfAborted(signal);
      const assistantMessage = response.choices[0].message;
      messages.push(assistantMessage);

      if (assistantMessage.content) {
        console.log(`🧠 [Agent Thought]:\n${assistantMessage.content}\n`);
        onEvent({
          schemaVersion: 2,
          type: 'THOUGHT',
          category: 'reasoning',
          iteration,
          summary: summarizeReasoning(assistantMessage.content),
          content: assistantMessage.content,
        });
      }

      if (!assistantMessage.tool_calls || assistantMessage.tool_calls.length === 0) {
        console.log(`✅ [Agent Terminated Loop]: Final answer produced on iteration ${iteration}.`);
        onEvent({
          schemaVersion: 2,
          type: 'FINAL_ANSWER',
          iteration,
          solved: isSolved,
          summary: summarizeReasoning(assistantMessage.content) || 'Agent completed reasoning loop.',
          content: assistantMessage.content,
        });
        return {
          success: isSolved,
          iterationsUsed: iteration,
          finalAnswer: assistantMessage.content,
          suiteSummary: lastSuiteSummary,
          history: messages,
        };
      }

      for (const toolCall of assistantMessage.tool_calls) {
        throwIfAborted(signal);
        const { id: toolCallId, function: fn } = toolCall;

        let parsedArgs;
        try {
          parsedArgs = JSON.parse(fn.arguments);
        } catch (parseError) {
          console.warn(`⚠️ [Malformed Tool JSON]: Asking LLM to regenerate valid JSON.`);
          onEvent({
            schemaVersion: 2,
            type: 'TOOL_CALL',
            iteration,
            tool: fn.name || 'unknown_tool',
            toolCallId,
            status: 'MALFORMED_TOOL_ARGUMENTS',
            reasoning: `Malformed tool JSON arguments (${parseError.message}). Requesting self-correction.`,
            error: parseError.message,
          });
          messages.push({
            role: 'tool',
            tool_call_id: toolCallId,
            content: JSON.stringify({
              passed: false,
              status: 'MALFORMED_TOOL_ARGUMENTS',
              stderr: `Failed to parse tool JSON arguments: ${parseError.message}. Ensure strings and newlines in cpp_source_code are properly escaped.`,
            }),
          });
          continue;
        }

        if (fn.name !== 'execute_cpp_code') {
          let out = '';
          if (fn.name === 'list_files') {
            const files = fs.readdirSync(workspaceDir);
            out = JSON.stringify({ files });
            onEvent({
              schemaVersion: 2,
              type: 'TOOL_CALL',
              iteration,
              tool: 'list_files',
              toolCallId,
              args: { directory: './repo' },
              reasoning: `Listed ${files.length} file(s) in ./repo: ${files.join(', ')}`,
              resultSummary: out,
            });
          } else if (fn.name === 'read_file') {
            try {
              const { resolvedTarget, relPath } = resolveWorkspacePath(workspaceDir, parsedArgs.filepath);
              out =
                fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile()
                  ? fs.readFileSync(resolvedTarget, 'utf8')
                  : `ERROR: File "${relPath}" not found in ./repo`;
              onEvent({
                schemaVersion: 2,
                type: 'TOOL_CALL',
                iteration,
                tool: 'read_file',
                toolCallId,
                args: { filepath: relPath, bytes: out.length },
                reasoning: `Read ./repo/${relPath} (${out.length} bytes)`,
                code: out,
              });
            } catch (pathError) {
              out = `ERROR: ${pathError.message}`;
              onEvent({
                schemaVersion: 2,
                type: 'TOOL_CALL',
                iteration,
                tool: 'read_file',
                toolCallId,
                status: 'INVALID_PATH',
                reasoning: out,
                error: pathError.message,
              });
            }
          } else if (fn.name === 'write_file') {
            try {
              const { resolvedTarget, relPath } = resolveWorkspacePath(workspaceDir, parsedArgs.filepath);
              const content = parsedArgs.content || '';
              fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
              fs.writeFileSync(resolvedTarget, content, 'utf8');
              out = JSON.stringify({ patched: relPath });
              onEvent({
                schemaVersion: 2,
                type: 'TOOL_CALL',
                iteration,
                tool: 'write_file',
                toolCallId,
                args: { filepath: relPath, bytes: content.length },
                reasoning: `Patched ./repo/${relPath} (${content.length} bytes)`,
                code: content,
              });
            } catch (pathError) {
              out = `ERROR: ${pathError.message}`;
              onEvent({
                schemaVersion: 2,
                type: 'TOOL_CALL',
                iteration,
                tool: 'write_file',
                toolCallId,
                status: 'INVALID_PATH',
                reasoning: out,
                error: pathError.message,
              });
            }
          }
          messages.push({ role: 'tool', tool_call_id: toolCallId, content: out });
          continue;
        }

        const sourceCode = parsedArgs.cpp_source_code || '';
        const codeLines = sourceCode ? sourceCode.split('\n').length : 0;

        // Authoritative suite always takes precedence over LLM-supplied custom_tests
        let effectiveSuite = authoritativeSuite;
        let usingAuthoritativeSuite = Boolean(authoritativeSuite);
        if (!effectiveSuite) {
          const customTests = Array.isArray(parsedArgs.custom_tests)
            ? parsedArgs.custom_tests.filter(
                (tc) => tc && typeof tc.expected_output === 'string'
              )
            : [];
          if (customTests.length > 0) {
            effectiveSuite = customTests.map((tc, idx) => ({
              id: `custom-${idx + 1}`,
              name: `Self-Check ${idx + 1}`,
              hidden: false,
              stdin: String(tc.stdin ?? ''),
              expected_output: tc.expected_output,
            }));
          }
        }

        if (!effectiveSuite || effectiveSuite.length === 0) {
          onEvent({
            schemaVersion: 2,
            type: 'TOOL_CALL',
            iteration,
            tool: 'execute_cpp_code',
            toolCallId,
            status: 'NO_TEST_CASES',
            reasoning: parsedArgs.reasoning || 'No test cases supplied for verification.',
            code: sourceCode,
          });
          messages.push({
            role: 'tool',
            tool_call_id: toolCallId,
            content: JSON.stringify({
              passed: false,
              status: 'NO_TEST_CASES',
              stderr:
                'No test suite was provided by the orchestrator and no custom_tests were included. Supply at least one { stdin, expected_output } entry in custom_tests.',
            }),
          });
          continue;
        }

        const firstPublicCase = effectiveSuite.find((tc) => !tc.hidden) || null;

        console.log(`🛠  [Tool Call: execute_cpp_code]`);
        console.log(`   ├─ Reasoning: ${parsedArgs.reasoning}`);
        console.log(
          `   └─ Dispatching C++ payload (${sourceCode.length} bytes, ${effectiveSuite.length} test case(s), authoritative=${usingAuthoritativeSuite}) to C++20 Sandbox...`
        );

        onEvent({
          schemaVersion: 2,
          type: 'TOOL_CALL',
          iteration,
          tool: 'execute_cpp_code',
          toolCallId,
          reasoning: parsedArgs.reasoning,
          args: {
            code_bytes: sourceCode.length,
            code_lines: codeLines,
            test_count: effectiveSuite.length,
            authoritative: usingAuthoritativeSuite,
          },
          code: sourceCode,
          stdin: firstPublicCase?.stdin ?? '',
          expectedOutput: firstPublicCase?.expected_output ?? '',
        });

        const rawSandboxResult = await callSandbox(
          {
            source_code: sourceCode,
            test_cases: effectiveSuite,
            time_limit_ms: timeLimitMs,
          },
          signal,
          sandboxUrl
        );

        const redacted = redactSandboxResult(rawSandboxResult, effectiveSuite);
        const { result: sandboxResult, suiteSummary, testResults, io } = redacted;
        lastSuiteSummary = suiteSummary;

        if (sandboxResult.passed) {
          isSolved = true;
          console.log(
            `🟢 [Sandbox Result]: PASSED ${suiteSummary.passedCount}/${suiteSummary.totalCount} (${sandboxResult.execution_time_ms}ms)`
          );
        } else {
          console.log(
            `🔴 [Sandbox Result]: FAILED ${suiteSummary.passedCount}/${suiteSummary.totalCount} | Status: ${sandboxResult.status} | Exit Code: ${sandboxResult.exit_code}`
          );
          if (sandboxResult.stderr) {
            console.log(`   └─ Stderr Trace: ${sandboxResult.stderr.trim().slice(0, 300)}`);
          }
        }

        onEvent({
          schemaVersion: 2,
          type: 'SANDBOX_RESULT',
          iteration,
          result: sandboxResult,
          suiteSummary,
          testResults,
          sandboxMeta: {
            language: 'C++20',
            compiler: 'g++ -std=c++20 -O2',
            timeLimitMs,
            memoryLimitKb: 262144,
            compileTimeMs: sandboxResult.compile_time_ms || 0,
            authoritative: usingAuthoritativeSuite,
          },
          io,
        });

        if (sandboxResult.status === 'SANDBOX_INFRASTRUCTURE_ERROR') {
          const infraError = new Error(
            sandboxResult.stderr || `Execution sandbox is unavailable at ${sandboxUrl}.`
          );
          infraError.code = 'SANDBOX_INFRASTRUCTURE_ERROR';
          throw infraError;
        }

        const toolFeedbackPayload = formatSandboxFeedback(redacted);
        messages.push({
          role: 'tool',
          tool_call_id: toolCallId,
          content: toolFeedbackPayload,
        });

        if (sandboxResult.passed) {
          console.log('[Agent] Verified solution found. Stopping further API calls.');
          const finalAnswer =
            parsedArgs.cpp_source_code ||
            assistantMessage.content ||
            'The C++20 solution passed sandbox verification.';

          onEvent({
            schemaVersion: 2,
            type: 'FINAL_ANSWER',
            iteration,
            solved: true,
            summary: `Verified C++20 solution passed ${suiteSummary.passedCount}/${suiteSummary.totalCount} sandbox tests in ${sandboxResult.execution_time_ms || 0}ms on Iteration ${iteration}.`,
            content: finalAnswer,
          });

          return {
            success: true,
            iterationsUsed: iteration,
            finalAnswer,
            suiteSummary,
            history: messages,
          };
        }
      }
    }

    console.warn(`\n⛔️ [Guardrail Triggered]: Reached MAX_ITERATIONS (${effectiveMaxIterations}) without final termination.`);

    onEvent({
      schemaVersion: 2,
      type: 'MAX_ITERATIONS_REACHED',
      iteration: effectiveMaxIterations,
      maxIterations: effectiveMaxIterations,
      solved: isSolved,
      message: `Reached maximum limit of ${effectiveMaxIterations} iterations without passing verification.`,
    });

    return {
      success: isSolved,
      iterationsUsed: effectiveMaxIterations,
      finalAnswer: 'Max iterations reached before the agent could converge on a verified solution.',
      suiteSummary: lastSuiteSummary,
      history: messages,
    };
  } finally {
    try {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      console.warn('[Workspace Cleanup Warning]:', cleanupErr.message);
    }
  }
}

// --- CLI Smoke Test Entrypoint ---
const isAgentMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isAgentMainModule) {
  try {
    resolveLlmConfig();
    resolveAgentConfig();
  } catch (err) {
    console.error(`❌ [Startup Error]: ${err.message}`);
    process.exit(1);
  }
  const sampleProblem = `
Problem: Find the Maximum Subarray Sum (Kadane's Algorithm) with 64-bit integers.
Write a C++20 program that reads an integer N from stdin, followed by N space-separated integers (which can be negative and up to 10^9 in magnitude).
Print the maximum contiguous subarray sum.
Test Input (stdin):
5
-2 1000000000 -3 1000000000 -1
Expected Output:
1999999997
`;

  runAgentLoop(sampleProblem, undefined, {
    testSuite: [
      {
        id: 'pub-1',
        name: 'Large positive sum',
        stdin: '5\n-2 1000000000 -3 1000000000 -1\n',
        expected_output: '1999999997',
        hidden: false,
      },
      {
        id: 'hid-1',
        name: 'All negative',
        stdin: '4\n-5 -2 -9 -3\n',
        expected_output: '-2',
        hidden: true,
      },
    ],
  })
    .then((res) => {
      console.log('\n=== Final Execution Summary ===');
      console.log(`Solved: ${res.success} | Iterations: ${res.iterationsUsed}`);
      console.log(`Output:\n${res.finalAnswer}`);
    })
    .catch((err) => console.error('Fatal Agent Crash:', err));
}
