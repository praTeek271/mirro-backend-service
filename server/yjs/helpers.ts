import type WebSocket from 'ws';
import type * as Y from 'yjs';
import type {
  BoardObject,
  BoardObjectType,
  HistorySnapshot,
  Role,
  TokenPayload,
} from '../../shared/types.ts';

export const COMPACTION_THRESHOLD = 100;
export const INSTANT_DISCONNECT_GRACE_MS = 8_000;
export const INSTANT_REST_IDLE_MS = 120_000;

export const VALID_OBJECT_TYPES = new Set<BoardObjectType>([
  'sticky',
  'rect',
  'ellipse',
  'text',
  'connector',
  'frame',
]);

export const ALLOWED_OBJECT_KEYS = new Set<string>([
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

export interface LocalSnapshot {
  meta: HistorySnapshot;
  data: Uint8Array;
}

export type ApiBoardObject = BoardObject & { w: number; h: number };

export function normalizeBoardObjectInput(input: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...input };
  if (normalized.width === undefined && normalized.w !== undefined) normalized.width = normalized.w;
  if (normalized.height === undefined && normalized.h !== undefined) normalized.height = normalized.h;
  delete normalized.w;
  delete normalized.h;
  return normalized;
}

export function serializeBoardObject(object: BoardObject): ApiBoardObject {
  return { ...object, w: object.width, h: object.height };
}

export function yMapToBoardObject(fallbackId: string, yObj: Y.Map<unknown>): BoardObject {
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

export function toFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function sanitizeObjectFieldValue(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(0, 8000);
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 200);
  return undefined;
}

export function rawDataToUint8Array(raw: WebSocket.RawData): Uint8Array {
  if (Buffer.isBuffer(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) {
    const combined = Buffer.concat(raw);
    return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
  }
  return new Uint8Array(raw);
}
