import crypto from 'node:crypto';
import * as Y from 'yjs';
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import type WebSocket from 'ws';
import type {
  BoardLoadMetrics,
  BoardObject,
  BoardObjectType,
  ControlMessage,
  HistorySnapshot,
  Role,
  TokenPayload,
  WorkspaceClosedReason,
} from '../shared/types.ts';
import {
  decodeMessage,
  encodeAwareness,
  encodeControl,
  encodeSyncStep1,
  encodeSyncStep2,
  encodeSyncUpdate,
} from '../shared/yjsProtocol.ts';
import { canEditBoard } from './permissions.ts';
import type { MongoPersistence } from './persistence.ts';
import type { MirroStore } from './store.ts';

export const COMPACTION_THRESHOLD = 100;
export const INSTANT_DISCONNECT_GRACE_MS = 8_000;
export const INSTANT_REST_IDLE_MS = 120_000;

const VALID_OBJECT_TYPES = new Set<BoardObjectType>([
  'sticky',
  'rect',
  'ellipse',
  'text',
  'connector',
  'frame',
]);

const ALLOWED_OBJECT_KEYS = new Set<string>([
  'id',
  'type',
  'x',
  'y',
  'width',
  'height',
  'text',
  'title',
  'color',
  'fill',
  'stroke',
  'strokeWidth',
  'fontSize',
  'rotation',
  'opacity',
  'zIndex',
  'parentId',
  'locked',
  'fromId',
  'toId',
  'fromSide',
  'toSide',
  'fromX',
  'fromY',
  'toX',
  'toY',
  'points',
  'createdBy',
  'updatedBy',
  'createdAt',
  'updatedAt',
  'aiJobId',
]);

export interface ConnectedClient {
  id: string;
  ws: WebSocket;
  user: TokenPayload;
  role: Role;
  boardId: string;
  isAlive: boolean;
  awarenessClientIds: Set<number>;
  windowStart: number;
  windowFrames: number;
}

interface LocalSnapshot {
  meta: HistorySnapshot;
  data: Uint8Array;
}

export class BoardRoom {
  public readonly boardId: string;
  public readonly doc: Y.Doc;
  public readonly awareness: Awareness;
  public readonly clients = new Set<ConnectedClient>();

  public hydrated = false;
  public hydrateDurationMs = 0;
  public seq = 0;
  public uncompactedUpdates = 0;
  public latestSnapshotSeq = 0;
  public lastCompactedAt: number | null = null;
  public compacting = false;

  public localSnapshots: LocalSnapshot[] = [];
  public disconnectTimer: NodeJS.Timeout | null = null;
  public idleTimer: NodeJS.Timeout | null = null;
  public destroyed = false;

  private readonly onDocUpdate: (update: Uint8Array, origin: unknown) => void;
  private readonly onAwarenessUpdate: (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => void;

  constructor(
    boardId: string,
    private readonly manager: YjsRoomManager,
  ) {
    this.boardId = boardId;
    this.doc = new Y.Doc();
    this.awareness = new Awareness(this.doc);

    this.onDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (this.destroyed) return;
      this.manager.handleRoomDocUpdate(this, update, origin);
    };

    this.onAwarenessUpdate = (changes, origin) => {
      if (this.destroyed) return;
      if (origin && typeof origin === 'object' && 'awarenessClientIds' in origin) {
        const client = origin as ConnectedClient;
        for (const cid of changes.added) client.awarenessClientIds.add(cid);
        for (const cid of changes.updated) client.awarenessClientIds.add(cid);
        for (const cid of changes.removed) client.awarenessClientIds.delete(cid);
      }

      const changedIds = [...changes.added, ...changes.updated, ...changes.removed];
      if (changedIds.length === 0) return;
      const encoded = encodeAwareness(encodeAwarenessUpdate(this.awareness, changedIds));
      for (const client of this.clients) {
        if (origin === client) continue;
        this.manager.safeSendBinary(client.ws, encoded);
      }
    };

    this.doc.on('update', this.onDocUpdate);
    this.awareness.on('update', this.onAwarenessUpdate);
  }

  getObjectsMap(): Y.Map<Y.Map<unknown>> {
    return this.doc.getMap<Y.Map<unknown>>('objects');
  }

  getObjectCount(): number {
    return this.getObjectsMap().size;
  }

  getLoadMetrics(isInstant: boolean): BoardLoadMetrics {
    const encoded = Y.encodeStateAsUpdate(this.doc);
    return {
      boardId: this.boardId,
      objectCount: this.getObjectCount(),
      connectedClients: this.clients.size,
      uncompactedUpdates: this.uncompactedUpdates,
      latestSnapshotSeq: this.latestSnapshotSeq,
      lastCompactedAt: this.lastCompactedAt,
      docByteSize: encoded.byteLength,
      isInstant,
      hydrated: this.hydrated,
      hydrateDurationMs: this.hydrateDurationMs,
    };
  }

  broadcastControl(msg: ControlMessage): void {
    const frame = encodeControl(msg);
    for (const client of this.clients) {
      this.manager.safeSendBinary(client.ws, frame);
    }
  }

  dispose(): void {
    this.destroyed = true;
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    this.awareness.destroy();
    this.doc.destroy();
  }
}

export class YjsRoomManager {
  public readonly rooms = new Map<string, BoardRoom>();
  private readonly hydrationPromises = new Map<string, Promise<BoardRoom>>();
  private readonly maxFramesPerSecond = 240;

  constructor(
    private readonly store: MirroStore,
    private readonly persistence: MongoPersistence,
  ) {}

  safeSendBinary(ws: WebSocket, data: Uint8Array): void {
    if (ws.readyState === 1 /* OPEN */) {
      ws.send(data, { binary: true }, (err) => {
        if (err) {
          // client likely closing
        }
      });
    }
  }

  getOrCreateRoomShell(boardId: string): BoardRoom {
    let room = this.rooms.get(boardId);
    if (!room) {
      room = new BoardRoom(boardId, this);
      this.rooms.set(boardId, room);
      this.scheduleInstantIdleTimer(room);
    }
    return room;
  }

  async ensureRoomLoaded(boardId: string): Promise<BoardRoom> {
    const existing = this.rooms.get(boardId);
    if (existing && existing.hydrated) {
      return existing;
    }

    const inFlight = this.hydrationPromises.get(boardId);
    if (inFlight) return inFlight;

    const promise = this.hydrateRoom(boardId).finally(() => {
      this.hydrationPromises.delete(boardId);
    });
    this.hydrationPromises.set(boardId, promise);
    return promise;
  }

  private async hydrateRoom(boardId: string): Promise<BoardRoom> {
    const started = Date.now();
    const room = this.getOrCreateRoomShell(boardId);

    if (this.store.isPersistentBoard(boardId)) {
      const latestSnap = await this.persistence.getLatestSnapshot(boardId);
      if (latestSnap) {
        Y.applyUpdate(room.doc, latestSnap.data, 'hydrate');
        room.latestSnapshotSeq = latestSnap.snapshot.lastCompactedSeq;
        room.lastCompactedAt = latestSnap.snapshot.createdAt;
        room.seq = Math.max(room.seq, latestSnap.snapshot.lastCompactedSeq);
      }

      const updates = await this.persistence.getUncompactedUpdates(boardId);
      for (const u of updates) {
        Y.applyUpdate(room.doc, u.data, 'hydrate');
        room.seq = Math.max(room.seq, u.seq);
      }
      room.uncompactedUpdates = updates.length;
    }

    room.hydrated = true;
    room.hydrateDurationMs = Date.now() - started;
    return room;
  }

  handleRoomDocUpdate(room: BoardRoom, update: Uint8Array, origin: unknown): void {
    // Do not rebroadcast or re-persist hydration replays
    if (origin === 'hydrate') return;

    const syncFrame = encodeSyncUpdate(update);
    for (const client of room.clients) {
      if (origin === client) continue;
      this.safeSendBinary(client.ws, syncFrame);
    }

    room.seq += 1;
    room.uncompactedUpdates += 1;
    const currentSeq = room.seq;

    this.store.touchBoard(room.boardId).catch(() => {});

    if (this.store.isPersistentBoard(room.boardId)) {
      this.persistence.appendUpdate(room.boardId, currentSeq, update).catch((err) => {
        console.warn('[yjs] Failed to append board update:', err?.message ?? err);
      });
    }

    if (room.uncompactedUpdates >= COMPACTION_THRESHOLD && !room.compacting) {
      this.compactRoom(room, {
        label: 'Auto snapshot',
        createdBy: 'system',
        createdByName: 'System',
        reason: 'auto',
      }).catch((err) => {
        console.warn('[yjs] Auto-compaction failed:', err?.message ?? err);
      });
    }
  }

  async compactRoom(
    room: BoardRoom,
    options: {
      label: string;
      createdBy: string;
      createdByName: string;
      reason: 'auto' | 'manual' | 'restore';
    },
  ): Promise<HistorySnapshot> {
    if (room.compacting && options.reason === 'auto') {
      throw new Error('Compaction already in progress');
    }
    room.compacting = true;
    try {
      const snapshotBlob = Y.encodeStateAsUpdate(room.doc);
      const snapshot: HistorySnapshot = {
        id: `snap_${crypto.randomUUID()}`,
        boardId: room.boardId,
        label: options.label,
        createdBy: options.createdBy,
        createdByName: options.createdByName,
        createdAt: Date.now(),
        lastCompactedSeq: room.seq,
        byteSize: snapshotBlob.byteLength,
        objectCount: room.getObjectCount(),
        reason: options.reason,
      };

      if (this.store.isPersistentBoard(room.boardId)) {
        await this.persistence.saveSnapshot(snapshot, snapshotBlob);
      } else {
        room.localSnapshots.unshift({ meta: snapshot, data: snapshotBlob });
        if (room.localSnapshots.length > 50) room.localSnapshots.pop();
      }

      room.latestSnapshotSeq = snapshot.lastCompactedSeq;
      room.lastCompactedAt = snapshot.createdAt;
      room.uncompactedUpdates = 0;
      return snapshot;
    } finally {
      room.compacting = false;
    }
  }

  async listSnapshots(boardId: string): Promise<HistorySnapshot[]> {
    const room = await this.ensureRoomLoaded(boardId);
    if (this.store.isPersistentBoard(boardId)) {
      return this.persistence.listSnapshots(boardId);
    }
    return room.localSnapshots.map((s) => s.meta);
  }

  async restoreSnapshot(
    boardId: string,
    snapshotId: string,
    actor: TokenPayload,
  ): Promise<HistorySnapshot | null> {
    const room = await this.ensureRoomLoaded(boardId);
    let data: Uint8Array | null = null;
    let sourceLabel = snapshotId;

    if (this.store.isPersistentBoard(boardId)) {
      const found = await this.persistence.getSnapshotById(boardId, snapshotId);
      if (found) {
        data = found.data;
        sourceLabel = found.snapshot.label;
      }
    } else {
      const found = room.localSnapshots.find((s) => s.meta.id === snapshotId);
      if (found) {
        data = found.data;
        sourceLabel = found.meta.label;
      }
    }

    if (!data) return null;

    const tempDoc = new Y.Doc();
    try {
      Y.applyUpdate(tempDoc, data);
      const targetObjects = tempDoc.getMap<Y.Map<unknown>>('objects');

      room.doc.transact(() => {
        const objects = room.getObjectsMap();
        for (const existingKey of Array.from(objects.keys())) {
          objects.delete(existingKey);
        }
        targetObjects.forEach((yObj, key) => {
          const cloned = new Y.Map<unknown>();
          yObj.forEach((v, k) => cloned.set(k, v));
          objects.set(key, cloned);
        });
      }, 'rest');
    } finally {
      tempDoc.destroy();
    }

    return this.compactRoom(room, {
      label: `Restored: ${sourceLabel}`,
      createdBy: actor.sub,
      createdByName: actor.name,
      reason: 'restore',
    });
  }

  attachClient(room: BoardRoom, ws: WebSocket, user: TokenPayload, role: Role): ConnectedClient {
    const client: ConnectedClient = {
      id: `cl_${crypto.randomUUID()}`,
      ws,
      user,
      role,
      boardId: room.boardId,
      isAlive: true,
      awarenessClientIds: new Set<number>(),
      windowStart: Date.now(),
      windowFrames: 0,
    };

    room.clients.add(client);

    // Clear pending instant cleanup timers on active connection
    if (room.disconnectTimer) {
      clearTimeout(room.disconnectTimer);
      room.disconnectTimer = null;
    }
    if (room.idleTimer) {
      clearTimeout(room.idleTimer);
      room.idleTimer = null;
    }

    const board = this.store.boards.get(room.boardId);
    const loadMetrics = room.getLoadMetrics(Boolean(board?.isInstant));

    // Initial handshake: ready -> syncStep1 -> syncStep2 -> existing awareness
    this.safeSendBinary(
      ws,
      encodeControl({
        type: 'ready',
        clientId: client.id,
        boardId: room.boardId,
        role,
        loadMetrics,
      }),
    );

    this.safeSendBinary(ws, encodeSyncStep1(Y.encodeStateVector(room.doc)));
    this.safeSendBinary(ws, encodeSyncStep2(Y.encodeStateAsUpdate(room.doc)));

    const existingAwarenessIds = Array.from(room.awareness.getStates().keys());
    if (existingAwarenessIds.length > 0) {
      this.safeSendBinary(
        ws,
        encodeAwareness(encodeAwarenessUpdate(room.awareness, existingAwarenessIds)),
      );
    }

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (rawData, isBinary) => {
      this.handleClientMessage(room, client, rawData, isBinary);
    });

    ws.on('close', () => {
      this.detachClient(room, client);
    });

    ws.on('error', () => {
      this.detachClient(room, client);
    });

    return client;
  }

  private handleClientMessage(
    room: BoardRoom,
    client: ConnectedClient,
    rawData: WebSocket.RawData,
    isBinary: boolean,
  ): void {
    // Per-client frame rate limit
    const now = Date.now();
    if (now - client.windowStart >= 1000) {
      client.windowStart = now;
      client.windowFrames = 0;
    }
    client.windowFrames += 1;
    if (client.windowFrames > this.maxFramesPerSecond) {
      this.safeSendBinary(
        client.ws,
        encodeControl({
          type: 'error',
          code: 400,
          message: 'Rate limit exceeded for WebSocket frames.',
        }),
      );
      return;
    }

    if (!isBinary) {
      this.safeSendBinary(
        client.ws,
        encodeControl({
          type: 'error',
          code: 400,
          message: 'Binary lib0 wire protocol frames are required.',
        }),
      );
      return;
    }

    const bytes = rawDataToUint8Array(rawData);
    let decoded;
    try {
      decoded = decodeMessage(bytes);
    } catch {
      this.safeSendBinary(
        client.ws,
        encodeControl({
          type: 'error',
          code: 400,
          message: 'Malformed binary protocol frame.',
        }),
      );
      return;
    }

    if (decoded.kind === 'syncStep1') {
      try {
        const diff = Y.encodeStateAsUpdate(room.doc, decoded.payload);
        this.safeSendBinary(client.ws, encodeSyncStep2(diff));
      } catch {
        this.safeSendBinary(
          client.ws,
          encodeControl({
            type: 'error',
            code: 400,
            message: 'Malformed Yjs state vector in syncStep1.',
          }),
        );
      }
      return;
    }

    if (decoded.kind === 'syncStep2' || decoded.kind === 'syncUpdate') {
      if (!canEditBoard(client.role)) {
        this.safeSendBinary(
          client.ws,
          encodeControl({
            type: 'error',
            code: 403,
            message: `Role '${client.role}' does not have permission to edit this board.`,
          }),
        );
        return;
      }
      try {
        Y.applyUpdate(room.doc, decoded.payload, client);
      } catch {
        this.safeSendBinary(
          client.ws,
          encodeControl({
            type: 'error',
            code: 400,
            message: 'Malformed Yjs binary update payload.',
          }),
        );
      }
      return;
    }

    if (decoded.kind === 'awareness') {
      try {
        applyAwarenessUpdate(room.awareness, decoded.payload, client);
      } catch {
        this.safeSendBinary(
          client.ws,
          encodeControl({
            type: 'error',
            code: 400,
            message: 'Malformed awareness payload.',
          }),
        );
      }
      return;
    }

    // Client-originated control messages are ignored
  }

  private detachClient(room: BoardRoom, client: ConnectedClient): void {
    if (!room.clients.has(client)) return;
    room.clients.delete(client);

    if (client.awarenessClientIds.size > 0) {
      try {
        removeAwarenessStates(
          room.awareness,
          Array.from(client.awarenessClientIds),
          'disconnect',
        );
      } catch {
        // ignore
      }
      client.awarenessClientIds.clear();
    }

    if (room.clients.size === 0) {
      this.scheduleInstantDisconnectGrace(room);
    }
  }

  private scheduleInstantIdleTimer(room: BoardRoom): void {
    const board = this.store.boards.get(room.boardId);
    if (!board || !board.isInstant || board.isEval) return;
    if (room.idleTimer) clearTimeout(room.idleTimer);
    room.idleTimer = setTimeout(() => {
      if (room.clients.size === 0 && !room.destroyed) {
        this.closeInstantWorkspace(board.workspaceId, 'no_clients');
      }
    }, INSTANT_REST_IDLE_MS);
    room.idleTimer.unref?.();
  }

  private scheduleInstantDisconnectGrace(room: BoardRoom): void {
    const board = this.store.boards.get(room.boardId);
    if (!board || !board.isInstant || board.isEval) return;
    if (room.disconnectTimer) clearTimeout(room.disconnectTimer);
    room.disconnectTimer = setTimeout(() => {
      if (room.clients.size === 0 && !room.destroyed) {
        this.closeInstantWorkspace(board.workspaceId, 'no_clients');
      }
    }, INSTANT_DISCONNECT_GRACE_MS);
    room.disconnectTimer.unref?.();
  }

  closeInstantWorkspace(workspaceId: string, reason: WorkspaceClosedReason): void {
    const boardIds = this.store.destroyInstantWorkspace(workspaceId);
    for (const boardId of boardIds) {
      const room = this.rooms.get(boardId);
      if (!room) continue;
      room.broadcastControl({
        type: 'workspace:closed',
        workspaceId,
        reason,
      });
      for (const client of Array.from(room.clients)) {
        try {
          client.ws.close(1000, reason);
        } catch {
          // ignore
        }
      }
      room.clients.clear();
      room.dispose();
      this.rooms.delete(boardId);
    }
  }

  broadcastControl(boardId: string, msg: ControlMessage): void {
    const room = this.rooms.get(boardId);
    if (!room || room.destroyed) return;
    room.broadcastControl(msg);
  }

  runHeartbeat(): void {
    for (const room of this.rooms.values()) {
      for (const client of Array.from(room.clients)) {
        if (!client.isAlive) {
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
          this.detachClient(room, client);
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          this.detachClient(room, client);
        }
      }
    }
  }

  closeAllForShutdown(): void {
    for (const room of this.rooms.values()) {
      for (const client of Array.from(room.clients)) {
        try {
          client.ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
      room.clients.clear();
      room.dispose();
    }
    this.rooms.clear();
  }

  // ---- CRDT Object CRUD helpers ----

  getObjects(room: BoardRoom): BoardObject[] {
    const list: BoardObject[] = [];
    room.getObjectsMap().forEach((yObj, key) => {
      list.push(yMapToBoardObject(key, yObj));
    });
    return list;
  }

  getObject(room: BoardRoom, objectId: string): BoardObject | null {
    const yObj = room.getObjectsMap().get(objectId);
    if (!yObj) return null;
    return yMapToBoardObject(objectId, yObj);
  }

  createObject(room: BoardRoom, input: Record<string, unknown>, actorId: string): BoardObject {
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim().slice(0, 128)
        : `obj_${crypto.randomUUID()}`;
    const type: BoardObjectType =
      typeof input.type === 'string' && VALID_OBJECT_TYPES.has(input.type as BoardObjectType)
        ? (input.type as BoardObjectType)
        : 'sticky';

    const now = Date.now();
    const sanitized: BoardObject = {
      id,
      type,
      x: toFiniteNumber(input.x, 120),
      y: toFiniteNumber(input.y, 120),
      width: toFiniteNumber(input.width, type === 'connector' ? 0 : 200),
      height: toFiniteNumber(input.height, type === 'connector' ? 0 : 120),
      createdBy: actorId,
      updatedBy: actorId,
      createdAt: now,
      updatedAt: now,
    };

    for (const [key, value] of Object.entries(input)) {
      if (!ALLOWED_OBJECT_KEYS.has(key)) continue;
      if (key === 'id' || key === 'type' || key === 'x' || key === 'y' || key === 'width' || key === 'height') {
        continue;
      }
      if (value !== undefined) sanitized[key] = sanitizeObjectFieldValue(value);
    }

    room.doc.transact(() => {
      const yObj = new Y.Map<unknown>();
      for (const [k, v] of Object.entries(sanitized)) {
        if (v !== undefined) yObj.set(k, v);
      }
      room.getObjectsMap().set(id, yObj);
    }, 'rest');

    return sanitized;
  }

  createObjectsBatch(room: BoardRoom, items: BoardObject[]): void {
    room.doc.transact(() => {
      const map = room.getObjectsMap();
      for (const item of items) {
        const yObj = new Y.Map<unknown>();
        for (const [k, v] of Object.entries(item)) {
          if (v !== undefined) yObj.set(k, v);
        }
        map.set(item.id, yObj);
      }
    }, 'rest');
  }

  updateObject(
    room: BoardRoom,
    objectId: string,
    patch: Record<string, unknown>,
    actorId: string,
  ): BoardObject | null {
    const map = room.getObjectsMap();
    const yObj = map.get(objectId);
    if (!yObj) return null;

    room.doc.transact(() => {
      for (const [key, value] of Object.entries(patch)) {
        if (!ALLOWED_OBJECT_KEYS.has(key) || key === 'id' || key === 'createdAt' || key === 'createdBy') {
          continue;
        }
        if (key === 'type') {
          if (typeof value === 'string' && VALID_OBJECT_TYPES.has(value as BoardObjectType)) {
            yObj.set('type', value);
          }
          continue;
        }
        if (value === undefined) continue;
        yObj.set(key, sanitizeObjectFieldValue(value));
      }
      yObj.set('updatedBy', actorId);
      yObj.set('updatedAt', Date.now());
    }, 'rest');

    return yMapToBoardObject(objectId, yObj);
  }

  deleteObject(room: BoardRoom, objectId: string): boolean {
    const map = room.getObjectsMap();
    if (!map.has(objectId)) return false;
    room.doc.transact(() => {
      map.delete(objectId);
    }, 'rest');
    return true;
  }
}

function yMapToBoardObject(fallbackId: string, yObj: Y.Map<unknown>): BoardObject {
  const obj: Record<string, unknown> = { id: fallbackId };
  yObj.forEach((value, key) => {
    obj[key] = value;
  });
  if (typeof obj.type !== 'string') obj.type = 'sticky';
  if (typeof obj.x !== 'number') obj.x = 0;
  if (typeof obj.y !== 'number') obj.y = 0;
  if (typeof obj.width !== 'number') obj.width = 0;
  if (typeof obj.height !== 'number') obj.height = 0;
  return obj as BoardObject;
}

function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sanitizeObjectFieldValue(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(0, 8000);
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 200);
  return undefined;
}

function rawDataToUint8Array(raw: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const combined = Buffer.concat(raw);
    return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
  }
  return new Uint8Array(raw);
}
