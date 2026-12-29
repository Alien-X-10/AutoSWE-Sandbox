# AutoSWE Sandbox

**An autonomous C++20 software engineering agent that writes code, verifies it against multi-case public and hidden test suites inside a hardened execution sandbox, analyzes failures, and iteratively self-heals until all tests pass.**

AutoSWE Sandbox combines a ReAct LLM orchestrator (Node.js + Express + SSE), a React 19 / Vite telemetry IDE, Neon PostgreSQL persistence with Guest Demo authentication, and a consolidated, hardened Node.js C++20 execution sandbox (`sandbox/sandbox-server.js`).

## Live Demo / Preview

- **Frontend Deployment (Vercel):** _Add your live Vercel URL here_ (API routes under `/api/*` proxy to the Render backend via `client/vercel.json`)
- **Backend API (Render):** `https://autoswe-sandbox.onrender.com/api/health`
- **Preview GIF / Screenshot:** _Add a recorded self-healing demo GIF here_

> Click **Continue as Guest (1-Click Demo)** on the sign-in screen to launch an isolated demo session (`@demo.local`) with separate run history (auto-pruned after 24 hours).

## Architecture

```mermaid
flowchart TD
    UI["React 19 + Vite IDE (Vercel)"] -->|HTTP + SSE + Session Cookie| API["Express SSE Orchestrator (Render / :3001)"]
    API -->|Users, Sessions, Runs, Schema v2 Events| DB[("Neon PostgreSQL")]
    API -->|OpenAI-compatible Chat Completions| LLM["LLM Provider (Gemini / OpenAI / Local Ollama)"]
    LLM -->|JSON Tool Calls| API
    API -->|POST /api/v1/execute (Public + Hidden Suite)| SBX["C++20 Execution Sandbox (sandbox/sandbox-server.js :8080)"]
    SBX -->|g++ -std=c++20 -O2 (No Shell, env: {})| BIN["Compiled Binary (Process Group Timeout + 64 KiB Cap)"]
    BIN -->|Per-Case Verdict| SBX
    SBX -->|Results| API
    API -->|Redacted Hidden Test Feedback| LLM
    API -->|Schema v2 SSE Telemetry| UI
```

### Key Capabilities

- **Authoritative Multi-Case + Hidden Test Verification:** Compiles `solution.cpp` once per iteration and runs all public and hidden test cases. Built-in presets include public samples plus hidden edge cases (64-bit overflow, all-negative arrays, `N=0`/`N=1`, boundary indices).
- **Strict Hidden Test Redaction:** Hidden case `stdin`, `expected_output`, and `stdout` are stripped from both LLM tool feedback (`formatSandboxFeedback()`) and client-facing SSE `SANDBOX_RESULT` payloads (`suiteSummary` + redacted `testResults`).
- **Consolidated Hardened Sandbox (`sandbox/sandbox-server.js`):**
  - Shell-free `execFile` (`g++ -std=c++20 -O2`) and `spawn` (no `shell: true`; stdin piped directly).
  - Empty child environment (`env: {}`) so untrusted binaries cannot read `LLM_API_KEY`, `DATABASE_URL`, or `SESSION_SECRET`.
  - Compilation timeout (default `5000ms`), per-test wall-clock timeout (default `2000ms`, capped at `5000ms`) with POSIX process-group `SIGKILL`, `64 KiB` byte cap per output stream, bounded concurrency semaphore, and guaranteed temp directory cleanup.
  - Remote Wandbox fallback removed by default; strictly opt-in via `ALLOW_CLOUD_FALLBACK=true`.
- **PostgreSQL Persistence & Auth:** Session-backed auth (`bcrypt`, `connect-pg-simple`, IP rate limiting, stale-session protection, Guest Demo accounts) storing data across `users`, `user_sessions`, `agent_runs`, and `agent_events`.
- **Schema v2 Execution Trace:** Real-time SSE events (`SYSTEM_READY`, `ITERATION_START`, `THOUGHT`, `TOOL_CALL`, `SANDBOX_RESULT`, `FINAL_ANSWER`, `MAX_ITERATIONS_REACHED`, `STREAM_COMPLETE`, `ERROR`) persisted in strict emission order and replayable in **History** (including legacy Schema v1 run compatibility and suite pass badges).
- **CI Verified:** GitHub Actions (`.github/workflows/ci.yml`) installs `g++` on Node.js 24 and runs `npm test` (`REQUIRE_GPP=true`), `npm --prefix client run lint`, `npm --prefix client run build`, and `node scripts/run-eval.js --mock`.

## Project Structure

```text
AutoSWE-Sandbox/
├── agent.js                   # ReAct loop, tool schemas, strict env config & model fallback, hidden test redaction
├── server.js                  # Express API, SSE orchestrator, auth/history routes, createApp()
├── auth.js                    # Register/login/logout/Guest Demo auth + IP rate limiters
├── db.js                      # PostgreSQL (Neon) pool configuration
├── runStore.js                # agent_runs & agent_events persistence helpers
├── schema.sql                 # Database schema for agent_runs & agent_events
├── sandbox/
│   ├── sandbox-server.js      # Canonical hardened Node.js C++20 sandbox API
│   ├── package.json           # Minimal ESM dependency manifest for sandbox container
│   └── Dockerfile             # Hardened node:24-alpine + g++ image (non-root USER + HEALTHCHECK)
├── docker-compose.yml         # Standalone hardened sandbox container topology
├── client/                    # React 19 + Vite telemetry IDE (Vercel)
│   ├── vercel.json            # Production /api/* rewrite proxy to Render backend
│   └── src/                   # App.jsx, History.jsx, Auth.jsx, assets/About.jsx
├── tests/
│   ├── sandbox.test.js        # Real g++ compilation, TLE, SIGSEGV, env isolation, cleanup tests
│   └── orchestrator.test.js   # Mocked LLM self-healing, redaction, config, auth-before-400 tests
├── benchmarks/
│   └── problems.json          # 15 deterministic C++20 benchmark problems (public + hidden suites)
├── scripts/
│   └── run-eval.js            # Benchmark evaluation runner (--mock / live)
├── .github/workflows/ci.yml   # GitHub Actions CI workflow
├── .env.example               # Documented environment variables
└── LICENSE                    # MIT License
```

## Getting Started

### Prerequisites

- Node.js 24+ and npm
- `g++` with C++20 support (or Docker for the hardened sandbox container)
- A PostgreSQL database (e.g., Neon)
- An API key for an OpenAI-compatible LLM provider (e.g., Gemini or OpenAI), or local Ollama

### 1. Install Dependencies

```bash
npm install
npm --prefix client install
```

### 2. Configure Environment

Copy `.env.example` to `.env` and fill in your values:

```bash
cp .env.example .env
```

Key requirements:
- `DATABASE_URL` and `SESSION_SECRET` are required.
- `LLM_API_KEY`, `LLM_MODEL`, `LLM_FALLBACK_MODEL`, `MAX_ITERATIONS`, and `LLM_REQUEST_GAP_MS` are strictly read from `.env` / `process.env` with fail-fast startup validation (no silent defaults; `LLM_API_KEY` is required for non-local providers).
- Primary model `LLM_MODEL` (configured as `gemini-3.5-flash-lite`) automatically falls back to `LLM_FALLBACK_MODEL` (`gemini-3.1-flash-lite`) on `404`, `503`, `429` after retries, or model-unavailable `400` errors while sharing the same `LLM_REQUEST_GAP_MS` rate limiter.
- For local Ollama, set `LLM_BASE_URL=http://localhost:11434/v1` (or `http://127.0.0.1:11434/v1`) and `LLM_API_KEY=ollama`.
- Never commit `.env` or expose API keys in frontend code.

### 3. Run in Development

Start the orchestrator (with embedded sandbox unless `DISABLE_EMBEDDED_SANDBOX=true`) and Vite frontend together:

```bash
npm run dev
```

`npm run dev` uses explicit `--watch-path` flags so edits inside `./repo` never restart `server.js`.

Available npm scripts:
- `npm start` — Run the Express orchestrator (auto-starts embedded sandbox unless `DISABLE_EMBEDDED_SANDBOX=true`)
- `npm run sandbox` — Run `sandbox/sandbox-server.js` standalone on `SANDBOX_PORT` (default `8080`)
- `npm test` — Run `node --test` suite (`tests/sandbox.test.js` + `tests/orchestrator.test.js`)
- `npm run lint` — Run ESLint on `client/`
- `npm run build` — Build the production Vite bundle
- `npm run cli` — Run the `agent.js` CLI smoke test
- `npm run eval` / `npm run eval:mock` — Run the 15-problem benchmark harness

## Hardened Sandbox Container Topology

For maximum isolation when executing untrusted C++20 code, run the standalone sandbox container with a read-only root filesystem, dropped capabilities, PID/CPU/memory limits, and no network:

```bash
docker build -f sandbox/Dockerfile -t autoswe-sandbox .
docker run --rm --network=none --read-only \
  --tmpfs /tmp:rw,exec,size=64m --pids-limit=64 \
  --memory=256m --cpus=1.0 --cap-drop=ALL \
  --security-opt=no-new-privileges autoswe-sandbox
```

Or via Compose:

```bash
docker compose up --build
```

> **Deployment Note:** Single-container hosts like Render can continue running `server.js` directly (it imports and starts `startSandboxServer({ ignoreInUse: true })` automatically when `DISABLE_EMBEDDED_SANDBOX` is not `true`). When connecting a separate orchestrator container to the Docker sandbox over HTTP, replace `network_mode: "none"` with a dedicated `internal: true` Docker bridge network so the sandbox stays unreachable from the public internet.

## API Endpoints

| Method | Endpoint | Auth | Purpose |
| ------ | -------- | ---- | ------- |
| `GET` | `/api/health` | Public | Orchestrator health check |
| `POST` | `/api/auth/register` | Public | Create user account (rate-limited) |
| `POST` | `/api/auth/login` | Public | Authenticate session cookie (rate-limited) |
| `POST` | `/api/auth/guest` | Public | Start isolated Guest Demo session (`@demo.local`) |
| `GET` | `/api/auth/me` | Session | Inspect current user session |
| `POST` | `/api/auth/logout` | Session | Destroy session cookie |
| `GET` | `/api/agent/runs` | Session | List up to 50 recent runs for the current user |
| `GET` | `/api/agent/runs/:id/events` | Session | Fetch Schema v2 (or legacy) execution events for a run |
| `POST` | `/api/agent/stream` | Session | Run agent with optional `testSuite` / `stdin` / `expectedOutput` and stream SSE |
| `GET` | `/api/agent/stream?prompt=...` | Session | Browser `EventSource` SSE endpoint (`401` checked before `400`) |
| `POST` | `/api/v1/mock-execute` | Session | Mock execution endpoint supporting legacy and multi-case payloads |
| `GET` | `/health` (sandbox `:8080`) | Sandbox | Sandbox health & concurrency stats |
| `POST` | `/api/v1/execute` (sandbox `:8080`) | Sandbox | Compile once & run legacy or multi-case `test_cases` C++20 suite |

### Multi-Case `POST /api/v1/execute` Example

```json
{
  "source_code": "#include <iostream>\nint main(){long long a,b;std::cin>>a>>b;std::cout<<a+b<<'\\n';}",
  "time_limit_ms": 2000,
  "test_cases": [
    { "id": "pub-1", "name": "Small", "stdin": "2 3\n", "expected_output": "5", "hidden": false },
    { "id": "hid-1", "name": "Overflow", "stdin": "2000000000 2000000000\n", "expected_output": "4000000000", "hidden": true }
  ]
}
```

Legacy `{ source_code, stdin, expected_output }` payloads remain supported and normalize to a 1-case suite.

## Configuration

| Variable | Purpose | Default / Required |
| -------- | ------- | ------------------ |
| `PORT` | Orchestrator HTTP port | `3001` |
| `NODE_ENV` | Enables `secure` cookies & stricter CORS in `production` | `development` |
| `CLIENT_ORIGIN` | Comma-separated allowed CORS origins | `http://localhost:5173` (dev) |
| `DATABASE_URL` | PostgreSQL / Neon connection string | Required |
| `SESSION_SECRET` | Secret for Express session signing | Required |
| `LLM_BASE_URL` | OpenAI-compatible API base URL | `https://api.openai.com/v1` |
| `LLM_API_KEY` | Provider API key (fail-fast if missing on non-local URLs) | Required (`ollama` for local Ollama) |
| `LLM_MODEL` | Primary model identifier (no silent default; fail-fast if missing/blank) | Required (`.env`: `gemini-3.5-flash-lite`) |
| `LLM_FALLBACK_MODEL` | Automatic fallback model used on `404`, `503`, `429` after retries, or model-unavailable `400` errors | Required (`.env`: `gemini-3.1-flash-lite`) |
| `MAX_ITERATIONS` | Max ReAct iterations (positive integer, no silent default, hard-capped at `10`) | Required (`.env`: `10`) |
| `LLM_REQUEST_GAP_MS` | Non-negative interval (ms) shared across primary and fallback calls (RPM estimated dynamically from `requestGapMs`; `~13 RPM` at `4500ms`) | Required (`.env`: `4500`) |
| `SANDBOX_PORT` | Execution sandbox HTTP port | `8080` |
| `SANDBOX_API_URL` | Execution sandbox endpoint URL | `http://localhost:8080/api/v1/execute` |
| `SANDBOX_COMPILE_TIMEOUT_MS` | `g++` compile timeout (ms) | `5000` |
| `SANDBOX_EXEC_TIMEOUT_MS` | Default per-test execution timeout (ms, capped at `5000`) | `2000` |
| `SANDBOX_MAX_CONCURRENCY` | Max concurrent sandbox jobs (increase only with more CPU/RAM) | `1` |
| `DISABLE_EMBEDDED_SANDBOX` | Disable auto-starting sandbox inside `server.js` | `false` |
| `ALLOW_CLOUD_FALLBACK` | Opt-in Wandbox fallback when `g++` is absent | `false` |

## Evaluation Benchmarks

`benchmarks/problems.json` contains **15 deterministic C++20 problems** with public + hidden test suites covering 64-bit integer overflow, off-by-one/bounds & `SIGSEGV` debugging, edge cases (`N=0`, `N=1`, negatives, duplicates), and `O(N)` / `O(N log N)` algorithmic problems.

Run the harness:

```bash
# CI / smoke-check harness using deterministic mocked LLM + mock HTTP sandbox
node scripts/run-eval.js --mock

# Live run against your configured LLM_MODEL and C++20 sandbox
node scripts/run-eval.js --model gemini-3.5-flash-lite

# Partial run (first 5 problems)
node scripts/run-eval.js --limit 5
```

Results are printed to stdout and written to `benchmarks/latest-results.json`.

| Model | Mode | Problems | Pass Rate (`pass@k`) | First-Try (`pass@1`) | Self-Healed | Avg Iter (Solved) | Latency Median / p95 |
| ----- | ---- | -------- | -------------------- | -------------------- | ----------- | ----------------- | -------------------- |
| `gemini-3.1-flash-lite` | Live (`external` hardened `autoswe-sandbox:latest`, real `g++`) | 15 | 15 / 15 (100%) | 15 / 15 (100%) | 0 | 1 | 14554 ms / 15727 ms |
| `gemini-2.5-flash` | Live | 15 | _Pending live run_ | _Pending live run_ | _Pending live run_ | _Pending live run_ | _Pending live run_ |
| `mock-deterministic-eval` | Mock smoke-check | 15 | Verified via `node scripts/run-eval.js --mock` (not a live LLM score) | — | — | — | — |

**Latest verified live run (`benchmarks/latest-results.json`):**

- **Mode:** `live` (external hardened `autoswe-sandbox:latest` Docker container, real `g++`)
- **Model:** `gemini-3.1-flash-lite`
- **Date:** `2026-12-29T04:27:22.275Z`
- **`MAX_ITERATIONS`:** `10`
- **Passed:** `15 / 15 (100%)`
- **First-try `pass@1`:** `15 / 15 (100%)`
- **Self-healed:** `0` (`pass@k: 100%`)
- **Average iterations (solved):** `1`
- **Latency median / p95:** `14554 ms` / `15727 ms`

> **Notes:**
> - Most of the per-problem latency comes from the `~11.1–11.9s` rate-limiter wait between LLM requests, while sandbox execution itself took `2–9 ms` (for example, the first problem without a prior cooldown completed in `2235 ms`).
> - Because all 15 problems passed on Iteration 1, this run verifies end-to-end reliability and authoritative hidden-test execution rather than stressing multi-iteration self-healing.

## License

Licensed under the [MIT License](LICENSE).
