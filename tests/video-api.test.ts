import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  submitVideoWithRetry,
  checkVideoStatus,
  downloadVideoBlob,
  VideoApiError,
} from '../studio-core/lib/video-api';
import { RETRY_BASE_DELAY, MAX_SUBMIT_RETRIES } from '../studio-core/types';
import { SLOW_RETRY_MAX, SLOW_RETRY_INTERVAL_MS } from '../studio-core/lib/fast-retry';

// 忙轨重试会真的 await sleep(30s~) ；测试里替换成立即返回，
// 否则只能靠 advanceTimers 硬等，新节奏下必然超时。
vi.mock('../studio-core/lib/rate-limiter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../studio-core/lib/rate-limiter')>();
  return { ...actual, sleep: vi.fn(async () => true) };
});

const BASE = 'https://apihub.agnes-ai.com';
const mockedSleep = vi.mocked((await import('../studio-core/lib/rate-limiter')).sleep);
const SUBMIT_URL = `${BASE}/v1/videos`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function baseParams(overrides: Record<string, unknown> = {}) {
  return {
    apiKey: 'key-1',
    prompt: 'a cat',
    ratio: '16:9' as const,
    duration: 5,
    model: 'agnes-video-2.5-flash' as const,
    base: BASE,
    ...overrides,
  };
}

describe('video-api submit (2.5 protocol)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('2.5 protocol sends mode/seconds/size/aspect_ratio', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ task_id: 'tid2' }));
    const { videoId } = await submitVideoWithRetry(
      baseParams({ model: 'agnes-video-2.5-flash' }),
    );
    expect(videoId).toBe('tid2');
    const body = JSON.parse((spy.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toMatchObject({
      model: 'agnes-video-2.5-flash',
      mode: 'text',
      seconds: '5',
      size: '720P',
      aspect_ratio: '16:9',
    });
    expect(body.width).toBeUndefined();
    expect(body.num_frames).toBeUndefined();
  });

  it('maps 401 to invalid_api_key and does not retry', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, 401));
    await expect(submitVideoWithRetry(baseParams())).rejects.toMatchObject({
      code: 'invalid_api_key',
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('429 走忙轨，慢试预算用尽后记 queue_full', async () => {
    // 2026-11 起 429(rate_limited) 与 503/408/425 同属忙轨，
    // 自动快速重试关闭时按 SLOW_RETRY_MAX 次慢试收口，错误码统一 queue_full。
    localStorage.setItem('agnes_fast_retry', JSON.stringify({ auto: false }));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, 429));
    await expect(submitVideoWithRetry(baseParams())).rejects.toMatchObject({
      code: 'queue_full',
      status: 429,
    });
    expect(mockedSleep).toHaveBeenCalledTimes(SLOW_RETRY_MAX);
    expect(mockedSleep).toHaveBeenNthCalledWith(1, SLOW_RETRY_INTERVAL_MS, undefined);
  });

  it('wraps upstream errors with the server message', async () => {
    // 每次新建 Response：resp.json() 只能消费一次，复用实例会锁定 body
    // 500 不属于忙轨（忙轨只认 503/408/425/429），因此立即抛出、不重试。
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse({ error: { message: 'boom' } }, 500),
    );
    await expect(submitVideoWithRetry(baseParams())).rejects.toMatchObject({
      code: 'server_error',
      message: expect.stringContaining('boom'),
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('throws no_video_id when the response has no id', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ ok: true }));
    await expect(submitVideoWithRetry(baseParams())).rejects.toMatchObject({
      code: 'no_video_id',
    });
  });

  it('retries retryable failures with linear backoff then succeeds', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValue(jsonResponse({ video_id: 'ok' }));
    const onAttempt = vi.fn();
    const p = submitVideoWithRetry(baseParams({ onAttempt }));
    await vi.advanceTimersByTimeAsync(RETRY_BASE_DELAY);
    await expect(p).resolves.toMatchObject({ videoId: 'ok' });
    expect(spy).toHaveBeenCalledTimes(2);
    // 首次重试 attempt=0 → 回调收到 1
    expect(onAttempt).toHaveBeenCalledWith(1, RETRY_BASE_DELAY);
  });

  it('503 忙轨在慢试预算用尽后放弃', async () => {
    localStorage.setItem('agnes_fast_retry', JSON.stringify({ auto: false }));
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({}, 503));
    await expect(submitVideoWithRetry(baseParams())).rejects.toBeInstanceOf(VideoApiError);
    // 首次提交 + SLOW_RETRY_MAX 次慢试
    expect(spy).toHaveBeenCalledTimes(SLOW_RETRY_MAX + 1);
  });
});

describe('video-api checkVideoStatus', () => {
  afterEach(() => vi.restoreAllMocks());

  it('2.5 polls with model_name', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ status: 'completed', progress: 100, video_url: 'https://x/v.mp4' }),
    );
    const r = await checkVideoStatus('key', 'v2', 'agnes-video-2.5-flash', BASE);
    expect(r.status).toBe('completed');
    expect(r.videoUrl).toBe('https://x/v.mp4');
    expect(spy.mock.calls[0][0]).toBe(
      `${BASE}/agnesapi?video_id=v2&model_name=agnes-video-2.5-flash`,
    );
  });

  it('maps HTTP errors to poll_error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, 500));
    await expect(
      checkVideoStatus('key', 'v1', 'agnes-video-2.5-flash', BASE),
    ).rejects.toMatchObject({
      code: 'poll_error',
    });
  });
});

describe('video-api downloadVideoBlob', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses the CORS proxy when available', async () => {
    const blob = new Blob(['video']);
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(blob, { status: 200 }),
    );
    const out = await downloadVideoBlob('https://cdn/x.mp4');
    expect(out.size).toBeGreaterThan(0);
    expect(spy.mock.calls[0][0]).toContain('/api/video-download?url=');
  });

  it('falls back to direct fetch when the proxy is unavailable', async () => {
    const blob = new Blob(['video']);
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(blob, { status: 200 }));
    const out = await downloadVideoBlob('https://cdn/x.mp4');
    expect(out.size).toBeGreaterThan(0);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('throws download_error when every strategy fails', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockRejectedValueOnce(new TypeError('cors blocked'));
    await expect(downloadVideoBlob('https://cdn/x.mp4')).rejects.toMatchObject({
      code: 'download_error',
    });
  });
});
