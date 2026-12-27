import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { Role, TokenPayload } from '../shared/types.ts';

export const DEFAULT_TOKEN_EXPIRY_SECONDS = 60 * 60 * 24 * 7; // 7 days

const CURSOR_PALETTE = [
  '#ef4444',
  '#f97316',
  '#eab308',
  '#22c55e',
  '#14b8a6',
  '#06b6d4',
  '#3b82f6',
  '#6366f1',
  '#8b5cf6',
  '#ec4899',
];

export function pickUserColor(seed: string): string {
  const hash = crypto.createHash('sha256').update(seed).digest();
  return CURSOR_PALETTE[hash[0] % CURSOR_PALETTE.length];
}

let cachedSecret: string | null = null;

function getJwtSecret(): string {
  if (cachedSecret) return cachedSecret;
  const envSecret = process.env.JWT_SECRET?.trim();
  const isProd = process.env.NODE_ENV === 'production';

  if (envSecret && envSecret.length >= 16) {
    cachedSecret = envSecret;
    return cachedSecret;
  }

  if (isProd) {
    console.error(
      '[auth] CRITICAL: JWT_SECRET is missing or shorter than 16 characters in production. Using an ephemeral random secret — restarts will invalidate active sessions!',
    );
  } else {
    console.warn(
      '[auth] WARNING: JWT_SECRET is not set (min 16 chars). Generating an ephemeral secret for this process.',
    );
  }
  cachedSecret = crypto.randomBytes(32).toString('hex');
  return cachedSecret;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): Buffer {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + padding, 'base64');
}

function hmacSha256(data: string, secret: string): Buffer {
  return crypto.createHmac('sha256', secret).update(data).digest();
}

export interface SignTokenInput {
  sub: string;
  name: string;
  email: string;
  color: string;
  isGuest?: boolean;
  boardId?: string;
  boardRole?: Role;
  expiresInSeconds?: number;
}

export function signToken(input: SignTokenInput): string {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + (input.expiresInSeconds ?? DEFAULT_TOKEN_EXPIRY_SECONDS);
  const payload: TokenPayload = {
    sub: input.sub,
    name: input.name,
    email: input.email,
    color: input.color,
    iat: now,
    exp,
  };
  if (input.isGuest !== undefined) payload.isGuest = input.isGuest;
  if (input.boardId !== undefined) payload.boardId = input.boardId;
  if (input.boardRole !== undefined) payload.boardRole = input.boardRole;

  const headerPart = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadPart = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerPart}.${payloadPart}`;
  const sig = base64UrlEncode(hmacSha256(signingInput, getJwtSecret()));
  return `${signingInput}.${sig}`;
}

export function verifyToken(token: string | null | undefined): TokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;

  const [headerPart, payloadPart, sigPart] = parts;
  if (!headerPart || !payloadPart || !sigPart) return null;

  try {
    const header = JSON.parse(base64UrlDecode(headerPart).toString('utf8')) as {
      alg?: string;
      typ?: string;
    };
    if (header.alg !== 'HS256') return null;

    const signingInput = `${headerPart}.${payloadPart}`;
    const expectedSig = hmacSha256(signingInput, getJwtSecret());
    const providedSig = base64UrlDecode(sigPart);

    if (expectedSig.length !== providedSig.length) return null;
    if (!crypto.timingSafeEqual(expectedSig, providedSig)) return null;

    const payload = JSON.parse(base64UrlDecode(payloadPart).toString('utf8')) as TokenPayload;
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.name !== 'string' ||
      typeof payload.email !== 'string' ||
      typeof payload.color !== 'string' ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }

    const now = Math.floor(Date.now() / 1000);
    if (payload.exp <= now) return null;

    return payload;
  } catch {
    return null;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string | undefined): boolean {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const sep = storedHash.indexOf(':');
  if (sep <= 0) return false;

  const salt = storedHash.slice(0, sep);
  const expectedHex = storedHash.slice(sep + 1);
  if (!salt || !expectedHex) return false;

  try {
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, expectedBuf.length);
    if (expectedBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, derivedBuf);
  } catch {
    return false;
  }
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

export interface AuthedRequest extends Request {
  user?: TokenPayload;
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req.headers.authorization);
  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Unauthorized', message: 'Valid Bearer token required.' });
    return;
  }
  req.user = payload;
  next();
}
