# Database Schema — Krikbuzz Live (Version 2.1)

**Database:** MongoDB  
**ODM:** Mongoose  
**Design goal:** Keep the schema small and understandable. Store the records needed by the required features; do not add collections without a clear need.

## 1. Collections overview

| Collection | Purpose |
|---|---|
| `users` | Fan and admin accounts |
| `matches` | Match identity, teams, current score, and simulator state |
| `balls` | Every delivery, sequence number, score contribution, and AI commentary |
| `predictions` | One prediction per fan per over and its points |
| `chats` | Accepted chat messages |

No separate commentary collection is needed initially. Commentary status and text are stored on the corresponding ball.

## 2. User

Collection: `users`

| Field | Type | Notes |
|---|---|---|
| `_id` | ObjectId | MongoDB ID |
| `name` | string | Required |
| `email` | string | Required, unique, lowercase |
| `passwordHash` | string | Store a password hash only; never store a plain password |
| `role` | `fan` or `admin` | Default is `fan`; client cannot set `admin` |
| `createdAt` | Date | Creation time |
| `updatedAt` | Date | Last update |

Indexes:
- Unique index on `email`.

## 3. Match

Collection: `matches`

There is one initial demo match with ID/slug `demo`.

| Field | Type | Notes |
|---|---|---|
| `_id` | ObjectId | MongoDB ID |
| `matchId` | string | Unique public ID; `demo` for the demo match |
| `teamA` | string | First team name |
| `teamB` | string | Second team name |
| `status` | string | `scheduled` or `live`; the looping demo never becomes `completed` |
| `currentInnings` | number | 1 or 2 |
| `cycle` | number | Starts at 1; increments after innings 2 ends |
| `runs` | number | Current innings team total |
| `wickets` | number | Current innings wickets |
| `legalBalls` | number | Legal balls in current innings |
| `runRate` | number | Current innings run rate |
| `lastSeq` | number | Last saved ball sequence; never decreases or resets |
| `simulatorRunning` | boolean | Whether the one shared simulator is running |
| `createdAt` | Date | Creation time |
| `updatedAt` | Date | Last update |

Notes:
- `overs` is calculated for display from `legalBalls`: completed overs plus remaining legal balls. Do not count wides or no-balls as legal balls.
- `runRate = runs / (legalBalls / 6)` when `legalBalls > 0`; otherwise show `0.00`.
- The simulator updates the score/lifecycle snapshot after saving each ball and before broadcasting it.
- At an innings change, reset current-innings runs, wickets, and legal balls, but do not reset `lastSeq`. An innings ends at 120 legal balls or 10 wickets. After innings 1, start innings 2; after innings 2, increment `cycle`, reset to innings 1, and continue. The demo status is `scheduled` before the first ball and `live` after; pausing does not change it.
- On startup, derive canonical `cycle` and `currentInnings` by processing every persisted ball in ascending `seq`, applying each innings-ending transition exactly once. Then rebuild the active innings score snapshot and prediction-open state. Do not rely on possibly stale Match cycle/innings fields to decide which balls belong to the active state.
- Preserve `lastSeq` as the maximum of the Match value and highest persisted ball sequence. Clear stale `simulatorRunning`; the next viewer or admin request starts the simulator.
- Do not rely only on an in-memory timer to know the current match state.

Indexes:
- Unique index on `matchId`.

## 4. Ball

Collection: `balls`

One document represents one delivery, including wides and no-balls.

| Field | Type | Notes |
|---|---|---|
| `_id` | ObjectId | MongoDB ID |
| `matchId` | string | Match public ID |
| `seq` | number | Strictly increasing sequence for the whole match |
| `innings` | number | 1 or 2 |
| `over` | number | 1-based over number |
| `deliveryInOver` | number | Delivery count in the over, including illegal deliveries |
| `legalBallNumber` | number or null | 1–120 within the innings for legal deliveries; null for wides/no-balls |
| `batter` | string | Batter facing the delivery |
| `bowler` | string | Bowler |
| `runsOffBat` | number | Runs credited to batter |
| `extraType` | string or null | `wide`, `no-ball`, `bye`, `leg-bye`, or null |
| `extraRuns` | number | Extra runs |
| `totalRuns` | number | `runsOffBat + extraRuns` |
| `isLegal` | boolean | False for wides and no-balls; true for legal deliveries |
| `isWicket` | boolean | Whether a wicket fell |
| `wicketType` | string or null | One of `bowled`, `caught`, `lbw`, `stumped`, `hit_wicket`, `run_out`, `retired_hurt`, `obstructing_field`, or `other`; null when no wicket |
| `playerOut` | string or null | Batter dismissed, if applicable |
| `cycle` | number | Demo cycle in which this ball occurred |
| `isBoundary` | boolean | True only when the batter hits a four or six to the boundary; false for overthrows |
| `countsAsBowlerWicket` | boolean | True only for bowler-credited wicket types; false for run-outs |
| `commentary` | string or null | AI-generated one-line commentary |
| `commentaryStatus` | string | `pending`, `ready`, or `failed` |
| `commentaryAttempts` | number | Persisted provider-attempt count, from 0 to 3; increment before each attempt |
| `createdAt` | Date | Delivery creation time |

Indexes:
- Unique compound index on `{ matchId, seq }`.
- Index on `{ matchId, cycle, innings, over }` for over lookups.
- Index on `{ matchId, cycle, innings, batter }` for batter statistics.

Important rules:
- `seq` increases across both innings and across demo loops. Do not reuse a sequence number. `cycle` increments after innings 2 ends and isolates all statistics.
- Store every delivery, including wides and no-balls.
- Wides and no-balls do not increase legal-ball count.
- Byes and leg-byes are legal deliveries.
- `totalRuns` contributes to the team score.
- `runsOffBat` contributes to the batter's score.
- `countsAsBowlerWicket` is set by backend cricket rules: true for bowled, caught, LBW, stumped, and hit wicket; false for run-out and other non-bowler-credit dismissals.
- `isBoundary` is true only when the batter hits a four or six to the boundary. Overthrows that add four or more runs do not set this flag.
- Commentary belongs to the ball so there is no need for a second lookup collection.

## 5. Prediction

Collection: `predictions`

| Field | Type | Notes |
|---|---|---|
| `_id` | ObjectId | MongoDB ID |
| `matchId` | string | Match public ID |
| `userId` | ObjectId | Reference to user |
| `cycle` | number | Demo cycle |
| `innings` | number | 1 or 2 |
| `over` | number | 1-based over |
| `bucket` | string | `0-5`, `6-10`, or `11+` |
| `points` | number | 0, 3, or 10 |
| `status` | string | `submitted`, `scored`, or `cancelled` |
| `createdAt` | Date | Submission time |
| `scoredAt` | Date or null | Scoring time |

Indexes:
- Unique compound index on `{ matchId, cycle, innings, over, userId }`. This enforces one prediction per fan per over.
- Index on `{ matchId, userId }` for cumulative leaderboard aggregation across all cycles.

Rules:
- The server checks whether the over is still open.
- The first accepted delivery of the over locks predictions for that over. Only the next not-yet-started over is open; farther-future overs are rejected. An over completes after six legal balls, regardless of extra illegal deliveries.
- The server calculates the bucket from total team runs in the over, including extras. The leaderboard sums prediction points across every cycle; it does not reset on a new cycle.
- Adjacent bucket means 0-5 next to 6-10, or 6-10 next to 11+. There is no bucket beyond 11+.
- At innings start, over 1 is open. The first accepted delivery of an over locks it and opens the next over, unless the innings has ended. If the innings ends, cancel every unscored prediction in that innings, including a prediction for a next over that never started; award zero points.

## 6. Chat

Collection: `chats`

Only accepted messages are stored.

| Field | Type | Notes |
|---|---|---|
| `_id` | ObjectId | MongoDB ID |
| `matchId` | string | Match public ID |
| `userId` | ObjectId | Sender |
| `userName` | string | Display name snapshot |
| `text` | string | Message text |
| `createdAt` | Date | Message time |

Indexes:
- Compound index on `{ matchId, createdAt: -1, _id: -1 }` for stable newest-first chat history pagination.

Rules:
- Run authentication and rate limiting before moderation.
- Run AI moderation before saving.
- A blocked message is not inserted into this collection.
- Do not store secrets or unnecessary moderation payloads.

## 7. Relationships

- A user can have many predictions.
- A user can send many chat messages.
- A match has many balls.
- A match has many predictions.
- A match has many accepted chat messages.
- Each ball contains its own commentary status and commentary text.

## 8. Score calculation rules

The backend is the source of truth.

- Every statistic query must be scoped by `{matchId, cycle, innings}` unless it explicitly requests separate results for both innings in the current cycle. Never sum across cycles for a current-cycle score.
- Team runs = sum of `totalRuns` for the selected `{matchId, cycle, innings}`.
- Batter runs = sum of `runsOffBat` for that batter within the selected `{matchId, cycle, innings}`.
- Legal balls = count of balls where `isLegal` is true within the selected `{matchId, cycle, innings}`.
- Overs displayed = legal balls divided into groups of six, with the remainder as the ball count.
- Run rate = team runs divided by legal overs (`legalBalls / 6`).
- Wickets = count of `isWicket=true` events within the selected `{matchId, cycle, innings}`. Bowler wicket statistics use `countsAsBowlerWicket=true`.
- Wides and no-balls add extras and team runs but do not add a legal ball.
- Byes and leg-byes add extras and team runs and do count as legal balls.

The simulator should create clear, valid sample ball data so these calculations can be tested.

## 9. Sequence allocation and recovery

- Allocate the next sequence with an atomic `$inc` on `matches.lastSeq` before inserting the Ball. A failed insert can leave a gap; gaps are allowed, but sequence values are never reused.
- Use one canonical order: insert the Ball → update Match score/lifecycle snapshot → broadcast. Never broadcast before both writes succeed. If the snapshot update fails after the Ball insert, pause the simulator and reconcile from persisted balls before generating another delivery or serving state-dependent replay.
- On startup, process all persisted balls in ascending `seq` to reconstruct cycle and innings transitions, then rebuild the current score snapshot and prediction-open state. This is idempotent even if a crash happened immediately before or after a transition write. Preserve `lastSeq` as the maximum of the Match value and highest persisted ball sequence.
- On startup, clear stale `simulatorRunning`; do not assume a timer survived a process restart. The next viewer or admin start request starts the simulator.
- Keep one backend process for the initial version. Do not add transactions or Redis unless a demonstrated requirement justifies them.

## 10. Data integrity and simplicity

- Save a ball before broadcasting it.
- Update the match score snapshot from the saved ball. If that update fails, pause and reconcile before continuing; do not generate the next ball from stale state.
- Use the unique `{ matchId, seq }` index to prevent duplicate sequence records.
- Use the unique prediction index to prevent duplicate predictions.
- Keep all match writes in one backend process for the initial version.
- Do not add Redis, a separate queue service, or database transactions unless a demonstrated requirement needs them.
- If a database write fails, do not broadcast a ball that was not saved.
