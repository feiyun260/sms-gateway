import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.ts';

interface MessageSemantics {
  appId: string;
  templateCode: string;
  mobile: string;
  vars: Record<string, unknown>;
  provider?: string;
}

export function hashMessageRequest<T extends MessageSemantics>(input: T): string {
  const { appId, templateCode, mobile, vars, provider } = input;
  return createHash('sha256').update(canonicalJson({ appId, templateCode, mobile, vars, provider })).digest('hex');
}
