# Product Requirements Document — Krikbuzz Live (Version 2.1)

**Project:** Krikbuzz Live  
**Competition:** India AI Open — Round 2, Full Stack Developer  
**Document status:** Initial agreed product plan  
**Primary goal:** Build a working, explainable live cricket match centre that satisfies the competition's required API and feature checklist.

## 1. Product overview

Krikbuzz Live is a mobile-first cricket match centre for a simulated T20 demo match with ID `demo`.

A fan can:
- view the live scoreboard;
- follow every delivery in a ball-by-ball feed;
- read one AI-generated commentary line for every ball;
- predict the runs scored in the next over;
- view a live leaderboard;
- chat with other fans;
- ask questions about the match and receive answers grounded in stored data.

The project is being built by one developer using Antigravity. The code must be simple enough for the developer to understand and explain during the competition's 20-minute AI walkthrough.

## 2. Product principles

1. **Simple first:** use the smallest understandable implementation that satisfies the requirement.
2. **Readable code:** direct functions, clear names, simple control flow, and limited abstraction.
3. **Correct data:** scores, overs, predictions, and answers must come from stored ball data.
4. **Live feed first:** a slow AI provider must never delay a ball reaching viewers.
5. **Server authority:** the server decides scores, roles, prediction locks, points, and moderation.
6. **Explainability:** the developer must be able to explain every important file and design decision.
7. **Phased delivery:** finish and test one phase before starting the next.

## 3. Target users and roles

### Fan
A fan can:
- sign up and log in;
- view the demo match;
- receive live balls and commentary;
- replay missed balls after reconnecting;
- submit one prediction per over;
- view the leaderboard;
- send chat messages;
- ask match-related questions.

### Admin
An admin has fan capabilities and can also call the protected simulation endpoint. Admin status is assigned through a controlled server-side setup process. Public signup must never allow a user to select the admin role.

## 4. Main user experience

### Live match
The match page displays:
- team names and innings;
- runs and wickets;
- overs based on legal deliveries only;
- run rate;
- latest ball and ball-by-ball history;
- AI commentary associated with each ball;
- connection/loading/error status.

The demo is a simulated T20 match. Each innings ends after 120 legal balls or 10 wickets, whichever happens first. After two innings, the match starts a new cycle. The cycle number increments, innings state resets, and the global ball sequence continues increasing forever.

### Predictions
Before each over begins, a fan can choose one bucket for the runs in the next over:
- `0-5`
- `6-10`
- `11+`

The prediction locks when the first delivery of that over is accepted by the simulator. At innings start, over 1 is open. The first delivery is scheduled 3 seconds after the simulator starts (not immediately), giving viewers time to submit an over-1 prediction. A fan can submit only one prediction for a given match cycle, innings, and over. The client submits only the bucket; the server derives cycle, innings, and over from authoritative state.

Scoring after the over:
- correct bucket: 10 points;
- adjacent bucket: 3 points;
- otherwise: 0 points.

The leaderboard shows accumulated points across all demo cycles; it does not reset when a new cycle starts.

### Fan chat
Fans can send messages in the match room. The server enforces a limit of 5 messages per user in 10 seconds. Gemini Decision 2 classifies messages for moderation. A blocked message returns HTTP 422 and is not stored or broadcast.

### Ask the Match
A fan can ask questions such as:
- Who is the top scorer?
- How many runs did the team score in the current innings?
- How many wickets have fallen?
- Which batter scored the most boundaries?

The answer must be based on stored match data. If the available data cannot answer a question, the API must clearly say it cannot answer. The model must not invent scores, player names, or statistics.

## 5. Simulator lifecycle decision

The developer selected **viewer-driven simulation**:

1. The first viewer connecting to match `demo` starts the simulator.
2. There is only one simulator for the match, regardless of the number of viewers.
3. It creates one delivery every 3 seconds.
4. Every connected viewer receives the same live stream.
5. When the last viewer disconnects, a 60-second grace period begins.
6. If nobody reconnects, the simulator pauses.
7. Match state and the last sequence are stored in MongoDB.
8. When a viewer returns, the simulator resumes from the saved state and sequence.

The admin simulation endpoint starts this same simulator and must be idempotent.

### Competition interpretation — confirmed

The developer has confirmed that the simulator only needs to generate deliveries while at least one viewer is watching. The first viewer starts it; after the last viewer disconnects, it waits 60 seconds and then pauses. A returning viewer resumes the saved state. The public website itself must remain accessible throughout the competition evaluation period. This does not require the simulator to generate balls in the background when nobody is viewing. This is the agreed requirement, not an unresolved decision.

## 6. AI model plan

Use Google AI Studio models already selected by the developer. Keep exact model IDs in environment configuration and verify them in the live project before deployment.

| Feature | Model |
|---|---|
| Ball commentary pool A | Gemma 4 26B |
| Ball commentary pool B | Gemma 4 31B |
| Ask the Match primary | Gemini 3.5 Flash Lite |
| Ask the Match backup | Gemini 3.1 Flash Lite |
| Chat moderation | Gemini Decision 2 / Decisions API |

The developer's dashboard previously showed the following daily limits: Gemma 4 26B — 14,400 RPD; Gemma 4 31B — 14,400 RPD; Gemini 3.5 Flash Lite — 500 RPD; Gemini 3.1 Flash Lite — 500 RPD; Gemini Decision 2 — 10,000 RPD. These are observed project limits, not guaranteed permanent quotas.

No NVIDIA API is planned. Do not add other providers without approval.

### Commentary behaviour
- Each stored ball gets one AI commentary line.
- The ball is saved and broadcast before waiting for AI.
- Commentary is generated asynchronously from the current ball's data only.
- Commentary is saved against the ball and sent as a separate update.
- A provider failure leaves commentary pending for a controlled retry.
- A rule-based line must never be labelled as AI commentary.

### Ask the Match behaviour
- A generative model creates a constrained JSON query plan.
- The backend validates the plan and translates it into approved MongoDB queries.
- The answer model receives only verified database results.
- Unanswerable questions are refused.
- Embedding models are not part of the initial design.

### Moderation behaviour
- Gemini Decision 2 is used only for classification/moderation, not for generating chat replies.
- The server applies the moderation policy to the decision.
- If moderation is unavailable, reject the message temporarily rather than allowing unmoderated content through.

## 7. Functional requirements

### M1 — Authentication and roles (mandatory)
- Sign up with name, email, and password.
- Log in with email and password.
- Return a bearer token and safe user object.
- Support `fan` and `admin` roles.
- Enforce roles on the backend.
- Public signup always creates a `fan`.

### M2 — Live feed and score (mandatory)
- Store every delivery with a strictly increasing sequence number.
- Compute and show runs, wickets, legal overs, and run rate.
- Wides and no-balls are not legal balls.
- Byes and leg-byes are legal balls.
- Team total includes all runs and extras.
- A ball must be persisted before it is broadcast.

### M3 — Realtime and reconnect (mandatory)
- Broadcast every ball to all connected fans of the match within one second.
- The client remembers its last processed `seq`.
- On reconnect, the client supplies `since`.
- The server sends every missed ball in increasing sequence order before sending new live balls.
- The client ignores duplicate sequence numbers defensively.

### M4 — Predictions and leaderboard (mandatory)
- Allow one prediction per fan per match cycle/innings/over.
- Only the next not-yet-started over is open; no farther-future predictions.
- Lock predictions when that over starts.
- Score predictions immediately after six legal balls complete the over. If the innings ends first, cancel the prediction with zero points.
- Correct bucket: 10 points; adjacent bucket: 3 points; otherwise 0.
- Show a leaderboard based on stored prediction points.

### M5 — Fan chat (mandatory)
- Realtime chat per match.
- Enforce 5 messages per user per 10 seconds.
- Moderate messages using Gemini Decision 2.
- Block abusive messages with HTTP 422.
- Do not store or broadcast blocked messages.

### M6 — AI (mandatory)
**M6(a) Commentary:** one AI-generated line for every ball, based only on that ball's data, without blocking the live feed.

**M6(b) Ask the Match:** answer questions from stored match data only, do not invent numbers, and refuse questions the data cannot answer.

### M7 — Product quality (mandatory)
- Responsive mobile-first layout.
- Loading, empty, and error states.
- Keyboard navigation and basic screen-reader accessibility.

## 8. Good-to-have and bonus scope

### Good-to-have
- G1: Redis pub/sub for a two-instance WebSocket hub.
- G2: AI innings summary with three highlights.

These are lower priority than all mandatory requirements. Do not add Redis before it is needed.

### Bonus ideas
- Push notifications for wickets.
- Offline PWA scorecard.
- Voice Ask the Match.

Do not start bonus work until all mandatory requirements work and have been tested on the deployed link.

## 9. Non-functional requirements

- Secure secrets and passwords.
- Validate API inputs.
- Avoid duplicate simulator instances.
- Preserve match state across backend restarts.
- Avoid duplicate balls and duplicate commentary.
- Keep AI calls outside the critical live-ball broadcast path.
- Provide understandable errors.
- Keep the backend and frontend simple enough to explain.

## 10. Version 2.1 technical decisions

### Cycle isolation
- `cycle` starts at 1 and is stored on Match, Ball, and Prediction.
- All statistics, over lookups, prediction scoring, and Ask queries are scoped to the current cycle.
- Prediction uniqueness is per `{matchId, cycle, innings, over, userId}`.
- `seq` remains global and never resets, including across innings and cycles.

### WebSocket access
- `/ws?matchId=demo&since=<seq>` is public and read-only. This supports native browser WebSocket and direct evaluator connections.
- All write actions (predictions, chat, Ask, admin simulation) remain protected by JWT REST authentication. The WebSocket query string never accepts a role or write command.

### Match page data and chat history
The API includes additive read endpoints `GET /api/matches/:id` for the current match snapshot and `GET /api/matches/:id/chat` for accepted chat history. Chat history returns the newest page by default and uses a compound timestamp/ID cursor for older pages. Mandatory competition paths remain unchanged.

### Ask the Match scope
Ask supports only these structured metrics: team runs, team wickets, legal balls, overs, run rate, top scorer, a named player's runs, most boundaries, and a named bowler's wickets. Queries are restricted to the current cycle and one innings, current innings, or both innings separately. The exact strict JSON query-plan schema is in `docs/IMPLEMENTATION_PLAN.md` and `docs/API_SPEC.md`. Unsupported metrics and previous-cycle questions are refused. Boundaries and bowler wickets use explicit stored boolean facts (`isBoundary`, `countsAsBowlerWicket`) rather than model interpretation.

### Data recovery
For each delivery, allocate the sequence atomically, insert the Ball, update the Match score/lifecycle snapshot, then broadcast. Do not broadcast if either database write fails. If the snapshot update fails after insert, pause the simulator and reconcile before another tick or state-dependent replay. On backend startup, process all persisted balls in ascending sequence order to reconstruct canonical cycle and innings transitions, then rebuild the active innings score and prediction-open state. Preserve `lastSeq` as the maximum of the Match value and highest persisted ball sequence, and clear stale simulator-running state. This recovery must be idempotent across crashes during innings/cycle transitions. The initial deployment runs one backend process; multi-instance scaling is deferred to G1.

## 11. Success criteria

The project is ready for submission only when:
- the public repository and deployed link are accessible;
- the exact required API contract works;
- all mandatory requirements work on the live link;
- reconnect replay is in order and does not miss balls;
- score calculations are correct for legal and illegal deliveries;
- prediction locking/scoring works;
- chat rate limiting and moderation work;
- every ball receives AI commentary without delaying the live feed;
- Ask the Match uses stored data and refuses unsupported questions;
- mobile UI and basic accessibility are checked;
- README and architecture documentation are complete;
- the developer can explain the implementation without relying on the AI tool.
