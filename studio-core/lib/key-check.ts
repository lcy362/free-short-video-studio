import type { AgnesDomainId } from './api-domains';
import { getAgnesBase } from './api-domains';

export type CheckState = 'valid' | 'invalid' | 'forbidden' | 'limited' | 'network' | 'unavailable' | 'format' | 'checking' | 'unverified';

export function cleanKey(value: string) {
  const key = value.trim().replace(/^Bearer(?:\s+|$)/i, '');
  return /^[!-~]+$/.test(key) ? key : '';
}

export async function checkKey(key: string, domain: AgnesDomainId, signal: AbortSignal): Promise<CheckState> {
  if (!key || cleanKey(key) !== key) return 'format';
  try {
    const response = await fetch(`${getAgnesBase(domain)}/v1/dashboard/billing/subscription`, {
      method: 'GET', headers: { Authorization: `Bearer ${key}` }, credentials: 'omit', redirect: 'error', cache: 'no-store', signal,
    });
    if (response.status === 401) return 'invalid';
    if (response.status === 403) return 'forbidden';
    if (response.status === 429) return 'limited';
    if (response.status !== 200) return 'unavailable';
    const data = await response.json().catch(() => null);
    if (signal.aborted) return 'network';
    return data && !data.error && data.success !== false &&
      (data.object === 'billing_subscription' || typeof data.hard_limit_usd === 'number') ? 'valid' : 'unavailable';
  } catch { return 'network'; }
}
