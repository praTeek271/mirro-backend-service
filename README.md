# Mirro Backend Service

Mirro is a collaborative whiteboard. This Node.js/TypeScript service provides its REST API, authentication and board-role checks, MongoDB persistence, and a WebSocket endpoint for live Yjs board synchronization. An optional Gemini-powered facilitator can generate board summaries, diagrams, and note clusters.

## What the service does

- Serves account, workspace, board, sharing, comment, notification, and board-history APIs under `/api`.
- Serves collaborative Yjs document updates and transient presence over `/ws`.
- Persists account and board metadata in MongoDB, plus binary Yjs updates and snapshots for durable boards.
- Can run without MongoDB in offline, in-memory mode. Offline/instant board data is not durable across restarts.
- Enables AI facilitator routes only when `GEMINI_API_KEY` is configured.

## Collaboration lifecycle

```mermaid
sequenceDiagram
    participant BrowserA as Browser A
    participant API as Mirro Backend
    participant Room as Board Y.Doc
    participant DB as MongoDB
    participant BrowserB as Browser B

    BrowserA->>API: Connect to /ws with board ID and token
    API->>API: Validate origin, token, board, and role
    API->>DB: Load latest snapshot and remaining updates
    DB-->>Room: Snapshot plus update log
    Room-->>API: Hydrated shared board state
    API-->>BrowserA: Ready and Yjs sync messages
    BrowserA->>API: Binary Yjs document update
    API->>Room: Apply update when role permits editing
    Room-->>BrowserB: Broadcast update to other room clients
    API->>DB: Append update for persistent boards
    Note over BrowserA,BrowserB: Awareness presence is relayed separately and is transient
```

Yjs merges concurrent document changes; the backend separately handles authentication, authorization, WebSocket framing, and persistence. For details, see [YJS_GUIDE.md](YJS_GUIDE.md) and [DATABASE_GUIDE.md](DATABASE_GUIDE.md).

## Requirements

- Node.js 22.14 or newer
- npm
- MongoDB for durable accounts and boards (optional for offline development)

## Local development

Install dependencies and create a local environment file:

```powershell
npm ci
Copy-Item .env.example .env
```

Edit `.env` as needed. Set a `JWT_SECRET` of at least 16 characters. Configure `MONGODB_URI` to enable durable accounts and boards; without it, the backend explicitly runs in offline ephemeral mode. `GEMINI_API_KEY` is optional and only needed for AI facilitator jobs. Set `ALLOWED_ORIGINS` to the frontend origins allowed to call the API and connect to the WebSocket.

Start the backend:

```sh
npm run dev
```

The server listens on `http://localhost:3000` by default. Useful checks:

- `GET /api/health` reports service and database status.
- `GET /api/config` reports the feature and database configuration consumed by the client.
- WebSocket endpoint: `ws://localhost:3000/ws` (provide the board ID and bearer token as expected by the client).

`npm run dev` starts the backend API and WebSocket server; it does not start a separate frontend development server.

## Build and deploy

Use the npm lockfile for reproducible installs. In a deployment environment:

```sh
npm ci
npm run lint
npm run build
npm start
```

The build writes `dist-server/server.js`; `npm start` runs that bundle. Configure the deployment platform to provide these environment variables as secrets/settings rather than committing them:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP and WebSocket listen port; defaults to `3000`. |
| `NODE_ENV` | Set to `production` in deployment. |
| `JWT_SECRET` | Stable random secret of at least 16 characters; required for sessions to remain valid across restarts. |
| `ALLOWED_ORIGINS` | Comma-separated frontend origins allowed by API CORS and WebSocket origin checks. |
| `MONGODB_URI` | MongoDB connection URI; required for durable account, workspace, board, and Yjs history data. |
| `MONGODB_DB_NAME` | Optional database name override; defaults to `mirro`. |
| `GEMINI_API_KEY` | Optional server-side key that enables AI facilitator jobs. |
| `GEMINI_MODEL` | Gemini model identifier used by clustering, diagrams, and summaries. |
| `ENABLE_EVAL_HOOKS` | Keep `false` unless the eval session endpoint is intentionally needed. |

Do not commit `.env` or production credentials. `.env.example` is a placeholder template; replace its values in your local environment and configure production values in your hosting platform's secret manager. The health endpoint is suitable for a basic HTTP health check.

## Project checks

```sh
npm run lint
npm run build
```

## Git and deployment files

This repository uses npm (`package-lock.json`) for deployment. Generated dependencies, build output, logs, and local environment files are excluded by `.gitignore`; `.env.example` remains versioned as a template.
