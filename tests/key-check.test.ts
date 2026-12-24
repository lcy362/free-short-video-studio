import { afterEach, expect, it, vi } from 'vitest';
import { cleanKey, checkKey } from '@/studio-core/lib/key-check';
import { guardedFetch, rejectBlocked, watchAuth } from '@/studio-core/lib/auth-guard';
import { queueDelay, retryAfterMs } from '@/studio-core/lib/queue-delay';
import { trackRequestError, trackGenerationSuccess } from '@/studio-core/lib/analytics';
import { downloadVideoBlob, submitVideoWithRetry } from '@/studio-core/lib/video-api';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });
it('normalizes the bearer prefix without accepting embedded whitespace', () => {
  expect(cleanKey('  bEaReR  fake!  ')).toBe('fake!');
  for (const value of ['', 'Bearer', 'a b', 'a\u0000', '中文']) expect(cleanKey(value)).toBe('');
});
it.each([
  [401, '{}', 'invalid'], [403, '{}', 'forbidden'], [429, '{}', 'limited'], [503, '{}', 'unavailable'],
  [200, '<html>', 'unavailable'], [200, '{}', 'unavailable'], [200, '{"success":false,"hard_limit_usd":2}', 'unavailable'],
  [200, '{"hard_limit_usd":0}', 'valid'], [200, '{"object":"billing_subscription"}', 'valid'], [0, '', 'network'],
] as const)('checks one site only: %s %s', async (status, body, result) => {
  const fn = vi.fn(async () => { if (!status) throw new DOMException('', 'AbortError'); return new Response(body, { status }); });
  vi.stubGlobal('fetch', fn);
  const { signal } = new AbortController();
  expect(await checkKey('fake', 'com', signal)).toBe(result);
  expect(fn).toHaveBeenCalledTimes(1);
  expect(fn).toHaveBeenCalledWith('https://apihub.agnes-ai.com/v1/dashboard/billing/subscription', {
    method: 'GET', headers: { Authorization: 'Bearer fake' }, signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
  });
});
it('isolates active listeners and ignores late 401 after unregister', async () => {
  const fn = vi.fn(async () => new Response('{}', { status: 401 }));
  vi.stubGlobal('fetch', fn);
  const a = vi.fn(), b = vi.fn(), base = 'https://test.invalid';
  const off = watchAuth('a', base, a), end = watchAuth('b', base, b);
  const send = (k: string) => guardedFetch(base + '/x', { headers: { Authorization: `Bearer ${k}` } });
  await send('a'); await send('a');
  expect(fn).toHaveBeenCalledTimes(1);
  expect(rejectBlocked('a', base)).toBe(true);
  expect(rejectBlocked('a', base + '.other')).toBe(false);
  const late = send('b'); end(); await late; off();
  expect(b).not.toHaveBeenCalled(); await send('a'); expect(fn).toHaveBeenCalledTimes(3);
});
it('uses seconds, dates, jitter and a hard budget without raising the retry cadence', () => {
  const read = (value: string) => retryAfterMs(new Response('', { headers: { 'Retry-After': value } }), 1000);
  expect([read('3'), read('Thu, 01 Jan 1970 00:00:04 GMT'), read('bad'), read('0')]).toEqual([3000, 3000, 0, 0]);
  vi.spyOn(Math, 'random').mockReturnValue(0.9999);
  expect(queueDelay(2000, 20, 0, 0, 90000)).toBe(2999);
  expect(queueDelay(30_000, 20, 0, 0, 90000)).toBe(30999);
  expect(queueDelay(2000, 20, 70000, 0, 90000)).toBe(70999);
  expect(queueDelay(2000, 2, 70000, 20000, 90000)).toBeNull();
});
it('separates first image and video; never serializes network failure contents', async () => {
  const events: any[] = []; vi.stubGlobal('dataLayer', events);
  for (const tab of ['image','image','creative','simple'] as const) trackGenerationSuccess({ tab });
  expect(events.filter(e => e.event.startsWith('first_')).map(e => e.event)).toEqual(['first_image_success','first_video_success']);
  trackRequestError('simple','poll',new DOMException('secret','TimeoutError'),2,'resume');
  expect(events.at(-1)).toMatchObject({ error_category:'timeout', gen_source:'resume', retry_count:2 });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('',{status:503})).mockRejectedValue(new Error('secret')));
  await expect(downloadVideoBlob('https://secret.invalid')).rejects.toMatchObject({code:'download_error'});
  expect(events.slice(-2).map(e => e.error_category)).toEqual(['http_error','fetch_failed']);
  expect(JSON.stringify(events)).not.toContain('secret');
});
it('cancels multi-scene backoff before the next POST', async () => {
  const ac = new AbortController();
  const fn = vi.fn(async () => new Response('{}',{status:429,headers:{'Retry-After':'75'}}));
  vi.stubGlobal('fetch',fn);
  const attempt = vi.fn((_n: number, ms: number) => { expect(ms).toBeGreaterThanOrEqual(75000); ac.abort(); });
  await expect(submitVideoWithRetry({apiKey:'fake',prompt:'test',ratio:'16:9',duration:5,model:'agnes-video-2.5-flash',base:'https://apihub.agnes-ai.com',signal:ac.signal,onAttempt:attempt})).rejects.toMatchObject({code:'aborted'});
  expect(attempt).toHaveBeenCalledOnce(); expect(fn).toHaveBeenCalledOnce();
});
