# Mirro Database Guide

This document describes the MongoDB persistence implemented by the backend. The term "table" is used informally below; MongoDB stores documents in **collections**. The backend does not define SQL tables, run a migration framework, or enforce relational foreign keys.

## Connection and initialization

1. On server startup, `MongoPersistence.connect()` reads `MONGODB_URI` and resolves the database name from `MONGODB_DB_NAME` (or the URI, with `mirro` as a fallback).
2. The server connects and pings MongoDB. If the URI is absent or the connection fails, the server starts in offline, in-memory mode. Writes then are not durable across a server restart.
3. On a successful connection, `ensureIndexes()` creates the indexes listed below. MongoDB creates collections as needed when indexes or first writes are made; there is no separate schema migration or seed step.
4. The store removes leftover instant workspaces and related board data, then loads persistent metadata into process memory. Board documents are hydrated separately when a board room is opened.
5. Normal user, workspace, board, membership, sharing, comment, and notification writes update the in-memory store and are written through to MongoDB when persistence is enabled. Instant/guest sessions are intentionally ephemeral.

Indexes are ensured at each successful startup. Index creation failures are logged as warnings and do not currently abort startup.

## Collections

| Collection | Main fields | Use case and lifecycle |
| --- | --- | --- |
| `users` | `id`, `name`, `email`, `color`, optional `passwordHash`, `isGuest`, optional `persist`, `createdAt` | Registered accounts and user profiles. Passwords are represented by a hash, never the clear-text password. Guest users may exist in the running process, but are not written when `persist` is false. Unique index on `id`; unique `email` index applies only to registered users (`isGuest: false`). |
| `workspaces` | `id`, `name`, `ownerId`, `isInstant`, optional `persist`, `createdAt`, `updatedAt` | Groups boards under an owner. Persistent, non-instant workspaces are stored and loaded at startup. Indexes on unique `id` and `ownerId`. |
| `boards` | `id`, `workspaceId`, `name`, `ownerId`, `isInstant`, optional `isEval`, optional `persist`, `createdAt`, `updatedAt` | Board metadata and workspace/owner association. Actual collaborative board objects are in Yjs state, not embedded here. Persistent boards are stored and loaded at startup. Indexes on unique `id` and `workspaceId`. |
| `memberships` | `boardId`, `userId`, `role`, `createdAt` | Board-level access grants for `owner`, `editor`, `commenter`, or `viewer`. A unique compound index on `(boardId, userId)` prevents duplicate grants for a board/user pair. The board owner is also recorded on the board document. |
| `share_links` | `id`, `boardId`, `token`, `role`, `createdBy`, `revoked`, `createdAt`, optional `expiresAt` | Share invitations. The token is used to join a board with the specified non-owner role; revoked and expired links are rejected by the API. Indexes on unique `id`, unique `token`, and `boardId`. |
| `comments` | `id`, `boardId`, `objectId`, optional/null `parentId`, author fields, `body`, `resolved`, `mentions`, `createdAt`, `updatedAt` | Board-object comments and replies, including resolution state and mention data. Indexed by unique `id` and `(boardId, createdAt)` for board-scoped chronological retrieval. |
| `notifications` | `id`, `userId`, `boardId`, `boardName`, `commentId`, `objectId`, `type`, actor fields, `message`, `read`, `createdAt` | Per-user mention/reply notifications and read state. Indexed by unique `id` and `(userId, read, createdAt descending)` for unread and recent-notification queries. |
| `board_updates` | `boardId`, `seq`, `compacted`, binary `updateBlob`, `createdAt` | Append-only Yjs CRDT update log for durable boards. Used to replay edits made after the latest snapshot. Indexed by `(boardId, compacted, seq)`. Old updates captured by a saved snapshot are deleted. |
| `board_snapshots` | Snapshot metadata (`id`, `boardId`, `label`, creator, timestamp, sequence, size, object count, reason) plus binary `snapshotBlob` | Full encoded Yjs document states for board recovery, history, and compaction. Indexed by unique `id` and `(boardId, createdAt descending)`. Snapshot reasons are `auto`, `manual`, or `restore`. |

## Board state persistence

Yjs owns the collaborative object map (`objects`). When a document changes, the server broadcasts the update to other connected clients and appends the binary update to `board_updates` for persistent boards. The room tracks a sequence number per board.

At 100 uncompacted updates, the server creates an automatic snapshot. Manual history actions can also create snapshots. A snapshot records its sequence watermark; after it is saved, update records through that sequence are removed because their state is represented in the snapshot. On room hydration, the server applies the latest snapshot first, then applies any remaining uncompacted updates in sequence order.

Offline and instant boards can still work in memory, but they do not get durable `board_updates` or `board_snapshots` records. Offline room history is held locally in the running process and is not retained after restart.

## Relationships and class diagram

The lines below represent application-level ID references, not MongoDB-enforced foreign keys. `*` means many documents may refer to the associated entity.

```mermaid
classDiagram
    class User {
        +id: string
        +email: string
        +isGuest: boolean
    }
    class Workspace {
        +id: string
        +ownerId: string
        +isInstant: boolean
    }
    class Board {
        +id: string
        +workspaceId: string
        +ownerId: string
        +isInstant: boolean
    }
    class Membership {
        +boardId: string
        +userId: string
        +role: Role
    }
    class ShareLink {
        +id: string
        +boardId: string
        +token: string
        +role: Role
    }
    class Comment {
        +id: string
        +boardId: string
        +objectId: string
        +parentId: string
        +authorId: string
    }
    class Notification {
        +id: string
        +userId: string
        +boardId: string
        +commentId: string
        +objectId: string
    }
    class BoardUpdate {
        +boardId: string
        +seq: number
        +updateBlob: Binary
    }
    class BoardSnapshot {
        +id: string
        +boardId: string
        +lastCompactedSeq: number
        +snapshotBlob: Binary
    }

    User "1" --> "*" Workspace : owns
    Workspace "1" --> "*" Board : contains
    User "1" --> "*" Board : owns
    User "1" --> "*" Membership : receives
    Board "1" --> "*" Membership : grants access
    Board "1" --> "*" ShareLink : shares through
    Board "1" --> "*" Comment : has
    User "1" --> "*" Comment : authors
    Comment "0..1" --> "*" Comment : parent/replies
    User "1" --> "*" Notification : receives
    Board "1" --> "*" Notification : context
    Comment "0..1" --> "*" Notification : triggers
    Board "1" --> "*" BoardUpdate : update log
    Board "1" --> "*" BoardSnapshot : history/compaction
```

## Important boundaries

- A board object (sticky note, shape, connector, and related data) is part of the Yjs document. It is **not** an individual MongoDB document in the collections above.
- The Mongo collections store metadata and binary Yjs history; the server's `MirroStore` maps are an in-memory cache, not a second durable database.
- Instant/eval guest workspaces and boards are process-local. Startup cleanup purges persisted leftovers marked instant, including their board-related records.
- AI facilitator jobs and undo records are currently held in the AI service's in-memory maps. They are not persisted in any of these collections and are lost when the server process restarts.
- IDs such as `boardId`, `userId`, `objectId`, and `commentId` are application references. Except for the compound uniqueness constraints documented above, MongoDB does not validate that referenced documents exist.

## Code references

- Collection definitions, indexes, reads, and writes: `server/persistence.ts`
- Metadata cache and write-through behavior: `server/store.ts`
- Shared persisted-record shapes: `shared/types.ts`
- Yjs room hydration, updates, and compaction: `server/yjsManager.ts`
- Startup and metadata hydration: `server.ts`
