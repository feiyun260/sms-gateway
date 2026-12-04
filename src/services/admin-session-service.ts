import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppEnv } from '../config/env.ts';
import { AppError } from '../utils/app-error.ts';
import { constantTimeStringEqual, hmacHex, verifyHmacHex } from '../utils/signature.ts';

const cookieName = 'sms_admin_session';
const sessionSchema = z.strictObject({
  username: z.string(),
  expiresAt: z.number().int(),
  id: z.uuid(),
});

export class AdminSessionService {
  private readonly env: AppEnv;
  private readonly clock: () => number;

  constructor(env: AppEnv, clock = Date.now) {
    this.env = env;
    this.clock = clock;
  }

  verifyCredentials(username: string, password: string): boolean {
    const userMatches = constantTimeStringEqual(username, this.env.ADMIN_USERNAME);
    const passwordMatches = constantTimeStringEqual(password, this.env.ADMIN_PASSWORD);
    return this.configured() && userMatches && passwordMatches;
  }

  login(username: string, password: string, secure = this.env.NODE_ENV === 'production'): string | undefined {
    return this.verifyCredentials(username, password) ? this.issueCookie(secure) : undefined;
  }

  private issueCookie(secure: boolean): string {
    if (!this.configured()) {
      throw new AppError(503, 'ADMIN_AUTH_DISABLED', 'Admin authentication is not configured');
    }
    const maxAge = Math.max(1, Math.floor(this.env.ADMIN_SESSION_TTL_HOURS * 3600));
    const payload = Buffer.from(JSON.stringify({
      username: this.env.ADMIN_USERNAME,
      expiresAt: this.clock() + maxAge * 1000,
      id: randomUUID(),
    })).toString('base64url');
    const token = `${payload}.${hmacHex(`admin-session:${payload}`, this.env.ADMIN_SESSION_SECRET)}`;
    return this.serializeCookie(token, maxAge, secure);
  }

  parseCookie(header: string | undefined): z.infer<typeof sessionSchema> | undefined {
    if (!this.configured() || !header) {
      return undefined;
    }
    const prefix = `${cookieName}=`;
    const entries = header.split(';').map((part) => part.trim()).filter((part) => part.startsWith(prefix));
    if (entries.length !== 1) {
      return undefined;
    }
    const match = /^([\w-]{1,2048})\.([a-f0-9]{64})$/.exec(entries[0].slice(prefix.length));
    if (!match || !verifyHmacHex(`admin-session:${match[1]}`, this.env.ADMIN_SESSION_SECRET, match[2])) {
      return undefined;
    }
    try {
      const session = sessionSchema.parse(JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')));
      if (session.expiresAt > this.clock() && session.username === this.env.ADMIN_USERNAME) {
        return session;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  clearCookie(secure = this.env.NODE_ENV === 'production'): string {
    return this.serializeCookie('', 0, secure);
  }

  private configured(): boolean {
    return Boolean(this.env.ADMIN_PASSWORD && this.env.ADMIN_SESSION_SECRET);
  }

  private serializeCookie(token: string, maxAge: number, secure: boolean): string {
    return `${cookieName}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }
}
