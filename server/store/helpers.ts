import type {
  PublicUser,
  ShareLinkRecord,
  ShareLinkSummary,
  UserRecord,
} from '../../shared/types.ts';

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
