import crypto from 'node:crypto';
import * as Y from 'yjs';
import {
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness';
import type WebSocket from 'ws';
import type {
  BoardObject,
  BoardObjectType,
  ControlMessage,
  HistorySnapshot,
  Role,
  TokenPayload,
  WorkspaceClosedReason,
} from '../../shared/types.ts';
import {
  decodeMessage,
  encodeAwareness,
  encodeControl,
  encodeSyncStep1,
  encodeSyncStep2,
  encodeSyncUpdate,
} from '../../shared/yjsProtocol.ts';
import { canEditBoard } from '../permissions.ts';
import type { MongoPersistence } from '../persistence.ts';
import type { MirroStore } from '../store/index.ts';
import {
  ALLOWED_OBJECT_KEYS,
  COMPACTION_THRESHOLD,
  INSTANT_DISCONNECT_GRACE_MS,
  INSTANT_REST_IDLE_MS,
  VALID_OBJECT_TYPES,
  normalizeBoardObjectInput,
  rawDataToUint8Array,
  sanitizeObjectFieldValue,
  toFiniteNumber,
  yMapToBoardObject,
  type ConnectedClient,
} from './helpers.ts';
import { BoardRoom } from './room.ts';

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
    if (existing && existing.hydrated) return existing;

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
        for (const existingKey of Array.from(objects.keys())) objects.delete(existingKey);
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

    this.safeSendBinary(ws, encodeControl({
      type: 'ready',
      clientId: client.id,
      boardId: room.boardId,
      role,
      loadMetrics,
    }));
    this.safeSendBinary(ws, encodeSyncStep1(Y.encodeStateVector(room.doc)));
    this.safeSendBinary(ws, encodeSyncStep2(Y.encodeStateAsUpdate(room.doc)));

    const existingAwarenessIds = Array.from(room.awareness.getStates().keys());
    if (existingAwarenessIds.length > 0) {
      this.safeSendBinary(ws, encodeAwareness(encodeAwarenessUpdate(room.awareness, existingAwarenessIds)));
    }

    ws.on('pong', () => { client.isAlive = true; });
    ws.on('message', (rawData, isBinary) => {
      this.handleClientMessage(room, client, rawData, isBinary);
    });
    ws.on('close', () => { this.detachClient(room, client); });
    ws.on('error', () => { this.detachClient(room, client); });

    return client;
  }

  private handleClientMessage(
    room: BoardRoom,
    client: ConnectedClient,
    rawData: WebSocket.RawData,
    isBinary: boolean,
  ): void {
    const now = Date.now();
    if (now - client.windowStart >= 1000) {
      client.windowStart = now;
      client.windowFrames = 0;
    }
    client.windowFrames += 1;
    if (client.windowFrames > this.maxFramesPerSecond) {
      this.safeSendBinary(client.ws, encodeControl({
        type: 'error',
        code: 400,
        message: 'Rate limit exceeded for WebSocket frames.',
      }));
      return;
    }

    if (!isBinary) {
      this.safeSendBinary(client.ws, encodeControl({
        type: 'error',
        code: 400,
        message: 'Binary lib0 wire protocol frames are required.',
      }));
      return;
    }

    const bytes = rawDataToUint8Array(rawData);
    let decoded;
    try {
      decoded = decodeMessage(bytes);
    } catch {
      this.safeSendBinary(client.ws, encodeControl({
        type: 'error',
        code: 400,
        message: 'Malformed binary protocol frame.',
      }));
      return;
    }

    if (decoded.kind === 'syncStep1') {
      try {
        const diff = Y.encodeStateAsUpdate(room.doc, decoded.payload);
        this.safeSendBinary(client.ws, encodeSyncStep2(diff));
      } catch {
        this.safeSendBinary(client.ws, encodeControl({
          type: 'error',
          code: 400,
          message: 'Malformed Yjs state vector in syncStep1.',
        }));
      }
      return;
    }

    if (decoded.kind === 'syncStep2' || decoded.kind === 'syncUpdate') {
      if (!canEditBoard(client.role)) {
        this.safeSendBinary(client.ws, encodeControl({
          type: 'error',
          code: 403,
          message: `Role '${client.role}' does not have permission to edit this board.`,
        }));
        return;
      }
      try {
        Y.applyUpdate(room.doc, decoded.payload, client);
      } catch {
        this.safeSendBinary(client.ws, encodeControl({
          type: 'error',
          code: 400,
          message: 'Malformed Yjs binary update payload.',
        }));
      }
      return;
    }

    if (decoded.kind === 'awareness') {
      try {
        applyAwarenessUpdate(room.awareness, decoded.payload, client);
      } catch {
        this.safeSendBinary(client.ws, encodeControl({
          type: 'error',
          code: 400,
          message: 'Malformed awareness payload.',
        }));
      }
      return;
    }
  }

  private detachClient(room: BoardRoom, client: ConnectedClient): void {
    if (!room.clients.has(client)) return;
    room.clients.delete(client);

    if (client.awarenessClientIds.size > 0) {
      try {
        removeAwarenessStates(room.awareness, Array.from(client.awarenessClientIds), 'disconnect');
      } catch {
        // ignore
      }
      client.awarenessClientIds.clear();
    }

    if (room.clients.size === 0) this.scheduleInstantDisconnectGrace(room);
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
      room.broadcastControl({ type: 'workspace:closed', workspaceId, reason });
      for (const client of Array.from(room.clients)) {
        try { client.ws.close(1000, reason); } catch { // ignore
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
          try { client.ws.terminate(); } catch { // ignore
          }
          this.detachClient(room, client);
          continue;
        }
        client.isAlive = false;
        try { client.ws.ping(); } catch { this.detachClient(room, client); }
      }
    }
  }

  closeAllForShutdown(): void {
    for (const room of this.rooms.values()) {
      for (const client of Array.from(room.clients)) {
        try { client.ws.close(1001, 'Server shutting down'); } catch { // ignore
        }
      }
      room.clients.clear();
      room.dispose();
    }
    this.rooms.clear();
  }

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
    const normalizedInput = normalizeBoardObjectInput(input);
    const id = typeof normalizedInput.id === 'string' && normalizedInput.id.trim()
      ? normalizedInput.id.trim().slice(0, 128)
      : `obj_${crypto.randomUUID()}`;
    const type: BoardObjectType = typeof normalizedInput.type === 'string' && VALID_OBJECT_TYPES.has(normalizedInput.type as BoardObjectType)
      ? (normalizedInput.type as BoardObjectType)
      : 'sticky';

    const now = Date.now();
    const sanitized: BoardObject = {
      id,
      type,
      x: toFiniteNumber(normalizedInput.x, 120),
      y: toFiniteNumber(normalizedInput.y, 120),
      width: toFiniteNumber(normalizedInput.width, type === 'connector' ? 0 : 200),
      height: toFiniteNumber(normalizedInput.height, type === 'connector' ? 0 : 120),
      createdBy: actorId,
      updatedBy: actorId,
      createdAt: now,
      updatedAt: now,
    };

    for (const [key, value] of Object.entries(normalizedInput)) {
      if (!ALLOWED_OBJECT_KEYS.has(key) || ['id', 'type', 'x', 'y', 'width', 'height'].includes(key)) continue;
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
    const normalizedPatch = normalizeBoardObjectInput(patch);
    const map = room.getObjectsMap();
    const yObj = map.get(objectId);
    if (!yObj) return null;

    room.doc.transact(() => {
      for (const [key, value] of Object.entries(normalizedPatch)) {
        if (!ALLOWED_OBJECT_KEYS.has(key) || ['id', 'createdAt', 'createdBy'].includes(key)) continue;
        if (key === 'type') {
          if (typeof value === 'string' && VALID_OBJECT_TYPES.has(value as BoardObjectType)) yObj.set('type', value);
          continue;
        }
        if (value !== undefined) yObj.set(key, sanitizeObjectFieldValue(value));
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
