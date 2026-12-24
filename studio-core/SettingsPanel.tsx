'use client';

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ApiKeyPanel, { useApiKey } from './ApiKeyPanel';
import {
  DEFAULT_INFISTAR_BASE,
  INFISTAR_BASE_OPTIONS,
  INFISTAR_MODEL_PRESETS,
  isInfistarReady,
  loadInfistarBase,
  loadInfistarKey,
  loadInfistarModels,
  effectiveModels,
  loadKindProviders,
  loadLane,
  resetAllToFree,
  saveInfistarBase,
  saveInfistarKey,
  saveInfistarModels,
  saveLane,
  setKindProvider,
  subscribeLane,
  type KindProviders,
  type LaneId,
  type ModelKind,
} from './lib/lanes';
import { AGNES_DOMAINS, type AgnesDomainId } from './lib/api-domains';
import { trackPartnerClick } from './lib/analytics';

/**
 * 统一设置面板（v8.6 重设计）
 * ─────────────────────────────────────────────────────────────
 * 设计目标：**默认不占篇幅、不增加上手难度**。
 *
 * 结构（只有一层折叠，默认收起）：
 *   ① 免费档 Agnes 的 Key —— 唯一必填项，放最前面，与原来一致
 *   ② 高级：接入 Infistar（付费）—— 默认完全折叠，只有点开才出现
 *      · Base URL（下拉，默认全球站）+ API Key
 *      · 三类模型各自「下拉 + 手填」（精选与工具本体一致）
 *      · 一键切回免费
 *
 * 逻辑一致性（此前混乱的根源）：
 *   - **Key 属于供应商**：Agnes 的 Key 在 ①，Infistar 的 Key 在 ②，
 *     两者各自独立、不互相覆盖；
 *   - **模型属于类型**：文本/图像/视频各自选供应商 + 模型，
 *     一处配置、一处生效；
 *   - 只有「某类实际切到 Infistar」时，才在顶部出现一行付费提示。
 */

const TEST_TIMEOUT_MS = 15000;

type TestState =
  | { kind: 'idle' }
  | { kind: 'testing' }
  | { kind: 'ok'; count: number }
  | { kind: 'fail'; detail: string };

export default function SettingsPanel({
  apiKey,
  hasKey,
  saveKey,
  clearKey,
  domain,
  onDomainChange,
}: Readonly<{
  apiKey: string;
  hasKey: boolean;
  saveKey: (k: string) => void;
  clearKey: () => void;
  domain: AgnesDomainId;
  onDomainChange: (id: AgnesDomainId) => void;
}>) {
  const t = useTranslations('studio');
  const locale = useLocale();
  const [kinds, setKinds] = useState<KindProviders>({ text: 'agnes', image: 'agnes', video: 'agnes' });
  const [paidReady, setPaidReady] = useState(false);
  // 三类当前实际生效的模型（改完立刻可见，不用去各面板里猜）
  const [effective, setEffective] = useState(() => effectiveModels());
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Infistar 草稿态
  const [baseUrl, setBaseUrl] = useState<string>(DEFAULT_INFISTAR_BASE);
  const [infistarKey, setInfistarKey] = useState('');
  const [models, setModels] = useState<Record<ModelKind, string>>({ text: '', image: '', video: '' });
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const [saved, setSaved] = useState(false);

  const sync = useCallback(() => {
    setKinds(loadKindProviders());
    setPaidReady(isInfistarReady());
    setBaseUrl(loadInfistarBase());
    setModels(loadInfistarModels());
    setEffective(effectiveModels());
  }, []);

  useEffect(() => {
    sync();
    return subscribeLane(sync);
  }, [sync]);

  const paidInUse = (['text', 'image', 'video'] as const).filter((k) => kinds[k] === 'infistar');

  const handleSwitch = (kind: ModelKind, next: LaneId) => {
    if (next === 'infistar' && !paidReady) {
      setAdvancedOpen(true);
      return;
    }
    setKinds(setKindProvider(kind, next));
  };

  const handleTest = async () => {
    const key = infistarKey.trim() || loadInfistarKey();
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
      setTest({ kind: 'ok', count: Array.isArray(data?.data) ? data.data.length : 0 });
    } catch {
      setTest({ kind: 'fail', detail: t('lane.testNetwork') });
    } finally {
      clearTimeout(timer);
    }
  };

  const handleSaveInfistar = () => {
    const key = infistarKey.trim();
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
    setInfistarKey('');
    setSaved(true);
    window.setTimeout(() => setSaved(false), 2500);
    sync();
  };

  return (
    <div className="space-y-3">
      {/* 付费提示：仅在**展开高级区**且确实有类型走付费时出现，
          默认收起状态下不占任何篇幅（用户先上手免费流程）。 */}
      {advancedOpen && paidInUse.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2">
          <span className="text-xs text-warning">
            {t('lane.inUseNotice', { kinds: paidInUse.map((k) => t(`lane.kind.${k}`)).join(' · ') })}
          </span>
          <button
            type="button"
            onClick={() => setKinds(resetAllToFree())}
            className="ms-auto rounded-lg border border-accent/40 px-2.5 py-1 text-[11px] text-accent hover:bg-accent/10"
          >
            {t('lane.resetFree')}
          </button>
        </div>
      )}

      {/* ⓪ 当前生效：三类模型各自实际用的是什么（改完立即可见） */}
      <div className="card-surface rounded-2xl p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-ink-2">{t('lane.effectiveTitle')}</p>
          <span className="text-[11px] text-muted">{t('lane.effectiveHint')}</span>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          {effective.map((item) => (
            <div
              key={item.kind}
              className={`rounded-xl border p-2.5 ${
                item.paid ? 'border-warning/30 bg-warning/5' : 'border-rule bg-paper'
              }`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-muted">{t(`lane.kind.${item.kind}`)}</span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                    item.paid ? 'bg-warning/15 text-warning' : 'bg-success/15 text-success'
                  }`}
                >
                  {item.paid ? t('lane.paidTag') : t('lane.freeTag')}
                </span>
              </div>
              <p className="mt-1 truncate font-mono text-[11px] text-ink" title={item.model}>
                {item.model || '—'}
              </p>
              <p className="mt-0.5 text-[10px] text-muted">
                {item.provider === 'infistar' ? 'Infistar' : 'Agnes'}
              </p>
            </div>
          ))}
        </div>
      </div>

      {/* ① 免费档 Key —— 唯一必填项，位置与改造前一致 */}
      <ApiKeyPanel
        apiKey={apiKey}
        hasKey={hasKey}
        saveKey={saveKey}
        clearKey={clearKey}
        domain={domain}
        onDomainChange={onDomainChange}
      />

      {/* ② 高级：Infistar（默认完全折叠，不占篇幅） */}
      <div className="card-surface rounded-2xl p-4 sm:p-6">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
          className="flex w-full items-center justify-between gap-3 text-start"
        >
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-ink-2">{t('lane.advancedTitle')}</span>
              <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">
                {t('lane.paidTag')}
              </span>
              {paidReady && (
                <span className="text-[11px] text-success">· {t('lane.connected')}</span>
              )}
            </span>
            <span className="mt-1 block text-xs leading-relaxed text-muted">
              {t('lane.advancedSubtitle')}
            </span>
          </span>
          <span className="shrink-0 text-muted">{advancedOpen ? '−' : '＋'}</span>
        </button>

        {advancedOpen && (
          <div className="mt-4 space-y-4 border-t border-rule pt-4">
            <p className="text-xs leading-relaxed text-muted">{t('lane.whyBody')}</p>

            {/* Infistar 账号 */}
            <div className="space-y-2">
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
                <input
                  type="password"
                  value={infistarKey}
                  onChange={(e) => setInfistarKey(e.target.value)}
                  placeholder={loadInfistarKey() ? '••••••••' : 'sk-...'}
                  autoComplete="off"
                  className="w-full rounded-lg border border-rule bg-paper px-3 py-2 font-mono text-xs text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
                />
              </label>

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
                  onClick={handleSaveInfistar}
                  className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:bg-accent/90"
                >
                  {t('lane.save')}
                </button>
                {test.kind === 'ok' && (
                  <span className="text-[11px] text-success">{t('lane.testOk', { count: test.count })}</span>
                )}
                {test.kind === 'fail' && <span className="text-[11px] text-danger">{test.detail}</span>}
                {saved && <span className="text-[11px] text-success">{t('lane.saved')}</span>}
              </div>

              <p className="text-[11px] leading-relaxed text-muted">{t('lane.costHint')}</p>
              <p className="text-[11px] text-muted">
                {t('lane.noKeyYet')}{' '}
                <a
                  href="https://www.infistar.cc/register?aff=QKXYFA2A&ref_source=link"
                  target="_blank"
                  rel="sponsored noopener noreferrer"
                  className="text-accent underline underline-offset-2"
                  onClick={() => trackPartnerClick({ placement: 'settings' })}
                >
                  {t('lane.register')}
                </a>
              </p>
              {/* 文档入口（2026-12-24）：使用流程 + 模型推荐，帮用户跑通首次付费。
                  站内相对链接（与 ApiKeyPanel 的指南链接同一写法），不带 aff。 */}
              <p className="text-[11px] text-muted">
                <a
                  href={`/${locale}/guides/infistar-paid-models`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent underline underline-offset-2"
                >
                  {t('lane.guideLink')}
                </a>
              </p>
            </div>

            {/* 三类：先选供应商 → 再选模型（下拉 + 手填） */}
            <div className="space-y-3">
              {(['text', 'image', 'video'] as const).map((kind) => (
                <div key={kind} className="rounded-xl border border-rule bg-paper p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-ink-2">{t(`lane.kind.${kind}`)}</span>
                    {kinds[kind] === 'infistar' && (
                      <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">
                        {t('lane.paidTag')}
                      </span>
                    )}
                  </div>

                  <div className="mt-1.5 flex gap-1.5">
                    {(['agnes', 'infistar'] as const).map((opt) => {
                      const active = kinds[kind] === opt;
                      const locked = opt === 'infistar' && !paidReady;
                      return (
                        <button
                          key={opt}
                          type="button"
                          disabled={locked}
                          onClick={() => handleSwitch(kind, opt)}
                          aria-pressed={active}
                          className={`flex-1 rounded-lg border px-2 py-1.5 text-[11px] transition ${
                            active
                              ? 'border-accent/50 bg-accent/10 text-ink'
                              : 'border-rule bg-paper text-ink-2 hover:border-accent/40'
                          } ${locked ? 'opacity-50' : ''}`}
                        >
                          {opt === 'infistar' ? t('lane.paidName') : t('lane.freeName')}
                        </button>
                      );
                    })}
                  </div>

                  {kinds[kind] === 'infistar' && (
                    <div className="mt-2">
                      {/* 下拉 + 手填：与工具本体一致，精选列表也一致 */}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          value={models[kind] || INFISTAR_MODEL_PRESETS[kind][0]}
                          onChange={(e) => {
                            setModels((prev) => ({ ...prev, [kind]: e.target.value }));
                            saveInfistarModels({ [kind]: e.target.value });
                          }}
                          className="min-w-0 flex-1 rounded-lg border border-rule bg-paper px-2 py-1.5 font-mono text-[11px] text-ink focus:border-accent/70 focus:outline-none"
                        >
                          {INFISTAR_MODEL_PRESETS[kind].map((m) => (
                            <option key={m} value={m}>{m}</option>
                          ))}
                        </select>
                      </div>
                      <input
                        type="text"
                        value={models[kind]}
                        onChange={(e) => setModels((prev) => ({ ...prev, [kind]: e.target.value }))}
                        onBlur={(e) => saveInfistarModels({ [kind]: e.target.value.trim() })}
                        placeholder={t('lane.modelManualPlaceholder')}
                        className="mt-1.5 w-full rounded-lg border border-rule bg-paper px-2 py-1.5 font-mono text-[11px] text-ink placeholder-muted focus:border-accent/70 focus:outline-none"
                      />
                      <p className="mt-1 text-[11px] leading-relaxed text-muted">
                        {t('lane.modelManualHint')}
                      </p>
                    </div>
                  )}
                </div>
              ))}
            </div>

            <p className="text-[11px] leading-relaxed text-muted">{t('lane.freeNotice')}</p>
          </div>
        )}
      </div>
    </div>
  );
}
