/**
 * /v1/videos 请求体组装（2.5 协议）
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
 * 另外：不传 width / height / num_frames（旧版 v2.0 参数，2.5 系列会 400
 * forbidden field），`size` 固定 720P（Flash 唯一合法档位）。
 *
 * ⚠️ 位于 studio-core/：只用相对路径 import、不含密钥。
 */

import type { VideoMode, VideoModelId, VideoRatio } from './demo-types';

export interface VideoSubmitInput {
  model: VideoModelId;
  prompt: string;
  mode: VideoMode;
  ratio: VideoRatio;
  /** 秒数字符串（2.5 协议要求字符串） */
  duration: string;
  /** reference 模式的参考图 data URL 列表 */
  refImages?: readonly string[];
  /** reference 模式的参考音频公开 URL 列表 */
  audios?: readonly string[];
  /** keyframe 模式的首帧 / 尾帧 data URL */
  firstFrame?: string;
  lastFrame?: string;
}

export function buildVideoSubmitPayload(input: VideoSubmitInput): Record<string, unknown> {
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
