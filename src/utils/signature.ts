import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from './canonical-json.ts';

interface SignedIdentity {
  appId: string;
  timestamp: number;
  nonce: string;
  requestId: string;
}

interface MessageSignatureInput extends SignedIdentity {
  templateCode: string;
  mobile: string;
  vars: Record<string, unknown>;
  provider?: string;
}

export function canonicalMessageRequest(input: MessageSignatureInput): string {
  const { appId, timestamp, nonce, requestId, templateCode, mobile, vars, provider } = input;
  return canonicalJson({ appId, timestamp, nonce, requestId, templateCode, mobile, vars, provider });
}

export function canonicalLegacyMessageRequest({appId, mobile, nonce, templateCode, timestamp, vars}: MessageSignatureInput): string {
  return `appId=${appId}&mobile=${mobile}&nonce=${nonce}&templateCode=${templateCode}&timestamp=${timestamp}&vars=${canonicalJson(vars)}`;
}

export function verifyLegacyMessageRequestSignature(payload: MessageSignatureInput & {signature: string}, secret: string): boolean {
  return /^[a-f0-9]{64}$/.test(payload.signature) && verifyHmacHex(canonicalLegacyMessageRequest(payload), secret, payload.signature);
}

export function hmacHex(value: string, secret: string): string {
  return createHmac('sha256', secret).update(value, 'utf8').digest('hex');
}

export function verifyHmacHex(value: string, secret: string, signature: string): boolean {
  return /^[a-f0-9]{64}$/i.test(signature) && timingSafeEqual(
    Buffer.from(hmacHex(value, secret), 'hex'),
    Buffer.from(signature, 'hex'),
  );
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function signMessageRequest(payload: MessageSignatureInput, appSecret: string): string {
  return hmacHex(canonicalMessageRequest(payload), appSecret);
}

export function verifyMessageRequestSignature(
  payload: MessageSignatureInput & { signature: string },
  appSecret: string,
): boolean {
  return verifyHmacHex(canonicalMessageRequest(payload), appSecret, payload.signature);
}

export function canonicalMessageQuery({ appId, timestamp, nonce, requestId }: SignedIdentity): string {
  return canonicalJson({ appId, timestamp, nonce, requestId, operation: 'query' });
}

export function signMessageQuery(payload: SignedIdentity, appSecret: string): string {
  return hmacHex(canonicalMessageQuery(payload), appSecret);
}
