# Antigravity Project Instructions — Krikbuzz Live (Version 2.1)

## 1. Project purpose

Build **Krikbuzz Live**, a mobile-first live cricket match centre for the India AI Open Round 2 challenge. The app includes a live scoreboard, ball-by-ball feed, AI commentary, over predictions, leaderboard, fan chat with AI moderation, and Ask the Match.

The developer must understand and be able to explain every line of code during a 20-minute AI walkthrough.

## 2. Most important development rule

**Keep the project simple, direct, readable, and easy to explain.**

- Prefer small, clearly named functions.
- Prefer straightforward `if/else`, loops, and `async/await`.
- Avoid clever one-liners, deeply nested callbacks, unnecessary generics, and complex abstractions.
- Do not introduce design patterns, frameworks, libraries, services, or infrastructure without a clear requirement.
- Do not make code shorter at the cost of readability.
- Do not create a generic engine when a normal function is enough.
- Keep files organised by feature and give each file one clear responsibility.
- Add comments only where they explain a non-obvious decision.
- Do not duplicate logic unnecessarily, but do not build complicated abstractions just to remove a few repeated lines.
- Use TypeScript types that make the data understandable. Avoid `any` unless there is a clear reason.
- Handle errors explicitly. Do not silently swallow errors.

When choosing between two designs, choose the simplest design that correctly satisfies the brief.

## 3. Work in phases — do not build everything at once

Read these documents before changing code:

1. `docs/PRD.md`
2. `docs/DB_SCHEMA.md`
3. `docs/API_SPEC.md`
4. `docs/IMPLEMENTATION_PLAN.md`

Only implement the phase the developer explicitly asks to start. Do not automatically continue to the next phase.

Before implementing a phase:
1. Explain the goal in plain English.
2. List the files that will be created or changed.
3. Explain the simple data flow.
4. Identify any conflict with the competition brief.
5. Wait for approval if the developer asked to discuss or approve the design first.

After a phase:
1. Run the relevant tests.
2. Explain what works and what remains.
3. Update the implementation checklist.
4. Do not claim a requirement is complete unless it has been tested.

## 4. Agreed technology direction

Use this simple single-backend architecture unless the developer explicitly approves a change:

- Frontend: React + TypeScript (mobile-first).
- Backend: Node.js + Express + TypeScript.
- Database: MongoDB with Mongoose.
- Live transport: native WebSocket using the `ws` package, exposed at the required `/ws` path.
- Authentication: JWT bearer token and hashed passwords.
- Validation: Zod for request bodies and AI query plans.
- AI: Google Gemini API / Gemini Decisions API.
- No NVIDIA API in the current plan.
- No Redis in the initial implementation. Redis pub/sub is an optional good-to-have only if a second backend instance is actually introduced.

Use the exact mandatory endpoint paths and WebSocket contract in `docs/API_SPEC.md`. The API spec adds two read-only endpoints needed by the UI; do not remove or rename any required competition endpoint. Do not replace native WebSocket with Socket.IO.

## 5. Agreed AI model plan

Keep model names configurable in environment variables. Do not hardcode model IDs throughout the code.

| Purpose | Selected model |
|---|---|
| Commentary pool A | Gemma 4 26B |
| Commentary pool B | Gemma 4 31B |
| Ask the Match primary | Gemini 3.5 Flash Lite |
| Ask the Match backup | Gemini 3.1 Flash Lite |
| Chat moderation | Gemini Decision 2 through the Decisions API |

The developer's AI Studio dashboard previously showed:
- Gemma 4 26B: 14,400 requests/day
- Gemma 4 31B: 14,400 requests/day
- Gemini 3.5 Flash Lite: 500 requests/day
- Gemini 3.1 Flash Lite: 500 requests/day
- Gemini Decision 2: 10,000 requests/day

These are dashboard observations, not permanent guarantees. Verify the current project quota and exact model IDs in AI Studio before deployment. One API key can be used for multiple models in the same project if the models are enabled for that project.

Do not add NVIDIA, Groq, OpenAI, embedding models, or another provider unless the developer approves the change. The current design does not require embeddings for Ask the Match.

## 6. Simulator behaviour — agreed viewer-driven design

The developer chose **viewer-driven simulation** to avoid using AI quota when nobody is watching:

1. The first viewer who opens/connects to the demo match starts the simulator.
2. One shared simulator runs for the match, not one simulator per viewer.
3. It generates one delivery every 3 seconds.
4. All viewers receive the same delivery stream.
5. When the last viewer disconnects, wait 60 seconds.
6. If nobody reconnects during that period, pause the simulator.
7. Save the match state and sequence in MongoDB.
8. On the next viewer connection, resume from the saved state. Do not reset the sequence.

Prevent duplicate starts with a simple server-side running flag/lock for the single backend instance. Count active WebSocket connections, not just distinct user IDs, because one user may have multiple tabs.

**Competition interpretation:** The developer has explicitly confirmed that the simulator only needs to run while viewers are watching. The deployed website itself must remain accessible for the evaluation period; this does not require background ball generation with zero viewers. Do not reopen this decision or describe it as unresolved. Keep the lifecycle simple and implement the agreed 60-second grace period.

The admin-only `POST /api/matches/:id/simulate` endpoint must be implemented. It should start the same shared simulator and must not create a second simulator if one is already running. Once Phase 3 connection tracking exists, every call to the shared `startSimulator()` function must also schedule the 60-second pause check when the active WebSocket connection count is zero. This applies equally to admin start and viewer-driven start; a new viewer cancels the pending pause.

## 7. Live delivery and AI commentary rules

For every generated ball:

1. Allocate the next global sequence with atomic `$inc` on the Match document.
2. Insert the Ball document. A failed insert may leave a harmless sequence gap; never reuse a sequence.
3. Update the Match score snapshot from the saved ball.
4. Broadcast the ball to connected viewers only after both the Ball insert and snapshot update succeed.

If the snapshot update fails after the Ball insert, pause the simulator immediately and do not broadcast yet. Reconcile the Match snapshot from persisted balls before accepting another simulator tick or serving a replay that depends on the stale snapshot. Never continue generating deliveries from stale Match state.
4. Start AI commentary generation asynchronously. Do not wait for the AI response before broadcasting the ball.
5. Save the AI commentary on that ball and send a separate commentary update.
6. If AI is temporarily unavailable, leave the commentary pending and retry in a controlled way. Never stop the live scoreboard.
7. Never present a rule-based fallback as AI-generated commentary.

Each ball must have at most one accepted commentary result. Use the match ID and ball sequence as the unique identity for the commentary job. Keep retries limited; avoid retry loops.

The commentary prompt must use only the current ball's stored data. Do not give the commentary model invented match history or unstored statistics.

## 8. Ask the Match safety and accuracy

Use the previously agreed **Dynamic Query-Plan Translator** approach, but keep each step small and understandable:

1. Gemini converts the question into a small JSON query plan.
2. Zod validates the plan against an allowlist.
3. Normal TypeScript code translates the allowed plan into a safe MongoDB query/aggregation.
4. Execute read-only queries against stored match data.
5. Give only the query results to the answer model.
6. If the stored data cannot answer the question, return a clear refusal.

Important:
- Never execute raw MongoDB pipelines supplied by the model.
- Never allow model-provided `matchId`; take it from the route and server context.
- Do not allow write stages or arbitrary MongoDB operators.
- Keep query limits and execution time limits.
- Cricket rules and meanings are implemented in normal backend code, not guessed by the LLM.
- No embeddings are required for the initial Ask the Match feature.

## 9. Chat moderation

For chat messages:
1. Authenticate the user.
2. Enforce the limit of 5 messages per user per 10 seconds.
3. Send the message to Gemini Decision 2 for moderation.
4. Apply the agreed moderation decision rules.
5. If allowed, save and broadcast the message.
6. If blocked, return HTTP 422 and do not save or broadcast it.
7. If moderation cannot be completed, fail closed: temporarily reject the message rather than publishing unmoderated content.

Keep the moderation rules clear. Do not automatically block ordinary cricket criticism or harmless disagreement.

## 10. Security and quality

- Never commit API keys, JWT secrets, database credentials, or real passwords.
- Provide `.env.example` with placeholder values only.
- Signup always creates a `fan`; never allow a client to choose `admin`.
- Admin accounts must be created through a controlled seed/setup process.
- Validate all user input on the server.
- Do not trust roles, scores, prediction locks, points, or moderation results sent by the browser.
- Use parameterised/allowlisted database operations.
- Keep error responses useful but do not expose secrets or stack traces.
- Add tests for score rules, prediction scoring/locking, authentication/roles, replay order, and moderation behaviour.

## 11. Competition contract

Preserve all mandatory API paths and response shapes from the competition brief exactly. The additive read endpoints explicitly listed in `docs/API_SPEC.md` are permitted.

Mandatory requirements:
- M1: Authentication and server-enforced fan/admin roles.
- M2: Stored sequenced deliveries and correct score calculation.
- M3: WebSocket fan-out within one second and ordered reconnect replay.
- M4: Over predictions, locking, scoring, and leaderboard.
- M5: Realtime chat, rate limit, and AI moderation returning HTTP 422 for blocked abuse.
- M6(a): One line of AI commentary for every ball, based only on ball data, without blocking the live feed.
- M6(b): Ask the Match answers from stored data only and refuses unanswerable questions.
- M7: Responsive mobile UI, loading/empty/error states, keyboard and screen-reader basics.

Good-to-have:
- G1: Redis pub/sub for two backend instances.
- G2: AI innings summary with three highlights.

Do not spend time on G1 or G2 before all mandatory requirements work.

## 12. How Antigravity should communicate

Use plain English. Explain technical terms briefly. Do not overwhelm the developer with several alternative architectures unless a real decision is required.

When a requirement is ambiguous:
- state what is ambiguous;
- explain the simplest safe interpretation;
- identify any scoring risk;
- ask one clear question if a decision is required.

Never claim that the app is complete just because code was generated. Verify it.


## 13. Version 2 decisions that must be followed

These decisions resolve the document review. Do not silently change them during implementation.

### WebSocket access
- `GET /ws?matchId=demo&since=<seq>` is public and read-only. No JWT is required to watch the live match or receive ball/commentary/chat/prediction broadcasts. This keeps browser-native WebSocket simple and permits direct evaluator connections.
- WebSocket clients cannot submit chat, predictions, or admin commands. Those actions use authenticated REST endpoints. Roles are never accepted from query parameters.

### Demo cycles and sequence
- Add integer `cycle` to Match, Ball, and Prediction. It starts at 1 and increments after the second innings ends.
- `seq` remains strictly increasing for the lifetime of the match and is never reset. All cycle-specific statistics, predictions, and over lookups are scoped to `cycle`.
- Prediction uniqueness is `{ matchId, cycle, innings, over, userId }`. The leaderboard is cumulative across all cycles; it sums every scored prediction for the match.

### Simulator phase boundary
- Phase 2 builds the simulator engine, score calculation, persistence, and idempotent admin start hook. It does not depend on WebSocket connections.
- Phase 3 adds the WebSocket connection registry and wires first-viewer start plus the 60-second last-viewer pause/resume lifecycle.
- The admin endpoint calls the same start function. In Phase 3, if there are no viewers, the shared start function schedules the normal 60-second grace/pause rule; a viewer connection cancels the pending pause.

### Match lifecycle
- A T20 innings ends at 120 legal balls or 10 wickets, whichever happens first. Wides/no-balls do not count as legal balls; byes/leg-byes do.
- After innings 1 ends, start innings 2 on the next simulator tick. After innings 2 ends, increment `cycle`, reset innings state to innings 1, and continue. The global sequence is not reset.
- The demo match status is `scheduled` before its first ball and `live` thereafter. Pausing the simulator does not change the match status back to `scheduled`. The looping demo does not become `completed`.

### Predictions
- At innings start, over 1 is opened. The first delivery is scheduled 3 seconds after the simulator starts (not immediately), giving viewers a prediction window for over 1. As soon as the first delivery of an over is accepted, that over locks and the next over becomes the only eligible prediction over (unless the innings has ended). No predictions for farther-future overs.
- Over runs include all `totalRuns`, including extras. An over completes after six legal balls, regardless of the number of illegal deliveries. Score predictions immediately after the sixth legal ball. If the innings ends before six legal balls are completed in that over, cancel its prediction with zero points and broadcast `prediction:cancelled` with `{cycle, innings, over, reason: "innings_ended"}`.

### Ask the Match query-plan allowlist
The planner may return only this strict JSON shape (no additional keys):

```json
{
  "supported": true,
  "metric": "team_runs | team_wickets | legal_balls | overs | run_rate | top_scorer | player_runs | most_boundaries | bowler_wickets",
  "innings": "current | 1 | 2 | both",
  "playerName": null,
  "limit": 1
}
```

For unsupported questions it returns `{ "supported": false }`. `playerName` is required only for `player_runs` and `bowler_wickets`; otherwise it must be null. `limit` is 1–5 and is used only for ranking metrics. All queries are restricted to the current `cycle`; questions about previous cycles are refused. `current` means the match's current innings. `both` returns separate innings results, not a combined total. Allowed metrics are exactly those listed above. No model-provided collection, field, operator, match ID, cycle, sort expression, or MongoDB stage is accepted.

Definitions: `most_boundaries` counts balls with `isBoundary=true` (the simulator sets this only when the batter actually hits a four or six to the boundary; overthrows do not count). `bowler_wickets` counts only wickets where `countsAsBowlerWicket=true`; run-outs are excluded. The backend, not the model, calculates all cricket values.

### Additional read endpoints
- `GET /api/matches/:id` returns the current match snapshot for the scoreboard, including the derived `predictionOpenOver` (or null when the innings has ended).
- `POST /api/matches/:id/predictions` accepts only `{ "bucket": "0-5" | "6-10" | "11+" }`; the server derives cycle, innings, and over from current state.
- `GET /api/matches/:id/chat?beforeCreatedAt=<ISO-date>&beforeId=<chat-id>&limit=50` returns the newest accepted messages when no cursor is supplied; each page is returned oldest-to-newest. Older-page cursors use both timestamp and ID to avoid skipping messages with equal timestamps.
These are additive; all mandatory endpoint paths remain unchanged.

### Replay and payloads
- The WebSocket ball event and REST ball object use the same documented ball fields. Replayed balls include `commentary` and `commentaryStatus` so reconnecting clients do not miss commentary that was generated while disconnected. Commentary updates are applied idempotently by `{cycle, seq}`; the latest status for a ball wins.
- Server replay reads in internal batches of 250, sends all missed balls in ascending `seq`, and holds live events for that connection until replay catches up. It must not silently truncate replay. The under-one-second target applies to live fan-out, not a long historical replay.
- Client ignores duplicate `seq` values at or below its last processed sequence.

### Persistence and recovery
- Allocate `seq` with an atomic `$inc` on the Match document before inserting the Ball. A failed insert may leave a harmless sequence gap; sequence values must never be reused.
- Use this write order for every delivery: atomic `$inc` of `Match.lastSeq` → insert Ball → update Match score/lifecycle snapshot → broadcast. Do not broadcast if the Ball insert or snapshot update fails. A sequence gap after a failed insert is allowed.
- On startup, reconstruct canonical `cycle`, `currentInnings`, runs, wickets, legal balls, run rate, and prediction-open state by processing persisted balls in ascending `seq` across the whole match, not just the Match's possibly stale cycle. For each innings, count legal balls and wickets; when 120 legal balls or 10 wickets are reached, advance from innings 1 to innings 2, or from innings 2 to the next cycle's innings 1. This reconstruction is idempotent: it derives the next active state from the stored delivery history and never applies a transition twice. Preserve `lastSeq` as the maximum of its stored value and the highest persisted ball sequence. Clear stale `simulatorRunning`; start only when a viewer connects or admin calls the endpoint. Do not add transactions for the initial version.
- One backend process only. Disable autoscaling/multiple backend replicas until G1 is deliberately implemented. Use persistent MongoDB and a host that does not sleep during the evaluation period.

### Commentary retry policy
- Round-robin the two configured Gemma models. If a call fails with quota/rate-limit/provider error, try the other model. Maximum three total attempts per ball, with short backoff (2 seconds then 5 seconds) and a concurrency cap of five jobs. Persist `commentaryAttempts` on the Ball and increment it before each provider attempt; retry only while it is below 3. Mark the ball `failed` when the third attempt fails. The attempt cap must survive backend restarts.
- Persist `pending`, `ready`, or `failed`; retry pending records on startup with low concurrency. Never create duplicate accepted commentary for the same `{matchId, seq}`. A provider outage may leave a ball `failed`; report this honestly in feature status and logs. Never block the ball event.

### Moderation and chat history
- Rate limiting is checked before moderation. A blocked message consumes a rate-limit slot. If Decisions API is unavailable, return 503 and do not save/broadcast.
- Chat history contains accepted messages only. Public WebSocket broadcast is read-only; sending still requires authenticated REST.

### Testing and deployment choices
- Use Vitest for unit/integration tests and Supertest for HTTP endpoint tests; use a real WebSocket test client for replay tests.
- Create the first admin through a controlled seed script using `ADMIN_EMAIL` and `ADMIN_PASSWORD` environment variables; never expose public admin signup.
- Deployment provider is not preselected. Choose one always-on Node hosting target and one persistent MongoDB provider in Phase 0; document the actual providers and URLs in README. Configure CORS with the exact frontend origin.
- Keep model IDs and API credentials in environment variables. Verify exact model IDs and current quotas in AI Studio before deployment.
