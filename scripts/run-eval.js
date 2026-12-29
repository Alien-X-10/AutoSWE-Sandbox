import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { runAgentLoop, resolveLlmConfig, resolveAgentConfig } from '../agent.js';
import { createSandboxApp, startSandboxServer } from '../sandbox/sandbox-server.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_PROBLEMS_PATH = path.join(ROOT_DIR, 'benchmarks', 'problems.json');
const DEFAULT_OUTPUT_PATH = path.join(ROOT_DIR, 'benchmarks', 'latest-results.json');

function parseArgs(argv) {
  const args = {
    mock: false,
    limit: null,
    model: null,
    sandboxUrl: process.env.SANDBOX_API_URL || 'http://localhost:8080/api/v1/execute',
    out: DEFAULT_OUTPUT_PATH,
    problems: DEFAULT_PROBLEMS_PATH,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--mock') {
      args.mock = true;
    } else if (token === '--limit' && argv[i + 1]) {
      args.limit = Number.parseInt(argv[++i], 10);
    } else if (token === '--model' && argv[i + 1]) {
      args.model = argv[++i];
    } else if (token === '--sandbox-url' && argv[i + 1]) {
      args.sandboxUrl = argv[++i];
    } else if (token === '--out' && argv[i + 1]) {
      args.out = path.resolve(argv[++i]);
    } else if (token === '--problems' && argv[i + 1]) {
      args.problems = path.resolve(argv[++i]);
    }
  }
  return args;
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sortedValues.length) - 1;
  const idx = Math.min(Math.max(rank, 0), sortedValues.length - 1);
  return sortedValues[idx];
}

function round(num, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}

function hasGpp() {
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function startMockSandboxForEval() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const payload = raw ? JSON.parse(raw) : {};
      const code = String(payload.source_code || '');
      const testCases = Array.isArray(payload.test_cases) ? payload.test_cases : [];
      const isValid = code.includes('// MOCK_PASS_SOLUTION');

      const results = testCases.map((tc, idx) => {
        const shouldPass = isValid || (!tc.hidden && code.includes('// MOCK_PUBLIC_ONLY'));
        return {
          id: tc.id || `case-${idx + 1}`,
          name: tc.name || `Test ${idx + 1}`,
          hidden: Boolean(tc.hidden),
          passed: shouldPass,
          status: shouldPass ? 'ACCEPTED' : 'WRONG_ANSWER',
          exit_code: 0,
          execution_time_ms: shouldPass ? 8 : 11,
          stdout: shouldPass ? `${tc.expected_output}\n` : 'WRONG\n',
          stderr: '',
        };
      });

      const passedCount = results.filter((r) => r.passed).length;
      const passed = results.length > 0 && passedCount === results.length;
      const rep = passed ? results[results.length - 1] : results.find((r) => !r.passed) || results[0];

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          passed,
          status: passed ? 'ACCEPTED' : rep?.status || 'WRONG_ANSWER',
          exit_code: rep?.exit_code ?? 0,
          stdout: rep?.stdout ?? '',
          stderr: rep?.stderr ?? '',
          execution_time_ms: rep?.execution_time_ms ?? 0,
          compile_time_ms: 42,
          passed_count: passedCount,
          total_count: results.length,
          results,
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}/api/v1/execute` };
}

function createMockLlmForProblem(problemIndex) {
  let attempt = 0;
  // Deterministic mix:
  //   index % 3 === 0 -> passes on Iter 1 (pass@1)
  //   index % 3 === 1 -> fails hidden test on Iter 1, self-heals on Iter 2 (pass@k)
  //   index % 3 === 2 -> fails on Iter 1..2, self-heals on Iter 3 (or passes when maxIter >= 3)
  const targetPassAttempt = (problemIndex % 3) + 1;

  return {
    chat: {
      completions: {
        async create() {
          attempt += 1;
          const marker =
            attempt >= targetPassAttempt ? '// MOCK_PASS_SOLUTION' : '// MOCK_PUBLIC_ONLY';
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: `Mock attempt ${attempt} for benchmark problem #${problemIndex + 1}.`,
                  tool_calls: [
                    {
                      id: `mock-call-${problemIndex + 1}-${attempt}`,
                      type: 'function',
                      function: {
                        name: 'execute_cpp_code',
                        arguments: JSON.stringify({
                          reasoning:
                            attempt >= targetPassAttempt
                              ? 'Patched edge case handling for hidden tests'
                              : 'Initial draft solution',
                          cpp_source_code: `${marker}\n#include <iostream>\nint main(){return 0;}\n`,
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
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawProblems = JSON.parse(await fs.readFile(args.problems, 'utf8'));
  const problems =
    Number.isFinite(args.limit) && args.limit > 0
      ? rawProblems.slice(0, args.limit)
      : rawProblems;

  let model;
  let fallbackModel;
  let maxIterations;
  let requestGapMs;

  if (args.mock) {
    model = args.model || 'mock-deterministic-eval';
    fallbackModel = 'mock-deterministic-eval-fallback';
    const mockConfig = resolveAgentConfig({
      LLM_MODEL: model,
      LLM_FALLBACK_MODEL: fallbackModel,
      MAX_ITERATIONS: process.env.MAX_ITERATIONS ?? '10',
      LLM_REQUEST_GAP_MS: '0',
    });
    maxIterations = mockConfig.maxIterations;
    requestGapMs = mockConfig.requestGapMs;
  } else {
    const llmConfig = resolveLlmConfig();
    const agentConfig = resolveAgentConfig(process.env, args.model ? { model: args.model } : {});
    model = args.model || llmConfig.model;
    fallbackModel = agentConfig.fallbackModel;
    maxIterations = agentConfig.maxIterations;
    requestGapMs = agentConfig.requestGapMs;
  }

  let localSandboxServer = null;
  let sandboxUrl = args.sandboxUrl;
  let sandboxBackend = 'external';

  if (args.mock) {
    // Always use the deterministic mock HTTP sandbox in --mock mode so CI/local smoke checks
    // validate the full orchestrator + redaction + aggregation pipeline without waiting on g++.
    const mockSandbox = await startMockSandboxForEval();
    localSandboxServer = mockSandbox.server;
    sandboxUrl = mockSandbox.url;
    sandboxBackend = 'mock-http';
  } else if (hasGpp() && sandboxUrl.includes('localhost:8080')) {
    // If local g++ exists and user didn't pass an external URL, check whether :8080 is already up
    try {
      const healthRes = await fetch('http://localhost:8080/health', {
        signal: AbortSignal.timeout(1000),
      });
      if (healthRes.ok) sandboxBackend = 'localhost-8080';
    } catch {
      const appInstance = createSandboxApp({ allowCloudFallback: false });
      localSandboxServer = await startSandboxServer({
        port: 0,
        host: '127.0.0.1',
        appInstance,
      });
      const { port } = localSandboxServer.address();
      sandboxUrl = `http://127.0.0.1:${port}/api/v1/execute`;
      sandboxBackend = 'embedded-g++';
    }
  }

  const results = [];
  const startedAt = new Date().toISOString();

  try {
    for (let i = 0; i < problems.length; i += 1) {
      const problem = problems[i];
      const publicCases = problem.test_cases.filter((tc) => !tc.hidden);
      const sampleBlock = publicCases
        .map(
          (tc, idx) =>
            `Sample ${idx + 1} stdin:\n${tc.stdin.trimEnd()}\nSample ${idx + 1} expected output:\n${tc.expected_output}`
        )
        .join('\n\n');
      const fullPrompt = `${problem.prompt}\n\n${sampleBlock}`;

      const t0 = Date.now();
      let runSummary;
      let errorMessage = null;
      try {
        runSummary = await runAgentLoop(fullPrompt, () => {}, {
          testSuite: problem.test_cases,
          timeLimitMs: problem.time_limit_ms || 2000,
          model,
          fallbackModel,
          sandboxUrl,
          maxIterations,
          requestGapMs,
          ...(args.mock
            ? {
                llmClient: createMockLlmForProblem(i),
                disableRateLimit: true,
              }
            : {}),
        });
      } catch (err) {
        errorMessage = err.message;
        runSummary = {
          success: false,
          iterationsUsed: 0,
          suiteSummary: null,
        };
      }
      const latencyMs = Date.now() - t0;

      const passed = Boolean(runSummary.success);
      const firstTryPass = passed && runSummary.iterationsUsed === 1;
      const selfHealed = passed && runSummary.iterationsUsed > 1;

      results.push({
        id: problem.id,
        title: problem.title,
        category: problem.category,
        difficulty: problem.difficulty,
        passed,
        firstTryPass,
        selfHealed,
        iterationsUsed: runSummary.iterationsUsed,
        suiteSummary: runSummary.suiteSummary || null,
        latencyMs,
        ...(errorMessage ? { error: errorMessage } : {}),
      });
    }
  } finally {
    if (localSandboxServer) {
      await new Promise((resolve) => localSandboxServer.close(resolve));
    }
  }

  const problemCount = results.length;
  const passedResults = results.filter((r) => r.passed);
  const passedCount = passedResults.length;
  const firstTryPassCount = results.filter((r) => r.firstTryPass).length;
  const selfHealedCount = results.filter((r) => r.selfHealed).length;
  const avgIterationsPerSolved =
    passedCount > 0
      ? round(passedResults.reduce((sum, r) => sum + r.iterationsUsed, 0) / passedCount, 2)
      : 0;
  const sortedLatencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);

  const report = {
    mode: args.mock ? 'mock' : 'live',
    model,
    sandboxBackend,
    date: startedAt,
    maxIterations,
    problemCount,
    passedCount,
    passRatePct: problemCount > 0 ? round((passedCount / problemCount) * 100, 1) : 0,
    firstTryPassCount,
    firstTryPassRatePct:
      problemCount > 0 ? round((firstTryPassCount / problemCount) * 100, 1) : 0,
    selfHealedCount,
    passAtKRatePct: problemCount > 0 ? round((passedCount / problemCount) * 100, 1) : 0,
    avgIterationsPerSolved,
    medianLatencyMs: percentile(sortedLatencies, 50),
    p95LatencyMs: percentile(sortedLatencies, 95),
    problems: results,
  };

  await fs.mkdir(path.dirname(args.out), { recursive: true });
  await fs.writeFile(args.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.log('\n==================== AutoSWE Evaluation Summary ====================');
  console.log(`Mode             : ${report.mode}`);
  console.log(`Model            : ${report.model}`);
  console.log(`Sandbox Backend  : ${report.sandboxBackend}`);
  console.log(`Date             : ${report.date}`);
  console.log(`MAX_ITERATIONS   : ${report.maxIterations}`);
  console.log(`Passed           : ${report.passedCount} / ${report.problemCount} (${report.passRatePct}%)`);
  console.log(`First-try pass@1 : ${report.firstTryPassCount} / ${report.problemCount} (${report.firstTryPassRatePct}%)`);
  console.log(`Self-healed      : ${report.selfHealedCount} (pass@k: ${report.passAtKRatePct}%)`);
  console.log(`Avg iter (solved): ${report.avgIterationsPerSolved}`);
  console.log(`Latency median   : ${report.medianLatencyMs} ms`);
  console.log(`Latency p95      : ${report.p95LatencyMs} ms`);
  console.log(`Saved report     : ${path.relative(ROOT_DIR, args.out)}`);
  console.log('====================================================================\n');
}

main().catch((err) => {
  console.error(`❌ Eval failed: ${err.message}`);
  process.exit(1);
});
