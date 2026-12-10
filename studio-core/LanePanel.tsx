'use client';

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  DEFAULT_INFISTAR_BASE,
  INFISTAR_DEFAULT_MODELS,
  INFISTAR_MODEL_PRESETS,
  INFISTAR_REGISTER_URL,
  LANES,
  isInfistarReady,
  loadKindProviders,
  resetAllToFree,
  setKindProvider,
  INFISTAR_BASE_OPTIONS,
  loadInfistarBase,
  loadInfistarKey,
  loadInfistarModels,
  loadLane,
  saveInfistarBase,
  saveInfistarKey,
  saveInfistarModels,
  saveLane,
  subscribeLane,
  type KindProviders,
  type LaneId,
  type ModelKind,
} from './lib/lanes';

/**
 * 模型档位面板：免费档 Agnes / 付费档 Infistar（v8.4）
 * ─────────────────────────────────────────────────────────────
 * 口径（与 docs/plans/infistar-integration.md §二 一致，硬性）：
 * - 免费档 Agnes 是默认档，开箱即用；付费档 Infistar 是**第三方付费服务**，
 *   需自备 API Key、按量计费，费用由 Infistar 收取，本站不代收、不加价；
 * - 切档只换模型来源，任务流程与按钮完全一致；
 * - 付费标注与「免费档不受影响」必须同屏出现，不允许只在小字里说明。
 *
 * 付费档没有「服务端校验」这一层（本站是全静态站），因此这里做两件事：
 * 1. 保存 Key 前必须点「测试连接」并成功（只读 GET /v1/models，不产生生成费用）；
 * 2. 未配置 Key 时禁止切到付费档，避免「切过去了但每个请求都 401」。
 */

const TEST_TIMEOUT_MS = 15000;

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'ok'; count: number }
  | { kind: 'fail'; detail: string };

export default function LanePanel({
  onLaneChange,
}: Readonly<{ onLaneChange?: (lane: LaneId) => void }>) {
  const t = useTranslations('studio');
  const [lane, setLane] = useState<LaneId>('agnes');
  // v8.5：三类各自选择（与工具本体同构）
  const [kinds, setKinds] = useState<KindProviders>({
    text: 'agnes', image: 'agnes', video: 'agnes',
  });
  const [expanded, setExpanded] = useState(false);
  const [ready, setReady] = useState(false);

  // 付费档草稿表单（保存前不落盘）
  const [baseUrl, setBaseUrl] = useState<string>(DEFAULT_INFISTAR_BASE);
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState(INFISTAR_DEFAULT_MODELS);
  const [showKey, setShowKey] = useState(false);
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const [savedHint, setSavedHint] = useState(false);

  const syncFromStorage = useCallback(() => {
    const next = loadLane();
    setLane(next);
    setReady(isInfistarReady());
    setKinds(loadKindProviders());
    setBaseUrl(loadInfistarBase());
    setModels(loadInfistarModels());
    setExpanded(next === 'infistar' || !isInfistarReady());
  }, []);

  useEffect(() => {
    syncFromStorage();
    return subscribeLane(syncFromStorage);
  }, [syncFromStorage]);

  const handleSwitch = (next: LaneId) => {
    if (next === lane) return;
    if (next === 'infistar' && !isInfistarReady()) {
      // 未接入就切过去只会让每个请求 401——展开接入表单而不是静默失败
      setExpanded(true);
      return;
    }
    saveLane(next);
    onLaneChange?.(next);
  };

  const handleTest = async () => {
    const key = apiKey.trim() || loadInfistarKey();
    if (!key) {
      setTest({ kind: 'fail', detail: t('lane.needKey') });
      return;
    }
    setTest({ kind: 'testing' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TEST_TIMEOUT_MS);
    try {
      const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/models`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
      });
      if (!resp.ok) {
        setTest({ kind: 'fail', detail: `HTTP ${resp.status}` });
        return;
      }
      const data = await resp.json().catch(() => ({}));
      const count = Array.isArray(data?.data) ? data.data.length : 0;
      setTest({ kind: 'ok', count });
    } catch {
      setTest({ kind: 'fail', detail: t('lane.testNetwork') });
    } finally {
      clearTimeout(timer);
    }
  };

  const handleSave = () => {
    const key = apiKey.trim();
    if (!key && !loadInfistarKey()) {
      setTest({ kind: 'fail', detail: t('lane.needKey') });
      return;
    }
    if (test.kind !== 'ok') {
      setTest({ kind: 'fail', detail: t('lane.testFirst') });
      return;
    }
    if (key) saveInfistarKey(key);
    saveInfistarBase(baseUrl);
    saveInfistarModels(models);
    setApiKey('');
    setSavedHint(true);
    window.setTimeout(() => setSavedHint(false), 2500);
    syncFromStorage();
  };

  const paidReady = ready;

  return (
    <div id="lane-panel" className="card-surface rounded-2xl p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink-2">{t('lane.title')}</p>
          <p className="mt-1 text-xs text-muted leading-relaxed">{t('lane.hint')}</p>
        </div>
        <span className="chip shrink-0">{lane === 'infistar' ? t('lane.paidName') : t('lane.freeName')}</span>
      </div>

      {/* 为什么值得切到 Infistar —— 与工具本体的供应商说明保持同一口径 */}
      <div className="mt-3 rounded-xl border border-rule bg-paper-3/50 p-3">
        <p className="text-xs font-semibold text-ink">{t('lane.whyTitle')}</p>
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{t('lane.whyBody')}</p>
      </div>

      {/* v8.5：三类分别选供应商（文本/图像/视频互不影响） */}
      <div className="mt-3 space-y-2">
        {(['text', 'image', 'video'] as const).map((kind) => {
          const paid = kinds[kind] === 'infistar';
          return (
            <div key={kind} className="rounded-xl border border-rule bg-paper p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink-2">{t(`lane.kind.${kind}`)}</span>
                {paid && (
                  <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">
                    {t('lane.paidTag')}
                  </span>
                )}
              </div>
              <div className="mt-1.5 flex gap-1.5">
                {LANES.map((meta) => {
                  const active = kinds[kind] === meta.id;
                  const locked = meta.id === 'infistar' && !paidReady;
                  return (
                    <button
                      key={meta.id}
                      type="button"
                      disabled={locked}
                      onClick={() => {
                        if (locked) { setExpanded(true); return; }
                        setKinds(setKindProvider(kind as ModelKind, meta.id));
                      }}
                      aria-pressed={active}
                      className={`flex-1 rounded-lg border px-2 py-1.5 text-[11px] transition ${
                        active
                          ? 'border-accent/50 bg-accent/10 text-ink'
                          : 'border-rule bg-paper text-ink-2 hover:border-accent/40'
                      } ${locked ? 'opacity-50' : ''}`}
                    >
                      {meta.paid ? t('lane.paidName') : t('lane.freeName')}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setKinds(resetAllToFree())}
          className="rounded-lg border border-accent/40 px-2.5 py-1 text-[11px] text-accent hover:bg-accent/10"
        >
          {t('lane.resetFree')}
        </button>
      </div>

      <p className="mt-2.5 text-xs leading-relaxed text-muted">{t('lane.freeNotice')}</p>

      {/* 去注册：唯一对外导流入口，必须带专属参数（不出现裸域名链接） */}
      <p className="mt-2 text-xs text-muted">
        {t('lane.noKeyYet')}{' '}
        <a
          href={INFISTAR_REGISTER_URL}
          target="_blank"
          rel="sponsored noopener noreferrer"
          className="text-accent underline underline-offset-2"
        >
          {t('lane.register')}
        </a>
      </p>

      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="mt-3 flex w-full items-center justify-between text-start text-xs font-medium text-ink-2"
      >
        <span>
          {t('lane.setupTitle')}
          {paidReady && <span className="ms-1.5 text-muted">· {t('lane.connected')}</span>}
        </span>
        <span className="text-muted">{expanded ? '−' : '＋'}</span>
      </button>

      {expanded && (
        <div className="mt-3 space-y-3">
          <label className="block">
            <span className="mb-1 block text-xs text-muted">{t('lane.baseLabel')}</span>
            <select
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="w-full rounded-lg border border-rule bg-paper px-3 py-2 font-mono text-xs text-ink focus:border-accent/70 focus:outline-none"
            >
              {INFISTAR_BASE_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}{opt === INFISTAR_BASE_OPTIONS[0] ? ` · ${t('lane.domainDefault')}` : ''}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-[11px] text-muted">{t('lane.domainHint')}</span>
          </label>

          <label className="block">
            <span className="mb-1 block text-xs text-muted">{t('lane.keyLabel')}</span>
            <span className="relative block">
              <input
                type={showKey ? 'text' : 'password'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={loadInfistarKey() ? '••••••••' : 'sk-...'}
                autoComplete="off"
                className="w-full rounded-lg border border-rule bg-paper px-3 py-2 pe-16 font-mono text-xs text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="absolute end-2 top-1/2 -translate-y-1/2 rounded px-1.5 py-0.5 text-[11px] text-muted hover:text-ink-2"
              >
                {showKey ? t('apiKey.hide') : t('apiKey.show')}
              </button>
            </span>
          </label>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {(['text', 'image', 'video'] as const).map((kind) => (
              <label key={kind} className="block">
                <span className="mb-1 block text-xs text-muted">{t(`lane.model.${kind}`)}</span>
                <input
                  type="text"
                  list={`lane-models-${kind}`}
                  value={models[kind]}
                  onChange={(e) => setModels((prev) => ({ ...prev, [kind]: e.target.value }))}
                  className="w-full rounded-lg border border-rule bg-paper px-2.5 py-2 font-mono text-[11px] text-ink focus:border-accent/70 focus:outline-none"
                />
                <datalist id={`lane-models-${kind}`}>
                  {INFISTAR_MODEL_PRESETS[kind].map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </label>
            ))}
          </div>

          <p className="text-[11px] leading-relaxed text-muted">{t('lane.costHint')}</p>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleTest}
              disabled={test.kind === 'testing'}
              className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs text-accent hover:bg-accent/10 disabled:opacity-60"
            >
              {test.kind === 'testing' ? t('lane.testing') : t('lane.test')}
            </button>
            <button
              type="button"
              onClick={handleSave}
              className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:bg-accent/90"
            >
              {t('lane.save')}
            </button>
            {test.kind === 'ok' && (
              <span className="text-[11px] text-success">
                {t('lane.testOk', { count: test.count })}
              </span>
            )}
            {test.kind === 'fail' && <span className="text-[11px] text-danger">{test.detail}</span>}
            {savedHint && <span className="text-[11px] text-success">{t('lane.saved')}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
