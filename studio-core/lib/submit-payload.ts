/**
 * /v1/videos 请求体组装（Agnes 2.5 协议 / Infistar 协议）
 * ─────────────────────────────────────────────────────────────
 * 抽成纯函数的原因：`aspect_ratio` 在各模式下的合法性不同，而这条规则是
 * 「选竖屏却出方形」类投诉的根因，必须能被单测直接锁定。
 *
 * 上游规则（docs/dev/agnes_video_upstream_behavior.md §9.5.4，2026-11-27 起）：
 *   - text      : 接受 `aspect_ratio`，按枚举出片
 *   - reference : 接受 `aspect_ratio`，按枚举出片
 *   - keyframe  : **拒绝** `aspect_ratio`（HTTP 400 invalid_request，
 *                 data.param=aspect_ratio），输出跟随首尾帧比例
 *
 * Infistar（v8.6，付费档）是另一套协议：duration / resolution / ratio，
 * 时长与分辨率按模型自由口径，前端改为输入框；详见
 * `buildInfistarVideoSubmitPayload`。
 *
 * 另外：Agnes 档不传 width / height / num_frames（旧版 v2.0 参数，2.5 系列会
 * 400 forbidden field），`size` 固定 720P（Flash 唯一合法档位）。
 *
 * ⚠️ 位于 studio-core/：只用相对路径 import、不含密钥。
 */

import type { VideoMode, VideoModelId, VideoRatio } from './demo-types';

export type SubmitLane = 'agnes' | 'infistar';

export interface VideoSubmitInput {
  model: VideoModelId;
  prompt: string;
  mode: VideoMode;
  ratio: VideoRatio;
  /** 秒数字符串（Agnes 2.5 要求字符串；Infistar 会转成数字） */
  duration: string;
  /** reference 模式的参考图 data URL 列表 */
  refImages?: readonly string[];
  /** reference 模式的参考音频公开 URL 列表 */
  audios?: readonly string[];
  /** keyframe 模式的首帧 / 尾帧 data URL */
  firstFrame?: string;
  lastFrame?: string;
  /** v8.6：视频档位（决定请求协议）；缺省按 Agnes 2.5 处理（兼容旧调用） */
  lane?: SubmitLane;
  /** v8.6：Infistar 自由分辨率（720p / 480p / 768p / 1920*1080…） */
  resolution?: string;
}

/** Infistar 分辨率原样透传，空值回退 720p（各模型支持档位不同，不套枚举）。 */
function resolveInfistarResolution(resolution?: string): string {
  return (resolution || '').trim() || '720p';
}

/** Infistar 时长是数字；非法输入回退 5 秒（上游再按模型校验）。 */
function resolveInfistarDuration(duration: string): number {
  const n = Number.parseInt(duration, 10);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

/**
 * v8.6：Infistar 协议请求体。
 *
 * 与 Agnes 2.5 不同源：用 duration / resolution / ratio，参考素材走 content[]，
 * 首尾帧走 image + last_frame。1 秒等时长能否成立由上游按线路判定，这里不做
 * 白名单（实测 happywan 2 秒、viduq3-turbo 5 秒、wan3.0-video 仅 480p）。
 */
export function buildInfistarVideoSubmitPayload(
  input: VideoSubmitInput,
): Record<string, unknown> {
  const prompt = input.prompt.trim();
  const payload: Record<string, unknown> = {
    model: input.model,
    prompt,
    duration: resolveInfistarDuration(input.duration),
    resolution: resolveInfistarResolution(input.resolution),
    ratio: input.ratio,
  };

  if (input.audios?.length) payload.reference_audios = input.audios.slice(0, 3);

  if (input.mode === 'keyframe') {
    if (input.firstFrame) payload.image = input.firstFrame;
    if (input.lastFrame) payload.last_frame = input.lastFrame;
    return payload;
  }

  if (input.mode === 'image') {
    const refs = (input.refImages || []).slice(0, 4);
    if (refs.length) {
      payload.content = [
        ...refs.map((url) => ({
          type: 'image_url',
          image_url: { url },
          role: 'reference_image',
        })),
        { type: 'text', text: prompt },
      ];
    }
  }
  return payload;
}

export function buildVideoSubmitPayload(input: VideoSubmitInput): Record<string, unknown> {
  if (input.lane === 'infistar') return buildInfistarVideoSubmitPayload(input);

  const payload: Record<string, unknown> = {
    model: input.model,
    prompt: input.prompt.trim(),
    seconds: input.duration,
    size: '720P',
  };

  if (input.mode === 'image') {
    payload.mode = 'reference';
    // reference 模式 aspect_ratio 有效：上游按该枚举出片
    payload.aspect_ratio = input.ratio;
    if (input.refImages?.length) payload.images = [...input.refImages];
    if (input.audios?.length) payload.audios = [...input.audios];
    return payload;
  }

  if (input.mode === 'keyframe') {
    payload.mode = 'keyframe';
    // ⚠️ 绝不能带 aspect_ratio：上游会 400 拒绝；输出比例跟随首帧，
    // 首帧是方图时成片就是方形（这正是「选竖屏出方形」的成因）。
    if (input.firstFrame) payload.first_frame = input.firstFrame;
    if (input.lastFrame) payload.last_frame = input.lastFrame;
    return payload;
  }

  payload.mode = 'text';
  payload.aspect_ratio = input.ratio;
  return payload;
}
