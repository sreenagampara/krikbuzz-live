# Implementation Plan — Krikbuzz Live (Version 2.1)

**Approach:** Build in small phases. Complete and test each phase before moving on. Do not generate the whole application in one Antigravity task.

## 1. Rules for every phase

- Read the relevant PRD, schema, API spec, and agent instructions first.
- Explain the phase before writing code.
- Keep the implementation direct and readable.
- Change only files needed for the current phase.
- Do not add unapproved features or infrastructure.
- Run tests after implementation.
- Update this document's checklist and report what is actually working.
- Do not mark a feature complete based only on generated code.

## 2. Suggested project structure

Keep the folder structure small. Adjust only when the actual code gives a clear reason.

```text
krikbuzz-live/
├── .agents/
│   └── agents.md
├── docs/
│   ├── PRD.md
│   ├── DB_SCHEMA.md
│   ├── API_SPEC.md
│   └── IMPLEMENTATION_PLAN.md
├── client/
│   └── src/
│       ├── components/
│       ├── pages/
│       ├── services/
│       └── types/
├── server/
│   └── src/
│       ├── config/
│       ├── middleware/
│       ├── models/
│       ├── routes/
│       ├── modules/
│       │   ├── auth/
│       │   ├── matches/
│       │   ├── simulator/
│       │   ├── predictions/
│       │   ├── chat/
│       │   └── ai/
│       ├── websocket/
│       └── app.ts
├── .env.example
└── README.md
```

Do not create empty folders or files just to match this diagram. Create a file when its code is needed.

## 3. Phase 0 — Project setup and foundation

**Goal:** Establish the frontend, backend, database connection, environment configuration, health endpoint, and public repository.

Tasks:
- Create the project directory and initialise the public Git repository required for submission. Confirm the repository visibility and remote URL. Do not commit secrets.
- Create the frontend and backend TypeScript projects.
- Add only required dependencies.
- Configure Express.
- Connect to MongoDB.
- Add `.env.example`.
- Add `GET /api/health`.
- Add a simple frontend shell and confirm it can call the backend.

Acceptance checks:
- Frontend starts.
- Backend starts.
- MongoDB connection succeeds.
- Health endpoint returns exactly `{ "status": "ok" }`.
- No secrets are committed.

## 4. Phase 1 — Database models and authentication (M1)

**Goal:** Create the user model and secure signup/login.

Tasks:
- Add User model.
- Hash passwords.
- Add signup and login endpoints.
- Create and verify JWT bearer tokens.
- Add authentication middleware.
- Add role-check middleware.
- Ensure signup always creates `fan`.
- Add a controlled way to create the first admin account.

The admin-only `/api/matches/:id/simulate` route is implemented in Phase 2 with the simulator. Do not treat it as an existing Phase 1 endpoint.

Acceptance checks:
- Signup works.
- Duplicate email is rejected.
- Login works.
- Wrong password is rejected.
- Password hash is never returned.
- Admin role is enforced by backend, not frontend.

## 5. Phase 2 — Match, simulator engine, and score calculation (M2)

**Goal:** Build the simulator and scoring engine without depending on WebSocket connections.

Tasks:
- Add Match and Ball models, including `cycle`, global `lastSeq`, commentary fields, `isBoundary`, and `countsAsBowlerWicket`.
- Seed the `demo` match and team names.
- Implement simple delivery generation and pure score-calculation functions.
- End an innings at 120 legal balls or 10 wickets, whichever comes first.
- After innings 1, start innings 2; after innings 2, increment cycle and restart innings 1.
- Allocate sequence numbers with atomic `$inc`; sequence gaps after failed inserts are acceptable, reuse is not.
- Use the canonical order: allocate seq → insert Ball → update Match score/lifecycle snapshot → broadcast. Do not broadcast if either database write fails. If snapshot update fails after insert, pause the simulator and reconcile before another tick or state-dependent replay.
- Implement one shared simulator start/stop function and an idempotent admin start hook. Add the admin-only `POST /api/matches/:id/simulate` route in this phase; it calls the same start function.
- Schedule the first delivery 3 seconds after simulator start, not immediately.
- On startup, process all persisted balls in ascending seq to reconstruct cycle/innings transitions, then rebuild the current score snapshot and prediction-open state. Preserve `lastSeq` as the maximum stored value and clear stale `simulatorRunning`.

Acceptance checks:
- A delivery is created every 3 seconds while the simulator is running.
- Legal/illegal deliveries, extras, overs, wickets, run rate, and cycle transitions calculate correctly.
- Sequence increases across innings and cycles and is never reused.
- Admin start is idempotent and the admin route is protected by server-side role middleware.
- A fan receives `403` from the admin simulate route (test this route here, not in Phase 1).
- The first delivery occurs 3 seconds after start, leaving over 1 open for predictions.
- Restart recovery restores cycle, innings, current score, and prediction-open state even when the crash occurs during an innings/cycle transition.

**Phase boundary:** Do not implement first-viewer start, active connection counting, or the 60-second last-viewer grace logic in this phase. Those require Phase 3 WebSocket connection tracking.

## 6. Phase 3 — WebSocket live feed and reconnect replay (M3)

**Goal:** Deliver every stored ball to all connected fans and replay missed balls in order.

Tasks:
- Add native WebSocket server at `/ws`.
- Read `matchId` and `since` from connection query.
- Accept public read-only WebSocket connections (no JWT); all write actions remain authenticated REST routes.
- Track active connections by match.
- Broadcast a ball after it has been saved.
- Implement ordered replay before live events for reconnecting clients.
- Send commentary and chat as separate event types later; do not delay ball events.
- Add simple client reconnect handling and last-sequence tracking.
- Wire first-viewer simulator start and 60-second last-viewer pause/resume to the connection registry. The shared start function (whether called by a viewer or admin) schedules a 60-second pause check immediately if active connection count is zero; any viewer connection cancels the pending pause. This prevents admin-started simulation from running indefinitely with no viewers.
- Replay stored balls in internal batches of 250; include current commentary text/status in each replayed ball. Hold live events for that connection until replay catches up.

Acceptance checks:
- WebSocket path matches the required contract.
- Every ball event contains `type: "ball"` and increasing integer `seq`.
- A reconnect with `since=N` receives every ball after N in order, including commentary status/text attached to replayed ball data.
- New live balls do not overtake replay events.
- Multiple viewers receive the same ball.
- One slow or disconnected client does not stop the simulator.
- Test with multiple browser tabs and a 50-client test if practical.
- Measure that live delivery is within one second under the competition test conditions; this target applies to live fan-out, not historical replay.
- Verify first viewer starts one simulator, multiple tabs share it, last disconnect starts grace, and reconnect cancels pause.

## 7. Phase 4 — Predictions and leaderboard (M4)

**Goal:** Let fans predict the next over and score their predictions.

Tasks:
- Add Prediction model with `cycle` and unique compound index `{ matchId, cycle, innings, over, userId }`.
- Add prediction submission endpoint; accept only `bucket` from the client. Derive cycle, innings, and over from server state.
- Check whether the server-derived open over is the only next not-yet-started over in the current innings; reject when no over is open or the over is locked.
- Lock predictions when the first delivery of the over is accepted.
- Calculate over runs including extras; complete after six legal balls, not six total deliveries.
- Score correct/adjacent/wrong buckets.
- Add leaderboard endpoint.
- Send prediction and leaderboard WebSocket events, including `prediction:cancelled` when innings end before an over is completed.

Acceptance checks:
- Only one prediction per user per over.
- Predictions are rejected after over lock.
- Correct bucket earns 10 points.
- Adjacent bucket earns 3 points.
- Other bucket earns 0 points.
- If the innings ends, all unscored predictions in that innings are cancelled, including predictions for a next over that never started; each cancellation is sent through `prediction:cancelled` with the cycle, innings, over, and reason.
- Leaderboard totals are correct and cumulative across all cycles.
- A prediction submitted for a cycle cannot block the same user in the next cycle.

## 8. Phase 5 — Fan chat and AI moderation (M5)

**Goal:** Add realtime chat with server-side rate limiting and Gemini Decision 2 moderation.

Tasks:
- Add Chat model and compound `{ matchId, createdAt: -1, _id: -1 }` index.
- Add chat submission endpoint and authenticated chat-history GET endpoint. With no cursor, return the newest 50 accepted messages; paginate older messages using both `createdAt` and `_id` to handle timestamp ties.
- Enforce 5 messages per user per 10 seconds.
- Call Gemini Decision 2 using the Decisions API.
- Apply the moderation result.
- Save and broadcast only allowed messages.
- Return HTTP 422 for blocked messages.
- Reject temporarily if moderation is unavailable.

Acceptance checks:
- Allowed messages are saved and broadcast.
- Blocked messages return 422 and are not stored.
- Rate limit is enforced on the server.
- A user cannot bypass the limit by changing the frontend.
- Ordinary cricket criticism is not automatically treated as abuse.
- Moderation API failure does not allow unchecked messages through.

## 9. Phase 6 — AI commentary for every ball (M6a)

**Goal:** Generate one AI line for every ball without delaying the live feed.

Tasks:
- Add commentary configuration for Gemma 4 26B and Gemma 4 31B.
- Keep exact model IDs in environment configuration.
- Distribute commentary calls between the two models.
- Use the other model when one returns a quota/rate-limit/provider error.
- Save commentary status on the Ball document.
- Broadcast the ball before calling the AI model.
- Save and broadcast commentary separately.
- Retry pending commentary in a controlled way: maximum three attempts per ball, 2-second then 5-second backoff, maximum five concurrent jobs; round-robin the two configured models and try the alternate model after a provider/quota failure.
- Prevent duplicate commentary for the same `matchId + seq`; retry only while pending and persist ready/failed status.

Acceptance checks:
- Every generated ball gets an AI commentary record.
- Ball broadcast does not wait for AI.
- Commentary is based only on the ball data.
- A failed provider call does not stop the simulator.
- Duplicate retries do not create duplicate commentary.
- Do not label a deterministic fallback as AI commentary.
- Verify the selected model IDs and current quotas in AI Studio.

Simple implementation note:
- Do not add a separate queue platform.
- Start with a simple background function and persisted `pending` status.
- On backend startup, check for pending commentary records and retry them.
- Keep retry count and retry timing limited and understandable.

## 10. Phase 7 — Ask the Match (M6b)

**Goal:** Answer supported cricket questions from stored data only.

### Allowed query-plan schema
The planner returns exactly one of these strict objects (unknown keys are rejected):

```json
{ "supported": false }
```

```json
{
  "supported": true,
  "metric": "team_runs",
  "innings": "current",
  "playerName": null,
  "limit": 1
}
```

Allowed `metric` values: `team_runs`, `team_wickets`, `legal_balls`, `overs`, `run_rate`, `top_scorer`, `player_runs`, `most_boundaries`, `bowler_wickets`.

Allowed `innings` values: `current`, `1`, `2`, `both`. `both` returns separate results for each innings, never a combined total. All queries are limited to the current `cycle`.

`playerName` is required for `player_runs` and `bowler_wickets`, and must be null for other metrics. `limit` is an integer from 1 to 5 and is used only for ranking metrics; otherwise it must be 1. Ranking metrics are `top_scorer` and `most_boundaries`. Ties are returned.

Definitions: `most_boundaries` counts `isBoundary=true`; the simulator marks only batter-hit fours/sixes that reach the boundary, not overthrows. `bowler_wickets` counts `countsAsBowlerWicket=true`; run-outs are excluded. All other cricket calculations are implemented in backend TypeScript.

Tasks:
- Implement planner prompt and strict Zod schema for the exact plan above.
- Use Gemini 3.5 Flash Lite as primary and Gemini 3.1 Flash Lite as backup for planning and answer generation.
- Translate the validated plan into fixed, read-only queries; never execute model-generated MongoDB stages/operators.
- Inject match ID and current cycle from server state, never from the model.
- Verify results are sufficient; refuse unsupported metrics, previous-cycle questions, unknown player names, and empty/unavailable data.
- Give the answer model only the verified query result and require it to use only those values. If both models are unavailable, return a temporary service error without fabricating an answer.

Acceptance checks:
- Top scorer, team runs, wickets, overs, run rate, named-player runs, most boundaries, and named-bowler wickets return correct stored-data results.
- “Which batter scored the most boundaries?” is explicitly tested.
- Unsupported questions and previous-cycle questions are refused.
- No raw model-generated MongoDB pipeline is executed.
- The model cannot change match ID or cycle.
- No invented numbers or player names appear.

## 11. Phase 8 — Frontend integration and product quality (M7)

**Goal:** Complete the mobile-first match experience.

Tasks:
- Build signup/login screens.
- Build match page and scoreboard.
- Build ball-by-ball feed and commentary display.
- Build prediction UI and leaderboard.
- Build chat UI.
- Build Ask the Match UI.
- Add loading, empty, disconnected, and error states.
- Add keyboard navigation, labels, and screen-reader basics.
- Test mobile layout.

Acceptance checks:
- Main flows work on a phone-sized viewport.
- UI reflects backend data, not hardcoded fake score state.
- Disconnected state is visible.
- Loading and errors are understandable.
- Keyboard focus is usable.
- Screen-reader labels exist for important controls.

## 12. Phase 9 — Integration, tests, deployment, and documentation

**Goal:** Verify the complete application on the live link.

Tasks:
- Run backend unit tests.
- Run API contract tests.
- Test WebSocket replay.
- Test prediction and moderation edge cases.
- Test all mandatory requirements on the deployed link.
- Test the live link in an incognito window.
- Test backend restart recovery, duplicate sequence protection, replay duplicate handling, and prediction cycle 2.
- Verify exact Gemini model IDs and live quotas in AI Studio.
- Confirm the host runs one always-on backend instance without autoscaling/sleep and MongoDB storage is persistent.
- Add README setup instructions.
- Verify the existing `.env.example` (created in Phase 0); do not create a duplicate.
- Document test-account instructions without publishing real secrets: create fan test accounts through public signup; create the admin only through the environment-configured admin seed (`ADMIN_EMAIL` and `ADMIN_PASSWORD`). Never put the actual admin password in README or repository files.
- Add `docs/AI_USAGE_LOG.md` with model name/ID, purpose, date checked, observed quota, test usage, and fallback outcomes; add feature status.
- Add architecture diagram, data model, and trade-offs. Include a concise, honest explanation of viewer-driven simulation and the 60-second pause decision for the evaluator.
- Check repository history for secrets.
- Confirm deployment stays available until 31 January.

Acceptance checks:
- Required endpoint names and paths are unchanged.
- Live link works without the developer being logged in.
- All mandatory features are demonstrated on the live link.
- The developer can explain reconnect, AI grounding, quota fallback, and simulator lifecycle.
- No unimplemented feature is claimed as complete.

## 13. Phase 0 deployment and test decisions

Phase 0 must record the actual hosting providers and configure: persistent MongoDB, one always-on Node backend instance, frontend origin/CORS allowlist, and environment variables. The provider is intentionally not preselected; choose based on current availability and deployment constraints rather than assuming a free host will remain awake.

Required environment variable names (values are placeholders in `.env.example`):
- `PORT`, `MONGODB_URI`, `JWT_SECRET`, `CLIENT_ORIGIN`
- `GOOGLE_AI_API_KEY` (or the exact credential required by the selected Google API integration)
- `GEMMA_COMMENTARY_MODEL_A`, `GEMMA_COMMENTARY_MODEL_B`
- `GEMINI_ASK_MODEL_PRIMARY`, `GEMINI_ASK_MODEL_BACKUP`
- `GEMINI_DECISION_MODEL` and any separate Decisions API credential if the selected SDK requires it
- `ADMIN_EMAIL`, `ADMIN_PASSWORD` for the controlled one-time admin seed only

Use Vitest for tests, Supertest for HTTP tests, and a WebSocket test client for replay/fan-out. The first admin is created by a controlled seed script; never add public admin signup.

## 14. Lower-priority work

Only after all mandatory requirements are working:
- G1: Redis pub/sub for two backend instances.
- G2: AI innings summary with three highlights.
- Bonus features.

Do not add Redis or bonus features just to make the architecture look advanced.

## 15. Current status

This is Version 2.1 of the planning document. Phase 0 local setup is working; public remote visibility/URL and hosted provider URLs remain pending external account setup.

| Phase | Status |
|---|---|
| Phase 0 — Setup | Local setup verified; pending public remote and hosted URLs |
| Phase 1 — Auth | Complete locally (8/8 tests passing); admin seed verified |
| Phase 2 — Simulator and score | Complete locally (39/39 tests passing): Match/Ball models, scoring engine, demo seed, atomic sequence, 3-second shared simulator start/stop, failure pause + restart reconstruction, admin `/simulate` route and read APIs; WebSocket broadcasting is Phase 3 |
| Phase 3 — WebSocket and replay | Complete locally (public read-only `/ws`, 250-ball ordered reconnect replay, viewer-driven start, 60-second last-viewer grace, live ball broadcasting) |
| Phase 4 — Predictions | Complete locally (fan-only over predictions, unique index, server-derived locking/scoring/cancellation/reconciliation, cumulative leaderboard, prediction WebSocket events, minimal client prediction UI; 18/18 prediction tests passing) |
| Phase 5 — Chat moderation | Complete locally (`ChatModel` compound index, 5/10s rolling rate limit, Gemini Decision 2 Decisions API fail-closed moderation, `GET`/`POST /api/matches/:id/chat`, live WS `chat` broadcast, minimal client chat UI; 7/7 backend chat tests passing, 92/92 total; live Decisions API requires `GOOGLE_AI_API_KEY` + `GEMINI_DECISION_MODEL` in `server/.env`) |
| Phase 6 — AI commentary | Complete locally (Phase 6A: independent per-ball Gemma 4 `generateContent` service, round-robin + 429 fallback across `GEMMA_COMMENTARY_MODEL_A`/`B`, max 3 attempts with 2s/5s backoff, concurrency cap 5, startup recovery, fire-and-forget WS `commentary` broadcast, minimal client ball-by-ball commentary UI; 7/7 commentary tests passing, live Gemma generation requires `GEMMA_COMMENTARY_MODEL_A`/`B` in `server/.env`) |
| Phase 7 — Ask the Match | Complete locally (Phase 6B: Dynamic Query-Plan Translator with 6 separate services, strict Zod allowlist, server-injected `matchId`/`cycle`, read-only capped queries reusing `calculateInningsStats()`, result verification, primary/backup Flash Lite fallback, `POST /api/matches/:id/ask`, minimal Ask UI; live Ask calls require `GEMINI_ASK_MODEL_PRIMARY`/`BACKUP` in `server/.env`) |
| Phase 8 — Frontend quality | Complete locally (Phase 7 UI polish: responsive mobile-first dark cricket match centre, sticky header/nav, `Scoreboard`, `CommentaryFeed`, `PredictionCard`, `LeaderboardCard`, `AskCard`, `ChatCard`, recent-balls chip strip, timestamps, example Ask questions, keyboard focus & ARIA labels; backend untouched) |
| Phase 9 — Tests and deployment | Not started |
