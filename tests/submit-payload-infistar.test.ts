/**
 * Infistar（付费档）请求体组装：镜像仓库的 `tests/` 不随 `sync:studio` 同步，
 * 所以官网那边的用例不会自动出现在这里。缺了它，`submit-payload.ts` 的三个
 * 新函数（分辨率/时长归一 + 付费档组装）在镜像里是 0 覆盖，直接把全局函数
 * 覆盖率压到 80% 阈值以下。
 */
import { describe, expect, it } from 'vitest';

import {
  buildInfistarVideoSubmitPayload,
  buildVideoSubmitPayload,
  type VideoSubmitInput,
} from '../studio-core/lib/submit-payload';

const PAID_MODEL = 'jimeng-video-3.0' as VideoSubmitInput['model'];

function input(over: Partial<VideoSubmitInput> = {}): VideoSubmitInput {
  return {
    model: PAID_MODEL,
    prompt: '  a cat in the garden  ',
    mode: 'text',
    ratio: '16:9',
    duration: '2',
    ...over,
  };
}

describe('buildInfistarVideoSubmitPayload', () => {
  it('时长转数字、分辨率原样透传、prompt 去空白', () => {
    const p = buildInfistarVideoSubmitPayload(input({ resolution: ' 480p ' }));
    expect(p).toEqual({
      model: PAID_MODEL,
      prompt: 'a cat in the garden',
      duration: 2,
      resolution: '480p',
      ratio: '16:9',
    });
  });

  it('时长非法或非正数回退 5 秒，分辨率缺省回退 720p', () => {
    for (const duration of ['', '0', '-3', 'abc']) {
      const p = buildInfistarVideoSubmitPayload(input({ duration }));
      expect(p.duration).toBe(5);
    }
    expect(buildInfistarVideoSubmitPayload(input()).resolution).toBe('720p');
    expect(buildInfistarVideoSubmitPayload(input({ resolution: '   ' })).resolution).toBe('720p');
  });

  it('像素串等非常规口径不被改写', () => {
    const p = buildInfistarVideoSubmitPayload(input({ resolution: '1920*1080' }));
    expect(p.resolution).toBe('1920*1080');
  });

  it('图生视频把参考图放进 content[]，最多 4 张并以 prompt 收尾', () => {
    const refImages = ['data:1', 'data:2', 'data:3', 'data:4', 'data:5'];
    const p = buildInfistarVideoSubmitPayload(input({ mode: 'image', refImages }));
    const content = p.content as { type: string; image_url?: { url: string }; text?: string }[];
    expect(content).toHaveLength(5);
    expect(content.slice(0, 4).every((f) => f.type === 'image_url')).toBe(true);
    expect(content[4]).toEqual({ type: 'text', text: 'a cat in the garden' });
  });

  it('没有参考图时不带 content[]', () => {
    const p = buildInfistarVideoSubmitPayload(input({ mode: 'image' }));
    expect(p.content).toBeUndefined();
  });

  it('首尾帧走 image / last_frame，参考音频最多 3 段', () => {
    const p = buildInfistarVideoSubmitPayload(
      input({ mode: 'keyframe', firstFrame: 'data:f', lastFrame: 'data:l', audios: ['a', 'b', 'c', 'd'] }),
    );
    expect(p.image).toBe('data:f');
    expect(p.last_frame).toBe('data:l');
    expect(p.reference_audios).toEqual(['a', 'b', 'c']);
    expect(p.content).toBeUndefined();
  });
});

describe('buildVideoSubmitPayload 按档路由', () => {
  it('lane=infistar 走付费协议（duration 为数字，无 seconds/size）', () => {
    const p = buildVideoSubmitPayload(input({ lane: 'infistar', resolution: '768p' }));
    expect(p.duration).toBe(2);
    expect(p.resolution).toBe('768p');
    expect(p.seconds).toBeUndefined();
    expect(p.size).toBeUndefined();
  });

  it('缺省 lane 仍走 Agnes 2.5 协议', () => {
    const p = buildVideoSubmitPayload(input());
    expect(p.seconds).toBe('2');
    expect(p.size).toBe('720P');
    expect(p.duration).toBeUndefined();
  });
});
