import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import {
  isCommentableObjectType,
  type AppNotification,
  type BoardComment,
  type BoardRecord,
  type BoardSummary,
  type HealthResponse,
  type Role,
  type ServerConfigResponse,
  type TokenPayload,
  type UserRecord,
  type WorkspaceRecord,
} from './shared/types.ts';
import { buildTemplateObjects, isValidTemplateId } from './shared/templates.ts';
import {
  extractBearerToken,
  hashPassword,
  pickUserColor,
  requireAuth,
  signToken,
  verifyPassword,
  verifyToken,
  type AuthedRequest,
} from './server/auth.ts';
import {
  hasRole,
  isEvalHooksEnabled,
  isValidRole,
  resolveBoardRole,
} from './server/permissions.ts';
import { MongoPersistence } from './server/persistence.ts';
import { MirroStore, toPublicUser, toShareLinkSummary } from './server/store/index.ts';
import { YjsRoomManager } from './server/yjs/index.ts';
import { serializeBoardObject } from './server/yjs/helpers.ts';
import { AIFacilitatorService, isAiEnabled } from './server/ai/aiFacilitator.ts';
import { runComponentHealthCheck, runHealthChecks, isHealthComponentName } from './server/health.ts';
import { getGeminiModel } from './server/ai/aiClient.ts';

const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const WS_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024; // 8 MB
const HEARTBEAT_INTERVAL_MS = 30_000;

function parseAllowedOrigins(): Set<string> {
  const raw = process.env.ALLOWED_ORIGINS || '';
  const set = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (trimmed) set.add(trimmed);
  }
  return set;
}

const allowedOrigins = parseAllowedOrigins();

function isOriginAllowed(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser / server-to-server / health probe
  const normalized = originHeader.trim().replace(/\/+$/, '');
  return allowedOrigins.has(normalized);
}

// Simple fixed-window in-memory rate limiter
interface RateBucket {
  count: number;
  resetAt: number;
}

function createRateLimiter(maxRequests: number, windowMs: number) {
  const buckets = new Map<string, RateBucket>();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }, windowMs);
  cleanup.unref?.();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > maxRequests) {
      res.status(429).json({ error: 'Too Many Requests', message: 'Rate limit exceeded. Try again shortly.' });
      return;
    }
    next();
  };
}

const authRateLimiter = createRateLimiter(40, 60_000);
const instantRateLimiter = createRateLimiter(30, 60_000);

// Core services
const persistence = new MongoPersistence();
const store = new MirroStore(persistence);
const roomManager = new YjsRoomManager(store, persistence);
const aiService = new AIFacilitatorService(roomManager);

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// CORS for /api/*
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin) {
    if (!isOriginAllowed(origin)) {
      if (req.method === 'OPTIONS') {
        res.status(403).end();
        return;
      }
      res.status(403).json({ error: 'Forbidden', message: 'Origin is not allowed by CORS policy.' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin.trim().replace(/\/+$/, ''));
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.text({ type: 'text/plain', limit: '64kb' }));

// Helpers
function requireMongo(_req: Request, res: Response, next: NextFunction): void {
  if (!persistence.isConnected()) {
    res.status(503).json({
      error: 'DB_OFFLINE',
      message: 'MongoDB is not connected. Persistent account and workspace features are unavailable.',
    });
    return;
  }
  next();
}

interface BoardRequest extends AuthedRequest {
  board?: BoardRecord;
  boardRole?: Role;
}

function requireBoardRole(required: Role) {
  return (req: BoardRequest, res: Response, next: NextFunction): void => {
    const token = extractBearerToken(req.headers.authorization);
    const payload = verifyToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Unauthorized', message: 'Valid Bearer token required.' });
      return;
    }

    const boardId = String(req.params.board_id || '').trim();
    const board = store.boards.get(boardId);
    if (!board) {
      res.status(404).json({ error: 'Not Found', message: 'Board not found.' });
      return;
    }

    const role = resolveBoardRole(payload, board, store.memberships.values());
    if (!role || !hasRole(role, required)) {
      res.status(403).json({
        error: 'Forbidden',
        message: `Requires '${required}' role on this board.`,
      });
      return;
    }

    req.user = payload;
    req.board = board;
    req.boardRole = role;
    next();
  };
}

function buildBoardSummary(board: BoardRecord, role: Role): BoardSummary {
  const room = roomManager.rooms.get(board.id);
  return {
    ...board,
    objectCount: room ? room.getObjectCount() : 0,
    role,
  };
}

function asyncHandler(
  fn: (req: BoardRequest, res: Response) => Promise<void>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    Promise.resolve(fn(req as BoardRequest, res)).catch(next);
  };
}

function createEphemeralSession(isEval: boolean) {
  const now = Date.now();
  const suffix = crypto.randomBytes(6).toString('hex');
  const workspaceId = `${isEval ? 'eval' : 'inst'}_ws_${suffix}`;
  const boardId = `${isEval ? 'eval' : 'inst'}_bd_${suffix}`;

  const ownerId = `guest_${workspaceId}_owner`;
  const editorId = `guest_${workspaceId}_editor`;
  const commenterId = `guest_${workspaceId}_commenter`;
  const viewerId = `guest_${workspaceId}_viewer`;

  const workspace: WorkspaceRecord = {
    id: workspaceId,
    name: isEval ? 'Eval Workspace' : 'Instant Whiteboard',
    ownerId,
    isInstant: true,
    persist: false,
    createdAt: now,
    updatedAt: now,
  };

  const board: BoardRecord = {
    id: boardId,
    workspaceId,
    name: isEval ? 'Eval Board' : 'Instant Board',
    ownerId,
    isInstant: true,
    isEval,
    persist: false,
    createdAt: now,
    updatedAt: now,
  };

  // Keep in-memory only (persist: false)
  store.workspaces.set(workspaceId, workspace);
  store.boards.set(boardId, board);

  const personas: Array<{ id: string; name: string; role: Role }> = [
    { id: ownerId, name: 'Owner', role: 'owner' },
    { id: editorId, name: 'Editor', role: 'editor' },
    { id: commenterId, name: 'Commenter', role: 'commenter' },
    { id: viewerId, name: 'Viewer', role: 'viewer' },
  ];

  const tokens: Record<Role, string> = {
    owner: '',
    editor: '',
    commenter: '',
    viewer: '',
  };

  for (const p of personas) {
    const email = `${p.role}-${suffix}@instant.local`;
    const color = pickUserColor(p.id);
    const user: UserRecord = {
      id: p.id,
      name: p.name,
      email,
      color,
      isGuest: true,
      persist: false,
      createdAt: now,
    };
    store.users.set(user.id, user);
    tokens[p.role] = signToken({
      sub: p.id,
      name: p.name,
      email,
      color,
      isGuest: true,
      boardId,
      boardRole: p.role,
    });
  }

  // Create room shell (starts idle timer for instant boards, skipped for eval boards)
  const room = roomManager.getOrCreateRoomShell(boardId);
  room.hydrated = true;

  return {
    board_id: boardId,
    owner_token: tokens.owner,
    editor_token: tokens.editor,
    commenter_token: tokens.commenter,
    viewer_token: tokens.viewer,
  };
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

// ============================================================================
// System Routes
// ============================================================================

app.get('/api/config', (_req, res) => {
  const status = persistence.getStatus();
  const payload: ServerConfigResponse = {
    evalHooksEnabled: isEvalHooksEnabled(),
    aiEnabled: isAiEnabled(),
    dbConnected: status.dbConnected,
    dbMode: status.dbMode,
    dbName: status.dbName,
  };
  res.json(payload);
});

function buildHealthDependencies() {
  return {
    persistence,
    store,
    aiEnabled: isAiEnabled(),
    aiModel: getGeminiModel(),
    roomCount: roomManager.rooms.size,
  };
}

app.get('/api/health', async (_req, res) => {
  const payload: HealthResponse = await runHealthChecks(buildHealthDependencies());
  res.status(payload.status === 'error' ? 503 : 200).json(payload);
});

app.get('/api/health/:component', async (req, res) => {
  const component = String(req.params.component).toLowerCase();
  if (!isHealthComponentName(component)) {
    res.status(404).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      message: 'Unknown health component.',
      supportedComponents: ['database', 'store', 'yjs', 'ai', 'process'],
      failures: [`component: '${component}' is not supported`],
    });
    return;
  }

  const detailed = req.query.detailed === 'true' || req.query.detailed === '1';
  const check = await runComponentHealthCheck(component, buildHealthDependencies());
  const payload = detailed
    ? { ...check, timestamp: new Date().toISOString() }
    : {
        name: check.name,
        status: check.status,
        latencyMs: check.latencyMs,
        message: check.message,
        timestamp: new Date().toISOString(),
      };

  res.status(check.status === 'fail' ? 503 : 200).json(payload);
});

// ============================================================================
// Auth Routes
// ============================================================================

app.post(
  '/api/auth/register',
  authRateLimiter,
  requireMongo,
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!name || !isValidEmail(email) || password.length < 6) {
      res.status(400).json({
        error: 'Validation Error',
        message: 'Provide a name, valid email address, and password (at least 6 characters).',
      });
      return;
    }

    if (store.findUserByEmail(email, true)) {
      res.status(409).json({ error: 'Conflict', message: 'An account with this email already exists.' });
      return;
    }

    const now = Date.now();
    const userId = `usr_${crypto.randomUUID()}`;
    const user: UserRecord = {
      id: userId,
      name,
      email,
      color: pickUserColor(userId),
      passwordHash: hashPassword(password),
      isGuest: false,
      persist: true,
      createdAt: now,
    };
    await store.createUser(user);

    const workspace: WorkspaceRecord = {
      id: `ws_${crypto.randomUUID()}`,
      name: `${name}'s Workspace`,
      ownerId: userId,
      isInstant: false,
      persist: true,
      createdAt: now,
      updatedAt: now,
    };
    await store.createWorkspace(workspace);

    const board: BoardRecord = {
      id: `bd_${crypto.randomUUID()}`,
      workspaceId: workspace.id,
      name: 'My First Board',
      ownerId: userId,
      isInstant: false,
      persist: true,
      createdAt: now,
      updatedAt: now,
    };
    await store.createBoard(board);
    await store.setMembership(board.id, userId, 'owner');

    const token = signToken({
      sub: user.id,
      name: user.name,
      email: user.email,
      color: user.color,
      isGuest: false,
    });

    res.status(201).json({
      token,
      user: toPublicUser(user),
      defaultBoardId: board.id,
    });
  }),
);

app.post(
  '/api/auth/login',
  authRateLimiter,
  requireMongo,
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!isValidEmail(email) || !password) {
      res.status(400).json({ error: 'Validation Error', message: 'Email and password are required.' });
      return;
    }

    const user = store.findUserByEmail(email, true);
    if (!user || !verifyPassword(password, user.passwordHash)) {
      res.status(401).json({ error: 'Unauthorized', message: 'Invalid email or password.' });
      return;
    }

    const token = signToken({
      sub: user.id,
      name: user.name,
      email: user.email,
      color: user.color,
      isGuest: false,
    });

    res.json({ token, user: toPublicUser(user) });
  }),
);

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res: Response) => {
  const payload = req.user!;
  if (!payload.isGuest && !persistence.isConnected()) {
    res.status(503).json({
      error: 'DB_OFFLINE',
      message: 'MongoDB is offline; registered account sessions cannot be verified.',
    });
    return;
  }

  const stored = store.users.get(payload.sub);
  res.json({
    user: stored
      ? toPublicUser(stored)
      : {
          id: payload.sub,
          name: payload.name,
          email: payload.email,
          color: payload.color,
          isGuest: Boolean(payload.isGuest),
          createdAt: payload.iat * 1000,
        },
    boardId: payload.boardId,
    boardRole: payload.boardRole,
  });
});

app.post(
  '/api/auth/join-share',
  authRateLimiter,
  requireMongo,
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const shareToken = typeof body.shareToken === 'string' ? body.shareToken.trim() : '';
    const displayName =
      typeof body.displayName === 'string' && body.displayName.trim()
        ? body.displayName.trim().slice(0, 60)
        : `Guest ${crypto.randomInt(100, 999)}`;

    if (!shareToken) {
      res.status(400).json({ error: 'Validation Error', message: 'shareToken is required.' });
      return;
    }

    const link = store.findShareLinkByToken(shareToken);
    if (!link || link.revoked) {
      res.status(404).json({ error: 'Not Found', message: 'Share link is invalid or revoked.' });
      return;
    }
    if (link.expiresAt && link.expiresAt < Date.now()) {
      res.status(410).json({ error: 'Expired', message: 'Share link has expired.' });
      return;
    }

    const board = store.boards.get(link.boardId);
    if (!board) {
      res.status(404).json({ error: 'Not Found', message: 'Target board no longer exists.' });
      return;
    }

    const now = Date.now();
    const userId = `guest_${crypto.randomUUID()}`;
    const email = `${userId}@mirro.local`;
    const color = pickUserColor(userId);
    const user: UserRecord = {
      id: userId,
      name: displayName,
      email,
      color,
      isGuest: true,
      persist: false,
      createdAt: now,
    };
    await store.createUser(user);

    const token = signToken({
      sub: userId,
      name: displayName,
      email,
      color,
      isGuest: true,
      boardId: board.id,
      boardRole: link.role,
    });

    res.json({
      token,
      user: toPublicUser(user),
      board: buildBoardSummary(board, link.role),
    });
  }),
);

// ============================================================================
// Instant & Eval Session Routes
// ============================================================================

app.post('/api/instant/session', instantRateLimiter, (_req, res) => {
  res.status(201).json(createEphemeralSession(false));
});

app.post('/api/eval/session', (_req, res) => {
  if (!isEvalHooksEnabled()) {
    res.status(404).json({ error: 'Not Found', message: 'Eval hooks are disabled.' });
    return;
  }
  res.status(201).json(createEphemeralSession(true));
});

// ============================================================================
// Workspaces & Boards Routes
// ============================================================================

app.get('/api/workspaces', requireMongo, requireAuth, (req: AuthedRequest, res: Response) => {
  const workspaces = store.listWorkspacesForUser(req.user!.sub);
  res.json({ workspaces });
});

app.post(
  '/api/workspaces',
  requireMongo,
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
    if (!name) {
      res.status(400).json({ error: 'Validation Error', message: 'Workspace name is required.' });
      return;
    }

    const now = Date.now();
    const workspace: WorkspaceRecord = {
      id: `ws_${crypto.randomUUID()}`,
      name,
      ownerId: req.user!.sub,
      isInstant: false,
      persist: true,
      createdAt: now,
      updatedAt: now,
    };
    await store.createWorkspace(workspace);
    res.status(201).json({ workspace });
  }),
);

app.get('/api/boards', requireMongo, requireAuth, (req: AuthedRequest, res: Response) => {
  const userId = req.user!.sub;
  const boards = store.listBoardsForUser(userId).map((b) => {
    const role = resolveBoardRole(req.user, b, store.memberships.values()) ?? 'viewer';
    return buildBoardSummary(b, role);
  });
  res.json({ boards });
});

app.post(
  '/api/boards',
  requireMongo,
  requireAuth,
  asyncHandler(async (req, res) => {
    const userId = req.user!.sub;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const name =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim().slice(0, 120)
        : 'Untitled Board';
    let workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';

    if (workspaceId) {
      const ws = store.workspaces.get(workspaceId);
      if (!ws || ws.isInstant || ws.ownerId !== userId) {
        res.status(404).json({ error: 'Not Found', message: 'Workspace not found.' });
        return;
      }
    } else {
      const existingWs = store.listWorkspacesForUser(userId)[0];
      if (existingWs) {
        workspaceId = existingWs.id;
      } else {
        const now = Date.now();
        const ws: WorkspaceRecord = {
          id: `ws_${crypto.randomUUID()}`,
          name: `${req.user!.name}'s Workspace`,
          ownerId: userId,
          isInstant: false,
          persist: true,
          createdAt: now,
          updatedAt: now,
        };
        await store.createWorkspace(ws);
        workspaceId = ws.id;
      }
    }

    const now = Date.now();
    const board: BoardRecord = {
      id: `bd_${crypto.randomUUID()}`,
      workspaceId,
      name,
      ownerId: userId,
      isInstant: false,
      persist: true,
      createdAt: now,
      updatedAt: now,
    };
    await store.createBoard(board);
    await store.setMembership(board.id, userId, 'owner');

    if (isValidTemplateId(body.templateId)) {
      const room = await roomManager.ensureRoomLoaded(board.id);
      const items = buildTemplateObjects(body.templateId, {
        createdBy: userId,
        generateId: () => `obj_${crypto.randomUUID()}`,
      });
      roomManager.createObjectsBatch(room, items);
    }

    res.status(201).json({ board: buildBoardSummary(board, 'owner') });
  }),
);

app.get('/api/boards/:board_id', requireBoardRole('viewer'), (req: BoardRequest, res: Response) => {
  res.json({ board: buildBoardSummary(req.board!, req.boardRole!) });
});

app.patch(
  '/api/boards/:board_id',
  requireBoardRole('owner'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
    if (!name) {
      res.status(400).json({ error: 'Validation Error', message: 'Board name is required.' });
      return;
    }
    const updated = await store.updateBoard(req.board!.id, { name });
    res.json({ board: buildBoardSummary(updated!, req.boardRole!) });
  }),
);

app.post(
  '/api/boards/:board_id/apply-template',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (!isValidTemplateId(body.templateId)) {
      res.status(400).json({
        error: 'Validation Error',
        message: 'Invalid templateId. Use sprint-retro, user-journey-map, kanban, or flowchart.',
      });
      return;
    }
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const items = buildTemplateObjects(body.templateId, {
      offsetX: typeof body.offsetX === 'number' ? body.offsetX : 0,
      offsetY: typeof body.offsetY === 'number' ? body.offsetY : 0,
      createdBy: req.user!.sub,
      generateId: () => `obj_${crypto.randomUUID()}`,
    });
    roomManager.createObjectsBatch(room, items);
    res.status(201).json({ objects: items, count: items.length });
  }),
);

app.get(
  '/api/boards/:board_id/metrics',
  requireBoardRole('viewer'),
  asyncHandler(async (req, res) => {
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    res.json({ metrics: room.getLoadMetrics(req.board!.isInstant) });
  }),
);

// Accepts Authorization: Bearer <token> OR sendBeacon text/plain JSON body { token }
app.post('/api/boards/:board_id/close-instant', (req: Request, res: Response) => {
  const boardId = String(req.params.board_id || '').trim();
  const board = store.boards.get(boardId);
  if (!board) {
    res.status(404).json({ error: 'Not Found', message: 'Board not found.' });
    return;
  }

  let rawToken = extractBearerToken(req.headers.authorization);
  if (!rawToken) {
    let parsedBody: Record<string, unknown> = {};
    if (typeof req.body === 'string') {
      try {
        parsedBody = JSON.parse(req.body) as Record<string, unknown>;
      } catch {
        parsedBody = {};
      }
    } else if (req.body && typeof req.body === 'object') {
      parsedBody = req.body as Record<string, unknown>;
    }
    if (typeof parsedBody.token === 'string') {
      rawToken = parsedBody.token.trim();
    }
  }

  const payload = verifyToken(rawToken);
  if (!payload) {
    res.status(401).json({ error: 'Unauthorized', message: 'Valid owner token required.' });
    return;
  }

  const role = resolveBoardRole(payload, board, store.memberships.values());
  if (!role || !hasRole(role, 'owner')) {
    res.status(403).json({ error: 'Forbidden', message: 'Only the board owner can close this instant workspace.' });
    return;
  }

  if (!board.isInstant) {
    res.status(400).json({ error: 'Bad Request', message: 'Only instant boards can be closed with this endpoint.' });
    return;
  }

  const workspaceId = board.workspaceId;
  roomManager.closeInstantWorkspace(workspaceId, 'owner_closed');
  res.json({ closed: true, workspaceId, boardId });
});

app.post(
  '/api/boards/:board_id/seed-stress',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawCount = typeof body.count === 'number' && Number.isFinite(body.count) ? Math.floor(body.count) : 100;
    const count = Math.max(1, Math.min(rawCount, 1000));
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const now = Date.now();
    const colors = ['#fef08a', '#bfdbfe', '#bbf7d0', '#fecdd3', '#ddd6fe', '#fed7aa'];
    const cols = Math.ceil(Math.sqrt(count));

    const items = Array.from({ length: count }, (_, i) => ({
      id: `obj_${crypto.randomUUID()}`,
      type: 'sticky' as const,
      x: 60 + (i % cols) * 200,
      y: 60 + Math.floor(i / cols) * 140,
      width: 170,
      height: 110,
      text: `Stress item #${i + 1}`,
      color: colors[i % colors.length],
      fill: colors[i % colors.length],
      createdBy: req.user!.sub,
      updatedBy: req.user!.sub,
      createdAt: now,
      updatedAt: now,
    }));

    roomManager.createObjectsBatch(room, items);
    res.status(201).json({ seeded: items.length, objectCount: room.getObjectCount() });
  }),
);

// ============================================================================
// CRDT Object CRUD Routes (mutate room.doc directly)
// ============================================================================

app.get(
  '/api/boards/:board_id/objects',
  requireBoardRole('viewer'),
  asyncHandler(async (req, res) => {
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    res.json({ objects: roomManager.getObjects(room).map(serializeBoardObject) });
  }),
);

app.post(
  '/api/boards/:board_id/objects',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const obj = roomManager.createObject(room, body, req.user!.sub);
    res.status(201).json({ id: obj.id, object: serializeBoardObject(obj) });
  }),
);

app.patch(
  '/api/boards/:board_id/objects/:id',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const objectId = String(req.params.id || '').trim();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const updated = roomManager.updateObject(room, objectId, body, req.user!.sub);
    if (!updated) {
      res.status(404).json({ error: 'Not Found', message: 'Object not found.' });
      return;
    }
    res.json({ object: serializeBoardObject(updated) });
  }),
);

app.delete(
  '/api/boards/:board_id/objects/:id',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const objectId = String(req.params.id || '').trim();
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const deleted = roomManager.deleteObject(room, objectId);
    if (!deleted) {
      res.status(404).json({ error: 'Not Found', message: 'Object not found.' });
      return;
    }
    res.json({ deleted: true, id: objectId });
  }),
);

// ============================================================================
// AI Facilitator Routes
// ============================================================================

app.post(
  '/api/boards/:board_id/ai/cluster',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const job = aiService.enqueueJob(room, 'cluster', req.user!);
    res.status(202).json({ job_id: job.id, job });
  }),
);

app.post(
  '/api/boards/:board_id/ai/diagram',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 1000) : undefined;
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const job = aiService.enqueueJob(room, 'diagram', req.user!, { prompt });
    res.status(202).json({ job_id: job.id, job });
  }),
);

app.post(
  '/api/boards/:board_id/ai/summary',
  requireBoardRole('viewer'),
  asyncHandler(async (req, res) => {
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const job = aiService.enqueueJob(room, 'summary', req.user!);
    res.status(202).json({ job_id: job.id, job });
  }),
);

app.post(
  '/api/boards/:board_id/ai/summary/:job_id/drop',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const jobId = String(req.params.job_id || '').trim();
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const card = aiService.dropSummaryCard(room, jobId, req.user!);
    if (!card) {
      res.status(404).json({ error: 'Not Found', message: 'Completed summary job not found.' });
      return;
    }
    res.status(201).json({ object: card });
  }),
);

app.get('/api/boards/:board_id/ai/jobs', requireBoardRole('viewer'), (req: BoardRequest, res: Response) => {
  res.json({ jobs: aiService.listJobs(req.board!.id) });
});

app.get('/api/boards/:board_id/ai/jobs/:job_id', requireBoardRole('viewer'), (req: BoardRequest, res: Response) => {
  const jobId = String(req.params.job_id || '').trim();
  const job = aiService.getJob(req.board!.id, jobId);
  if (!job) {
    res.status(404).json({ error: 'Not Found', message: 'AI job not found.' });
    return;
  }
  res.json({ job });
});

app.post(
  '/api/boards/:board_id/ai/jobs/:job_id/undo',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const jobId = String(req.params.job_id || '').trim();
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const undone = aiService.undoJob(room, jobId);
    if (!undone) {
      res.status(404).json({ error: 'Not Found', message: 'Undoable AI job not found.' });
      return;
    }
    res.json({ job: undone });
  }),
);

// ============================================================================
// Members & Share Links Routes
// ============================================================================

app.get('/api/boards/:board_id/members', requireBoardRole('viewer'), (req: BoardRequest, res: Response) => {
  res.json({ members: store.listBoardMembers(req.board!.id) });
});

app.post(
  '/api/boards/:board_id/members',
  requireBoardRole('owner'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const role = body.role;

    if (!isValidEmail(email) || !isValidRole(role)) {
      res.status(400).json({ error: 'Validation Error', message: 'Valid email and role are required.' });
      return;
    }

    const user = store.findUserByEmail(email, true);
    if (!user) {
      res.status(404).json({ error: 'Not Found', message: 'No registered user found with that email.' });
      return;
    }

    await store.setMembership(req.board!.id, user.id, role);
    res.status(201).json({
      member: {
        userId: user.id,
        name: user.name,
        email: user.email,
        color: user.color,
        role,
        isGuest: user.isGuest,
        createdAt: Date.now(),
      },
    });
  }),
);

app.get('/api/boards/:board_id/share-links', requireBoardRole('owner'), (req: BoardRequest, res: Response) => {
  res.json({ shareLinks: store.listBoardShareLinks(req.board!.id) });
});

app.post(
  '/api/boards/:board_id/share-links',
  requireBoardRole('owner'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const role = body.role;
    if (role !== 'editor' && role !== 'commenter' && role !== 'viewer') {
      res.status(400).json({
        error: 'Validation Error',
        message: "Share link role must be 'editor', 'commenter', or 'viewer'.",
      });
      return;
    }

    const expiresAt =
      typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) && body.expiresAt > Date.now()
        ? body.expiresAt
        : undefined;

    const link = await store.createShareLink({
      boardId: req.board!.id,
      role,
      createdBy: req.user!.sub,
      expiresAt,
    });
    res.status(201).json({ shareLink: toShareLinkSummary(link) });
  }),
);

app.delete(
  '/api/boards/:board_id/share-links/:link_id',
  requireBoardRole('owner'),
  asyncHandler(async (req, res) => {
    const linkId = String(req.params.link_id || '').trim();
    const revoked = await store.revokeShareLink(req.board!.id, linkId);
    if (!revoked) {
      res.status(404).json({ error: 'Not Found', message: 'Share link not found.' });
      return;
    }
    res.json({ shareLink: toShareLinkSummary(revoked) });
  }),
);

// ============================================================================
// Comments & Notifications Routes
// ============================================================================

app.get('/api/boards/:board_id/comments', requireBoardRole('viewer'), (req: BoardRequest, res: Response) => {
  res.json({ comments: store.listBoardComments(req.board!.id) });
});

app.post(
  '/api/boards/:board_id/comments',
  requireBoardRole('commenter'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const objectId = typeof body.objectId === 'string' ? body.objectId.trim() : '';
    const text = typeof body.body === 'string' ? body.body.trim().slice(0, 2000) : '';
    const parentId = typeof body.parentId === 'string' && body.parentId.trim() ? body.parentId.trim() : null;

    if (!objectId || !text) {
      res.status(400).json({ error: 'Validation Error', message: 'objectId and body are required.' });
      return;
    }

    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const targetObj = roomManager.getObject(room, objectId);
    if (!targetObj) {
      res.status(404).json({ error: 'Not Found', message: 'Target object not found.' });
      return;
    }

    if (!isCommentableObjectType(targetObj.type)) {
      res.status(400).json({
        error: 'Validation Error',
        message: `Comments can only be attached to rect, frame, or ellipse objects (got '${targetObj.type}').`,
      });
      return;
    }

    const members = store.listBoardMembers(req.board!.id);
    const mentions: string[] = [];
    for (const m of members) {
      if (m.userId === req.user!.sub) continue;
      const lower = text.toLowerCase();
      if (lower.includes(`@${m.name.toLowerCase()}`) || lower.includes(`@${m.email.toLowerCase()}`)) {
        mentions.push(m.userId);
      }
    }

    const now = Date.now();
    const comment: BoardComment = {
      id: `cmt_${crypto.randomUUID()}`,
      boardId: req.board!.id,
      objectId,
      parentId,
      authorId: req.user!.sub,
      authorName: req.user!.name,
      authorColor: req.user!.color,
      body: text,
      resolved: false,
      mentions,
      createdAt: now,
      updatedAt: now,
    };

    await store.createComment(comment);
    roomManager.broadcastControl(req.board!.id, { type: 'comment:created', comment });

    // Notify mentioned users
    const notified = new Set<string>();
    for (const userId of mentions) {
      notified.add(userId);
      const notif: AppNotification = {
        id: `ntf_${crypto.randomUUID()}`,
        userId,
        boardId: req.board!.id,
        boardName: req.board!.name,
        commentId: comment.id,
        objectId,
        type: 'mention',
        actorName: req.user!.name,
        actorColor: req.user!.color,
        message: `${req.user!.name} mentioned you on "${req.board!.name}"`,
        read: false,
        createdAt: now,
      };
      await store.createNotification(notif);
      roomManager.broadcastControl(req.board!.id, { type: 'notification:new', notification: notif });
    }

    // Notify parent comment author on replies
    if (parentId) {
      const parent = store.comments.get(parentId);
      if (parent && parent.authorId !== req.user!.sub && !notified.has(parent.authorId)) {
        const notif: AppNotification = {
          id: `ntf_${crypto.randomUUID()}`,
          userId: parent.authorId,
          boardId: req.board!.id,
          boardName: req.board!.name,
          commentId: comment.id,
          objectId,
          type: 'reply',
          actorName: req.user!.name,
          actorColor: req.user!.color,
          message: `${req.user!.name} replied to your comment on "${req.board!.name}"`,
          read: false,
          createdAt: now,
        };
        await store.createNotification(notif);
        roomManager.broadcastControl(req.board!.id, { type: 'notification:new', notification: notif });
      }
    }

    res.status(201).json({ comment });
  }),
);

app.patch(
  '/api/boards/:board_id/comments/:comment_id',
  requireBoardRole('commenter'),
  asyncHandler(async (req, res) => {
    const commentId = String(req.params.comment_id || '').trim();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const updated = await store.updateComment(req.board!.id, commentId, {
      resolved: typeof body.resolved === 'boolean' ? body.resolved : undefined,
      body: typeof body.body === 'string' ? body.body : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: 'Not Found', message: 'Comment not found.' });
      return;
    }
    roomManager.broadcastControl(req.board!.id, { type: 'comment:updated', comment: updated });
    res.json({ comment: updated });
  }),
);

app.get('/api/notifications', requireAuth, (req: AuthedRequest, res: Response) => {
  const { items, unreadCount } = store.listUserNotifications(req.user!.sub);
  res.json({ notifications: items, unreadCount });
});

app.post(
  '/api/notifications/:notif_id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const notifId = String(req.params.notif_id || '').trim();
    const updated = await store.markNotificationRead(req.user!.sub, notifId);
    if (!updated) {
      res.status(404).json({ error: 'Not Found', message: 'Notification not found.' });
      return;
    }
    res.json({ notification: updated });
  }),
);

app.post(
  '/api/notifications/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const count = await store.markAllNotificationsRead(req.user!.sub);
    res.json({ updated: count });
  }),
);

// ============================================================================
// Version History Routes
// ============================================================================

app.get(
  '/api/boards/:board_id/history',
  requireBoardRole('viewer'),
  asyncHandler(async (req, res) => {
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const snapshots = await roomManager.listSnapshots(req.board!.id);
    res.json({
      snapshots,
      metrics: room.getLoadMetrics(req.board!.isInstant),
    });
  }),
);

app.post(
  '/api/boards/:board_id/history',
  requireBoardRole('editor'),
  asyncHandler(async (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const label =
      typeof body.label === 'string' && body.label.trim()
        ? body.label.trim().slice(0, 120)
        : 'Manual snapshot';
    const room = await roomManager.ensureRoomLoaded(req.board!.id);
    const snapshot = await roomManager.compactRoom(room, {
      label,
      createdBy: req.user!.sub,
      createdByName: req.user!.name,
      reason: 'manual',
    });
    res.status(201).json({ snapshot });
  }),
);

app.post(
  '/api/boards/:board_id/history/:snapshot_id/restore',
  requireBoardRole('owner'),
  asyncHandler(async (req, res) => {
    const snapshotId = String(req.params.snapshot_id || '').trim();
    const restored = await roomManager.restoreSnapshot(req.board!.id, snapshotId, req.user!);
    if (!restored) {
      res.status(404).json({ error: 'Not Found', message: 'Snapshot not found.' });
      return;
    }
    res.json({ snapshot: restored });
  }),
);

// ============================================================================
// Catch-all JSON 404 & Error Handler (Headless API — NO frontend UI)
// ============================================================================

app.use((req: Request, res: Response) => {
  res.status(404).json({
    error: 'Not Found',
    message: `No route matches ${req.method} ${req.path}`,
  });
});

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[server] Unhandled error:', err?.message ?? err);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Internal Server Error', message: 'Unexpected server error.' });
});

// ============================================================================
// HTTP Server + WebSocket Upgrade Handler (/ws)
// ============================================================================

const httpServer = http.createServer(app);
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
});

function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  const body = JSON.stringify({ error: reason });
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n\r\n${body}`,
  );
  socket.destroy();
}

httpServer.on('upgrade', (req, socket, head) => {
  let url: URL;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch {
    rejectUpgrade(socket, 400, 'Bad Request');
    return;
  }

  // Accept /ws or /ws/:boardId
  const pathMatch = /^\/ws(?:\/([^/]+))?\/?$/.exec(url.pathname);
  if (!pathMatch) {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  // Origin check when Origin header is present
  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin)) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }

  // Auth: Authorization header OR ?token=<jwt>
  const authHeader = req.headers.authorization;
  const tokenStr = extractBearerToken(authHeader) || url.searchParams.get('token');
  const payload: TokenPayload | null = verifyToken(tokenStr);
  if (!payload) {
    rejectUpgrade(socket, 401, 'Unauthorized');
    return;
  }

  // Board lookup: ?boardId=<id> OR /ws/<boardId>
  const boardId = (url.searchParams.get('boardId') || pathMatch[1] || '').trim();
  if (!boardId) {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  const board = store.boards.get(boardId);
  if (!board) {
    rejectUpgrade(socket, 404, 'Not Found');
    return;
  }

  // RBAC check
  const role = resolveBoardRole(payload, board, store.memberships.values());
  if (!role) {
    rejectUpgrade(socket, 403, 'Forbidden');
    return;
  }

  // Hydrate room from MongoDB before accepting upgrade
  roomManager
    .ensureRoomLoaded(boardId)
    .then((room) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        roomManager.attachClient(room, ws, payload, role);
      });
    })
    .catch((err) => {
      console.error('[ws] Room hydration failed:', err?.message ?? err);
      rejectUpgrade(socket, 503, 'Service Unavailable');
    });
});

// 30s WebSocket ping/pong heartbeat
const heartbeatInterval = setInterval(() => {
  roomManager.runHeartbeat();
}, HEARTBEAT_INTERVAL_MS);
heartbeatInterval.unref?.();

// Startup & Graceful Shutdown
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] Received ${signal}; shutting down gracefully...`);

  clearInterval(heartbeatInterval);
  roomManager.closeAllForShutdown();

  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
    setTimeout(resolve, 5000).unref?.();
  });

  await persistence.close();
  process.exit(0);
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM').catch(() => process.exit(1));
});
process.on('SIGINT', () => {
  shutdown('SIGINT').catch(() => process.exit(1));
});

async function bootstrap(): Promise<void> {
  const dbStatus = await persistence.connect();
  if (dbStatus.dbConnected) {
    await store.hydrateFromPersistence();
    console.log(`[server] Connected to MongoDB (${dbStatus.dbName}); hydrated ${store.boards.size} boards.`);
  } else {
    console.log(`[server] Running in offline ephemeral mode: ${dbStatus.dbReason}`);
  }

  if (process.env.VERCEL !== '1') {
    httpServer.listen(PORT, '0.0.0.0', () => {
      console.log(
        `[server] Mirro standalone backend listening on :${PORT} (dbMode=${dbStatus.dbMode}, aiEnabled=${isAiEnabled()}, evalHooks=${isEvalHooksEnabled()})`,
      );
    });
  }
}

await bootstrap();

export default httpServer;
