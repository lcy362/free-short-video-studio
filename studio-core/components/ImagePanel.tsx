'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations, useMessages, useLocale } from 'next-intl';
import { rejectBlocked } from '../lib/auth-guard';
import { getAgnesBase, loadAgnesDomain } from '../lib/api-domains';
import { trackAttempt, trackRequestError, type GenerationSource } from '../lib/analytics';
import PromptInput from './PromptInput';
import SelectorGroup from './SelectorGroup';
import GenerateButton from './GenerateButton';
import MediaPreview from './MediaPreview';
import { SIZE_OPTIONS } from '../lib/demo-types';
import { fetchWithFailback } from '../lib/api-client';
import { AGNES_DEFAULT_MODELS, infistarBase, laneModel, usesInfistar } from '../lib/lanes';
import {
  browserOnline,
  classifySubmitStatus,
  classifyTransportFailure,
  demoErrorText,
} from '../lib/submit-errors';
import {
  trackApiKeyPanelFocus,
  trackGenerationStart,
  trackGenerationSuccess,
  trackGetKeyClick,
  trackImageError,
} from '../lib/analytics';
import { readPrefillPrompt } from '../lib/prompt-prefill';
import { createLibraryItem, updateLibraryItem } from '../lib/library-store';
import { useGenerationAbandon } from '../lib/use-generation-abandon';
import DemoErrorLinks from './DemoErrorLinks';

const AGNES_IMAGE_MODEL = AGNES_DEFAULT_MODELS.image;

/** 按当前档位取图片模型（付费档由设置决定，免费档固定免费模型） */
function resolveImageModel(): string {
  return usesInfistar('image') ? laneModel('image') : AGNES_IMAGE_MODEL;
}

type Status = 'idle' | 'generating' | 'completed' | 'error';

export default function TextToImage({ apiKey, domain, provider, fromQueue, onQueueSuccess, onFirstSuccess }: Readonly<{ domain?: string; provider?: string; fromQueue?: boolean; onQueueSuccess?: () => void; apiKey: string; onFirstSuccess?: () => void }>) {
  const t = useTranslations('demo');
  const locale = useLocale();
  const messages = useMessages() as any;
  const samplePrompts: string[] = messages?.demo?.image?.samplePrompts ?? [
    'A Shiba Inu smiling under cherry blossoms, soft bokeh background, warm spring sunlight',
    'An enchanted treehouse village in a misty forest, fairy lights glowing between ancient oaks',
    'A futuristic cyberpunk city street at night, neon signs reflecting on wet pavement, flying cars overhead',
    'A cozy reading nook by a rainy window, warm lamplight, stacks of old books, a steaming cup of tea',
    'A majestic white tiger walking through a snow-covered pine forest, soft diffused light, cinematic composition',
  ];
  const [prompt, setPrompt] = useState('');
  // 从首页 / Showcase 带过来的预填提示词（?prompt=），水合后再注入
  useEffect(() => {
    const prefill = readPrefillPrompt();
    if (prefill) setPrompt(prefill);
  }, []);
  const [size, setSize] = useState('1024x1024');
  const [status, setStatus] = useState<Status>('idle');
  const [resultUrl, setResultUrl] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [errorCode, setErrorCode] = useState('');
  // 出图耗时（埋点用）
  const startedAtRef = useRef(0);
  // 作品库记录 id
  const libraryItemIdRef = useRef('');

  const active = useRef<AbortController>();
  const previous = useRef('');
  const source = useRef<GenerationSource>('new');
  useEffect(() => {
    setStatus(s => s === 'generating' ? 'idle' : s);
    return () => { active.current?.abort(); active.current = undefined; };
  }, [apiKey, domain, provider]);
  // 页面卸载时出图仍在跑 → abandon
  useGenerationAbandon({
    active: status === 'generating',
    tab: 'image',
    model: resolveImageModel(),
    startedAt: startedAtRef.current, source: source.current,
  });

  const handleGenerate = async () => {
    if (!prompt.trim() || !apiKey || active.current) return;
    if (!usesInfistar('image') && rejectBlocked(apiKey, getAgnesBase(loadAgnesDomain()))) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    // v8.4：模型按当前档位取（付费档可能是 gpt-image-2 等），端点同为
    // POST /v1/images/generations（Infistar 文档口径一致，无需另建分支）。
    const imageModel = resolveImageModel();
    const signature = JSON.stringify([prompt.trim(), imageModel, size]);
    source.current = signature === previous.current ? 'retry' : 'new';
    previous.current = signature;
    setStatus('generating');
    setErrorMsg('');
    setErrorCode('');
    startedAtRef.current = Date.now();
    trackGenerationStart({ tab: 'image', source: source.current, model: imageModel, mode: 'text', ratio: size });
    libraryItemIdRef.current = createLibraryItem({
      kind: 'image',
      status: 'running',
      title: prompt.trim().slice(0, 100),
      prompt: prompt.trim().slice(0, 4000),
      model: imageModel,
      ratio: size,
    }).id;

    try {
      // 付费档单线路直连（不做 Agnes 三域名故障转移）
      const imagePath = '/v1/images/generations';
      const imageInit: RequestInit = {
        method: 'POST', signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: imageModel,
          prompt: prompt.trim(),
          size: size,
          n: 1,
        }),
      };
      const resp = await (usesInfistar('image')
        ? fetch(`${infistarBase()}${imagePath}`, imageInit)
        : fetchWithFailback(imagePath, imageInit, locale));

      if (signal.aborted) return;
      if (!resp.ok) trackRequestError('image', 'submit', resp.status, 0, source.current);
      const fail = (code: string, msg: string) => {
        setErrorCode(code);
        setErrorMsg(msg);
        setStatus('error');
        updateLibraryItem(libraryItemIdRef.current, { status: 'error', errorCode: code });
        trackImageError({ source: source.current,
          code,
          model: imageModel,
          elapsed_s: startedAtRef.current
            ? Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000))
            : 0,
        });
      };

      let data: any;
      try {
        data = await resp.json();
        if (signal.aborted) return;
      } catch {
        if (signal.aborted) return;
        const failure = resp.ok
          ? { code: 'bad_response', detail: '' }
          : classifySubmitStatus(resp.status, {});
        fail(failure.code, demoErrorText(t, failure.code, failure.detail));
        return;
      }

      if (!resp.ok) {
        const failure = classifySubmitStatus(resp.status, data);
        fail(failure.code, demoErrorText(t, failure.code, failure.detail));
        return;
      }

      const imageUrl = data?.data?.[0]?.url;
      if (!imageUrl) {
        fail('no_image_url', t('errors.noResult'));
        return;
      }

      setResultUrl(imageUrl);
      setStatus('completed');
      // v8.3.0：首次成功出图 → 通知外层弹一次 Infistar 介绍
      onFirstSuccess?.();
      updateLibraryItem(libraryItemIdRef.current, { status: 'completed', mediaUrl: imageUrl });
      previous.current = '';
      if (fromQueue) {
        trackAttempt('queue_to_image_success', 'image', source.current);
        onQueueSuccess?.();
      }
      trackGenerationSuccess({ source: source.current,
        tab: 'image',
        model: imageModel,
        elapsed_s: startedAtRef.current
          ? Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000))
          : 0,
        retry_count: 0,
      });
    } catch (error) {
      if (signal.aborted) return;
      trackRequestError('image', 'submit', error, 0, source.current);
      const code = classifyTransportFailure(browserOnline());
      setErrorCode(code);
      setErrorMsg(demoErrorText(t, code));
      setStatus('error');
      updateLibraryItem(libraryItemIdRef.current, { status: 'error', errorCode: code });
      trackImageError({ source: source.current,
        code,
        model: imageModel,
        elapsed_s: startedAtRef.current
          ? Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000))
          : 0,
      });
    } finally {
      if (active.current === controller) active.current = undefined;
    }
  };

  const handleReset = () => {
    setStatus('idle');
    setResultUrl('');
    setErrorMsg('');
    setErrorCode('');
    libraryItemIdRef.current = '';
  };

  return (
    <div className="space-y-5">
      <PromptInput
        value={prompt}
        onChange={setPrompt}
        disabled={status === 'generating'}
        placeholderKey="image.promptPlaceholder"
        suggestions={samplePrompts}
      />

      <SelectorGroup
        label={t('image.size')}
        options={SIZE_OPTIONS}
        value={size}
        onChange={setSize}
        disabled={status === 'generating'}
      />

      {status !== 'completed' && (
        <>
          {!apiKey && (
            <div className="rounded-xl border border-accent/25 bg-accent/5 p-3 space-y-2 text-center">
              <p className="text-sm text-ink-2">{t('apiKey.noKeyTitle')}</p>
              <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
                <button
                  type="button"
                  onClick={() => {
                    trackApiKeyPanelFocus({ tab: 'image' });
                    document.getElementById('api-key-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    document.getElementById('api-key-input')?.focus();
                  }}
                  className="text-sm font-medium text-accent hover:underline"
                >
                  {t('apiKey.noKeyCta')} →
                </button>
                <a
                  href="https://platform.agnes-ai.com"
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => trackGetKeyClick({ from: 'generate' })}
                  className="text-xs text-muted hover:text-ink transition"
                >
                  {t('apiKey.noKeyGet')}
                </a>
              </div>
            </div>
          )}
          <GenerateButton
            onClick={handleGenerate}
            loading={status === 'generating'}
            disabled={!prompt.trim() || !apiKey}
            label={t('image.generate')}
            loadingLabel={t('image.generating')}
          />
        </>
      )}

      {status === 'completed' && resultUrl && (
        <MediaPreview type="image" url={resultUrl} apiKey={apiKey} onRegenerate={handleReset} />
      )}

      {status === 'error' && (
        <div className="p-4 rounded-xl bg-danger/10 border border-danger/20">
          <div className="flex items-start gap-2">
            <svg className="w-4 h-4 text-danger mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <div className="space-y-1 min-w-0">
              <p className="text-sm text-danger font-medium">
                {errorMsg.split('\n')[0]}
              </p>
              {errorMsg.includes('\n') && (
                <p className="text-xs text-danger/70 break-all font-mono">
                  {errorMsg.split('\n').slice(1).join('\n')}
                </p>
              )}
              {errorCode === 'invalid_api_key' && (
                <p className="text-xs text-danger/70">{t('errors.checkApiKey')}</p>
              )}
              <DemoErrorLinks code={errorCode} />
            </div>
          </div>
          <button
            onClick={handleReset}
            className="mt-3 text-sm text-accent hover:text-ink transition-colors"
          >
            {t('retry')}
          </button>
        </div>
      )}
    </div>
  );
}
