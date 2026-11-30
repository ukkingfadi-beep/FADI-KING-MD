import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';

interface AdminSession {
  token: string;
  createdAt: number;
  expiresAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const activeSessions = new Map<string, AdminSession>();
const revokedTokens = new Set<string>();

function getExpectedPassword(): string {
  return (process.env.ADMIN_PASSWORD || 'fadi112200').trim();
}

function getSigningSecret(): string {
  return crypto
    .createHash('sha256')
    .update(`fkmd-session-key:${process.env.SESSION_SECRET || getExpectedPassword()}`)
    .digest('hex');
}

function signPayload(payloadB64: string): string {
  return crypto.createHmac('sha256', getSigningSecret()).update(payloadB64).digest('hex');
}

export function verifyAdminPassword(input: string): boolean {
  const expected = getExpectedPassword();
  const a = crypto.createHash('sha256').update(String(input || '').trim()).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createAdminSession(): AdminSession {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('hex');
  const payloadB64 = Buffer.from(JSON.stringify({ iat: now, exp: expiresAt, nonce }), 'utf8').toString('base64url');
  const token = `${payloadB64}.${signPayload(payloadB64)}`;
  const session: AdminSession = {
    token,
    createdAt: now,
    expiresAt,
  };
  activeSessions.set(token, session);
  return session;
}

export function isValidAdminToken(token: string | undefined): boolean {
  if (!token || revokedTokens.has(token)) return false;

  const session = activeSessions.get(token);
  if (session) {
    if (Date.now() > session.expiresAt) {
      activeSessions.delete(token);
      return false;
    }
    return true;
  }

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const payloadB64 = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  if (!payloadB64 || !sigHex || sigHex.length !== 64) return false;

  const expectedHex = signPayload(payloadB64);
  try {
    const a = Buffer.from(sigHex, 'hex');
    const b = Buffer.from(expectedHex, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      iat?: number;
      exp?: number;
    };
    if (!parsed.exp || Date.now() > parsed.exp) return false;
    return true;
  } catch {
    return false;
  }
}

export function revokeAdminToken(token: string | undefined): void {
  if (!token) return;
  activeSessions.delete(token);
  revokedTokens.add(token);
  if (revokedTokens.size > 500) {
    const oldest = revokedTokens.values().next().value;
    if (oldest) revokedTokens.delete(oldest);
  }
}

export function extractTokenFromRequest(req: Request): string | undefined {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const queryToken = req.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim()) {
    return queryToken.trim();
  }
  return undefined;
}

export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const token = extractTokenFromRequest(req);
  if (!isValidAdminToken(token)) {
    res.status(401).json({
      ok: false,
      code: 'ADMIN_AUTH_REQUIRED',
      error: 'Admin authentication required.',
    });
    return;
  }
  next();
}
