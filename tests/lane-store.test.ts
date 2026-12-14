/**
 * 档位存储（lane）：免费档 Agnes / 付费档 Infistar 的读写、广播与取值口径。
 *
 * 这些函数决定「哪一类用哪家、用哪个模型、用哪把 Key」，此前在镜像仓库
 * 没有直接用例（只被面板测试间接踩到一部分），函数覆盖率长期偏低。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AGNES_DEFAULT_MODELS,
  DEFAULT_INFISTAR_BASE,
  INFISTAR_DEFAULT_MODELS,
  effectiveModels,
  infistarBase,
  isInfistarReady,
  isLaneUsable,
  laneApiKey,
  laneModel,
  loadInfistarBase,
  loadInfistarKey,
  loadInfistarModels,
  loadKindProviders,
  loadLane,
  resetAllToFree,
  saveInfistarBase,
  saveInfistarKey,
  saveInfistarModels,
  saveKindProviders,
  saveLane,
  setKindProvider,
  subscribeLane,
  usesInfistar,
} from '../studio-core/lib/lanes';

beforeEach(() => {
  window.localStorage.clear();
});

describe('三类供应商（kind providers）', () => {
  it('缺省全部 agnes；无 per-kind 记录时按旧全局 lane 展开', () => {
    expect(loadKindProviders()).toEqual({ text: 'agnes', image: 'agnes', video: 'agnes' });

    saveLane('infistar');
    expect(loadKindProviders()).toEqual({ text: 'infistar', image: 'infistar', video: 'infistar' });
  });

  it('读写后按类生效，非法值忽略', () => {
    saveKindProviders({ text: 'agnes', image: 'agnes', video: 'infistar' });
    expect(usesInfistar('video')).toBe(true);
    expect(usesInfistar('text')).toBe(false);

    window.localStorage.setItem(
      'agnes_kind_providers',
      JSON.stringify({ text: 'bogus', image: 'infistar', video: 123 }),
    );
    expect(loadKindProviders()).toEqual({ text: 'agnes', image: 'infistar', video: 'agnes' });
  });

  it('存储值损坏时回退默认', () => {
    window.localStorage.setItem('agnes_kind_providers', '{not json');
    expect(loadKindProviders()).toEqual({ text: 'agnes', image: 'agnes', video: 'agnes' });
  });

  it('setKindProvider 只改目标类并落盘', () => {
    const next = setKindProvider('image', 'infistar');
    expect(next).toEqual({ text: 'agnes', image: 'infistar', video: 'agnes' });
    expect(loadKindProviders().image).toBe('infistar');
  });

  it('resetAllToFree 把三类与旧 lane 一起复位', () => {
    saveKindProviders({ text: 'infistar', image: 'infistar', video: 'infistar' });
    saveLane('infistar');
    expect(resetAllToFree()).toEqual({ text: 'agnes', image: 'agnes', video: 'agnes' });
    expect(loadKindProviders()).toEqual({ text: 'agnes', image: 'agnes', video: 'agnes' });
    expect(loadLane()).toBe('agnes');
  });
});

describe('Key / base 存储', () => {
  it('Key 去空白后落盘，清空即删除', () => {
    saveInfistarKey('  sk-test  ');
    expect(loadInfistarKey()).toBe('sk-test');
    saveInfistarKey('');
    expect(loadInfistarKey()).toBe('');
  });

  it('base 去掉尾部斜杠；等于默认值时不留存储', () => {
    saveInfistarBase('https://infistar.cc/v1///');
    expect(loadInfistarBase()).toBe('https://infistar.cc/v1');
    expect(infistarBase()).toBe('https://infistar.cc/v1');

    saveInfistarBase(DEFAULT_INFISTAR_BASE);
    expect(window.localStorage.getItem('infistar_base_url')).toBeNull();
    expect(loadInfistarBase()).toBe(DEFAULT_INFISTAR_BASE);
  });
});

describe('Infistar 模型存储', () => {
  it('缺省取精选默认模型', () => {
    expect(loadInfistarModels()).toEqual(INFISTAR_DEFAULT_MODELS);
  });

  it('部分更新时合并而非覆盖，空串不写入', () => {
    saveInfistarModels({ video: ' happywan ', text: '' });
    expect(loadInfistarModels()).toEqual({
      ...INFISTAR_DEFAULT_MODELS,
      video: 'happywan',
    });
  });

  it('存储值损坏时回退默认', () => {
    window.localStorage.setItem('infistar_models', '{oops');
    expect(loadInfistarModels()).toEqual(INFISTAR_DEFAULT_MODELS);
  });
});

describe('取值口径', () => {
  it('laneModel：agnes 返回空串，infistar 返回该档模型', () => {
    saveKindProviders({ text: 'agnes', image: 'agnes', video: 'infistar' });
    saveInfistarModels({ video: 'minimax-h3' });
    expect(laneModel('video')).toBe('minimax-h3');
    expect(laneModel('video', 'agnes')).toBe('');
    expect(laneModel('text')).toBe('');
  });

  it('isLaneUsable / laneApiKey：付费档需要自己的 Key，绝不回落到 Agnes Key', () => {
    expect(isLaneUsable('agnes')).toBe(true);
    expect(isLaneUsable('infistar')).toBe(false);
    expect(isInfistarReady()).toBe(false);
    expect(laneApiKey('agnes-key', 'infistar')).toBe('');

    saveInfistarKey('sk-paid');
    expect(isLaneUsable('infistar')).toBe(true);
    expect(isInfistarReady()).toBe(true);
    expect(laneApiKey('agnes-key', 'infistar')).toBe('sk-paid');
    expect(laneApiKey('agnes-key')).toBe('agnes-key');
  });

  it('effectiveModels 与各面板实际取值一致', () => {
    saveKindProviders({ text: 'agnes', image: 'agnes', video: 'infistar' });
    const rows = effectiveModels();
    expect(rows).toEqual([
      { kind: 'text', model: AGNES_DEFAULT_MODELS.text, provider: 'agnes', paid: false },
      { kind: 'image', model: AGNES_DEFAULT_MODELS.image, provider: 'agnes', paid: false },
      { kind: 'video', model: INFISTAR_DEFAULT_MODELS.video, provider: 'infistar', paid: true },
    ]);
  });
});

describe('变更广播', () => {
  it('订阅后任一写入都会通知，取消订阅即停止', () => {
    const spy = vi.fn();
    const off = subscribeLane(spy);

    saveLane('infistar');
    expect(spy).toHaveBeenCalledTimes(1);

    saveInfistarKey('sk-1');
    expect(spy).toHaveBeenCalledTimes(2);

    saveInfistarModels({ video: 'viduq3-turbo' });
    saveInfistarBase('https://infistar.cc');
    saveKindProviders({ text: 'agnes', image: 'agnes', video: 'agnes' });
    expect(spy).toHaveBeenCalledTimes(5);

    off();
    saveLane('agnes');
    expect(spy).toHaveBeenCalledTimes(5);
  });
});
