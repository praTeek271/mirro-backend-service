# Mirro Architecture

## Service topology

```mermaid
flowchart LR
    Browser[Web client\ncanvas and collaboration UI]
    API[HTTP API\nauth, workspaces, roles, evaluator hooks]
    Sync[Realtime sync server\nWebSocket, Yjs rooms, Awareness]
    Worker[Async AI worker\ncluster, diagram, summary jobs]
    Persistence[MongoDB persistence\nmetadata, updates, snapshots]
    Gemini[Gemini API]

    Browser -->|REST and Bearer token| API
    Browser <-->|Yjs sync and presence| Sync
    API -->|authorized object mutations| Sync
    Sync -->|append updates / compact snapshots| Persistence
    Sync -->|hydrate snapshots + updates| Persistence
    API -->|enqueue job in process| Worker
    Worker -->|prompt and structured response| Gemini
    Worker -->|apply generated objects through room doc| Sync
    Sync -->|broadcast CRDT updates| Browser
```

The boxes describe separately owned responsibilities. In the current implementation, the HTTP API, WebSocket/Yjs room manager, and asynchronous AI job runner are modules in the same Node.js process, not independently deployed microservices. The browser canvas is the web client. MongoDB is the external persistence service; Gemini is an optional external provider.

## Runtime responsibilities

- **Web client:** renders the whiteboard and uses HTTP for board operations and WebSocket for collaboration.
- **HTTP API:** authenticates bearer tokens, resolves board roles, handles workspace/board operations, and exposes evaluator hooks.
- **Realtime sync:** owns one `Y.Doc` per active board, validates WebSocket edits, relays document updates and transient Awareness state, and handles room lifecycle.
- **Persistence:** stores entity metadata and the binary Yjs update/snapshot history for durable boards. Instant/evaluation boards remain in memory.
- **Async AI worker:** accepts `cluster`, `diagram`, and `summary` jobs, calls Gemini, and applies generated changes to the board's Yjs document. It currently runs in-process; queued jobs are not durable across restarts.

## Data model

```mermaid
erDiagram
    USER ||--o{ WORKSPACE : owns
    WORKSPACE ||--o{ BOARD : contains
    USER ||--o{ MEMBERSHIP : participates
    BOARD ||--o{ MEMBERSHIP : grants
    BOARD ||--o{ SHARE_LINK : exposes
    BOARD ||--o{ COMMENT : receives
    USER ||--o{ NOTIFICATION : receives
    BOARD ||--o{ BOARD_UPDATE : records
    BOARD ||--o{ BOARD_SNAPSHOT : snapshots
    BOARD ||--o{ AI_JOB : processes
```

| Entity | Stored data / purpose |
| --- | --- |
| `UserRecord` | Identity, display properties, guest and persistence flags. |
| `WorkspaceRecord` | Owner and workspace metadata. |
| `BoardRecord` | Workspace, owner, instant/evaluation flags, and board metadata. |
| `MembershipRecord` | Board/user role (`owner`, `editor`, `commenter`, or `viewer`). |
| `ShareLinkRecord` | Board-scoped token, granted role, expiration, and revocation state. |
| `BoardObject` | Canvas object fields held in the Yjs `objects` map. HTTP `w`/`h` are aliases for canonical `width`/`height`. |
| `BoardComment` / `AppNotification` | Collaboration annotations and user notifications. |
| `BoardUpdateDoc` | Incremental binary Yjs update with board sequence and compaction state. |
| `BoardSnapshotDoc` | Binary Yjs state plus history metadata and compacted sequence. |
| `AIJob` | In-process job status, result metadata, and undo information. Not durable today. |

MongoDB collection names are `users`, `workspaces`, `boards`, `memberships`, `share_links`, `comments`, `notifications`, `board_updates`, and `board_snapshots`. Active Yjs documents and AI jobs are memory-resident.

## Persistence and consistency

A room hydrates by applying its latest snapshot followed by uncompacted updates. Each accepted HTTP or WebSocket object mutation updates the same in-memory `Y.Doc`; its Yjs update is broadcast to other room clients and appended for durable boards. At the configured compaction threshold, a snapshot captures the room state and older covered update records are removed. Awareness presence is transient and is not persisted.

## Trade-offs and limits

- **Single process simplicity:** API, synchronization, and AI jobs share room state without a message broker. Horizontal scaling requires shared room coordination or sticky routing plus a distributed update/queue design.
- **Memory-resident jobs:** AI job state and evaluator sessions disappear on restart. A durable queue and worker deployment are follow-up work if retries and cross-instance jobs are required.
- **MongoDB availability:** durable account/workspace features require MongoDB; offline/instant boards are intentionally ephemeral.
- **Snapshot compaction:** reduces replay cost and update-log growth, but compaction is asynchronous and needs monitoring under larger boards/load.
- **AI usage accounting:** Gemini calls are asynchronous, but token/cost totals are not recorded durably. The README documents this limitation; health checks only validate local configuration, not provider quota.
- **Role-scoped endpoints:** evaluation hooks are disabled unless `ENABLE_EVAL_HOOKS=true`. Enable them only on deployments that need automated evaluation.
