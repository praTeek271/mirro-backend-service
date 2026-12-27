# Yjs in Mirro

## What Yjs is

Yjs is an open-source framework for building collaborative applications. Its shared data types form a **CRDT** (conflict-free replicated data type): each participant can make local changes, and Yjs can merge updates from different participants so replicas converge without requiring every edit to be serialized through one central lock or immediate request/response cycle.

A Yjs document (`Y.Doc`) is the shared state container. It can hold collaborative types such as maps and arrays. Yjs encodes document changes as compact binary updates. A state vector summarizes which updates a replica already knows, allowing peers to exchange only the missing differences. Applying the same updates more than once is safe, which helps with delivery and reconnection.

Yjs also has **Awareness**, a separate, transient protocol for presence information such as who is connected or their current cursor/selection. Awareness is not part of the durable document state.

## Why this project uses it

Mirro boards are edited by multiple users at once. If the server simply replaced a complete board JSON object on each edit, simultaneous changes could overwrite one another, and clients would need to repeatedly send large full-board payloads. Yjs gives this project incremental, mergeable board changes and a common document that the server can synchronize across connected clients.

Yjs does not replace the rest of the backend. It does not provide Mirro's login, board membership, role authorization, HTTP APIs, or database by itself. The backend implements those boundaries around the Yjs document and WebSocket protocol.

## How Mirro uses Yjs

### One document per board room

`YjsRoomManager` creates a `BoardRoom` for a board. A room contains a `Y.Doc`, an Awareness instance, and the connected clients. Board objects are stored in the document's top-level map named `objects`; each entry is keyed by object ID and holds a Y.Map of that object's fields.

The server's REST object operations also mutate this same Yjs document inside Yjs transactions. That means a change made through a REST route follows the same document update, WebSocket broadcast, and persistence path as an edit received from a connected client.

### WebSocket synchronization

Clients connect to `/ws` (or `/ws/:boardId`) with a board ID and a signed token. Before accepting the WebSocket, the server checks the origin, token, board, and resolved board role, then loads the board room.

The server sends a `ready` control message followed by Yjs synchronization messages. A state-vector exchange lets a client and server identify missing document state and send the needed update. Once connected:

- A valid client document update is applied to the room's `Y.Doc`.
- The Yjs document emits the resulting update, which the server broadcasts to the other connected clients.
- Awareness updates are relayed to other room clients, and a client's awareness state is removed when that client disconnects.
- Application control messages (such as readiness and AI progress) share the binary WebSocket envelope but are separate from Yjs document updates.

The wire format is custom to this project and is defined in `shared/yjsProtocol.ts`. It uses lib0 varuint framing to distinguish sync messages, awareness messages, and JSON control messages; it is not just arbitrary JSON sent over a socket.

### Roles and validation

Yjs merges document changes; it does not decide who is allowed to make them. The WebSocket handler checks the connected role before applying a sync update. Viewer clients can receive shared state but cannot submit document edits. REST routes apply their own authentication and role checks. REST-created object data is also validated/sanitized by the room manager before being written to Yjs.

### MongoDB durability and recovery

For persistent boards, document updates are appended as binary records in MongoDB's `board_updates` collection. Every 100 uncompacted updates, the server encodes the current document state as a snapshot in `board_snapshots` and removes updates already represented by that snapshot. Manual and restore history actions can also create snapshots.

When a persistent board room is loaded, the server applies the latest snapshot and then replays any remaining uncompacted updates in sequence order. MongoDB stores Yjs binary state and snapshot metadata; board objects are not stored as separate MongoDB rows/documents. See [DATABASE_GUIDE.md](DATABASE_GUIDE.md) for collection and lifecycle details.

Instant/eval boards and offline mode use in-memory room state rather than durable Yjs update/snapshot collections. That state is not guaranteed to survive a process restart.

## Collaboration lifecycle

```mermaid
sequenceDiagram
    participant ClientA as Client A
    participant Server as Mirro WebSocket server
    participant Doc as Board Y.Doc
    participant Mongo as MongoDB
    participant ClientB as Client B

    ClientA->>Server: Connect with board ID and bearer token
    Server->>Server: Check origin, token, board, and role
    Server->>Mongo: Load latest snapshot and remaining updates
    Mongo-->>Server: Binary snapshot and update records
    Server->>Doc: Apply snapshot, then updates
    Server-->>ClientA: Ready + sync state
    Server-->>ClientB: Shared state during its sync
    ClientA->>Server: Binary Yjs update
    Server->>Doc: Apply update (if role may edit)
    Doc-->>Server: Document update event
    Server-->>ClientB: Broadcast binary Yjs update
    Server->>Mongo: Append update for persistent board
    Server-->>ClientA: Broadcast to other clients only
    Note over ClientA,ClientB: Awareness presence is relayed separately and is transient
```

## Key code locations

- `server/yjsManager.ts`: Board rooms, Y.Doc and Awareness lifecycle, sync handling, role enforcement for WebSocket edits, object CRUD, update broadcast, hydration, and snapshot compaction.
- `shared/yjsProtocol.ts`: Binary message types and encoding/decoding for sync, awareness, and control messages.
- `server/persistence.ts`: MongoDB storage and retrieval for binary updates and snapshots.
- `server.ts`: `/ws` upgrade, origin/token/board/role checks, and room hydration before connection.
- `shared/types.ts`: Shared board object, history, role, and control-message types.

## Keep in mind

- Yjs is the shared-state and merge layer, not the authorization layer.
- Document updates are durable only when the board is persistent and MongoDB is connected.
- Awareness/presence is ephemeral and is not included in saved document snapshots.
- The project implements its own WebSocket framing and room manager around Yjs; it does not rely on Yjs to provide the application server or database.
