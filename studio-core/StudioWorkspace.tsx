'use client';

import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { useApiKey } from './ApiKeyPanel';
import SettingsPanel from './SettingsPanel';
import InfistarIntroModal from './InfistarIntroModal';
import {
  isInfistarReady,
  laneApiKey,
  loadKindProviders,

  subscribeLane,
  type KindProviders,

} from './lib/lanes';
import {
  loadAgnesDomain,
  saveAgnesDomain,
  DEFAULT_AGNES_DOMAIN,
  type AgnesDomainId,
} from './lib/api-domains';
import StudioTabs, { DEFAULT_STUDIO_TAB, parseStudioTab, type StudioTab } from './StudioTabs';
import ImagePanel from './components/ImagePanel';
import VideoPanel from './components/VideoPanel';
import StudioClient from './StudioClient';
import LibraryPanel from './components/LibraryPanel';

/**
 * 免费在线工作台（三模式合一）
 * ─────────────────────────────────────────────────────────────
 * 把原先分开的「在线体验（/demo）」与「网页版创意工作室（/studio）」合并为同一个
 * 工作台组件：图像生成 / 单镜短片 / 多镜成片 三个 tab，API Key 与域名设置只保留
 * 一份，切换到多镜成片时复用原有 StudioClient（embedded 模式，不再重复渲染 Key 面板）。
 * 三个 tab 之外另挂一个独立的「作品库」模块（LibraryPanel），统一展示三类任务记录。
 *
 * 本组件被三处使用：
 *   1. video-website  app/[locale]/demo/page.tsx      defaultTab="simple"
 *   2. video-website  app/[locale]/studio/page.tsx    defaultTab="creative"
 *   3. free-short-video-studio  components/StudioLanding.tsx（镜像站同一份实现）
 *
 * 三个面板**常驻挂载、仅用 hidden 切换**：这样切 tab 不会中断正在进行的生成
 * （简单视频的轮询、创意视频的逐段编排都在各自组件里跑，卸载即中止）。
 *
 * ⚠️ studio-core/ 同步约束：只允许相对路径 import，文案只用 `studio` / `demo`
 * 两个命名空间（`demo` 由 scripts/sync-studio.mjs 一并抽取到镜像工程）。
 */
export default function StudioWorkspace({
  defaultTab = DEFAULT_STUDIO_TAB,
  syncUrl = true,
}: Readonly<{
  defaultTab?: StudioTab;
  /** 切换 tab 时把 ?tab= 写进地址栏（便于分享 / 回链，纯前端，不触发导航） */
  syncUrl?: boolean;
}>) {
  const { apiKey: agnesKey, hasKey: agnesHasKey, saveKey, clearKey } = useApiKey();
  const [tab, setTab] = useState<StudioTab>(defaultTab);
  const [domain, setDomain] = useState<AgnesDomainId>(DEFAULT_AGNES_DOMAIN);
  // v8.4：模型档位（免费档 Agnes / 付费档 Infistar）。两档各存各的 Key，
  // 任何时刻只有当前档位的 Key 会被传给下面三个面板。
  const locale = useLocale();
  const t = useTranslations('studio');
  const [welcome, setWelcome] = useState(false);
  const [fromQueue, setFromQueue] = useState(false);
  useEffect(() => {
    if (locale !== 'en' || !/\/demo\/?$/.test(location.pathname)) return;
    try {
      if (localStorage.getItem('agnes_api_key') || localStorage.getItem('agnes:demo_welcome')) return;
      localStorage.setItem('agnes:demo_welcome', '1');
      setWelcome(true);
    } catch { /* storage unavailable */ }
  }, [locale]);
  // v8.3.0：任意类型首次成功出片 → 弹一次 Infistar 介绍（组件内部再做准入判断）
  const [introOpen, setIntroOpen] = useState(false);
  const [kinds, setKinds] = useState<KindProviders>({
    text: 'agnes', image: 'agnes', video: 'agnes',
  });
  useEffect(() => {
    const sync = () => {

      setKinds(loadKindProviders());
    };
    sync();
    return subscribeLane(sync);
  }, []);
  const textKey = laneApiKey(agnesKey, kinds.text);
  // v8.6：视频这类可能单独切到 Infistar（v8.5 per-kind providers），
  // 面板必须拿到与该类供应商匹配的 Key，否则会拿 Agnes Key 打 Infistar 网关。
  const videoApiKey = kinds.video === 'infistar' ? laneApiKey(agnesKey, 'infistar') : agnesKey;
  // v8.5：三个面板共用一份 Key，但「是否需要 Key」按各自类型判定
  const hasKey = kinds.video === 'infistar' ? isInfistarReady() : agnesHasKey;

  // 域名偏好从 localStorage 恢复（SSR 后水合，避免不一致）
  useEffect(() => {
    setDomain(loadAgnesDomain());
  }, []);

  // 初始 tab 以 URL ?tab= 为准（覆盖 defaultTab），支持 /demo?tab=creative 直达
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const fromUrl = parseStudioTab(new URLSearchParams(window.location.search).get('tab'));
    if (fromUrl) setTab(fromUrl);
  }, []);

  const handleDomainChange = useCallback((id: AgnesDomainId) => {
    setDomain(id);
    saveAgnesDomain(id);
  }, []);

  const handleTabChange = useCallback(
    (next: StudioTab) => {
      setTab(next);
      if (!syncUrl || typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      url.searchParams.set('tab', next);
      window.history.replaceState(null, '', url.toString());
    },
    [syncUrl],
  );

  return (
    <div className="space-y-6">
      <InfistarIntroModal open={introOpen} onClose={() => setIntroOpen(false)} />
      <StudioTabs active={tab} onChange={handleTabChange} />

      {/* 作品库：独立于三个 tab 的统一任务记录（有记录时才出现） */}
      {welcome && !agnesHasKey && tab === 'simple' && (
        <aside className="flex items-start gap-3 text-sm leading-relaxed text-ink-2">
          <p className="max-w-[68ch]">{t('keyCheck.welcome')}</p>
          <button type="button" className="ms-auto underline underline-offset-2" onClick={() => setWelcome(false)}>{t('keyCheck.dismiss')}</button>
        </aside>
      )}
      <LibraryPanel onResumeProject={() => handleTabChange('creative')} />

      {/* 统一设置面板：默认只露「免费 Key」，Infistar 收在高级里（v8.6） */}
      <SettingsPanel
        apiKey={agnesKey}
        hasKey={agnesHasKey}
        saveKey={saveKey}
        clearKey={clearKey}
        domain={domain}
        onDomainChange={handleDomainChange}
      />

      <div
        className="card-surface rounded-2xl p-6 sm:p-8"
        role="tabpanel"
        id="studio-panel-image"
        aria-labelledby="studio-tab-image"
        hidden={tab !== 'image'}
      >
        <ImagePanel domain={domain} provider={kinds.image} fromQueue={fromQueue} onQueueSuccess={() => setFromQueue(false)} apiKey={kinds.image === 'infistar' ? laneApiKey(agnesKey, 'infistar') : agnesKey} onFirstSuccess={() => setIntroOpen(true)} />
      </div>

      <div
        className="card-surface rounded-2xl p-6 sm:p-8"
        role="tabpanel"
        id="studio-panel-simple"
        aria-labelledby="studio-tab-simple"
        hidden={tab !== 'simple'}
      >
        <VideoPanel domain={domain} apiKey={videoApiKey} onImage={kinds.image === 'agnes' && kinds.video === 'agnes' ? () => { setFromQueue(true); handleTabChange('image'); } : undefined} onFirstSuccess={() => setIntroOpen(true)} />
      </div>

      {/* 创意视频：复用原 StudioClient（embedded = 隐藏它自带的 Key 面板与未填 Key 提示） */}
      <div role="tabpanel" id="studio-panel-creative" aria-labelledby="studio-tab-creative" hidden={tab !== 'creative'}>
        <StudioClient
          embedded
          apiKey={videoApiKey}
          textKey={textKey}
          videoProvider={kinds.video}
          hasKey={hasKey && !!textKey}
          domain={domain}
          onDomainChange={handleDomainChange}
          onFirstSuccess={() => setIntroOpen(true)}
        />
      </div>
    </div>
  );
}
