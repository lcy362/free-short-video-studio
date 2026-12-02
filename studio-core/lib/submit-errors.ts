/**
 * 提交失败的稳定错误码。
 *
 * 这些字符串会原样进 GA 的 `code` 维度，上线后不要改名。
 * `upstream_error` / `network` 曾经各吞掉一类完全不同的失败，页面和统计都看不出原因。
 * 现在只把「确实无法归类」留给 `upstream_error`，传输失败拆成离线 / 两个域名都不可达。
 */

const CONTENT_BLOCK_CODES = new Set([
  'content_policy_violation',
  'content_policy',
  'content_filter',
  'sensitive_content',
  'moderation_blocked',
  'inappropriate_content',
]);

export interface SubmitFailure {
  code: string;
  detail: string;
}

export function readUpstreamError(err: unknown): { message: string; code: string } {
  if (!err) return { message: '', code: '' };
  if (typeof err === 'string') return { message: err, code: '' };
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
    return { message: String(err), code: '' };
  }
  if (typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; error?: unknown };
    if (e.error !== undefined && e.message === undefined && e.code === undefined) {
      return readUpstreamError(e.error);
    }
    const message = typeof e.message === 'string'
      ? e.message
      : typeof e.error === 'string'
        ? e.error
        : JSON.stringify(err);
    return {
      message,
      code: typeof e.code === 'string' ? e.code : '',
    };
  }
  return { message: '', code: '' };
}

/** 已拿到 HTTP 响应、且不是 2xx 时的错误码。429 返回 `rate_limited`，由调用方决定是否并入排队重试。 */
export function classifySubmitStatus(status: number, data: unknown): SubmitFailure {
  const parsed = readUpstreamError(
    data && typeof data === 'object' && 'error' in (data as object)
      ? (data as { error?: unknown }).error ?? data
      : data,
  );
  const bodyCode = parsed.code.trim();
  const detail = (parsed.message || '').slice(0, 300);

  if (CONTENT_BLOCK_CODES.has(bodyCode) || status === 451) {
    return { code: 'content_blocked', detail };
  }
  if (status === 401) return { code: 'invalid_api_key', detail: '' };
  if (status === 429) return { code: 'rate_limited', detail };
  if (status === 503 || status === 408 || status === 425) {
    return { code: 'queue_full', detail: detail || bodyCode };
  }
  if (status === 403) return { code: 'forbidden', detail };
  if (status === 404) return { code: 'not_found', detail };
  if (status === 413) return { code: 'payload_too_large', detail };
  if (status === 400 || status === 422) return { code: 'bad_request', detail };
  if (status >= 500) return { code: 'server_error', detail: detail || `HTTP ${status}` };
  if (status >= 400) return { code: 'upstream_error', detail: detail || `HTTP ${status}` };
  return { code: 'upstream_error', detail };
}

/**
 * `fetch` 抛错（没有 HTTP 响应）。两个域名都失败后才会走到这里。
 * 离线可以确定；在线时无法区分用户网络、拦截插件和接口不可达，所以单独成码。
 */
export function classifyTransportFailure(online: boolean): 'offline' | 'unreachable' {
  return online ? 'unreachable' : 'offline';
}

export function browserOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine;
}

/** demo 命名空间 `errors.*` 的键。未知码回退到 upstream。 */
const DEMO_ERROR_KEY: Record<string, string> = {
  offline: 'offline',
  unreachable: 'unreachable',
  bad_response: 'badResponse',
  network: 'network',
  invalid_api_key: 'invalidApiKey',
  rate_limited: 'rateLimited',
  no_video_id: 'noResult',
  no_image_url: 'noResult',
  bad_request: 'badRequest',
  content_blocked: 'contentBlocked',
  payload_too_large: 'payloadTooLarge',
  forbidden: 'forbidden',
  not_found: 'notFound',
  server_error: 'serverError',
  upstream_error: 'upstream',
};

export function demoErrorText(
  t: (key: string) => string,
  code: string,
  detail = '',
): string {
  const key = DEMO_ERROR_KEY[code] ?? 'upstream';
  const line = t(`errors.${key}`);
  const extra = detail.trim();
  return extra ? `${line}\n${extra}` : line;
}

/** studio 命名空间 `errors.*` 的键。没有对应文案的码返回 null，调用方沿用旧逻辑。 */
const STUDIO_ERROR_KEY: Record<string, string> = {
  offline: 'offline',
  unreachable: 'unreachable',
  bad_response: 'badResponse',
  network: 'network',
  bad_request: 'badRequest',
  content_blocked: 'contentBlocked',
  payload_too_large: 'payloadTooLarge',
  forbidden: 'forbidden',
  not_found: 'notFound',
  server_error: 'serverError',
  upstream_error: 'upstreamError',
  no_video_id: 'noVideoId',
};

export function studioErrorKey(code: string): string | null {
  return STUDIO_ERROR_KEY[code] ?? null;
}

export const ISSUE_NEW_URL = 'https://github.com/lcy362/agnes-video-generator/issues/new';
export const COMMON_ERRORS_PATH = '/guides/common-errors';

const ANCHOR_ALIAS: Record<string, string> = {
  missing_first_frame: 'materials',
  invalid_audio_url: 'materials',
  missing_ref_image: 'materials',
  pollTimeoutQueued: 'poll-timeout',
  pollTimeoutRendering: 'poll-timeout',
  pollTimeout: 'poll-timeout',
  videoFailed: 'video-failed',
  invalidApiKey: 'invalid-api-key',
  rateLimited: 'rate-limited',
};

export function errorAnchor(code: string): string {
  if (ANCHOR_ALIAS[code]) return ANCHOR_ALIAS[code];
  return code.replace(/_/g, '-');
}
