'use client';

import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { trackPartnerIntro, trackPartnerClick } from './lib/analytics';
import { isInfistarReady, loadKindProviders } from './lib/lanes';
import { INFISTAR_REGISTER_URL } from './lib/lanes';

/**
 * Infistar 一次性介绍弹窗（v8.3.0）
 * ─────────────────────────────────────────────────────────────
 * 时机：任意类型（图像 / 单镜 / 多镜）**首次成功出片后**弹出一次。
 *
 * 三条准入条件（缺一不可）：
 * 1. 没有配置过 Infistar（已配置的人不需要被介绍）；
 * 2. 没有看过这个弹窗（localStorage 一次性标记）；
 * 3. 没有主动切到过 Infistar（切过说明已经知道）。
 *
 * 关闭：✕ / 「以后再说」/ 点遮罩 / ESC。点「去设置」滚到工作台设置区。
 * 文案与设置页的供应商说明同一口径。
 *
 * ⚠️ 位于 studio-core/：只用相对路径 import、只用 studio 命名空间。
 */

const SEEN_KEY = 'infistar_intro_seen';
const SWITCHED_KEY = 'infistar_ever_switched';

/** 是否满足展示条件（纯函数，便于单测） */
export function shouldShowInfistarIntro(): boolean {
  if (typeof window === 'undefined') return false;
  // 已配置 → 不打扰
  if (isInfistarReady()) return false;
  try {
    if (localStorage.getItem(SEEN_KEY) === '1') return false;
    if (localStorage.getItem(SWITCHED_KEY) === '1') return false;
  } catch {
    // 隐私模式读不到存储：宁可不弹，也不要每次成功都弹
    return false;
  }
  // 曾把某类切到 Infistar（即使现在切回来了）也算「已经知道」
  const providers = loadKindProviders();
  if (providers.text === 'infistar' || providers.image === 'infistar' || providers.video === 'infistar') {
    return false;
  }
  return true;
}

/** 记住用户切到过 Infistar，后续不再弹 */
export function markInfistarUsed(): void {
  try {
    localStorage.setItem(SWITCHED_KEY, '1');
  } catch {
    /* ignore */
  }
}

export default function InfistarIntroModal({
  open,
  onClose,
}: Readonly<{
  /** 由调用方在首次成功出片时置 true；组件内部会再做一次准入判断 */
  open: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('studio');
  const locale = useLocale();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (!shouldShowInfistarIntro()) return;
    setVisible(true);
    trackPartnerIntro({ action: 'shown' });
  }, [open]);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const persist = () => {
    try {
      localStorage.setItem(SEEN_KEY, '1');
    } catch {
      /* ignore */
    }
  };

  const dismiss = () => {
    if (!visible) return;
    setVisible(false);
    persist();
    trackPartnerIntro({ action: 'dismiss' });
    onClose();
  };

  const goSettings = () => {
    setVisible(false);
    persist();
    trackPartnerIntro({ action: 'click', target: 'settings' });
    onClose();
    // 滚到工作台设置区（Infistar 在「高级」折叠块里）
    requestAnimationFrame(() => {
      document.getElementById('lane-panel')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  };

  if (!visible) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="infistar-intro-title"
    >
      <div className="absolute inset-0 bg-black/40" onClick={dismiss} />
      <div className="relative w-full max-w-md rounded-2xl border border-rule bg-paper p-5 shadow-xl">
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 id="infistar-intro-title" className="text-sm font-semibold text-ink">
              {t('lane.introTitle')}
            </h3>
            <p className="mt-1 text-[11px] text-muted">{t('lane.introSubtitle')}</p>
          </div>
          <button
            type="button"
            onClick={dismiss}
            aria-label={t('apiKey.hide')}
            className="shrink-0 rounded p-1 text-muted hover:text-ink-2"
          >
            ✕
          </button>
        </div>

        <p className="text-xs leading-relaxed text-ink-2">{t('lane.introBody')}</p>
        <p className="mt-2 text-[11px] leading-relaxed text-muted">{t('lane.introFree')}</p>

        <div className="mt-5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={goSettings}
            className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-ink hover:bg-accent/90"
          >
            {t('lane.introGoSettings')}
          </button>
          <a
            href={INFISTAR_REGISTER_URL}
            target="_blank"
            rel="sponsored noopener noreferrer"
            onClick={() => {
              trackPartnerClick({ placement: 'intro_modal' });
              trackPartnerIntro({ action: 'click', target: 'register' });
            }}
            className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs text-accent hover:bg-accent/10"
          >
            {t('lane.introGoRegister')}
          </a>
          {/* 文档入口（2026-12-24）：使用流程 + 模型推荐（站内链接，不带 aff） */}
          <a
            href={`/${locale}/guides/infistar-paid-models`}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => trackPartnerIntro({ action: 'click', target: 'guide' })}
            className="rounded-lg border border-rule px-3 py-1.5 text-xs text-ink-2 hover:bg-paper-2"
          >
            {t('lane.guideLink')}
          </a>
          <button
            type="button"
            onClick={dismiss}
            className="ms-auto rounded-lg px-2 py-1.5 text-xs text-muted hover:text-ink-2"
          >
            {t('lane.introLater')}
          </button>
        </div>
      </div>
    </div>
  );
}
