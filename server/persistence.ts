import { Binary, MongoClient, type Collection, type Db } from 'mongodb';
import type {
  AppNotification,
  BoardComment,
  BoardRecord,
  DbMode,
  HistorySnapshot,
  MembershipRecord,
  ShareLinkRecord,
  UserRecord,
  WorkspaceRecord,
} from '../shared/types.ts';

export interface BoardUpdateDoc {
  boardId: string;
  seq: number;
  compacted: boolean;
  updateBlob: Binary;
  createdAt: number;
}

export interface BoardSnapshotDoc extends HistorySnapshot {
  snapshotBlob: Binary;
}

export interface PersistenceStatus {
  dbMode: DbMode;
  dbConnected: boolean;
  dbName: string;
  dbReason: string | null;
}

export function sanitizeMongoError(stage: string, err: unknown): string {
  const e = err as { code?: number | string; name?: string; message?: string };
  const code = e?.code !== undefined ? ` code=${String(e.code)}` : '';
  const name = e?.name ? ` ${e.name}` : '';
  let msg = typeof e?.message === 'string' ? e.message : 'Unknown error';
  // Redact connection strings, credentials, and query params
  msg = msg.replace(/mongodb(\+srv)?:\/\/[^\s"'`]+/gi, 'mongodb://[REDACTED]');
  msg = msg.replace(/(password|pwd|secret|token|user|username)=[^&\s]+/gi, '$1=[REDACTED]');
  msg = msg.slice(0, 220);
  return `[${stage}]${name}${code}: ${msg}`;
}

function resolveDbName(uri: string): string {
  const explicit = process.env.MONGODB_DB_NAME?.trim();
  if (explicit) return explicit;
  try {
    const parsed = new URL(uri.replace(/^mongodb\+srv:\/\//i, 'https://').replace(/^mongodb:\/\//i, 'http://'));
    const pathName = parsed.pathname.replace(/^\/+/, '').split('/')[0];
    if (pathName) return decodeURIComponent(pathName);
  } catch {
    // ignore
  }
  return 'mirro';
}

function normalizeMongoUri(raw: string | undefined): string {
  if (!raw) return '';
  let uri = raw.trim();
  if (
    (uri.startsWith('"') && uri.endsWith('"')) ||
    (uri.startsWith("'") && uri.endsWith("'"))
  ) {
    uri = uri.slice(1, -1).trim();
  }
  return uri;
}

export class MongoPersistence {
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private dbName = process.env.MONGODB_DB_NAME?.trim() || 'mirro';
  private connected = false;
  private reason: string | null = null;

  getStatus(): PersistenceStatus {
    return {
      dbMode: this.connected ? 'mongo' : 'offline',
      dbConnected: this.connected,
      dbName: this.dbName,
      dbReason: this.connected ? null : this.reason,
    };
  }

  isConnected(): boolean {
    return this.connected && this.db !== null;
  }

  getDbName(): string {
    return this.dbName;
  }

  private col<T extends object>(name: string): Collection<T> {
    if (!this.db) throw new Error('MongoDB is not connected');
    return this.db.collection<T>(name);
  }

  async connect(): Promise<PersistenceStatus> {
    const uri = normalizeMongoUri(process.env.MONGODB_URI);
    if (!uri) {
      this.connected = false;
      this.reason = 'MONGODB_URI is not configured; running in offline ephemeral mode.';
      return this.getStatus();
    }

    this.dbName = resolveDbName(uri);

    let pendingClient: MongoClient | null = null;
    try {
      pendingClient = new MongoClient(uri, {
        serverSelectionTimeoutMS: 5000,
        connectTimeoutMS: 5000,
      });
      await pendingClient.connect();
      const db = pendingClient.db(this.dbName);
      await db.command({ ping: 1 });

      this.client = pendingClient;
      this.db = db;
      this.connected = true;
      this.reason = null;

      await this.ensureIndexes();
      return this.getStatus();
    } catch (err) {
      this.connected = false;
      const baseReason = sanitizeMongoError('connect', err);
      const code = (err as { code?: number | string })?.code;
      if (code === 8000) {
        this.reason = `${baseReason} (Check MONGODB_URI database username/password, remove literal < > brackets, and URL-encode special characters in the password.)`;
      } else {
        this.reason = baseReason;
      }
      console.warn(`[persistence] Falling back to offline mode: ${this.reason}`);
      if (pendingClient) {
        try {
          await pendingClient.close();
        } catch {
          // ignore
        }
      }
      this.client = null;
      this.db = null;
      return this.getStatus();
    }
  }

  async close(): Promise<void> {
    if (this.client) {
      try {
        await this.client.close();
      } catch (err) {
        console.warn('[persistence] Error closing MongoClient:', sanitizeMongoError('close', err));
      } finally {
        this.client = null;
        this.db = null;
        this.connected = false;
      }
    }
  }

  private async ensureIndexes(): Promise<void> {
    if (!this.db) return;

    const tasks: Array<{ name: string; run: () => Promise<unknown> }> = [
      {
        name: 'users.id',
        run: () => this.col<UserRecord>('users').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'users.email_registered',
        run: () =>
          this.col<UserRecord>('users').createIndex(
            { email: 1 },
            { unique: true, partialFilterExpression: { isGuest: false } },
          ),
      },
      {
        name: 'workspaces.id',
        run: () => this.col<WorkspaceRecord>('workspaces').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'workspaces.ownerId',
        run: () => this.col<WorkspaceRecord>('workspaces').createIndex({ ownerId: 1 }),
      },
      {
        name: 'boards.id',
        run: () => this.col<BoardRecord>('boards').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'boards.workspaceId',
        run: () => this.col<BoardRecord>('boards').createIndex({ workspaceId: 1 }),
      },
      {
        name: 'memberships.boardId_userId',
        run: () =>
          this.col<MembershipRecord>('memberships').createIndex(
            { boardId: 1, userId: 1 },
            { unique: true },
          ),
      },
      {
        name: 'share_links.id',
        run: () => this.col<ShareLinkRecord>('share_links').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'share_links.token',
        run: () => this.col<ShareLinkRecord>('share_links').createIndex({ token: 1 }, { unique: true }),
      },
      {
        name: 'share_links.boardId',
        run: () => this.col<ShareLinkRecord>('share_links').createIndex({ boardId: 1 }),
      },
      {
        name: 'comments.id',
        run: () => this.col<BoardComment>('comments').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'comments.boardId_createdAt',
        run: () =>
          this.col<BoardComment>('comments').createIndex({ boardId: 1, createdAt: 1 }),
      },
      {
        name: 'notifications.id',
        run: () =>
          this.col<AppNotification>('notifications').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'notifications.userId_read_createdAt',
        run: () =>
          this.col<AppNotification>('notifications').createIndex({
            userId: 1,
            read: 1,
            createdAt: -1,
          }),
      },
      {
        name: 'board_updates.boardId_compacted_seq',
        run: () =>
          this.col<BoardUpdateDoc>('board_updates').createIndex({
            boardId: 1,
            compacted: 1,
            seq: 1,
          }),
      },
      {
        name: 'board_snapshots.id',
        run: () =>
          this.col<BoardSnapshotDoc>('board_snapshots').createIndex({ id: 1 }, { unique: true }),
      },
      {
        name: 'board_snapshots.boardId_createdAt',
        run: () =>
          this.col<BoardSnapshotDoc>('board_snapshots').createIndex({
            boardId: 1,
            createdAt: -1,
          }),
      },
    ];

    await settlePersistenceTasks(tasks);
  }

  async purgeInstantWorkspaces(): Promise<void> {
    if (!this.isConnected()) return;

    const instantWorkspaces = await runPersistenceTask(
      'purge.workspaces',
      () => this.col<WorkspaceRecord>('workspaces').find({ isInstant: true }).toArray(),
      [],
    );
    const wsIds = instantWorkspaces.map((workspace) => workspace.id);

    const instantBoards = await runPersistenceTask(
      'purge.boards',
      () =>
        this.col<BoardRecord>('boards')
          .find(
            wsIds.length > 0
              ? { $or: [{ isInstant: true }, { workspaceId: { $in: wsIds } }] }
              : { isInstant: true },
          )
          .toArray(),
      [],
    );
    const boardIds = instantBoards.map((board) => board.id);

    await settlePersistenceTasks([
      ...(boardIds.length > 0
        ? [
            {
              name: 'purge.memberships',
              run: () =>
                this.col<MembershipRecord>('memberships').deleteMany({ boardId: { $in: boardIds } }),
            },
            {
              name: 'purge.share_links',
              run: () =>
                this.col<ShareLinkRecord>('share_links').deleteMany({ boardId: { $in: boardIds } }),
            },
            {
              name: 'purge.comments',
              run: () =>
                this.col<BoardComment>('comments').deleteMany({ boardId: { $in: boardIds } }),
            },
            {
              name: 'purge.board_updates',
              run: () =>
                this.col<BoardUpdateDoc>('board_updates').deleteMany({ boardId: { $in: boardIds } }),
            },
            {
              name: 'purge.board_snapshots',
              run: () =>
                this.col<BoardSnapshotDoc>('board_snapshots').deleteMany({ boardId: { $in: boardIds } }),
            },
            {
              name: 'purge.boards',
              run: () =>
                this.col<BoardRecord>('boards').deleteMany({ id: { $in: boardIds } }),
            },
          ]
        : []),
      ...(wsIds.length > 0
        ? [{
            name: 'purge.workspaces',
            run: () =>
              this.col<WorkspaceRecord>('workspaces').deleteMany({ id: { $in: wsIds } }),
          }]
        : []),
    ]);
  }

  async loadAllMetadata(): Promise<{
    users: UserRecord[];
    workspaces: WorkspaceRecord[];
    boards: BoardRecord[];
    memberships: MembershipRecord[];
    shareLinks: ShareLinkRecord[];
    comments: BoardComment[];
    notifications: AppNotification[];
  }> {
    if (!this.isConnected()) {
      return {
        users: [],
        workspaces: [],
        boards: [],
        memberships: [],
        shareLinks: [],
        comments: [],
        notifications: [],
      };
    }

    const [users, workspaces, boards, memberships, shareLinks, comments, notifications] =
      await Promise.all([
        runPersistenceTask(
          'load.users',
          () => this.col<UserRecord>('users').find({}, { projection: { _id: 0 } }).toArray(),
          [],
        ),
        runPersistenceTask(
          'load.workspaces',
          () =>
            this.col<WorkspaceRecord>('workspaces')
              .find({ isInstant: { $ne: true } }, { projection: { _id: 0 } })
              .toArray(),
          [],
        ),
        runPersistenceTask(
          'load.boards',
          () =>
            this.col<BoardRecord>('boards')
              .find({ isInstant: { $ne: true } }, { projection: { _id: 0 } })
              .toArray(),
          [],
        ),
        runPersistenceTask(
          'load.memberships',
          () => this.col<MembershipRecord>('memberships').find({}, { projection: { _id: 0 } }).toArray(),
          [],
        ),
        runPersistenceTask(
          'load.share_links',
          () => this.col<ShareLinkRecord>('share_links').find({}, { projection: { _id: 0 } }).toArray(),
          [],
        ),
        runPersistenceTask(
          'load.comments',
          () => this.col<BoardComment>('comments').find({}, { projection: { _id: 0 } }).toArray(),
          [],
        ),
        runPersistenceTask(
          'load.notifications',
          () => this.col<AppNotification>('notifications').find({}, { projection: { _id: 0 } }).toArray(),
          [],
        ),
      ]);

    return { users, workspaces, boards, memberships, shareLinks, comments, notifications };
  }

  // Write-through entity helpers
  async upsertUser(user: UserRecord): Promise<void> {
    if (!this.isConnected() || user.persist === false) return;
    await this.col<UserRecord>('users').updateOne(
      { id: user.id },
      { $set: { ...user } },
      { upsert: true },
    );
  }

  async upsertWorkspace(ws: WorkspaceRecord): Promise<void> {
    if (!this.isConnected() || ws.isInstant || ws.persist === false) return;
    await this.col<WorkspaceRecord>('workspaces').updateOne(
      { id: ws.id },
      { $set: { ...ws } },
      { upsert: true },
    );
  }

  async upsertBoard(board: BoardRecord): Promise<void> {
    if (!this.isConnected() || board.isInstant || board.persist === false) return;
    await this.col<BoardRecord>('boards').updateOne(
      { id: board.id },
      { $set: { ...board } },
      { upsert: true },
    );
  }

  async upsertMembership(membership: MembershipRecord): Promise<void> {
    if (!this.isConnected()) return;
    await this.col<MembershipRecord>('memberships').updateOne(
      { boardId: membership.boardId, userId: membership.userId },
      { $set: { ...membership } },
      { upsert: true },
    );
  }

  async upsertShareLink(link: ShareLinkRecord): Promise<void> {
    if (!this.isConnected()) return;
    await this.col<ShareLinkRecord>('share_links').updateOne(
      { id: link.id },
      { $set: { ...link } },
      { upsert: true },
    );
  }

  async upsertComment(comment: BoardComment): Promise<void> {
    if (!this.isConnected()) return;
    await this.col<BoardComment>('comments').updateOne(
      { id: comment.id },
      { $set: { ...comment } },
      { upsert: true },
    );
  }

  async upsertNotification(notification: AppNotification): Promise<void> {
    if (!this.isConnected()) return;
    await this.col<AppNotification>('notifications').updateOne(
      { id: notification.id },
      { $set: { ...notification } },
      { upsert: true },
    );
  }

  async markAllNotificationsRead(userId: string): Promise<void> {
    if (!this.isConnected()) return;
    await this.col<AppNotification>('notifications').updateMany(
      { userId, read: false },
      { $set: { read: true } },
    );
  }

  // Binary CRDT persistence
  async appendUpdate(boardId: string, seq: number, update: Uint8Array): Promise<void> {
    if (!this.isConnected()) return;
    await this.col<BoardUpdateDoc>('board_updates').insertOne({
      boardId,
      seq,
      compacted: false,
      updateBlob: new Binary(Buffer.from(update)),
      createdAt: Date.now(),
    });
  }

  async getMaxUpdateSeq(boardId: string): Promise<number> {
    if (!this.isConnected()) return 0;
    const latest = await this.col<BoardUpdateDoc>('board_updates')
      .find({ boardId })
      .sort({ seq: -1 })
      .limit(1)
      .toArray();
    return latest[0]?.seq ?? 0;
  }

  async getUncompactedUpdates(boardId: string): Promise<Array<{ seq: number; data: Uint8Array }>> {
    if (!this.isConnected()) return [];
    const docs = await this.col<BoardUpdateDoc>('board_updates')
      .find({ boardId, compacted: false })
      .sort({ seq: 1 })
      .toArray();

    return docs.map((d) => ({
      seq: d.seq,
      data: binaryToUint8Array(d.updateBlob),
    }));
  }

  async getLatestSnapshot(
    boardId: string,
  ): Promise<{ snapshot: HistorySnapshot; data: Uint8Array } | null> {
    if (!this.isConnected()) return null;
    const docs = await this.col<BoardSnapshotDoc>('board_snapshots')
      .find({ boardId })
      .sort({ createdAt: -1 })
      .limit(1)
      .toArray();

    if (!docs[0]) return null;
    const { snapshotBlob, ...meta } = docs[0];
    return {
      snapshot: stripMongoId(meta),
      data: binaryToUint8Array(snapshotBlob),
    };
  }

  async listSnapshots(boardId: string): Promise<HistorySnapshot[]> {
    if (!this.isConnected()) return [];
    const docs = await this.col<BoardSnapshotDoc>('board_snapshots')
      .find({ boardId }, { projection: { _id: 0, snapshotBlob: 0 } })
      .sort({ createdAt: -1 })
      .toArray();
    return docs as HistorySnapshot[];
  }

  async getSnapshotById(
    boardId: string,
    snapshotId: string,
  ): Promise<{ snapshot: HistorySnapshot; data: Uint8Array } | null> {
    if (!this.isConnected()) return null;
    const doc = await this.col<BoardSnapshotDoc>('board_snapshots').findOne({
      id: snapshotId,
      boardId,
    });
    if (!doc) return null;
    const { snapshotBlob, ...meta } = doc;
    return {
      snapshot: stripMongoId(meta),
      data: binaryToUint8Array(snapshotBlob),
    };
  }

  async saveSnapshot(snapshot: HistorySnapshot, blob: Uint8Array): Promise<void> {
    if (!this.isConnected()) return;

    await this.col<BoardSnapshotDoc>('board_snapshots').insertOne({
      ...snapshot,
      snapshotBlob: new Binary(Buffer.from(blob)),
    });

    if (snapshot.lastCompactedSeq > 0) {
      await settlePersistenceTasks([
        {
          name: 'snapshot.cleanup_updates',
          run: () =>
            this.col<BoardUpdateDoc>('board_updates').deleteMany({
              boardId: snapshot.boardId,
              seq: { $lte: snapshot.lastCompactedSeq },
            }),
        },
      ]);
    }
  }

  async ping(): Promise<boolean> {
    if (!this.isConnected() || !this.db) return false;
    try {
      await this.db.command({ ping: 1 });
      return true;
    } catch (err) {
      console.warn('[persistence] Health ping failed:', sanitizeMongoError('health.ping', err));
      return false;
    }
  }
}

async function runPersistenceTask<T>(
  stage: string,
  task: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await task();
  } catch (err) {
    console.warn(`[persistence] Task '${stage}' failed:`, sanitizeMongoError(stage, err));
    return fallback;
  }
}

async function settlePersistenceTasks(
  tasks: Array<{ name: string; run: () => Promise<unknown> }>,
): Promise<void> {
  const results = await Promise.allSettled(tasks.map((task) => task.run()));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(
        `[persistence] Task '${tasks[index].name}' failed:`,
        sanitizeMongoError(tasks[index].name, result.reason),
      );
    }
  });
}

function binaryToUint8Array(bin: Binary | Buffer | Uint8Array): Uint8Array {
  if (bin instanceof Binary) {
    return new Uint8Array(bin.buffer.subarray(0, bin.position));
  }
  if (Buffer.isBuffer(bin)) {
    return new Uint8Array(bin.buffer, bin.byteOffset, bin.byteLength);
  }
  return new Uint8Array(bin);
}

function stripMongoId<T extends object>(doc: T): T {
  const copy = { ...(doc as Record<string, unknown>) };
  delete copy._id;
  return copy as T;
}
