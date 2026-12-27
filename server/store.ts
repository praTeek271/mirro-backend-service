import crypto from 'node:crypto';
import type {
  AppNotification,
  BoardComment,
  BoardMember,
  BoardRecord,
  MembershipRecord,
  PublicUser,
  Role,
  ShareLinkRecord,
  ShareLinkSummary,
  UserRecord,
  WorkspaceRecord,
} from '../shared/types.ts';
import type { MongoPersistence } from './persistence.ts';

export function toPublicUser(user: UserRecord): PublicUser {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    color: user.color,
    isGuest: user.isGuest,
    createdAt: user.createdAt,
  };
}

export function toShareLinkSummary(link: ShareLinkRecord): ShareLinkSummary {
  return {
    id: link.id,
    boardId: link.boardId,
    token: link.token,
    role: link.role,
    createdBy: link.createdBy,
    revoked: link.revoked,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
  };
}

export function membershipKey(boardId: string, userId: string): string {
  return `${boardId}::${userId}`;
}

export class MirroStore {
  public readonly users = new Map<string, UserRecord>();
  public readonly workspaces = new Map<string, WorkspaceRecord>();
  public readonly boards = new Map<string, BoardRecord>();
  public readonly memberships = new Map<string, MembershipRecord>();
  public readonly shareLinks = new Map<string, ShareLinkRecord>();
  public readonly comments = new Map<string, BoardComment>();
  public readonly notifications = new Map<string, AppNotification>();

  constructor(private readonly persistence: MongoPersistence) {}

  async hydrateFromPersistence(): Promise<void> {
    if (!this.persistence.isConnected()) return;
    await this.persistence.purgeInstantWorkspaces();
    const data = await this.persistence.loadAllMetadata();

    for (const u of data.users) this.users.set(u.id, u);
    for (const w of data.workspaces) this.workspaces.set(w.id, w);
    for (const b of data.boards) this.boards.set(b.id, b);
    for (const m of data.memberships) {
      this.memberships.set(membershipKey(m.boardId, m.userId), m);
    }
    for (const l of data.shareLinks) this.shareLinks.set(l.id, l);
    for (const c of data.comments) this.comments.set(c.id, c);
    for (const n of data.notifications) this.notifications.set(n.id, n);
  }

  isPersistentBoard(boardId: string): boolean {
    const board = this.boards.get(boardId);
    if (!board) return false;
    if (board.isInstant || board.persist === false) return false;
    const ws = this.workspaces.get(board.workspaceId);
    if (ws && (ws.isInstant || ws.persist === false)) return false;
    return this.persistence.isConnected();
  }

  findUserByEmail(email: string, registeredOnly = true): UserRecord | undefined {
    const target = email.trim().toLowerCase();
    for (const u of this.users.values()) {
      if (registeredOnly && u.isGuest) continue;
      if (u.email.toLowerCase() === target) return u;
    }
    return undefined;
  }

  findShareLinkByToken(token: string): ShareLinkRecord | undefined {
    const trimmed = token.trim();
    for (const l of this.shareLinks.values()) {
      if (l.token === trimmed) return l;
    }
    return undefined;
  }

  async createUser(user: UserRecord): Promise<UserRecord> {
    this.users.set(user.id, user);
    if (user.persist !== false && this.persistence.isConnected()) {
      await this.persistence.upsertUser(user);
    }
    return user;
  }

  async createWorkspace(ws: WorkspaceRecord): Promise<WorkspaceRecord> {
    this.workspaces.set(ws.id, ws);
    if (!ws.isInstant && ws.persist !== false && this.persistence.isConnected()) {
      await this.persistence.upsertWorkspace(ws);
    }
    return ws;
  }

  async createBoard(board: BoardRecord): Promise<BoardRecord> {
    this.boards.set(board.id, board);
    if (!board.isInstant && board.persist !== false && this.persistence.isConnected()) {
      await this.persistence.upsertBoard(board);
    }
    return board;
  }

  async updateBoard(boardId: string, patch: { name?: string; updatedAt?: number }): Promise<BoardRecord | null> {
    const existing = this.boards.get(boardId);
    if (!existing) return null;
    if (typeof patch.name === 'string' && patch.name.trim()) {
      existing.name = patch.name.trim().slice(0, 120);
    }
    existing.updatedAt = patch.updatedAt ?? Date.now();
    this.boards.set(boardId, existing);
    if (this.isPersistentBoard(boardId)) {
      await this.persistence.upsertBoard(existing);
    }
    return existing;
  }

  async touchBoard(boardId: string): Promise<void> {
    const existing = this.boards.get(boardId);
    if (!existing) return;
    existing.updatedAt = Date.now();
    if (this.isPersistentBoard(boardId)) {
      this.persistence.upsertBoard(existing).catch((err) => {
        console.warn('[store] Failed to touch board:', err?.message ?? err);
      });
    }
  }

  async setMembership(boardId: string, userId: string, role: Role): Promise<MembershipRecord> {
    const key = membershipKey(boardId, userId);
    const existing = this.memberships.get(key);
    const record: MembershipRecord = existing
      ? { ...existing, role }
      : { boardId, userId, role, createdAt: Date.now() };
    this.memberships.set(key, record);
    if (this.isPersistentBoard(boardId)) {
      await this.persistence.upsertMembership(record);
    }
    return record;
  }

  listBoardMembers(boardId: string): BoardMember[] {
    const board = this.boards.get(boardId);
    if (!board) return [];
    const members = new Map<string, BoardMember>();

    const owner = this.users.get(board.ownerId);
    if (owner) {
      members.set(owner.id, {
        userId: owner.id,
        name: owner.name,
        email: owner.email,
        color: owner.color,
        role: 'owner',
        isGuest: owner.isGuest,
        createdAt: board.createdAt,
      });
    }

    for (const m of this.memberships.values()) {
      if (m.boardId !== boardId) continue;
      const user = this.users.get(m.userId);
      if (!user) continue;
      members.set(user.id, {
        userId: user.id,
        name: user.name,
        email: user.email,
        color: user.color,
        role: m.role,
        isGuest: user.isGuest,
        createdAt: m.createdAt,
      });
    }

    return Array.from(members.values());
  }

  listBoardShareLinks(boardId: string): ShareLinkSummary[] {
    const list: ShareLinkSummary[] = [];
    for (const link of this.shareLinks.values()) {
      if (link.boardId === boardId) list.push(toShareLinkSummary(link));
    }
    return list.sort((a, b) => b.createdAt - a.createdAt);
  }

  async createShareLink(input: {
    boardId: string;
    role: Exclude<Role, 'owner'>;
    createdBy: string;
    expiresAt?: number;
  }): Promise<ShareLinkRecord> {
    const record: ShareLinkRecord = {
      id: `sl_${crypto.randomUUID()}`,
      boardId: input.boardId,
      token: crypto.randomBytes(18).toString('base64url'),
      role: input.role,
      createdBy: input.createdBy,
      revoked: false,
      createdAt: Date.now(),
      expiresAt: input.expiresAt,
    };
    this.shareLinks.set(record.id, record);
    if (this.isPersistentBoard(input.boardId)) {
      await this.persistence.upsertShareLink(record);
    }
    return record;
  }

  async revokeShareLink(boardId: string, linkId: string): Promise<ShareLinkRecord | null> {
    const link = this.shareLinks.get(linkId);
    if (!link || link.boardId !== boardId) return null;
    link.revoked = true;
    this.shareLinks.set(linkId, link);
    if (this.isPersistentBoard(boardId)) {
      await this.persistence.upsertShareLink(link);
    }
    return link;
  }

  listBoardComments(boardId: string): BoardComment[] {
    const list: BoardComment[] = [];
    for (const c of this.comments.values()) {
      if (c.boardId === boardId) list.push(c);
    }
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }

  async createComment(comment: BoardComment): Promise<BoardComment> {
    this.comments.set(comment.id, comment);
    if (this.isPersistentBoard(comment.boardId)) {
      await this.persistence.upsertComment(comment);
    }
    return comment;
  }

  async updateComment(
    boardId: string,
    commentId: string,
    patch: { resolved?: boolean; body?: string },
  ): Promise<BoardComment | null> {
    const existing = this.comments.get(commentId);
    if (!existing || existing.boardId !== boardId) return null;
    if (typeof patch.resolved === 'boolean') existing.resolved = patch.resolved;
    if (typeof patch.body === 'string' && patch.body.trim()) {
      existing.body = patch.body.trim().slice(0, 2000);
    }
    existing.updatedAt = Date.now();
    this.comments.set(commentId, existing);
    if (this.isPersistentBoard(boardId)) {
      await this.persistence.upsertComment(existing);
    }
    return existing;
  }

  listUserNotifications(userId: string): { items: AppNotification[]; unreadCount: number } {
    const items: AppNotification[] = [];
    let unreadCount = 0;
    for (const n of this.notifications.values()) {
      if (n.userId === userId) {
        items.push(n);
        if (!n.read) unreadCount += 1;
      }
    }
    items.sort((a, b) => b.createdAt - a.createdAt);
    return { items, unreadCount };
  }

  async createNotification(notification: AppNotification): Promise<AppNotification> {
    this.notifications.set(notification.id, notification);
    if (this.isPersistentBoard(notification.boardId)) {
      await this.persistence.upsertNotification(notification);
    }
    return notification;
  }

  async markNotificationRead(userId: string, notifId: string): Promise<AppNotification | null> {
    const n = this.notifications.get(notifId);
    if (!n || n.userId !== userId) return null;
    n.read = true;
    this.notifications.set(notifId, n);
    if (this.isPersistentBoard(n.boardId)) {
      await this.persistence.upsertNotification(n);
    }
    return n;
  }

  async markAllNotificationsRead(userId: string): Promise<number> {
    let count = 0;
    for (const n of this.notifications.values()) {
      if (n.userId === userId && !n.read) {
        n.read = true;
        count += 1;
      }
    }
    if (count > 0 && this.persistence.isConnected()) {
      await this.persistence.markAllNotificationsRead(userId);
    }
    return count;
  }

  listWorkspacesForUser(userId: string): WorkspaceRecord[] {
    const accessibleWsIds = new Set<string>();
    for (const w of this.workspaces.values()) {
      if (w.isInstant) continue;
      if (w.ownerId === userId) accessibleWsIds.add(w.id);
    }
    for (const m of this.memberships.values()) {
      if (m.userId === userId) {
        const board = this.boards.get(m.boardId);
        if (board && !board.isInstant) accessibleWsIds.add(board.workspaceId);
      }
    }
    const result: WorkspaceRecord[] = [];
    for (const id of accessibleWsIds) {
      const ws = this.workspaces.get(id);
      if (ws) result.push(ws);
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  listBoardsForUser(userId: string): BoardRecord[] {
    const seen = new Set<string>();
    const result: BoardRecord[] = [];
    for (const b of this.boards.values()) {
      if (b.isInstant) continue;
      if (b.ownerId === userId) {
        seen.add(b.id);
        result.push(b);
      }
    }
    for (const m of this.memberships.values()) {
      if (m.userId !== userId || seen.has(m.boardId)) continue;
      const b = this.boards.get(m.boardId);
      if (b && !b.isInstant) {
        seen.add(b.id);
        result.push(b);
      }
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  destroyInstantWorkspace(workspaceId: string): string[] {
    const removedBoardIds: string[] = [];
    for (const [id, b] of this.boards.entries()) {
      if (b.workspaceId === workspaceId) {
        removedBoardIds.push(id);
        this.boards.delete(id);
      }
    }
    const boardIdSet = new Set(removedBoardIds);
    for (const [k, m] of this.memberships.entries()) {
      if (boardIdSet.has(m.boardId)) this.memberships.delete(k);
    }
    for (const [id, l] of this.shareLinks.entries()) {
      if (boardIdSet.has(l.boardId)) this.shareLinks.delete(id);
    }
    for (const [id, c] of this.comments.entries()) {
      if (boardIdSet.has(c.boardId)) this.comments.delete(id);
    }
    for (const [id, n] of this.notifications.entries()) {
      if (boardIdSet.has(n.boardId)) this.notifications.delete(id);
    }
    for (const [id, u] of this.users.entries()) {
      if (u.isGuest && u.persist === false && u.id.includes(workspaceId)) {
        this.users.delete(id);
      }
    }
    this.workspaces.delete(workspaceId);
    return removedBoardIds;
  }
}
