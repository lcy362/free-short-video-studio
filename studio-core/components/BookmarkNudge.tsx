'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { trackRetentionEvent } from '../lib/analytics';
import { loadLibraryItems } from '../lib/library-store';

/**
 * 收藏引导出现的位置，用于埋点下钻。
 * result：工作台第一次做出成品；prompt：示例页复制提示词之后。
 * 两处关闭记录分开，关掉一处不影响另一处。
 */
export type BookmarkPlace = 'result' | 'prompt';

const DISMISS_KEYS: Record<BookmarkPlace, string> = {
  result: 'agnes-bookmark-result-dismissed',
  prompt: 'agnes-bookmark-prompt-dismissed',
};
/** 曝光按「会话 × 位置」去重：组件随状态反复挂载时不应把 shown 刷成人均 6~7 次 */
const SHOWN_PREFIX = 'agnes-bookmark-nudge-shown:';

/** 仅在已有一两件真实作品时提醒；未完成的任务不计入。 */
export function shouldOfferResultBookmark(): boolean {
  try {
    const completed = loadLibraryItems().filter((item) => item.status === 'completed').length;
    return completed > 0 && completed <= 2;
  } catch {
    return false;
  }
}

/**
 * 浏览器收藏引导。
 * ─────────────────────────────────────────────────────────────
 * 纯静态站没有账号与推送，回访最轻的入口就是浏览器书签。
 * 浏览器不允许脚本直接打开「添加书签」对话框，因此这里给出快捷键提示，
 * 由用户自己按 ⌘D / Ctrl+D；移动端没有键盘快捷键时只显示说明。
 *
 * ⚠️ 位于 studio-core/：只用相对路径 import、只用 studio 命名空间。
 */
export default function BookmarkNudge({
  place,
  active = true,
}: Readonly<{
  place: BookmarkPlace;
  /** 由调用方控制时机：结果卡只在第一次成功时打开，示例页在复制提示词后打开 */
  active?: boolean;
}>) {
  const t = useTranslations('studio');
  // 首帧统一不显示，挂载后再读 localStorage，避免 SSR / 水合不一致
  const [dismissed, setDismissed] = useState(true);
  const [shortcut, setShortcut] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    try {
      setDismissed(localStorage.getItem(DISMISS_KEYS[place]) === '1');
    } catch {
      setDismissed(false);
    }
    const coarse = window.matchMedia?.('(pointer: coarse)')?.matches;
    if (!coarse) {
      const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || '');
      setShortcut(isMac ? '⌘ + D' : 'Ctrl + D');
    }
  }, [place]);

  const [ready, setReady] = useState(place !== 'result');
  useEffect(() => {
    if (place !== 'result') return;
    setReady(false);
    if (!active || dismissed) return;
    const timer = setTimeout(() => setReady(true), 5000);
    return () => clearTimeout(timer);
  }, [active, dismissed, place]);
  const visible = active && !dismissed && ready;

  useEffect(() => {
    if (!visible) return;
    try {
      const key = SHOWN_PREFIX + place;
      if (sessionStorage.getItem(key) === '1') return;
      sessionStorage.setItem(key, '1');
    } catch {
      // 隐私模式下写不了 sessionStorage，退化为「本次挂载上报一次」
    }
    trackRetentionEvent('bookmark_nudge_shown', { place });
  }, [place, visible]);

  const handleDismiss = () => {
    try {
      localStorage.setItem(DISMISS_KEYS[place], '1');
    } catch {
      /* 隐私模式下写不了，本次会话内仍然隐藏 */
    }
    setDismissed(true);
    trackRetentionEvent('bookmark_nudge_dismiss', { place });
  };

  /**
   * 一键收藏 = 复制本页链接。
   * ─────────────────────────────────────────────────────────────
   * 浏览器不允许脚本直接打开「添加书签」对话框（无 bookmark API），所以能给
   * 用户的最高效路径是：点按钮复制链接 → 粘贴到地址栏 → 按快捷键保存。
   * 这一步把「记住快捷键并自己复制地址」压缩成一次点击，移动端（没有键盘
   * 快捷键）也因此有了可执行的入口。
   */
  const handleCopy = async () => {
    const href = typeof window === 'undefined' ? '' : window.location.href;
    if (!href) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(href);
      ok = true;
    } catch {
      // 无剪贴板权限 / 非安全上下文：退回 execCommand 老路径
      try {
        const el = document.createElement('textarea');
        el.value = href;
        el.setAttribute('readonly', '');
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        ok = document.execCommand('copy');
        el.remove();
      } catch {
        ok = false;
      }
    }
    if (!ok) return;
    setCopied(true);
    trackRetentionEvent('bookmark_nudge_copy', { place });
    window.setTimeout(() => setCopied(false), 2500);
  };

  if (!visible) return null;

  const isPrompt = place === 'prompt';

  return (
    <div
      className={isPrompt
        ? 'mt-3 rounded-lg border border-accent/20 bg-accent/5 px-3 py-2.5'
        : 'mt-3'}
      data-bookmark-nudge={place}
    >
      <p className="text-xs font-medium text-ink-2">
        {t(isPrompt ? 'library.bookmarkPromptTitle' : 'library.bookmarkTitle')}
      </p>
      <p className="mt-1 text-xs text-muted leading-relaxed">
        {t(isPrompt ? 'library.bookmarkPromptBody' : 'library.bookmarkBody')}
      </p>
      {shortcut && (
        <p className="mt-1 text-xs text-accent font-mono">
          {t('library.bookmarkShortcut', { key: shortcut })}
        </p>
      )}

      {/* 主动作：一键复制链接（浏览器禁止脚本直接建书签，这是最短的可执行路径） */}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/15 px-2.5 py-1.5 text-xs font-medium text-accent transition hover:bg-accent/25"
        >
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
          </svg>
          {copied ? t('library.bookmarkCopied') : t('library.bookmarkCopy')}
        </button>
        <button
          type="button"
          onClick={handleDismiss}
          className="text-xs text-muted hover:text-ink-2 underline underline-offset-2 transition-colors"
        >
          {t('library.bookmarkDismiss')}
        </button>
      </div>

      {copied && shortcut && (
        <p className="mt-1.5 text-xs text-muted leading-relaxed">
          {t('library.bookmarkCopyHint', { key: shortcut })}
        </p>
      )}
    </div>
  );
}
