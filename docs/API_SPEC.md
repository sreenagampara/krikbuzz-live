# API Specification — Krikbuzz Live (Version 2.1)

**Base URL:** `/api`  
**Authentication:** Bearer JWT where specified  
**Live transport:** Native WebSocket at `/ws`  
**Rule:** Keep the required paths and response contracts exactly as written in the competition brief.

## 1. Standard behaviour

- JSON request and response bodies.
- Validate request bodies on the server.
- Use meaningful HTTP status codes.
- Do not expose password hashes, API keys, stack traces, or internal provider errors.
- Protected routes require `Authorization: Bearer <token>`.
- Public signup always creates a `fan`.
- Admin permissions are checked on the server.

## 2. Health

### `GET /api/health`

Response `200`:

```json
{
  "status": "ok"
}
```

## 3. Authentication

### `POST /api/auth/signup`

Request:

```json
{
  "email": "fan@example.com",
  "password": "strong-password",
  "name": "Cricket Fan"
}
```

Success `201`:

```json
{
  "token": "<jwt>",
  "user": {
    "id": "<user-id>",
    "name": "Cricket Fan",
    "email": "fan@example.com",
    "role": "fan"
  }
}
```

Rules:
- Validate name, email, and password.
- Hash the password before saving.
- Reject duplicate email addresses.
- Ignore/reject any client-supplied role. Signup always creates a fan.

### `POST /api/auth/login`

Request:

```json
{
  "email": "fan@example.com",
  "password": "strong-password"
}
```

Success `200`:

```json
{
  "token": "<jwt>",
  "user": {
    "id": "<user-id>",
    "name": "Cricket Fan",
    "email": "fan@example.com",
    "role": "fan"
  }
}
```

Invalid credentials: `401`.

## 4. Matches

### `GET /api/matches`

Returns available matches. The initial application has the `demo` match.

Example response:

```json
{
  "matches": [
    {
      "id": "demo",
      "teamA": "India",
      "teamB": "Australia",
      "status": "scheduled"
    }
  ]
}
```

### `GET /api/matches/:id` — current match snapshot (additive)

Returns the current state needed to render the scoreboard.

Example `200`:

```json
{
  "match": {
    "id": "demo", "teamA": "India", "teamB": "Australia",
    "status": "live", "cycle": 2, "currentInnings": 1,
    "runs": 42, "wickets": 1, "legalBalls": 31,
    "overs": "5.1", "runRate": 8.13, "lastSeq": 271,
    "predictionOpenOver": 6,
    "simulatorRunning": true
  }
}
```

Unknown match ID: `404`. `status` is `scheduled` before the first delivery and `live` thereafter; the looping demo never becomes `completed`. `overs` is a display string derived from legal balls, not a decimal number.

### `GET /api/matches/:id/balls?since=<seq>`

Returns every stored ball after the supplied sequence, in ascending order. Each ball includes the same core fields as the WebSocket ball event, plus `createdAt`.

Example:

```json
{
  "balls": [
    {
      "seq": 101, "cycle": 1, "innings": 1, "over": 17,
      "deliveryInOver": 1, "legalBallNumber": 97,
      "batter": "Batter A", "bowler": "Bowler A",
      "runsOffBat": 4, "extraType": null, "extraRuns": 0,
      "totalRuns": 4, "isLegal": true, "isWicket": false,
      "wicketType": null, "playerOut": null,
      "isBoundary": true, "countsAsBowlerWicket": false,
      "commentary": "A well-placed shot finds the boundary.",
      "commentaryStatus": "ready",
      "createdAt": "2026-12-26T12:00:00.000Z"
    }
  ]
}
```

Rules:
- `since` is a non-negative integer; default to `0` if omitted.
- Return balls where `seq > since`.
- Sort ascending by `seq`.
- The response must include all missed balls, not only the latest ball.
- Use pagination only if it preserves a clear way to retrieve every missed ball in order. For the initial demo match, keep the implementation straightforward.

## 5. Predictions

### `POST /api/matches/:id/predictions`

Authentication required.

Request:

```json
{
  "bucket": "6-10"
}
```

Allowed bucket values: `0-5`, `6-10`, `11+`.

Success `201`:

```json
{
  "prediction": {
    "matchId": "demo",
    "cycle": 2,
    "innings": 1,
    "over": 5,
    "bucket": "6-10",
    "points": 0,
    "status": "submitted"
  }
}
```

Rules:
- Derive `userId` from the JWT, never from the request body.
- The request contains only `bucket`. The server derives `cycle`, `innings`, and `over` from the current Match and simulator state.
- At innings start, over 1 is open for prediction. The first delivery is scheduled 3 seconds after simulator start, not immediately, so viewers have a submission window.
- Only the next not-yet-started over is eligible. Do not accept farther-future overs.
- Reject a prediction if the over has already started/locked.
- Reject a second prediction for the same user, match, cycle, innings, and over.
- The database unique index is the final duplicate protection.

Suggested errors:
- `400` invalid input.
- `401` unauthenticated.
- `409` prediction already submitted or over locked.

### `GET /api/matches/:id/predictions/me` — current user's open-over prediction (additive)

Authentication required. Returns the authenticated user's prediction for the match's current `cycle`, `currentInnings`, and `predictionOpenOver`, or `null` if none exists (or if no over is open). Used to restore prediction state after page reload or reconnect.

Success `200`:

```json
{
  "prediction": {
    "matchId": "demo",
    "cycle": 2,
    "innings": 1,
    "over": 5,
    "bucket": "6-10",
    "points": 0,
    "status": "submitted"
  }
}
```

### `GET /api/matches/:id/leaderboard`

Returns users ordered by total prediction points for the entire demo match, across all cycles, highest first. The leaderboard is cumulative and does not reset when a new cycle starts.

Example:

```json
{
  "leaderboard": [
    {
      "userId": "<user-id>",
      "name": "Cricket Fan",
      "points": 30
    }
  ]
}
```

## 6. Fan chat

### `GET /api/matches/:id/chat?beforeCreatedAt=<ISO-date>&beforeId=<chat-id>&limit=50` — chat history (additive)

Authentication required. Returns accepted messages only. Default `limit` is 50; maximum is 100. With no cursor, return the most recent `limit` messages, ordered oldest-to-newest within the response. For the next older page, pass both `beforeCreatedAt` and `beforeId` from the oldest message in the current response. Apply the strict compound condition `(createdAt < beforeCreatedAt) OR (createdAt = beforeCreatedAt AND _id < beforeId)`, query newest-first, limit the result, then reverse it before responding. This prevents skipped or duplicated messages when timestamps are equal. Unknown match ID: `404`.

Example:

```json
{ "messages": [{ "id": "<chat-id>", "userId": "<user-id>", "userName": "Cricket Fan", "text": "Great shot!", "createdAt": "2026-12-26T12:00:00.000Z" }] }
```

The `beforeCreatedAt` and `beforeId` values are both required when requesting an older page; supplying only one returns `400`.

### `POST /api/matches/:id/chat`

Authentication required.

Request:

```json
{
  "text": "Great shot!"
}
```

Success `201`:

```json
{
  "message": {
    "id": "<chat-id>",
    "matchId": "demo",
    "userId": "<user-id>",
    "userName": "Cricket Fan",
    "text": "Great shot!",
    "createdAt": "2026-12-26T12:00:00.000Z"
  }
}
```

Rules:
- Maximum 5 messages per user in a rolling 10-second window.
- Run Gemini Decision 2 moderation before saving.
- If blocked, return `422` and do not save or broadcast.
- If moderation service is unavailable, temporarily reject the message rather than publishing unmoderated content.
- A successful message is saved and broadcast to match viewers.

Suggested errors:
- `401` unauthenticated.
- `422` message blocked by moderation.
- `429` rate limit exceeded.
- `503` moderation temporarily unavailable.

## 7. Ask the Match

### `POST /api/matches/:id/ask`

Authentication required.

Request:

```json
{
  "question": "Who is the top scorer?"
}
```

Success `200`:

```json
{
  "answer": "The top scorer is <player>, with <runs> runs."
}
```

If the data cannot answer the question, return a clear answer such as:

```json
{
  "answer": "I can't answer that from the match data currently available."
}
```

Rules:
- Use the Dynamic Query-Plan Translator described in `PRD.md` and `IMPLEMENTATION_PLAN.md`.
- The model may propose only a constrained JSON plan.
- Validate the plan before building a MongoDB query.
- Never execute raw model-generated MongoDB pipelines.
- The match ID comes from the URL/server context.
- Use stored data only. Do not use general model knowledge to fill missing match statistics.
- Use Gemini 3.5 Flash Lite as primary and Gemini 3.1 Flash Lite as backup.

If both Ask models are unavailable, return HTTP `503` with `{ "error": "Ask the Match is temporarily unavailable" }`; do not fabricate an answer. The planner must return exactly one of these strict JSON objects (unknown keys are rejected):

```json
{ "supported": false }
```

```json
{ "supported": true, "metric": "team_runs", "innings": "current", "playerName": null, "limit": 1 }
```

Allowed metrics: `team_runs`, `team_wickets`, `legal_balls`, `overs`, `run_rate`, `top_scorer`, `player_runs`, `most_boundaries`, `bowler_wickets`. Allowed innings: `current`, `1`, `2`, `both`; `both` returns separate innings results. All plans are scoped to the current cycle, which is injected by the server. `playerName` is required only for `player_runs` and `bowler_wickets`; otherwise null. `limit` is 1–5 only for ranking metrics (`top_scorer`, `most_boundaries`); otherwise 1. Ties are returned.

## 8. Admin simulation endpoint

### `POST /api/matches/:id/simulate`

Admin authentication required.

Purpose: start the one shared simulator for the selected match. This endpoint must be idempotent: if the simulator is already running, do not create another timer or simulator.

Success example:

```json
{
  "status": "running",
  "matchId": "demo"
}
```

Non-admin users receive `403`.

The endpoint starts the same simulator used by the viewer connection lifecycle. It must not create a separate simulation process. In Phase 3, the shared start function checks the active WebSocket connection count: if it is zero, it schedules the same 60-second pause check used after the last viewer disconnects. A viewer connecting during the grace period cancels the pending pause. This rule applies when an admin starts the simulator with no viewers; it must not run indefinitely without viewers.

## 9. WebSocket contract

### Connection

Connect to:

```text
/ws?matchId=demo&since=100
```

Authentication and permissions:
- The WebSocket is public and read-only. No JWT is required to watch the match or receive events. This is intentional: browser-native WebSocket cannot set an Authorization header, and the evaluator must be able to connect directly using the documented URL.
- WebSocket clients cannot submit messages or privileged commands. Prediction, chat, Ask, and admin simulation remain authenticated REST actions.
- Never accept a role or write command from the query string.

The server tracks each active WebSocket connection. The first viewer starts the shared simulator. Additional viewers join the same match stream. Count connections, not distinct user IDs.

### Ball event

Every delivery is sent as a JSON message:

```json
{
  "type": "ball",
  "seq": 101,
  "ball": {
    "cycle": 1,
    "innings": 1,
    "over": 17,
    "deliveryInOver": 1,
    "legalBallNumber": 97,
    "batter": "Batter A",
    "bowler": "Bowler A",
    "runsOffBat": 4,
    "extraType": null,
    "extraRuns": 0,
    "totalRuns": 4,
    "isLegal": true,
    "isWicket": false,
    "wicketType": null,
    "playerOut": null,
    "isBoundary": true,
    "countsAsBowlerWicket": false,
    "commentary": null,
    "commentaryStatus": "pending"
  }
}
```

The `seq` value is a strictly increasing integer for the whole match.

### Commentary event

Commentary is sent separately after the AI response is ready:

```json
{
  "type": "commentary",
  "seq": 101,
  "commentary": "A well-placed shot finds the boundary.",
  "commentaryStatus": "ready"
}
```

The commentary event refers to the same `{cycle, seq}` ball identity. It must not delay the `ball` event. Send an event when status becomes `ready` or `failed`; on failure, `commentary` is null and `commentaryStatus` is `failed`. Clients apply commentary updates idempotently by `{cycle, seq}` and keep the latest status received for that ball, including when an update overlaps with replay.

### Chat event

```json
{
  "type": "chat",
  "message": {
    "id": "<chat-id>",
    "userId": "<user-id>",
    "userName": "Cricket Fan",
    "text": "Great shot!",
    "createdAt": "2026-12-26T12:00:00.000Z"
  }
}
```

Only accepted, saved messages are broadcast.

### Prediction events

Use simple event names and JSON payloads:

- `prediction:opened`
- `prediction:locked`
- `prediction:result`
- `prediction:cancelled`
- `leaderboard:updated`

Payloads:

```json
[
  { "type": "prediction:opened", "cycle": 2, "innings": 1, "over": 5 },
  { "type": "prediction:locked", "cycle": 2, "innings": 1, "over": 5 },
  { "type": "prediction:result", "cycle": 2, "innings": 1, "over": 5, "overRuns": 8, "actualBucket": "6-10", "scoredAt": "2026-12-26T12:00:00.000Z" },
  { "type": "prediction:cancelled", "cycle": 2, "innings": 1, "over": 6, "reason": "innings_ended" },
  { "type": "leaderboard:updated" }
]
```

At innings start, over 1 is opened. The first delivery is scheduled 3 seconds after simulator start (not immediately), leaving a prediction window for over 1. The first accepted delivery locks that over and opens the next over for predictions, unless the innings has ended. An over is complete after six legal balls. Scoring occurs immediately after the sixth legal ball. If the innings ends, all unscored predictions in that innings are cancelled and receive zero points. Broadcast one `prediction:cancelled` event for each cancelled over with `{cycle, innings, over, reason: "innings_ended"}`; this event has no `overRuns`, `actualBucket`, or `scoredAt`. The leaderboard sums points across all cycles.

### Reconnect and replay ordering

When a client reconnects with `since=N`:

1. Validate the connection and match ID.
2. Subscribe the connection to the match.
3. Read stored balls with `seq > N` in ascending order, internally in batches of 250 until caught up.
4. Send every missed ball before sending new live ball events to that connection. Replayed ball objects include their current `commentary` and `commentaryStatus`, so commentary generated while the client was away is not lost.
5. While replay runs, hold new live ball events for that connection; after replay, flush held events in ascending sequence order and discard duplicates already replayed. Then send live events normally. Keep this implementation local to the WebSocket connection; do not introduce a message broker for the single-instance version.

Chat history and prediction state are loaded through their REST endpoints/snapshot; the server does not replay old chat or prediction events through the WebSocket.

The client should also ignore a ball if its `seq` is less than or equal to its last processed sequence. This is a final duplicate safeguard, not a replacement for correct server replay ordering. The under-one-second fan-out target applies to live events, not historical replay. Replay must never be silently truncated.

### Disconnect

When a WebSocket disconnects:
- remove that connection from the active viewer count;
- if no viewers remain, start the 60-second grace period;
- if a viewer reconnects before the grace period ends, cancel the pending pause;
- after 60 seconds with no viewers, pause the simulator.

## 10. Additional contract rules

- Unknown match IDs return `404` with `{ "error": "Match not found" }`.
- `since` must be a non-negative integer; invalid values reject the WebSocket upgrade with HTTP `400`. Unknown match IDs reject the upgrade with HTTP `404`. The JSON error-body convention applies to ordinary HTTP responses; WebSocket handshake failures may be represented by the host/runtime's upgrade rejection response.
- Prediction requests contain only `bucket`; the server derives cycle, innings, and over from current state.
- Demo innings end at 120 legal balls or 10 wickets. After innings 1, switch to innings 2; after innings 2, increment cycle and restart innings 1.
- The match is `scheduled` before the first ball and `live` after the first ball. A viewer-driven pause does not change match status. The looping demo uses only `scheduled` and `live`; it does not transition to `completed`.
- For every ball, allocate sequence with atomic `$inc`, insert the Ball, update the Match snapshot/lifecycle state, then broadcast. Do not broadcast if either persistence step fails. If the snapshot update fails after the Ball insert, pause the simulator and reconcile from persisted balls before generating another delivery or serving state-dependent replay.
- Startup recovery processes all persisted balls in ascending sequence order to derive canonical cycle and innings state, then rebuilds the active score snapshot and prediction-open state. It preserves `lastSeq` as the maximum stored value and clears stale simulator-running state. This derivation must be idempotent across crashes during innings/cycle transitions.

## 11. Error response convention

Use a consistent simple shape:

```json
{
  "error": "A short explanation"
}
```

Do not expose internal provider messages, secrets, stack traces, or database details.
