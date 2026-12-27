# Krikbuzz Live

Phases 0–4 are implemented locally: foundation, authentication and server-enforced fan/admin roles, Match/Ball models and cricket scoring engine with a 3-second shared simulator, public read-only WebSocket feed with ordered reconnect replay, and over predictions with scoring and a cumulative leaderboard. Chat, AI commentary, and Ask the Match are not implemented yet.

## Chosen hosting and database (Phase 0 decision)

- Always-on Node host: **Render Web Service** (paid always-on tier; autoscaling disabled, single backend instance, no sleep during evaluation).
- Persistent MongoDB provider: **MongoDB Atlas** (dedicated M10 cluster or equivalent persistent tier with automated backups).
- Deployment URLs: to be recorded here once the Render service and Atlas cluster are provisioned. Local development uses `http://localhost:5173` (frontend), `http://localhost:4000` (backend), and `MONGODB_URI` from `.env`.
- CORS allowlist: `CLIENT_ORIGIN` contains the exact frontend origin (comma-separated if more than one). Do not use `*`.

## Setup

1. Copy `.env.example` to `.env` and fill in real values. Never commit `.env`.
2. Install dependencies:

```powershell
npm --prefix server install
npm --prefix client install
```

3. Start both servers in separate terminals from the project root:

```powershell
npm run dev:server
npm run dev:client
```

4. Open `http://localhost:5173`. The client calls `GET /api/health` through the Vite proxy, streams live deliveries over `/ws` (also proxied in dev), shows the scoreboard and leaderboard, and lets fans sign up/log in to predict the next over.

## API

- `GET /api/health` returns HTTP 200 with `{ "status": "ok" }`.
- `POST /api/auth/signup` accepts `{ name, email, password }`, always creates a `fan`, and returns `{ token, user }` (201).
- `POST /api/auth/login` accepts `{ email, password }` and returns `{ token, user }` (200) or `401` for invalid credentials.
- `GET /api/matches` returns the seeded `demo` match (`India` vs `Australia`).
- `GET /api/matches/:id` returns the derived match snapshot (score, overs, run rate, cycle, innings, `predictionOpenOver`, `lastSeq`); unknown match returns `404`.
- `GET /api/matches/:id/balls?since=<seq>` returns stored deliveries with `seq > since` in ascending order (`since` defaults to `0`; invalid values return `400`).
- `POST /api/matches/:id/simulate` starts the one shared 3-second simulator; admin JWT required (`401` unauthenticated, `403` fan, `404` unknown match), idempotent `{ "status": "running", "matchId": "demo" }`.
- `POST /api/matches/:id/predictions` accepts `{ "bucket": "0-5" | "6-10" | "11+" }` for the next open over; fan JWT required (`401` unauthenticated, `403` admin, `409` duplicate or locked over, `400` invalid input), returns the submitted prediction.
- `GET /api/matches/:id/leaderboard` returns cumulative scored prediction points across all cycles.
- `GET /ws?matchId=demo&since=<seq>` is public and read-only; it replays missed balls in order and broadcasts live `ball` and `prediction:*` / `leaderboard:updated` events.

Protected routes require `Authorization: Bearer <token>`. Passwords are hashed with bcryptjs; `passwordHash` is never returned by any endpoint.

## Admin seed

Create the first admin only through the controlled seed script (never public signup). Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env`, then run:

```powershell
npm --prefix server run seed:admin
```

The script is idempotent: it creates the admin if absent, promotes an existing fan if the email matches, or leaves an existing admin unchanged. Never commit real admin credentials.

## Tests and build

```powershell
npm test
npm run build
```

Tests use Vitest and Supertest. The MongoDB connection test uses `mongodb-memory-server` so it can verify a real Mongoose connection without requiring a local MongoDB installation or committing credentials.

## Environment variables

See `.env.example` for the complete list of required variable names. All values there are placeholders. `JWT_SECRET` is required to start the backend and sign tokens. `ADMIN_EMAIL` and `ADMIN_PASSWORD` are used only by the controlled admin seed script.

## Public repository

Initialise a public Git repository and add the remote URL here when the GitHub repository is created. Keep `.env` ignored and check commit history for secrets before publishing.
