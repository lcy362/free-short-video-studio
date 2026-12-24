// Agnes Video API 封装（前端直连）
// 用于逐场景文生视频，复用 demo 的提交+轮询逻辑，并增加与原项目一致的重试策略。
//
// 重试策略：
//   - 提交：与单镜同一套忙轨（fast-retry）。503/408/425/429 继续打；
//     401、参数错误、5xx（非队列）、网络失败立即抛出。
//   - 轮询：连续失败 10 次才放弃，单次失败继续重试（间隔 POLL_INTERVAL）
//
// ⚠️ CORS 说明：
//   Agnes 视频产出域名（platform-outputs.agnes-ai.space）不返回 CORS 头，
//   前端 fetch 下载会被浏览器拦截。因此 downloadVideoBlob 改用
//   <video> + captureStream + MediaRecorder 录制为 blob（不受 CORS 限制）。

import type { StudioRatio } from '../types';
import { DEFAULT_STUDIO_VIDEO_MODEL, type StudioVideoModelId } from './video-models';
import { fetchWithDomainFailback } from './api-domains';
import { queueDelay, retryAfterMs } from './queue-delay';
import { trackAttempt, trackRequestError, type GenerationSource } from './analytics';
import { infistarBase, usesInfistar } from './lanes';
import { sleep } from './rate-limiter';
import {
  EMPTY_FAST_RETRY_RUN,
  loadFastRetrySettings,
  noteBusyAndDecide,
  type FastRetryRun,
} from './fast-retry';
import {
  browserOnline,
  classifySubmitStatus,
  classifyTransportFailure,
} from './submit-errors';

const VIDEO_SUBMIT_PATH = '/v1/videos';
const VIDEO_STATUS_PATH = '/agnesapi';

/** Video API 自定义错误 */
export class VideoApiError extends Error {
  code: string;
  /** HTTP 状态码（网络错误时为 0） */
  status: number;
  constructor(code: string, message: string, status = 0, readonly minimum = 0) {
    super(message);
    this.code = code;
    this.status = status;
    this.name = 'VideoApiError';
  }
}

/** 与单镜忙轨一致：503/408/425（queue_full）和 429（rate_limited）才继续打 */
function isBusyRailError(e: unknown): e is VideoApiError {
  return e instanceof VideoApiError && (e.code === 'queue_full' || e.code === 'rate_limited');
}

/** 单次提交视频生成任务（不含重试） */
async function submitOnce(
  apiKey: string,
  prompt: string,
  ratio: StudioRatio,
  duration: number = 5,
  model: StudioVideoModelId = DEFAULT_STUDIO_VIDEO_MODEL,
  base: string = 'https://apihub.agnes-ai.com',
  signal?: AbortSignal, retries = 0, source: GenerationSource = 'new',
): Promise<{ videoId: string }> {
  // ── 2.5 系列协议：mode / seconds / size / aspect_ratio ──
  // 固定 720P；不传 width/height/num_frames（旧版 v2.0 参数会返回 400 forbidden field）
  // 多镜成片恒为 mode=text，keyframe 的 aspect_ratio 约束见 VideoPanel.buildSubmitPayload。
  // v8.5：按**视频这一类**的供应商判定（文本/图像可能各自不同）
  const paid = usesInfistar('video');
  const body: Record<string, unknown> = paid
    ? {
      model,
      prompt: prompt.trim(),
      duration,
      resolution: '720p',
      ratio,
    }
    : {
      model,
      prompt: prompt.trim(),
      mode: 'text',
      seconds: String(duration),
      size: '720P',
      aspect_ratio: ratio,
    };

  let resp: Response;
  try {
    resp = await (paid
      ? fetch(`${infistarBase()}${VIDEO_SUBMIT_PATH}`, {
        method: 'POST', signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      })
      : fetchWithDomainFailback(
        VIDEO_SUBMIT_PATH,
        {
          method: 'POST', signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(body),
        },
        base,
      ));
  } catch (error) {
    if (!signal?.aborted) trackRequestError('creative', 'submit', error, retries, source);
    const code = classifyTransportFailure(browserOnline());
    throw new VideoApiError(code, code);
  }

  if (!resp.ok && !signal?.aborted) trackRequestError('creative', 'submit', resp.status, retries, source);
  let data: any;
  try {
    data = await resp.json();
  } catch {
    if (resp.ok) throw new VideoApiError('bad_response', 'Response was not JSON', resp.status);
    const failure = classifySubmitStatus(resp.status, {});
    throw new VideoApiError(failure.code, failure.detail || `HTTP ${resp.status}`, resp.status, retryAfterMs(resp));
  }

  if (!resp.ok) {
    const failure = classifySubmitStatus(resp.status, data);
    throw new VideoApiError(failure.code, failure.detail || `HTTP ${resp.status}`, resp.status, retryAfterMs(resp));
  }
  const videoId = data?.video_id || data?.task_id || data?.id;
  if (!videoId) {
    throw new VideoApiError('no_video_id', 'No video_id returned', resp.status);
  }
  return { videoId: String(videoId) };
}

/** 提交参数（模型与 API 域名由 StudioClient 传入） */
export interface SubmitVideoParams {
  apiKey: string;
  prompt: string;
  ratio: StudioRatio;
  duration: number;
  model: StudioVideoModelId;
  /** API 域名 base（如 https://apihub.agnes-ai.com） */
  base: string;
  source?: GenerationSource;
  onAttempt?: (attempt: number, delayMs: number) => void;
  signal?: AbortSignal;
}

/**
 * 提交视频生成任务（含重试）。节奏与单镜 VideoPanel 的忙轨相同：
 * 读本地快速重试设置，队列满 / 限速交给 noteBusyAndDecide。
 * 必须串行——下一次提交要等本轮间隔睡完，因此用递归而不是 for + await。
 */
export async function submitVideoWithRetry(
  params: SubmitVideoParams,
): Promise<{ videoId: string }> {
  const {
    apiKey, prompt, ratio, duration, model, base, onAttempt, signal,
  } = params;
  const run: FastRetryRun = { ...EMPTY_FAST_RETRY_RUN };
  let retries = 0;

  const attemptOnce = async (): Promise<{ videoId: string }> => {
    if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled');
    try {
      const result = await submitOnce(apiKey, prompt, ratio, duration, model, base, signal, retries, params.source);
      if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled');
      trackAttempt('demo_video_scene_submitted', 'creative', params.source ?? 'new', retries);
      return result;
    } catch (e) {
      if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled');
      if (!isBusyRailError(e)) throw e;
      const settings = loadFastRetrySettings();
      const waited = run.busyWaitedMs;
      const decision = noteBusyAndDecide(run, settings);
      if (decision.mode === 'exhausted') {
        throw new VideoApiError('queue_full', e.message, e.status);
      }
      retries += 1;
      const delay = queueDelay(decision.intervalMs, retries, e.minimum, waited,
        (settings.longTask ? settings.longTaskMinutes : 30) * 60_000);
      if (delay === null) throw new VideoApiError('queue_full', e.message, e.status);
      run.busyWaitedMs = waited + delay;
      onAttempt?.(retries, delay);
      const ok = await sleep(delay, signal);
      if (!ok) throw new VideoApiError('aborted', 'Cancelled');
      return attemptOnce();
    }
  };

  return attemptOnce();
}

/** 保留无重试版本以兼容旧调用 */
export const submitVideo = submitOnce;

/** 查询视频状态（2.5 系列轮询需带 model_name） */
export async function checkVideoStatus(
  apiKey: string,
  videoId: string,
  model: StudioVideoModelId = DEFAULT_STUDIO_VIDEO_MODEL,
  base: string = 'https://apihub.agnes-ai.com',
  /** 提交该任务时实际使用的 base（付费档传 infistarBase()）——轮询必须复用它 */
  submitBase: string = '',
  signal?: AbortSignal, retries = 0, source: GenerationSource = 'new',
): Promise<{
  status: string;
  progress: number;
  videoUrl: string | null;
}> {
  const modelParam = `&model_name=${encodeURIComponent(model)}`;
  // v8.4：付费档只有 REST 端点（GET /v1/videos/{id}），免费档走 Agnes 老网关
  // v8.5：端点风格由**提交时**决定（付费档只有 REST）。若此处读当前配置，
  // 用户在任务运行中切了供应商就会用错误的端点与域名轮询。
  const paid = submitBase ? submitBase.includes('infistar') : usesInfistar('video');
  const statusPath = paid
    ? `/v1/videos/${encodeURIComponent(videoId)}`
    : `${VIDEO_STATUS_PATH}?video_id=${encodeURIComponent(videoId)}${modelParam}`;
  let resp: Response;
  try {
    resp = await (paid
      ? fetch(`${submitBase || infistarBase()}${statusPath}`, {
        signal, headers: { Authorization: `Bearer ${apiKey}` },
      })
      : fetchWithDomainFailback(
        statusPath,
        { signal, headers: { Authorization: `Bearer ${apiKey}` } },
        base,
      ));
  } catch (error) {
    if (!signal?.aborted) trackRequestError('creative', 'poll', error, retries, source);
    const code = classifyTransportFailure(browserOnline());
    throw new VideoApiError(code, code);
  }

  if (!resp.ok) {
    if (!signal?.aborted) trackRequestError('creative', 'poll', resp.status, retries, source);
    throw new VideoApiError(resp.status === 401 ? 'invalid_api_key' : 'poll_error', `HTTP ${resp.status}`, resp.status);
  }

  let data: any;
  try {
    data = await resp.json();
  } catch {
    throw new VideoApiError('bad_response', 'Response was not JSON', resp.status);
  }
  const apiStatus = (data?.status || 'pending').toLowerCase();
  const apiProgress = data?.progress ?? 0;

  let videoUrl: string | null = null;
  if (apiStatus === 'completed') {
    videoUrl =
      data?.video_url
      || data?.url
      || data?.data?.video_url
      || data?.data?.url
      || data?.result?.video_url
      || data?.result?.url
      // v8.4：Infistar REST 端点把成品地址放在 metadata.url
      || data?.metadata?.url
      || data?.metadata?.video_url
      || null;
  }

  return { status: apiStatus, progress: apiProgress, videoUrl };
}

/**
 * 通过 Cloudflare Pages Function 代理下载远端视频为 Blob。
 *
 * 为什么需要代理？Agnes 视频产出域名（platform-outputs.agnes-ai.space）
 * 不返回 CORS 头，前端直接 fetch 会被浏览器拦截。
 * Cloudflare Pages Function（functions/api/video-download）在边缘服务端 fetch
 * 并附带 CORS 头返回，绕过浏览器跨域限制。
 *
 * 本地 `next dev` 没有 Pages Function，此代理会 404，
 * 此时降级为直接 fetch（仅本地或支持 CORS 的 URL 可用）。
 *
 * @param videoUrl 远端视频 URL
 * @param signal AbortSignal
 * @param onProgress 进度回调（0-1）
 */
export async function downloadVideoBlob(
  videoUrl: string,
  signal?: AbortSignal,
  onProgress?: (ratio: number) => void,
  source: GenerationSource = 'new',
): Promise<Blob> {
  const paths = [`/api/video-download?url=${encodeURIComponent(videoUrl)}`, videoUrl];
  for (const [retry, path] of paths.entries()) {
    if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled');
    try {
      const resp = await fetch(path, { signal });
      const blob = resp.ok ? await resp.blob() : null;
      if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled');
      if (blob?.size) return blob;
      trackRequestError('creative', 'download', resp.status, retry, source);
    } catch (error) {
      if (signal?.aborted) throw new VideoApiError('aborted', 'Cancelled');
      trackRequestError('creative', 'download', error, retry, source);
    }
  }
  throw new VideoApiError('download_error', 'Video download failed');
}

/** 轮询 / 重试配置导出（供组件使用），直接由 types 透出 */
export {
  POLL_INTERVAL,
  MAX_POLL_TIME,
  MAX_CONSECUTIVE_FAILURES,
  MAX_SUBMIT_RETRIES,
  RETRY_BASE_DELAY,
} from '../types';
