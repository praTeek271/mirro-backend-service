# Mirro Option B — Standalone Full Backend Architecture & Specification

This document defines the requirements, system architecture, canonical cross-exchange terminology, wire protocols, persistence schema, and deployment plan for running **Mirro's full backend** as a standalone service decoupled from the React/Vite frontend (**Option B**).

Every keyword, field name, message constant, route path, JWT claim, collection name, and environment variable in this document matches the actual Mirro codebase verbatim so frontend and backend exchanges stay strictly aligned.

---

## 1. Scope & High-Level Architecture

In **Option B**, the frontend and backend are deployed separately while preserving **all** existing Mirro capabilities:

- REST API for auth, workspaces, boards, CRDT object CRUD, share links, members, comments, notifications, version history, and AI facilitator jobs.
- Stateful WebSocket server (`/ws`) hosting in-memory Yjs `BoardRoom` instances with binary CRDT sync and ephemeral `awareness` (cursors, selections, active laser trails).
- Role-Based Access Control (`Role`) enforced on both HTTP routes and WebSocket frames.
- Dual persistence mode: `dbMode: 'mongo'` (write-through MongoDB Atlas persistence) and `dbMode: 'offline'` (ephemeral instant whiteboards only).
- Optional Gemini-powered async AI Facilitator jobs (`cluster`, `diagram`, `summary`).

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    Static Frontend Host                                 │
│            (Vercel / Netlify / Cloudflare Pages)                        │
│                                                                         │
│  React 19 + Vite SPA (dist/)                                            │
│  - Uses VITE_API_BASE_URL (REST) & VITE_WS_BASE_URL (WSS) [to add]      │
│  - Local persistence: y-indexeddb (`mirro-board-${boardId}`)            │
│  - Offline draft recovery: localStorage (`mirro_offline_draft_v1`)      │
└──────────────────────────┬────────────────────────────┬─────────────────┘
                           │ HTTPS + CORS               │ WSS (/ws?boardId=&token=)
                           │ Authorization: Bearer ...  │ Binary lib0 frames
                           ▼                            ▼
┌─────────────────────────────────────────────────────────────────────────┐
│              Standalone Mirro Backend Container                         │
│        (Fly.io / Render / Railway / Google Cloud Run)                   │
│                                                                         │
│  Entry: server.ts  →  compiled to dist-server/server.js [to add]        │
│  (Express HTTP + `ws` WebSocketServer `noServer: true`; NO Vite)        │
│                                                                         │
│  Modules:                                                               │
│   ├── server/auth.ts          HS256 JWT sign/verify + scrypt passwords  │
│   ├── server/permissions.ts   resolveBoardRole() + isEvalHooksEnabled() │
│   ├── server/store.ts         In-memory cache + write-through mutations │
│   ├── server/yjsManager.ts    BoardRoom lifecycle, Y.Doc, compaction    │
│   ├── server/persistence.ts   MongoClient, indexes, binary snapshots    │
│   ├── server/aiFacilitator.ts Async Gemini jobs + undo snapshots        │
│   └── shared/                 types.ts, yjsProtocol.ts, templates.ts    │
└──────────────────────────┬────────────────────────────┬─────────────────┘
                           │ mongodb(+srv)://           │ HTTPS (server-side)
                           ▼                            ▼
                 ┌──────────────────┐         ┌──────────────────┐
                 │  MongoDB Atlas   │         │   Gemini API     │
                 │  (9 collections) │         │  (optional key)  │
                 └──────────────────┘         └──────────────────┘
```

### Runtime File Footprint (Existing Codebase)
| Module | Lines | Responsibility |
| :--- | :---: | :--- |
| `server.ts` | ~1,404 | Express routes, HTTP server, `/ws` upgrade handler, startup/shutdown |
| `server/yjsManager.ts` | ~1,044 | `BoardRoom` management, Yjs CRDT sync, `awareness` relay, compaction, instant cleanup |
| `server/store.ts` | ~804 | Authoritative in-memory entity maps + write-through persistence calls |
| `server/aiFacilitator.ts` | ~725 | Async `cluster` / `diagram` / `summary` AI jobs + per-job undo records |
| `server/persistence.ts` | ~644 | MongoDB connection, error sanitization, index setup, binary snapshot/update I/O |
| `server/auth.ts` | ~140 | HS256 JWT (`TokenPayload`), `scrypt` password hashing, `requireAuth` middleware |
| `server/permissions.ts` | ~30 | `resolveBoardRole()` and `ENABLE_EVAL_HOOKS` flag resolution |
| `src/shared/*` | ~902 | Shared contracts imported by both frontend and backend (`types.ts`, `yjsProtocol.ts`, `templates.ts`, `geometry.ts`) |

---

## 2. Canonical Cross-Exchange Glossary & Keyword Matrix

To prevent client/server drift, both apps **must** use these exact keywords verbatim across every boundary.

### A. Roles & RBAC Hierarchy (`Role`)
| Keyword | `ROLE_RANK` | Allowed Actions | Check Helper |
| :--- | :---: | :--- | :--- |
| `'viewer'` | `1` | Read board, objects, comments, metrics, history; join WS; send cursor/laser `awareness`; request AI summary | `hasRole(role, 'viewer')` |
| `'commenter'` | `2` | Everything in `viewer` + create/resolve comments & replies | `canCommentOnBoard(role)` |
| `'editor'` | `3` | Everything in `commenter` + create/edit/delete/move objects, send WS `syncUpdate`/`syncStep2`, apply templates, save snapshots, run AI `cluster`/`diagram`/undo | `canEditBoard(role)` |
| `'owner'` | `4` | Everything in `editor` + rename board, manage members, create/revoke share links, restore snapshots, close instant workspace | `canManageBoard(role)` |

### B. Identity & Auth Tokens (`TokenPayload`)
Every authenticated HTTP call sends `Authorization: Bearer <token>`. WebSocket upgrades accept either the `Authorization` header or `?token=<token>`.

| Claim | Type | Meaning |
| :--- | :--- | :--- |
| `sub` | `string` | Unique `userId` |
| `name` | `string` | Display name shown in cursors, comments, and snapshots |
| `email` | `string` | Email (synthetic `@mirro.local` or `@instant.local` for guests) |
| `color` | `string` | Hex color for cursor, presence badge, and notifications |
| `isGuest` | `boolean?` | `true` for share-link guests and instant-session personas |
| `boardId` | `string?` | Optional board scope binding (share-link or instant/eval tokens) |
| `boardRole` | `Role?` | Granted role **only** when `payload.boardId === boardId` |
| `iat` / `exp` | `number` | Unix seconds; default expiry is 7 days (`60 * 60 * 24 * 7`) |

- **Algorithm:** `HS256` JWT signed with `JWT_SECRET` (minimum 16 chars; falls back to ephemeral in-memory random bytes if unset—**forbidden in production** because restarts invalidate all tokens).
- **Password Storage:** `scrypt` (`${salt}:${derivedHex}`) verified with `crypto.timingSafeEqual`.

### C. Board & Database Modes
| Term | Exact Values / Flags | Definition |
| :--- | :--- | :--- |
| `dbMode` | `'mongo' \| 'offline'` | Server persistence state returned by `/api/config` and `/api/health` |
| `dbConnected` | `boolean` | `true` only when MongoDB `connect()` + `ping` succeeded |
| `dbReason` | `string \| null` | Present on `/api/health` only when `!dbConnected`; redacted error stage, code, and safe message |
| `isInstant` | `boolean` | Marks a workspace/board as ephemeral (in-memory only; never written to MongoDB; auto-destroyed on idle/close) |
| `persistent board` | `store.isPersistentBoard(boardId)` | Non-instant board backed by MongoDB when `dbMode === 'mongo'` |
| `ConnectionStatus` | `'online' \| 'syncing' \| 'offline'` | Frontend WebSocket connection indicator state in `useYjsBoard` |

### D. Board Objects (`BoardObject`)
Stored inside Yjs `doc.getMap<Y.Map<unknown>>('objects')`, keyed by object `id`.

| Keyword | Values |
| :--- | :--- |
| `BoardObjectType` | `'sticky' \| 'rect' \| 'ellipse' \| 'text' \| 'connector' \| 'frame'` |
| `COMMENTABLE_OBJECT_TYPES` | `'rect' \| 'frame' \| 'ellipse'` (`isCommentableObjectType()`) |
| `AnchorSide` | `'top' \| 'right' \| 'bottom' \| 'left'` |
| `BoardTemplateId` | `'sprint-retro' \| 'user-journey-map' \| 'kanban' \| 'flowchart'` |

### E. AI Jobs (`AIJob`)
| Keyword | Values |
| :--- | :--- |
| `AIJobType` | `'cluster' \| 'diagram' \| 'summary'` |
| `AIJobStatus` | `'queued' \| 'analyzing' \| 'generating' \| 'applying' \| 'done' \| 'error'` |

### F. Instant Workspace Lifecycle Constants (`server/yjsManager.ts`)
| Constant / Reason | Value | Meaning |
| :--- | :--- | :--- |
| `COMPACTION_THRESHOLD` | `100` | Auto-compact uncompacted Yjs updates into a snapshot every 100 updates |
| `INSTANT_DISCONNECT_GRACE_MS` | `8_000` (8s) | Grace period after the **last** client disconnects from an instant workspace before destruction |
| `INSTANT_REST_IDLE_MS` | `120_000` (120s) | Idle TTL for an instant workspace before destruction if no client stays connected |
| `workspace:closed` `reason` | `'owner_closed' \| 'no_clients'` | Sent in control frame before server closes sockets (`1000`) and destroys the instant workspace |

---

## 3. WebSocket Binary Wire Protocol (`src/shared/yjsProtocol.ts`)

Endpoint: `ws(s)://<BACKEND_HOST>/ws?boardId=<boardId>&token=<jwt>`  
(Also accepts `/ws/<boardId>` path parameter and `Authorization: Bearer <jwt>` header.)  
Payload format: `ArrayBuffer` encoded with `lib0/encoding` (`maxPayload: 8 MB`).

### Frame Type Constants
| Constant | Value | Sub-type Constant | Value | `DecodedMessage.kind` | Direction | Meaning |
| :--- | :---: | :--- | :---: | :--- | :--- | :--- |
| `MSG_SYNC` | `0` | `SYNC_STEP_1` | `0` | `'syncStep1'` | Both | Carries Yjs `stateVector` (*"what I have"*) |
| `MSG_SYNC` | `0` | `SYNC_STEP_2` | `1` | `'syncStep2'` | Both | Carries diff update (*"what you are missing"*); server rejects from `< editor` |
| `MSG_SYNC` | `0` | `SYNC_UPDATE` | `2` | `'syncUpdate'` | Both | Incremental binary CRDT mutation; server enforces `canEditBoard(client.role)` |
| `MSG_AWARENESS` | `1` | *(none)* | — | `'awareness'` | Both | Binary `y-protocols/awareness` update (user, cursor, selection, editing, laser) |
| `MSG_CONTROL` | `2` | *(none)* | — | `'control'` | Server → Client | UTF-8 JSON string (`writeVarString`) for lifecycle & non-CRDT events |

### Control Message Contract (`MSG_CONTROL` JSON `data.type`)
| `data.type` | Key Fields | Trigger |
| :--- | :--- | :--- |
| `'ready'` | `clientId`, `boardId`, `role`, `loadMetrics` | Sent immediately after WS upgrade succeeds |
| `'error'` | `code` (`400 \| 403`), `message` | Sent when a non-editor attempts a write (`403`) or sends malformed Yjs binary (`400`) |
| `'ai:progress'` | `job` (`AIJob`) | Emitted as an async AI job transitions through `AIJobStatus` |
| `'ai:updated'` | `jobId`, `label` | Emitted when an AI job finishes writing to the `Y.Doc` (powers Undo toast) |
| `'ai:undone'` | `jobId` | Emitted after `POST /api/boards/:board_id/ai/jobs/:job_id/undo` |
| `'comment:created'` | `comment` (`BoardComment`) | Broadcast when a comment or threaded reply is posted |
| `'comment:updated'` | `comment` (`BoardComment`) | Broadcast when a comment's `resolved` flag toggles |
| `'notification:new'` | `notification` (`AppNotification`) | Broadcast for `@mention` or `reply`; client filters by `notification.userId === userId` |
| `'workspace:closed'` | `workspaceId`, `reason` (`'owner_closed' \| 'no_clients'`) | Instant workspace terminated; client stops auto-reconnecting |

### Awareness State Payload (`PresenceUser`)
Relayed via `MSG_AWARENESS`, **never** persisted to MongoDB or tracked in `UndoManager`:
- `user`: `{ userId, name, color, role }`
- `cursor`: `{ x: number, y: number } | null` (throttled `40ms` on client)
- `selectedObjectIds`: `string[]`
- `editingObjectId`: `string | null`
- `laser`: `{ color: string, width: number, active: boolean, points: Array<{ x, y, t }> } | null` (throttled `24ms` on client)

### Connection & Sync Sequence (Device A Host + Device B Joiner)
```text
Device B                                    Standalone Backend (BoardRoom)
   │                                                      │
   ├── HTTP GET /ws?boardId=B1&token=JWT ────────────────▶│ 1. Origin check [to add]
   │   Upgrade: websocket                                 │ 2. verifyToken(JWT) → 401 if invalid
   │                                                      │ 3. store.boards.has(B1) → 404 if missing
   │                                                      │ 4. resolveBoardRole() → 403 if null
   │                                                      │ 5. ensureRoomLoaded(B1) → hydrate from Mongo
   │◀─ 101 Switching Protocols ───────────────────────────┤ 6. attachClient() → add to room.clients
   │                                                      │
   │◀─ MSG_CONTROL { type: 'ready', role, loadMetrics } ──┤
   │◀─ MSG_SYNC / SYNC_STEP_1 (server stateVector) ───────┤
   │◀─ MSG_SYNC / SYNC_STEP_2 (full Y.Doc state) ─────────┤
   │◀─ MSG_AWARENESS (Device A cursor, selection, laser) ─┤
   │                                                      │
   ├── MSG_SYNC / SYNC_STEP_1 (Device B stateVector) ────▶│
   ├── MSG_SYNC / SYNC_STEP_2 (if canEditBoard) ─────────▶│ Merges offline IndexedDB edits cleanly
   ├── MSG_AWARENESS (Device B local state) ─────────────▶│ Relayed to Device A
   │                                                      │
   │             ═══ Live Collaboration Loop ═══          │
   ├── MSG_SYNC / SYNC_UPDATE (local edit) ──────────────▶│ Checks canEditBoard → Y.applyUpdate()
   │                                                      │ → appendUpdate() in Mongo (if persistent)
   │                                                      │ → broadcast to all peers except sender
   │                                                      │ → auto-compact if uncompactedCount >= 100
```

### WS Upgrade HTTP Rejection Codes
| HTTP Status | Reason |
| :---: | :--- |
| `401 Unauthorized` | Missing or invalid/expired JWT |
| `403 Forbidden` | Valid JWT, but `resolveBoardRole()` returned `null` (or disallowed `Origin` once added) |
| `404 Not Found` | Missing `boardId` or board not found in `store.boards` |
| `503 Service Unavailable` | `ensureRoomLoaded(boardId)` failed during MongoDB hydration |

---

## 4. HTTP REST API Contract (`server.ts` ↔ `src/lib/api.ts`)

| Group | Method & Path | Guard | Notes |
| :--- | :--- | :--- | :--- |
| **System** | `GET /api/config` | Public | Returns `{ evalHooksEnabled, aiEnabled, dbConnected, dbMode, dbName }` |
| | `GET /api/health` | Public | Returns `{ status: 'ok', dbMode, dbConnected, dbReason? }` |
| **Auth** | `POST /api/auth/register` | `requireMongo` | Creates user, workspace, default board; returns `{ token, user, defaultBoardId }` |
| | `POST /api/auth/login` | `requireMongo` | Returns `{ token, user }` |
| | `GET /api/auth/me` | `requireAuth` | Rejects non-guest tokens with `503 DB_OFFLINE` if MongoDB is down |
| | `POST /api/auth/join-share` | `requireMongo` | Exchanges `{ shareToken, displayName? }` for guest board-scoped `{ token, user, board }` |
| **Instant / Eval** | `POST /api/instant/session` | Public | Always available (online or offline); returns `{ board_id, owner_token, editor_token, commenter_token, viewer_token }` |
| | `POST /api/eval/session` | `ENABLE_EVAL_HOOKS` | Returns `404` when eval hooks disabled |
| **Workspaces & Boards** | `GET /api/workspaces` | `requireMongo`, `requireAuth` | Lists user workspaces |
| | `POST /api/workspaces` | `requireMongo`, `requireAuth` | Creates persistent workspace |
| | `GET /api/boards` | `requireMongo`, `requireAuth` | Lists boards with object counts |
| | `POST /api/boards` | `requireMongo`, `requireAuth` | Creates board (optional `templateId`) |
| | `GET /api/boards/:board_id` | `viewer` | Returns `BoardSummary` |
| | `PATCH /api/boards/:board_id` | `owner` | Renames board |
| | `POST /api/boards/:board_id/apply-template` | `editor` | Applies `BoardTemplateId` at optional `offsetX`, `offsetY` |
| | `GET /api/boards/:board_id/metrics` | `viewer` | Returns `BoardLoadMetrics` |
| | `POST /api/boards/:board_id/close-instant` | `owner` | Accepts Bearer header **or** `text/plain` `sendBeacon` body `{ token }`; broadcasts `workspace:closed` (`owner_closed`) |
| | `POST /api/boards/:board_id/seed-stress` | `editor` | Benchmark object seeding |
| **Objects (CRDT)** | `GET /api/boards/:board_id/objects` | `viewer` | Reads plain `BoardObject[]` from `room.doc` |
| | `POST /api/boards/:board_id/objects` | `editor` | Creates object inside `room.doc` (sanitized fields) |
| | `PATCH /api/boards/:board_id/objects/:id` | `editor` | Patches object fields inside `room.doc` |
| | `DELETE /api/boards/:board_id/objects/:id` | `editor` | Deletes object from `room.doc` |
| **AI Facilitator** | `POST /api/boards/:board_id/ai/cluster` | `editor` | Returns `202 { job_id, job }` |
| | `POST /api/boards/:board_id/ai/diagram` | `editor` | Returns `202 { job_id, job }` |
| | `POST /api/boards/:board_id/ai/summary` | `viewer` | Returns `202 { job_id, job }` |
| | `POST /api/boards/:board_id/ai/summary/:job_id/drop` | `editor` | Drops summary card on board |
| | `GET /api/boards/:board_id/ai/jobs` | `viewer` | Lists board AI jobs |
| | `GET /api/boards/:board_id/ai/jobs/:job_id` | `viewer` | Fetches single job status |
| | `POST /api/boards/:board_id/ai/jobs/:job_id/undo` | `editor` | Reverts AI edit & emits `ai:undone` |
| **Members & Shares** | `GET /api/boards/:board_id/members` | `viewer` | Lists `BoardMember[]` |
| | `POST /api/boards/:board_id/members` | `owner` | Adds registered user by email + `Role` |
| | `GET /api/boards/:board_id/share-links` | `owner` | Lists `ShareLinkSummary[]` |
| | `POST /api/boards/:board_id/share-links` | `owner` | Creates link (`editor \| commenter \| viewer`) |
| | `DELETE /api/boards/:board_id/share-links/:link_id` | `owner` | Revokes share link |
| **Comments & Alerts** | `GET /api/boards/:board_id/comments` | `viewer` | Lists `BoardComment[]` |
| | `POST /api/boards/:board_id/comments` | `commenter` | Attaches only to `COMMENTABLE_OBJECT_TYPES`; emits `comment:created` + `notification:new` |
| | `PATCH /api/boards/:board_id/comments/:comment_id` | `commenter` | Toggles `resolved`; emits `comment:updated` |
| | `GET /api/notifications` | `requireAuth` | Lists user notifications + `unreadCount` |
| | `POST /api/notifications/:notif_id/read` | `requireAuth` | Marks one read |
| | `POST /api/notifications/read-all` | `requireAuth` | Marks all read |
| **Version History** | `GET /api/boards/:board_id/history` | `viewer` | Lists `HistorySnapshot[]` + `metrics` |
| | `POST /api/boards/:board_id/history` | `editor` | Manual snapshot compaction |
| | `POST /api/boards/:board_id/history/:snapshot_id/restore` | `owner` | Restores snapshot blob into `room.doc` |

---

## 5. MongoDB Persistence Schema (`server/persistence.ts`)

| Collection | Key Indexes | Role |
| :--- | :--- | :--- |
| `users` | `id` (unique), `email` (unique) | Registered accounts (`passwordHash`) and share-link guest records (`isGuest: true`) |
| `workspaces` | `id` (unique), `ownerId` | Workspace containers (`isInstant` flag) |
| `boards` | `id` (unique), `workspaceId` | Board metadata & `updatedAt` |
| `memberships` | `(boardId, userId)` (unique) | Persistent RBAC bindings (`Role`) |
| `share_links` | `id` (unique), `token` (unique), `boardId` | Shareable join tokens (`revoked` flag) |
| `comments` | `id` (unique), `(boardId, createdAt)` | Threaded comments anchored to `COMMENTABLE_OBJECT_TYPES` |
| `notifications` | `id` (unique), `(userId, read, createdAt)` | `@mention` and `reply` alerts |
| `board_updates` | `(boardId, compacted, seq)` | Append-only binary Yjs `SYNC_UPDATE` log (`updateBlob: Binary`) |
| `board_snapshots` | `id` (unique), `(boardId, createdAt)` | Compacted binary Yjs document snapshots (`snapshotBlob: Binary`) |

*(Note: Total is 9 collections: 7 metadata/social + 2 binary CRDT collections. Index creation uses `Promise.allSettled` so a single pre-existing index option conflict warns without forcing `dbMode: 'offline'`.)*

---

## 6. Environment Variable Contract

### Backend Service (Runtime Secrets & Config)
| Variable | Required? | Status | Purpose |
| :--- | :---: | :---: | :--- |
| `PORT` | No (default `3000`) | Existing | HTTP/WS listen port (platform-injected on Cloud Run/Render/Fly) |
| `NODE_ENV` | Yes (`production`) | Existing | Production mode flag |
| `JWT_SECRET` | **Yes (≥16 chars)** | Existing | Signs/verifies `HS256` `TokenPayload` across restarts |
| `ALLOWED_ORIGINS` | **Yes (comma-list)** | **To add** | Permitted frontend origins for CORS & WebSocket `Origin` check |
| `MONGODB_URI` | Optional | Existing | Enables `dbMode: 'mongo'`; if omitted or unreachable, falls back to `'offline'` |
| `MONGODB_DB_NAME` | Optional | Existing | Overrides DB name parsed from `MONGODB_URI` (defaults to `'mirro'`) |
| `GEMINI_API_KEY` | Optional | Existing | Enables AI Facilitator (`aiEnabled: true`) |
| `ENABLE_EVAL_HOOKS` | Optional (`'false'` in prod) | Existing | Controls `/api/eval/session` (note exact name: `ENABLE_EVAL_HOOKS`) |

### Frontend Build (Public Build-Time Config)
| Variable | Required? | Status | Purpose |
| :--- | :---: | :---: | :--- |
| `VITE_API_BASE_URL` | Yes (split deploy) | **To add** | Base HTTPS origin for `src/lib/api.ts` (e.g., `https://api.example.com`); defaults to `''` (same origin) |
| `VITE_WS_BASE_URL` | Yes (split deploy) | **To add** | Base WSS origin for `src/hooks/useYjsBoard.ts` (e.g., `wss://api.example.com`); defaults to current `window.location.host` |

---

## 7. Required Changes to Extract & Deploy Option B

What already exists works inside a single container. These exact deltas make it a clean standalone deployment:

1. **Decouple `server.ts` from Vite / static files**
   - Remove `createViteServer` middleware and `dist/` static fallback from the standalone server build (keep only `/api/*`, `/ws`, and a 404 JSON catch-all).
   - Add a compiled server build script (e.g., `esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist-server/server.js`) and set `"start": "node dist-server/server.js"`.
2. **Add Cross-Origin Support (Backend)**
   - Add CORS middleware on `/api/*` checking `ALLOWED_ORIGINS` (allowing `GET, POST, PATCH, DELETE, OPTIONS` and headers `Content-Type, Authorization`).
   - Support `OPTIONS` preflight cleanly with `204`.
   - Validate `req.headers.origin` inside `httpServer.on('upgrade')` against `ALLOWED_ORIGINS` before calling `wss.handleUpgrade(...)` (reject unauthorized origins with `403`).
3. **Add Configurable Backend Origins (Frontend)**
   - Update `src/lib/api.ts` to prepend `import.meta.env.VITE_API_BASE_URL ?? ''` to every `/api/...` request.
   - Update `src/hooks/useYjsBoard.ts` to build `wsUrl` from `import.meta.env.VITE_WS_BASE_URL` (falling back to `${protocol}//${window.location.host}`).
   - Update `sendBeacon` in `src/components/BoardWorkspace.tsx` (for `/api/boards/:board_id/close-instant`) to use the same API base URL.
4. **Add Production Reliability**
   - **WebSocket Ping/Pong Heartbeat:** Send `ws.ping()` every `30s`; terminate sockets that miss a pong so dead mobile clients clear their ghost cursors and trigger `INSTANT_DISCONNECT_GRACE_MS` properly.
   - **Rate Limiting:** Throttle `/api/auth/*`, `/api/instant/session`, and per-client WS frames (guard against flooding `SYNC_UPDATE` / `MSG_AWARENESS`).
   - **Graceful `SIGTERM` Shutdown:** Close `httpServer`, close open WS clients cleanly (code `1001` so browsers auto-reconnect), then `mongoDb.close()`.
   - **Health Probe:** Point the host's readiness/liveness probe to `GET /api/health`.
5. **Hosting & Scaling Constraints**
   - **Must use a persistent container/process** (Fly.io, Render, Railway, or Google Cloud Run with session affinity + long timeout). Do **not** deploy to stateless serverless functions (Vercel Functions / AWS Lambda) because `BoardRoom` objects and WebSockets live in RAM.
   - **Start with 1 instance (`min=1, max=1`)**: Because `roomManager.rooms` is in-memory, Device A and Device B **must** reach the same instance.
   - **Future horizontal scaling (`>1` instance):** Add either sticky sessions keyed by `boardId` (helps keep same-board users together) plus **Redis Pub/Sub** (or a dedicated Yjs sync cluster) to fan out `SYNC_UPDATE`, `MSG_AWARENESS`, and `MSG_CONTROL` across replicas.

---

## 8. End-to-End Acceptance Checklist (Before Going Live)

- [ ] `GET https://<api>/api/health` returns `200` with `dbConnected: true, dbMode: "mongo"` (when Atlas credentials are valid) or `dbMode: "offline"` with safe redacted `dbReason`.
- [ ] Requests from an unlisted `Origin` are rejected on both CORS preflight and `/ws` upgrade (`403`).
- [ ] `JWT_SECRET` is set to a strong random secret (≥32 bytes) and `ENABLE_EVAL_HOOKS` is `'false'` in public production.
- [ ] Device A (desktop) creates a board and generates a `ShareLink` (`/?share=...`) → Device B (phone on cellular) opens it, calls `/api/auth/join-share`, upgrades to `wss://`, and receives Device A's existing board via `SYNC_STEP_2`.
- [ ] Bidirectional edits (`SYNC_UPDATE`), cursors, selections, and fading laser trails (`MSG_AWARENESS`) sync smoothly between A and B.
- [ ] A `viewer` token attempting to send a forged `SYNC_UPDATE` receives `MSG_CONTROL { type: 'error', code: 403 }` and does not alter `room.doc`.
- [ ] Disconnecting Wi-Fi temporarily sets `ConnectionStatus` to `'offline'`, preserves edits in `y-indexeddb`, and merges cleanly via `SYNC_STEP_1` / `SYNC_STEP_2` on reconnect.
- [ ] Restarting the backend preserves persistent MongoDB boards and invalidates zero active JWT sessions (thanks to fixed `JWT_SECRET`).
