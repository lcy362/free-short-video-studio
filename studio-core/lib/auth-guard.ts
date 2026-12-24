// Never persist credentials a second time or put them into DOM events.
type Listener = (state: 'invalid' | 'valid') => void;
const active = new Set<{ authorization: string; base: string; listener: Listener; blocked: boolean }>();

export function rejectBlocked(key: string, base: string) {
  const matches = [...active].filter(w => w.base === base && w.authorization === `Bearer ${key}` && w.blocked);
  matches.forEach(w => w.listener('invalid'));
  return matches.length > 0;
}

export function watchAuth(key: string, base: string, listener: Listener, blocked = false) {
  const current = { authorization: `Bearer ${key}`, base, listener, blocked };
  active.add(current);
  return () => { active.delete(current); };
}

export async function guardedFetch(url: string, init: RequestInit) {
  const auth = new Headers(init.headers).get('Authorization');
  const snapshot = [...active].filter(w => url.startsWith(`${w.base}/`) && auth === w.authorization);
  if (snapshot.some(w => w.blocked)) {
    snapshot.forEach(w => w.listener('invalid'));
    return new Response('{}', { status: 401 });
  }
  const response = await fetch(url, init);
  if (!init.signal?.aborted && response.status === 401) {
    for (const w of snapshot) {
      if (!active.has(w)) continue;
      w.blocked = true;
      w.listener('invalid');
    }
  }
  return response;
}
