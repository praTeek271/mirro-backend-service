export type Role = 'viewer' | 'commenter' | 'editor' | 'owner';

export type DbMode = 'mongo' | 'offline';
export type ConnectionStatus = 'online' | 'syncing' | 'offline';

export type BoardObjectType =
  | 'sticky'
  | 'rect'
  | 'ellipse'
  | 'text'
  | 'connector'
  | 'frame';

export const COMMENTABLE_OBJECT_TYPES = ['rect', 'frame', 'ellipse'] as const;
export type CommentableObjectType = (typeof COMMENTABLE_OBJECT_TYPES)[number];

export function isCommentableObjectType(type: string): type is CommentableObjectType {
  return (COMMENTABLE_OBJECT_TYPES as readonly string[]).includes(type);
}

export type AnchorSide = 'top' | 'right' | 'bottom' | 'left';

export type BoardTemplateId =
  | 'sprint-retro'
  | 'user-journey-map'
  | 'kanban'
  | 'flowchart';

export type AIJobType = 'cluster' | 'diagram' | 'summary';
export type AIJobStatus =
  | 'queued'
  | 'analyzing'
  | 'generating'
  | 'applying'
  | 'done'
  | 'error';

export type WorkspaceClosedReason = 'owner_closed' | 'no_clients';

export interface TokenPayload {
  sub: string;
  name: string;
  email: string;
  color: string;
  isGuest?: boolean;
  boardId?: string;
  boardRole?: Role;
  iat: number;
  exp: number;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  color: string;
  passwordHash?: string;
  isGuest: boolean;
  persist?: boolean;
  createdAt: number;
}

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  color: string;
  isGuest: boolean;
  createdAt: number;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  ownerId: string;
  isInstant: boolean;
  persist?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BoardRecord {
  id: string;
  workspaceId: string;
  name: string;
  ownerId: string;
  isInstant: boolean;
  isEval?: boolean;
  persist?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BoardSummary extends BoardRecord {
  objectCount: number;
  role: Role;
}

export interface MembershipRecord {
  boardId: string;
  userId: string;
  role: Role;
  createdAt: number;
}

export interface BoardMember {
  userId: string;
  name: string;
  email: string;
  color: string;
  role: Role;
  isGuest: boolean;
  createdAt: number;
}

export interface ShareLinkRecord {
  id: string;
  boardId: string;
  token: string;
  role: Exclude<Role, 'owner'>;
  createdBy: string;
  revoked: boolean;
  createdAt: number;
  expiresAt?: number;
}

export interface ShareLinkSummary {
  id: string;
  boardId: string;
  token: string;
  role: Exclude<Role, 'owner'>;
  createdBy: string;
  revoked: boolean;
  createdAt: number;
  expiresAt?: number;
}

export interface BoardObject {
  id: string;
  type: BoardObjectType;
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  title?: string;
  color?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  fontSize?: number;
  rotation?: number;
  opacity?: number;
  zIndex?: number;
  parentId?: string | null;
  locked?: boolean;
  // Connector fields
  fromId?: string | null;
  toId?: string | null;
  fromSide?: AnchorSide | null;
  toSide?: AnchorSide | null;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  points?: Array<{ x: number; y: number }>;
  // Metadata
  createdBy?: string;
  updatedBy?: string;
  createdAt?: number;
  updatedAt?: number;
  aiJobId?: string;
  [key: string]: unknown;
}

export interface BoardComment {
  id: string;
  boardId: string;
  objectId: string;
  parentId: string | null;
  authorId: string;
  authorName: string;
  authorColor: string;
  body: string;
  resolved: boolean;
  mentions: string[];
  createdAt: number;
  updatedAt: number;
}

export interface AppNotification {
  id: string;
  userId: string;
  boardId: string;
  boardName: string;
  commentId: string;
  objectId: string;
  type: 'mention' | 'reply';
  actorName: string;
  actorColor: string;
  message: string;
  read: boolean;
  createdAt: number;
}

export interface HistorySnapshot {
  id: string;
  boardId: string;
  label: string;
  createdBy: string;
  createdByName: string;
  createdAt: number;
  lastCompactedSeq: number;
  byteSize: number;
  objectCount: number;
  reason: 'auto' | 'manual' | 'restore';
}

export interface BoardLoadMetrics {
  boardId: string;
  objectCount: number;
  connectedClients: number;
  uncompactedUpdates: number;
  latestSnapshotSeq: number;
  lastCompactedAt: number | null;
  docByteSize: number;
  isInstant: boolean;
  hydrated: boolean;
  hydrateDurationMs: number;
}

export interface AIJob {
  id: string;
  boardId: string;
  type: AIJobType;
  status: AIJobStatus;
  label: string;
  prompt?: string;
  createdBy: string;
  createdByName: string;
  createdAt: number;
  updatedAt: number;
  error?: string;
  result?: {
    summaryText?: string;
    clusters?: Array<{ title: string; objectIds: string[]; frameId?: string }>;
    createdObjectIds?: string[];
    movedObjectIds?: string[];
    droppedObjectId?: string;
    usedFallback?: boolean;
  };
  canUndo: boolean;
  undone: boolean;
}

export interface AIJobUndoRecord {
  jobId: string;
  createdObjectIds: string[];
  previousObjects: Array<{ id: string; data: BoardObject }>;
}

export interface LaserPoint {
  x: number;
  y: number;
  t: number;
}

export interface PresenceUser {
  user: {
    userId: string;
    name: string;
    color: string;
    role: Role;
  };
  cursor: { x: number; y: number } | null;
  selectedObjectIds: string[];
  editingObjectId: string | null;
  laser: {
    color: string;
    width: number;
    active: boolean;
    points: LaserPoint[];
  } | null;
}

export type ControlMessage =
  | {
      type: 'ready';
      clientId: string;
      boardId: string;
      role: Role;
      loadMetrics: BoardLoadMetrics;
    }
  | {
      type: 'error';
      code: 400 | 403;
      message: string;
    }
  | {
      type: 'ai:progress';
      job: AIJob;
    }
  | {
      type: 'ai:updated';
      jobId: string;
      label: string;
    }
  | {
      type: 'ai:undone';
      jobId: string;
    }
  | {
      type: 'comment:created';
      comment: BoardComment;
    }
  | {
      type: 'comment:updated';
      comment: BoardComment;
    }
  | {
      type: 'notification:new';
      notification: AppNotification;
    }
  | {
      type: 'workspace:closed';
      workspaceId: string;
      reason: WorkspaceClosedReason;
    };

export interface ServerConfigResponse {
  evalHooksEnabled: boolean;
  aiEnabled: boolean;
  dbConnected: boolean;
  dbMode: DbMode;
  dbName: string;
}

export type HealthComponentName = 'database' | 'store' | 'yjs' | 'ai' | 'process';
export type HealthStatus = 'ok' | 'degraded' | 'error';
export type HealthCheckStatus = 'pass' | 'warn' | 'fail';

export interface HealthCheckResult {
  name: HealthComponentName | (string & {});
  status: HealthCheckStatus;
  latencyMs: number;
  message?: string;
  details?: Record<string, unknown>;
}

export interface HealthResponse {
  status: HealthStatus;
  dbMode: DbMode;
  dbConnected: boolean;
  dbReason?: string | null;
  timestamp?: string;
  checks?: HealthCheckResult[];
  failures?: string[];
  warnings?: string[];
}

export interface ComponentHealthResponse extends HealthCheckResult {
  timestamp: string;
}
