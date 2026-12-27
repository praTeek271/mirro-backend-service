import type { BoardRecord, MembershipRecord, Role, TokenPayload } from '../shared/types.ts';

export const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  owner: 4,
};

export function isValidRole(value: unknown): value is Role {
  return (
    value === 'viewer' ||
    value === 'commenter' ||
    value === 'editor' ||
    value === 'owner'
  );
}

export function hasRole(role: Role | null | undefined, required: Role): boolean {
  if (!role) return false;
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

export function canCommentOnBoard(role: Role | null | undefined): boolean {
  return hasRole(role, 'commenter');
}

export function canEditBoard(role: Role | null | undefined): boolean {
  return hasRole(role, 'editor');
}

export function canManageBoard(role: Role | null | undefined): boolean {
  return hasRole(role, 'owner');
}

export function resolveBoardRole(
  payload: TokenPayload | null | undefined,
  board: BoardRecord | null | undefined,
  memberships: Iterable<MembershipRecord>,
): Role | null {
  if (!payload || !board) return null;

  // Board-scoped tokens (share-link guests and instant/eval personas)
  if (payload.boardId && payload.boardRole) {
    if (payload.boardId === board.id) {
      return payload.boardRole;
    }
    return null;
  }

  // Board owner
  if (board.ownerId === payload.sub) {
    return 'owner';
  }

  // Explicit membership record
  let best: Role | null = null;
  for (const m of memberships) {
    if (m.boardId === board.id && m.userId === payload.sub) {
      if (!best || ROLE_RANK[m.role] > ROLE_RANK[best]) {
        best = m.role;
      }
    }
  }

  return best;
}

export function isEvalHooksEnabled(): boolean {
  return process.env.ENABLE_EVAL_HOOKS === 'true';
}
