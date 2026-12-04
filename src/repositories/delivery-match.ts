import type { MatchStatus } from './types.ts';
import { normalizePhone } from '../utils/phone.ts';
export interface Parent {
  requestId: string;
  mobile: string;
}
export interface Observation {
  deliveryStatus: string | null;
  receiveTime: Date | null;
}
export interface Decision {
  status: MatchStatus;
  requestId: string | null;
}
export function selectParent(candidates: Parent[], phone: string | null): Parent | Decision {
  if (candidates.length > 1) return { status: 'conflict', requestId: null };
  const parent = candidates[0];
  return parent && phone && normalizePhone(parent.mobile) === phone
    ? { requestId: parent.requestId, mobile: parent.mobile }
    : { status: 'unmatched', requestId: null };
}
export function classifyObservation(
  parent: Parent,
  item: Observation,
  existing?: Observation & { requestId: string },
): Decision {
  const requestId = parent.requestId;
  if (existing) {
    if (existing.requestId !== requestId) return { status: 'conflict', requestId: null };
    if (existing.deliveryStatus !== item.deliveryStatus && existing.deliveryStatus !== 'pending')
      return {
        status: item.deliveryStatus === 'pending' ? 'ignored_stale' : 'conflict',
        requestId,
      };
    if (
      existing.deliveryStatus === item.deliveryStatus &&
      (item.receiveTime?.getTime() ?? 0) < (existing.receiveTime?.getTime() ?? 0)
    )
      return { status: 'ignored_stale', requestId };
  }
  return { status: 'matched', requestId };
}
