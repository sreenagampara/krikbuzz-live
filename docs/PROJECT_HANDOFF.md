# Krikbuzz Live — Project Handoff

**Created:** 2026-12-26  
**Status:** Phases 0–4 are complete locally and verified (78/78 tests): foundation, auth, Match/Ball scoring and shared simulator, public read-only WebSocket feed with ordered replay, and over predictions with scoring, leaderboard, and a minimal client prediction UI. Phases 5–9 are not started; the detailed status table in `docs/IMPLEMENTATION_PLAN.md §15` is the current source of truth (sections below describe the original Phase 0 handoff).  
**Project root:** `F:\project_Krikbuzz Live\`

This document preserves the complete development context so a new Antigravity session can continue tomorrow without relying on today's conversation history. Read this document together with `.agents/agents.md`, `docs/PRD.md`, `docs/DB_SCHEMA.md`, `docs/API_SPEC.md`, and `docs/IMPLEMENTATION_PLAN.md` before writing code.

---

## 1. Project overview

### 1.1 Name and purpose

**Krikbuzz Live** is a mobile-first live cricket match centre for the India AI Open Round 2 challenge. It provides a live scoreboard, ball-by-ball feed, AI commentary, over predictions, leaderboard, fan chat with AI moderation, and Ask the Match. The developer must be able to understand and explain every line of code during a 20-minute AI walkthrough.

### 1.2 Technology stack (agreed direction)

- Frontend: React + TypeScript (mobile-first), built with Vite.
- Backend: Node.js + Express + TypeScript.
- Database: MongoDB with Mongoose.
- Live transport: native WebSocket via `ws` at `/ws` (not Socket.IO).
- Authentication: JWT bearer token + hashed passwords.
- Validation: Zod for request bodies and AI query plans.
- AI: Google Gemini API / Gemini Decisions API (no NVIDIA, Groq, OpenAI, or embeddings).
- Tests: Vitest + Supertest; real WebSocket test client for replay/fan-out.
- No Redis in the initial implementation; Redis pub/sub is optional good-to-have G1 only if a second backend instance is introduced.

### 1.3 Approved architecture

Single always-on Node backend instance connected to one persistent MongoDB database; React frontend deployed separately. One shared simulator for the `demo` match; one shared WebSocket connection registry. No autoscaling, no multiple backend replicas, no message broker in the initial version.

Locked decisions (do not reopen without explicit approval):

- **Viewer-driven simulation:** first viewer starts the simulator; one delivery every 3 seconds; last viewer disconnect starts a 60-second grace period, then pause; state and sequence persist in MongoDB and resume without resetting `seq`. The website must stay accessible during evaluation even when no balls are generated with zero viewers.
- **Public read-only WebSocket:** `GET /ws?matchId=demo&since=<seq>` requires no JWT. All writes (chat, predictions, Ask, admin simulate) use authenticated REST routes. Roles are never accepted from query parameters.
- **Demo cycles and sequence:** integer `cycle` starts at 1 and increments after innings 2 ends; global `seq` is strictly increasing and never reset; cycle-specific stats/predictions/over lookups are scoped to `cycle`; leaderboard is cumulative across cycles.
- **Match lifecycle:** T20 innings ends at 120 legal balls or 10 wickets; `scheduled` before first ball, `live` thereafter; paused demo does not revert to `scheduled` and never becomes `completed`.
- **Write order per ball:** atomic `$inc` of `Match.lastSeq` → insert Ball → update Match snapshot → broadcast; never broadcast if either write fails; gaps from failed inserts are acceptable, reuse is not.
- **Model plan:** Gemma 4 26B and Gemma 4 31B commentary pool; Gemini 3.5 Flash Lite primary and Gemini 3.1 Flash Lite backup for Ask; Gemini Decision 2 via Decisions API for chat moderation. Exact model IDs stay in environment variables. Quotas previously observed in AI Studio: Gemma 4 26B 14,400/day, Gemma 4 31B 14,400/day, Gemini 3.5 Flash Lite 500/day, Gemini 3.1 Flash Lite 500/day, Gemini Decision 2 10,000/day (verify current quotas and exact IDs before deployment).
- **Phase 0 hosting choice:** Render Web Service (paid always-on tier, single backend instance, no sleep) + MongoDB Atlas (persistent/dedicated cluster with backups). Actual deployed URLs are not yet provisioned.

### 1.4 Competition requirements

Mandatory:

| ID | Requirement | Implemented in |
|---|---|---|
| M1 | Authentication and server-enforced fan/admin roles | Phase 1 |
| M2 | Stored sequenced deliveries and correct score calculation | Phase 2 |
| M3 | WebSocket fan-out within one second and ordered reconnect replay | Phase 3 |
| M4 | Over predictions, locking, scoring, leaderboard | Phase 4 |
| M5 | Realtime chat, rate limit, AI moderation returning HTTP 422 for blocked abuse | Phase 5 |
| M6(a) | One line of AI commentary for every ball, based only on ball data, without blocking the live feed | Phase 6 |
| M6(b) | Ask the Match answers from stored data only and refuses unanswerable questions | Phase 7 |
| M7 | Responsive mobile UI, loading/empty/error states, keyboard and screen-reader basics | Phase 8 |

Good-to-have (only after all mandatory requirements work): G1 Redis pub/sub for two backend instances; G2 AI innings summary with three highlights.

Mandatory endpoint paths and WebSocket contract are in `docs/API_SPEC.md`; additive endpoints defined there (`GET /api/matches/:id`, `GET /api/matches/:id/chat`, and the specified read endpoints) are permitted. Preserve exact paths and response shapes.

### 1.5 Planning document versions and locations

Current approved version is **Version 2.1**, located at `F:\project_Krikbuzz Live\`:

- `F:\project_Krikbuzz Live\.agents\agents.md` (also `AGENTS.md` with identical content): development rules and V2 decisions.
- `F:\project_Krikbuzz Live\docs\PRD.md`: product requirements.
- `F:\project_Krikbuzz Live\docs\DB_SCHEMA.md`: MongoDB/Mongoose schema.
- `F:\project_Krikbuzz Live\docs\API_SPEC.md`: REST and WebSocket contracts.
- `F:\project_Krikbuzz Live\docs\IMPLEMENTATION_PLAN.md`: Phase 0–9 tasks, acceptance checks, and Phase 0 deployment/test decisions (`§13`).
- `F:\project_Krikbuzz Live\docs\PROJECT_HANDOFF.md`: this file.

Earlier V1 and V2 draft sets were superseded; do not use them. V2.1 architecture audit verdict was **READY AFTER MINOR DOCUMENTATION FIXES** with **no critical blockers**; Phase 0 was explicitly approved. Minor documentation fixes identified in that audit were not applied before the pause (see §4.4).

### 1.6 Important development rules from `.agents/agents.md`

- Keep the project simple, direct, readable, easy to explain: small clearly named functions, straightforward `if/else`, loops, `async/await`, no clever one-liners, no unnecessary abstractions or generics, no `any` unless justified, handle errors explicitly.
- Read PRD, schema, API spec, and agent instructions before changing code.
- Work only on the phase explicitly requested; do not automatically continue to the next phase.
- Before a phase: explain the goal in plain English, list files to be created/changed, explain the simple data flow, identify competition-brief conflicts, wait for approval if asked to discuss/design first.
- After a phase: run relevant tests, explain what works and what remains, update the implementation checklist, never claim completion without a test.
- Change only files needed for the current phase; do not add unapproved features or infrastructure.
- Never commit API keys, JWT secrets, database credentials, or real passwords; provide `.env.example` with placeholders only.
- Signup always creates `fan`; admin only via controlled seed script using `ADMIN_EMAIL` and `ADMIN_PASSWORD`; never public admin signup.
- Validate all user input server-side; never trust browser-supplied roles, scores, prediction locks, points, or moderation results.
- When a requirement is ambiguous: state the ambiguity, explain the simplest safe interpretation, identify scoring risk, ask one clear question if a decision is required.

---

## 2. Current implementation status (Phases 0, 1, and Phase 2 foundation)

### 2.1 Root project structure

Verified from `F:\project_Krikbuzz Live\`:

`	ext
project_Krikbuzz Live/
├── .agents/
│   └── agents.md (and AGENTS.md)
├── .git/                       (initialized on main, no commits, no remote)
├── .env.example
├── .gitignore
├── README.md
├── docs/
│   ├── PRD.md
│   ├── DB_SCHEMA.md
│   ├── API_SPEC.md
│   ├── IMPLEMENTATION_PLAN.md  (§15 checklist updated)
│   └── PROJECT_HANDOFF.md
├── package.json
├── server/
│   ├── package.json
│   ├── tsconfig.json
│   ├── package-lock.json
│   ├── node_modules/
│   ├── dist/                   (build output, ignored)
│   └── src/
│       ├── app.ts
│       ├── app.test.ts
│       ├── index.ts
│       └── config/
│           ├── env.ts
│           ├── db.ts
│           └── db.test.ts
└── client/
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts
    ├── package-lock.json
    ├── node_modules/
    ├── dist/                   (build output, ignored)
    ├── index.html
    └── src/
        ├── main.tsx
        ├── App.tsx
        ├── App.css
        └── services/
            └── health.ts
```

Implementation root was chosen as `F:\project_Krikbuzz Live\` because `.agents/` and `docs/` already live there, matching the suggested `krikbuzz-live/` layout in `docs/IMPLEMENTATION_PLAN.md §2`. No empty folders or placeholder files were created for future phases.

### 2.2 Backend files and responsibilities

- `server/package.json`: `"type": "module"`; scripts `dev` (`tsx watch src/index.ts`), `build` (`tsc -p tsconfig.json`), `start` (`node dist/index.js`), `test` (`vitest run`). Dependencies: `cors`, `dotenv`, `express`, `mongoose`. Dev dependencies: `@types/cors`, `@types/express`, `@types/node`, `@types/supertest`, `mongodb-memory-server`, `supertest`, `tsx`, `typescript`, `vitest`.
- `server/tsconfig.json`: `target ES2022`, `module/moduleResolution NodeNext`, `rootDir src`, `outDir dist`, `strict`, `esModuleInterop`, `skipLibCheck`, `forceConsistentCasingInFileNames`.
- `server/src/config/env.ts`: loads root `.env` via `dotenv.config({ path: path.resolve(currentDir, '../../../.env') })` using `import.meta.url` (works from both `src/config` and `dist/config`); exports `getEnv()` returning `{ port, mongoUri, clientOrigin }`; defaults `PORT=4000` and `CLIENT_ORIGIN=http://localhost:5173`; throws if `PORT` is not a positive integer or `MONGODB_URI` is missing.
- `server/src/config/db.ts`: exports `connectToDatabase(uri)` calling `mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 })` and `disconnectFromDatabase()` calling `mongoose.disconnect()`.
- `server/src/app.ts`: exports `createApp(clientOrigin: string): Express`; splits `CLIENT_ORIGIN` on commas, trims and filters values, applies `cors({ origin: allowedOrigins })`, `express.json()`, and registers `GET /api/health` returning HTTP 200 with `{ status: 'ok' }`.
- `server/src/index.ts`: calls `getEnv()`, connects to MongoDB, logs `MongoDB connection succeeded` or logs error and `process.exit(1)`, then creates app and listens on `port`.
- `server/src/app.test.ts`: two Vitest + Supertest tests asserting exact `{ status: 'ok' }` body/status 200 and that `Access-Control-Allow-Origin` equals the configured origin.
- `server/src/config/db.test.ts`: one Vitest test using `MongoMemoryServer` (300000 ms hook timeout on `beforeAll`, guarded `afterAll`) asserting `connectToDatabase(mongoServer.getUri())` results in `mongoose.connection.readyState === 1`.

### 2.3 Frontend files and responsibilities

- `client/package.json`: `"type": "module"`; scripts `dev` (`vite`), `build` (`tsc -b && vite build`), `preview` (`vite preview`). Dependencies: `react`, `react-dom`. Dev dependencies: `@types/react`, `@types/react-dom`, `@vitejs/plugin-react`, `typescript`, `vite`.
- `client/tsconfig.json`: `target ES2022`, `module ESNext`, `moduleResolution Bundler`, `jsx react-jsx`, `strict`, `noEmit`, `skipLibCheck`, `isolatedModules`, `resolveJsonModule`; includes `src` and `vite.config.ts`.
- `client/vite.config.ts`: React plugin; dev server proxy `/api` → `http://localhost:4000`.
- `client/index.html`: HTML shell with `<meta name="viewport" content="width=device-width, initial-scale=1.0" />`, title `Krikbuzz Live`, `#root`, and `/src/main.tsx`.
- `client/src/main.tsx`: mounts `<StrictMode><App /></StrictMode>` into `#root` and imports `./App.css`.
- `client/src/App.tsx`: `useState<Status>('loading')` and `useEffect` calling `checkBackendHealth()`, displaying `Checking backend...`, `Backend connected`, or `Backend unavailable` inside `<p role="status">` under `<h1>Krikbuzz Live</h1>`.
- `client/src/services/health.ts`: `checkBackendHealth()` fetches `/api/health`, throws on non-OK response, parses JSON, returns true only when `data.status === 'ok'`.
- `client/src/App.css`: minimal mobile-first styling (max-width 480px, dark background).

### 2.4 Configuration files

- Root `package.json`: scripts `dev:client` (`npm --prefix client run dev`), `dev:server` (`npm --prefix server run dev`), `build` (`client build && server build`), `test` (`npm --prefix server test`). No workspaces or extra tooling.
- `.env.example`: placeholders for all required V2.1 variable names (see §2.5).
- `.gitignore`: ignores `node_modules/`, `dist/`, `.env`, `.env.local`, `*.log`, `coverage/`, `.vite/`.
- `README.md`: Phase 0 scope, chosen hosting providers, local setup, API, tests/build, env vars, public repository instructions.

### 2.5 Environment variables and purposes

All values in `.env.example` are placeholders; no `.env` file exists in the workspace. `server/src/config/env.ts` loads `.env` from the project root.

| Variable | Purpose |
|---|---|
| `PORT` | Backend HTTP port (default `4000`). |
| `MONGODB_URI` | MongoDB connection string (required; backend exits if missing/failed). |
| `CLIENT_ORIGIN` | Exact frontend origin(s) allowed by CORS, comma-separated; default `http://localhost:5173`. |
| `JWT_SECRET` | Signing secret for JWTs (required at backend startup). |
| `GOOGLE_AI_API_KEY` | Google AI / Gemini API credential (Phases 5–7; not used yet). |
| `GEMMA_COMMENTARY_MODEL_A` | Exact model ID for commentary pool A (Phase 6; not used yet). |
| `GEMMA_COMMENTARY_MODEL_B` | Exact model ID for commentary pool B (Phase 6; not used yet). |
| `GEMINI_ASK_MODEL_PRIMARY` | Exact model ID for Ask primary (Phase 7; not used yet). |
| `GEMINI_ASK_MODEL_BACKUP` | Exact model ID for Ask backup (Phase 7; not used yet). |
| `GEMINI_DECISION_MODEL` | Exact model ID for Gemini Decision 2 moderation (Phase 5; not used yet). |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Controlled one-time admin seed only (`npm --prefix server run seed:admin`). Never publish real values. |

`docs/IMPLEMENTATION_PLAN.md §13` also allows any separate Decisions API credential if the selected SDK requires one; add its name to `.env.example` if introduced later.

### 2.6 Database connection setup

`server/src/index.ts` calls `connectToDatabase(mongoUri)` before starting the HTTP listener. `mongoose.connect` uses `serverSelectionTimeoutMS: 5000`; failure logs the message and exits with code 1. No Mongoose models or schemas exist yet (Phase 1+). No local `mongod` or Docker is installed on this machine; `mongodb-memory-server` supplies an ephemeral MongoDB for automated tests.

### 2.7 API endpoints implemented

`GET /api/health` → HTTP 200 `{"status":"ok"}` (`docs/API_SPEC.md §2`); `POST /api/auth/signup` (201) and `POST /api/auth/login` (200/401) returning `{ token, user }` with `role` fan/admin and no `passwordHash` (`docs/API_SPEC.md §3`); `GET /api/matches`, `GET /api/matches/:id`, `GET /api/matches/:id/balls?since=<seq>` (`docs/API_SPEC.md §4`), and admin-only idempotent `POST /api/matches/:id/simulate` returning `{ status: "running", matchId }` (`docs/API_SPEC.md §8`). Prediction, chat, ask, and WebSocket endpoints do not exist yet.

### 2.13 Phase 2 foundation details

- `server/src/models/Match.ts`: unique `matchId`, `teamA`, `teamB`, `status` (`scheduled`/`live`), `currentInnings` (1/2), `cycle` (>=1), `runs`, `wickets`, `legalBalls`, `runRate`, `lastSeq`, `simulatorRunning`, timestamps; unique index on `matchId`.
- `server/src/models/Ball.ts`: all documented delivery and commentary fields; unique `{ matchId, seq }`, plus `{ matchId, cycle, innings, over }` and `{ matchId, cycle, innings, batter }` indexes.
- `server/src/modules/matches/scoring.ts`: one authoritative pure scoring engine (`calculateInningsStats`, `calculateOverRuns`, `formatOvers`, `calculateRunRate`, `isInningsOver`, `deriveMatchSnapshot`). Derives canonical cycle/innings/score from persisted balls in ascending `seq`; innings ends at 120 legal balls or 10 wickets, then transitions (innings 1→2, innings 2→cycle+1/innings 1) with zeroed innings snapshot while `lastSeq` never decreases.
- `server/src/modules/matches/delivery.ts`: `generateDelivery(snapshot, teamA, teamB, rng?)` produces a schema-valid delivery draft with correct `totalRuns`, `isLegal`, `isBoundary`, `countsAsBowlerWicket`, `over`, `legalBallNumber`.
- `server/src/modules/matches/matchService.ts`: `seedDemoMatch` (India vs Australia), `commitDelivery` (atomic `$inc` of `Match.lastSeq` → insert Ball → update Match snapshot from derived state, no broadcast), `getMatchSnapshot`, `reconstructMatch` (startup recovery: clears stale `simulatorRunning`, preserves max `lastSeq`), `toBallResponse`, `toMatchResponse`.
- `server/src/modules/matches/matches.routes.ts`: mounts `/api/matches` with `since` validation and `404`/`400` handling.
- `server/src/index.ts`: seeds demo match and runs `reconstructMatch` on startup before listening.
- `server/src/modules/simulator/simulator.ts`: one shared in-memory timer per match with `DELIVERY_INTERVAL_MS = 3000`; `startSimulator` is idempotent, sets `simulatorRunning`, uses `setInterval` so the first delivery fires 3 seconds after start and every 3 seconds thereafter, and runs `getMatchSnapshot` → `generateDelivery` → `commitDelivery`. On any tick failure it stops the timer, clears `simulatorRunning`, and calls `reconstructMatch` before another tick.
- `server/src/modules/matches/matches.routes.ts`: mounts `POST /api/matches/:id/simulate` behind `requireAuth(jwtSecret)` + `requireAdmin`; 401/403/404 handled.
- Tests: `match.test.ts` (4), `ball.test.ts` (5), `scoring.test.ts` (11), `matches.routes.test.ts` (8), `simulator.test.ts` (3). Total 39/39 passing; live admin-start check confirmed first ball after 3 seconds.

### 2.8 CORS configuration

`createApp(clientOrigin)` builds `allowedOrigins` by splitting `CLIENT_ORIGIN` on commas and applying `cors({ origin: allowedOrigins })`. Wildcard `*` is not used. `CLIENT_ORIGIN` must be set to the exact deployed frontend origin in production.

### 2.9 Vite proxy configuration

`client/vite.config.ts` proxies `/api` to `http://localhost:4000` in development, so the shell's `fetch('/api/health')` reaches the backend without cross-origin issues in local dev.

### 2.10 Testing framework and coverage

Vitest + Supertest in `server/`. `npm test` runs `vitest run` from `server/`. Three tests total:

1. `GET /api/health` returns 200 and exactly `{ status: 'ok' }`.
2. Configured `CLIENT_ORIGIN` is reflected in `Access-Control-Allow-Origin`.
3. Mongoose connects successfully to an ephemeral `mongodb-memory-server` instance (`readyState === 1`).

`mongodb-memory-server` downloaded MongoDB 7.0.24 (~600 MB) on first run; the binary is now cached locally, so subsequent runs are fast. No WebSocket, auth, score, prediction, or moderation tests exist yet (later phases).

### 2.11 Build configuration

`npm run build` from project root runs `client` build (`tsc -b && vite build`) then `server` build (`tsc -p tsconfig.json`). Client output: `client/dist/` (`index.html`, CSS, JS). Server output: `server/dist/`. Both directories are git-ignored.

### 2.12 Git initialization and `.gitignore` behaviour

`git init -b main` was originally run in the project root (before the one-level-up move). After the move, `.git` history and config remain in `F:\project_Krikbuzz Live\`. No commits exist and no remote is configured. `git check-ignore -v .env` confirms `.gitignore:3:.env` excludes `.env` (and `server/.env`). No `.env` file exists. `docs/IMPLEMENTATION_PLAN.md §15` was updated to: `Phase 0 — Setup | Local setup verified; pending public remote and hosted URLs`.

---

## 3. Verification results

### 3.1 Previously reported results (earlier today)

- Backend tests: 3/3 passing (first run required ~600 MB MongoDB binary download; `beforeAll` initially timed out at 10 s, fixed with 300000 ms timeout and guarded `afterAll`).
- Client build: passed (`vite v6.4.6`, 28 modules transformed).
- Server build: passed (`tsc -p tsconfig.json`).
- MongoDB connection: verified via `mongodb-memory-server`.
- `GET /api/health` returned `200 {"status":"ok"}` on backend port 4000 and through Vite proxy port 5173.
- `git init -b main` completed; `.env` excluded from Git.

### 3.2 Personally rerun results (2026-12-26, this handoff session)

| Check | Command / method | Result |
|---|---|---|
| Backend tests | `npm --prefix server test` | **3 passed / 3** (`src/app.test.ts` 2, `src/config/db.test.ts` 1); 2 test files passed; 11.67 s |
| Client build | `npm run build` (root) | **Passed** — `tsc -b && vite build`, 28 modules, `dist/index.html` 0.40 kB, CSS 0.19 kB, JS 144.16 kB |
| Server build | `npm run build` (root) | **Passed** — `tsc -p tsconfig.json`, no errors |
| MongoDB connection | `db.test.ts` with `mongodb-memory-server` + live startup check | **Verified** — `MongoDB connection succeeded`, `readyState === 1` |
| Health on port 4000 | Live startup script (`node dist/index.js` with ephemeral MongoDB URI) | **200 `{"status":"ok"}`** |
| Health via Vite proxy 5173 | Live startup script (`vite.js` from `client/`) | **200 `{"status":"ok"}`**; `GET /` HTML contains `Krikbuzz Live` |
| Git branch | `git branch --show-current` | `main` |
| Git remote | `git remote -v` | empty (none configured) |
| Git status | `git status --short` | all files untracked; no commits |
| `.env` exclusion | `git check-ignore -v .env` and `server/.env` | both ignored by `.gitignore:3:.env`; `.env` does not exist |

Live startup check used a temporary script at `C:\Users\USER\AppData\Local\Temp\opencode\phase0-check.mjs` (outside the project) that started an ephemeral `MongoMemoryServer`, launched the compiled backend and Vite dev server, made HTTP checks, and shut everything down. Environment: Node `v24.18.0`, npm `11.16.0`, git `2.54.0.windows.1`.

---

## 4. Pending work and limitations

### 4.1 External setup required (Phase 0 incomplete items)

1. **Public GitHub repository:** create the public repo, add remote URL, verify visibility, and commit/push source. No commits or remote exist yet. Check history for secrets before publishing.
2. **Render deployment:** create the always-on paid Web Service, single instance, no autoscaling/sleep, Node backend (`server`), build/start commands, `CLIENT_ORIGIN` set to the exact deployed frontend origin, and `MONGODB_URI` set to Atlas. Record the live backend URL in `README.md`.
3. **MongoDB Atlas configuration:** provision the persistent cluster (dedicated M10 or equivalent with backups), database user, network access, and connection string. Record provider details/URL in `README.md`.
4. **Production environment variables:** populate all names from `.env.example` in Render (or chosen host) with real values; generate a strong `JWT_SECRET`; set `ADMIN_EMAIL` / `ADMIN_PASSWORD` for the controlled one-time admin seed (never commit or publish the password); verify exact Gemini/Gemma model IDs and current quotas in AI Studio.
5. **Production URLs:** fill in deployed frontend URL, backend URL, exact CORS allowlist, and WebSocket URL (`wss://.../ws?matchId=demo&since=...`) in `README.md` once provisioned. Keep deployment available until 31 January.
6. **Test accounts:** fan accounts via public signup; admin only via the Phase 1 `seed:admin` script using `ADMIN_EMAIL` / `ADMIN_PASSWORD`; document test-account instructions without secrets in Phase 9.

### 4.2 Implementation phases
Phases 0–4 are complete locally; Phases 5–9 remain **Not started / pending** in `docs/IMPLEMENTATION_PLAN.md §15`. Do not begin any of them until explicitly requested. Phase boundary reminders:

- Phase 3 (complete): native `ws` at `/ws`, public read-only feed, connection registry, ordered replay in internal batches of 250, first-viewer start, 60-second last-viewer pause/resume, and `commitDelivery` broadcast hookup.
- Phase 4 (complete): predictions/open-over locking, scoring, leaderboard, `prediction:cancelled`, and a minimal client prediction/leaderboard UI.
- Phase 5: chat + rate limit + Gemini Decision 2 moderation (422 on block, 503 on outage, fail closed).
- Phase 6: AI commentary for every ball, two Gemma models, retry policy, non-blocking broadcast.
- Phase 7: Ask the Match strict Zod query-plan allowlist, safe read-only queries, Gemini 3.5/3.1 Flash Lite primary/backup.
- Phase 8: mobile-first frontend integration, states, accessibility.
- Phase 9: full integration/restart testing, live link verification, `docs/AI_USAGE_LOG.md`, architecture diagram, trade-offs, secret-history check.

### 4.3 Known limitations of the current environment

- No local `mongod` and no Docker; database tests rely on `mongodb-memory-server` (first-run binary download ~600 MB, now cached).
- npm 11 prints `allow-scripts` warnings about `mongodb-memory-server` and `esbuild` postinstall scripts; installs and builds nevertheless succeeded.
- `npm --prefix server install` reported 10 vulnerabilities (3 moderate, 7 critical) in transitive dependencies; `npm --prefix client install` reported 0. Review dependencies before deployment.
- No `.env` file exists locally; to start the backend locally you must copy `.env.example` to `.env` and provide a reachable `MONGODB_URI`.
- No CI, lint script, or typecheck script beyond `tsc` in builds.

### 4.4 Minor documentation fixes from the V2.1 audit (not applied)

The V2.1 audit found no critical blockers but recommended minor clarity fixes before later phases:

- Clarify startup prediction scoring and cancellation reconciliation language in `docs/IMPLEMENTATION_PLAN.md §5` / `docs/API_SPEC.md`.
- Clarify live transition timing and commentary event cycle wording across `IMPLEMENTATION_PLAN.md`, `API_SPEC.md`, and `agents.md`.
- Add `commentaryAttempts` explicitly to schema/plan wording where retries are described (`agents.md §13`, `IMPLEMENTATION_PLAN.md §9`).
- Align version labels in `IMPLEMENTATION_PLAN.md §15` (already updated from "Version 2" to "Version 2.1" in the status line) and ensure correct phase assignment of GET endpoints.
- Verify exact Gemini/Gemma model IDs and live quotas in AI Studio before deployment.

---

## 5. Instructions for tomorrow's session

1. Read `docs/PROJECT_HANDOFF.md` (this file), `.agents/agents.md`, `docs/PRD.md`, `docs/DB_SCHEMA.md`, `docs/API_SPEC.md`, and `docs/IMPLEMENTATION_PLAN.md` from `F:\project_Krikbuzz Live\`.
2. Confirm which phase the developer wants to start. **Phase 1 is next** if instructed; do not auto-continue.
3. Before coding a phase, follow `.agents/agents.md §3`: explain goal in plain English, list files to create/change, explain data flow, note any brief conflict, wait for approval if discussion was requested.
4. Local run commands (from project root `F:\project_Krikbuzz Live\`):
   - `npm --prefix server install` and `npm --prefix client install` (already done).
   - Copy `.env.example` → `.env` and set a reachable `MONGODB_URI`.
   - `npm run dev:server` and `npm run dev:client` in separate terminals.
   - `npm test`, `npm run build`.
5. Preserve exact endpoint paths and WebSocket contract in `docs/API_SPEC.md`; keep code simple and explainable; never commit secrets.
