import * as Y from 'yjs';
import {
  Awareness,
  encodeAwarenessUpdate,
} from 'y-protocols/awareness';
import type WebSocket from 'ws';
import type {
  BoardLoadMetrics,
  ControlMessage,
} from '../../shared/types.ts';
import { encodeAwareness, encodeControl } from '../../shared/yjsProtocol.ts';
import type { YjsRoomManager } from './manager.ts';
import type { ConnectedClient, LocalSnapshot } from './helpers.ts';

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

  constructor(boardId: string, private readonly manager: YjsRoomManager) {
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
