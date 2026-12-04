import { z } from 'zod';
import type { AppEnv } from '../config/env.ts';
import type { GatewayRepositories } from '../repositories/types.ts';
import { clientError } from '../utils/app-error.ts';
import { createLogger, type Logger } from '../utils/logger.ts';
import { normalizeIp } from '../utils/ip.ts';
import {
  canonicalMessageQuery,
  verifyHmacHex,
  verifyLegacyMessageRequestSignature,
  verifyMessageRequestSignature,
} from '../utils/signature.ts';
import { identifierSchema, mobileSchema, nonceSchema } from '../utils/validation.ts';

const identitySchema = z.object({
  appId: identifierSchema,
  timestamp: z.number().int().nonnegative(),
  nonce: nonceSchema,
  requestId: identifierSchema,
  signature: z.string().regex(/^[a-fA-F0-9]{64}$/),
});
export const sendRequestSchema = identitySchema.strict().extend({
  templateCode: identifierSchema,
  mobile: mobileSchema,
  vars: z.record(identifierSchema, z.union([z.string(), z.number(), z.boolean()])),
  provider: identifierSchema.optional(),
});
export const queryRequestSchema = identitySchema.strict().extend({
  timestamp: z
    .string()
    .regex(/^\d{1,16}$/)
    .pipe(z.coerce.number<string>().int().nonnegative()),
});
export type SendRequest = z.infer<typeof sendRequestSchema>;
type Identity = z.infer<typeof identitySchema>;
type Protocol = 'standard' | 'legacy_v1';
function matchesIp(pattern: string, ip: string | null): boolean {
  if (pattern === '*') return true;
  if (!ip) return false;
  if (!pattern.includes('*')) return normalizeIp(pattern) === ip;
  const parts = pattern.split('.'),
    address = ip.split('.');
  return (
    parts.length === 4 &&
    address.length === 4 &&
    parts.every((part, index) => part === '*' || part === address[index])
  );
}
export class SecurityService {
  private readonly repositories: GatewayRepositories;
  private readonly windowSeconds: number;
  private readonly legacyIds: ReadonlySet<string>;
  private readonly clock: () => number;
  private readonly logger: Logger;
  constructor(repositories: GatewayRepositories, env: AppEnv, clock = Date.now) {
    this.repositories = repositories;
    this.windowSeconds = env.SIGNATURE_WINDOW_SECONDS;
    this.legacyIds = new Set(env.LEGACY_V1_COMPAT_APP_IDS);
    this.clock = clock;
    this.logger = createLogger(env);
  }
  async validate(raw: unknown, ip: string | null) {
    // Check before Zod normalizes record keys so the signed body cannot lose a field.
    if (
      raw &&
      typeof raw === 'object' &&
      'vars' in raw &&
      raw.vars &&
      typeof raw.vars === 'object' &&
      Object.hasOwn(raw.vars, '__proto__')
    )
      throw clientError(400, 'INVALID_REQUEST', 'Invalid template variable name');
    const request = sendRequestSchema.parse(raw);
    const authenticated = await this.authenticate(request, ip, (secret) => {
      if (verifyMessageRequestSignature(request, secret)) return 'standard';
      return !Object.hasOwn(request, 'provider') &&
        this.legacyIds.has(request.appId) &&
        verifyLegacyMessageRequestSignature(request, secret)
        ? 'legacy_v1'
        : false;
    });
    return { request, ...authenticated };
  }
  async validateQuery(raw: unknown, ip: string | null): Promise<Identity> {
    const request = queryRequestSchema.parse(raw);
    await this.authenticate(
      request,
      ip,
      (secret) => verifyHmacHex(canonicalMessageQuery(request), secret, request.signature) && 'standard',
    );
    return request;
  }
  private async authenticate(input: Identity, ip: string | null, verify: (secret: string) => Protocol | false) {
    const now = this.clock();
    if (Math.abs(Math.floor(now / 1000) - input.timestamp) > this.windowSeconds)
      throw clientError(401, 'TIMESTAMP_OUT_OF_WINDOW', 'Timestamp is outside the signature window');
    const partner = await this.repositories.partnerRepository.findByAppId(input.appId);
    const protocol = partner?.status === 1 && partner.appSecret && verify(partner.appSecret);
    if (!partner || !protocol) {
      this.logger('info', 'authentication_failed', {
        appId: input.appId,
        reason: !partner ? 'unknown_app' : partner.status !== 1 ? 'disabled_app' : 'invalid_credentials',
      });
      throw clientError(401, 'UNAUTHORIZED', 'Invalid application credentials');
    }
    if (partner.allowlistIps.length && !partner.allowlistIps.some((pattern) => matchesIp(pattern, ip)))
      throw clientError(403, 'IP_NOT_ALLOWED', 'Source IP is not allowed');
    const expires = new Date((input.timestamp + this.windowSeconds + 1) * 1000);
    if (!(await this.repositories.nonceRepository.claim(input.appId, input.nonce, expires, new Date(now))))
      throw clientError(409, 'NONCE_REPLAYED', 'The nonce has already been used');
    return { partner, protocol };
  }
}
