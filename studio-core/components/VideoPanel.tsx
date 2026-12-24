'use client';

import { useState, useRef, useCallback, useEffect } from 'react';
import { useTranslations, useMessages, useLocale } from 'next-intl';
import PromptInput from './PromptInput';
import SelectorGroup from './SelectorGroup';
import GenerateButton from './GenerateButton';
import ProgressBar from './ProgressBar';
import MediaPreview from './MediaPreview';
import ModelPicker from './ModelPicker';
import RefImagesInput, { type RefImageItem } from './RefImagesInput';
import FastRetryControl, { type FastRetryPhase } from './FastRetryControl';
import DemoErrorLinks from './DemoErrorLinks';
import WaitingNotice from './WaitingNotice';
import {
  createLibraryItem,
  updateLibraryItem,
  loadLibraryItems,
} from '../lib/library-store';
import {
  DEFAULT_VIDEO_MODEL,
  formatRatioLabel,
  getModelCap,
  type VideoModelId,
  type VideoMode,
  type VideoRatio,
} from '../lib/demo-types';
import { fetchWithFailback } from '../lib/api-client';
import { queueDelay, retryAfterMs } from '../lib/queue-delay';
import { rejectBlocked } from '../lib/auth-guard';
import { getAgnesBase, loadAgnesDomain } from '../lib/api-domains';
import { trackAttempt, trackRequestError, type GenerationSource } from '../lib/analytics';
import {
  infistarBase, laneModel, loadKindProviders, subscribeLane, usesInfistar,
} from '../lib/lanes';
import { buildVideoSubmitPayload } from '../lib/submit-payload';
import {
  trackApiKeyPanelFocus,
  trackDemoError,
  trackGenerationStart,
  trackGenerationSuccess,
  trackGetKeyClick,
} from '../lib/analytics';
import {
  browserOnline,
  classifySubmitStatus,
  classifyTransportFailure,
  demoErrorText,
  readUpstreamError,
} from '../lib/submit-errors';
import { useGenerationAbandon } from '../lib/use-generation-abandon';
import { scrollStageIntoView } from '../lib/scroll-stage';
import { readPrefillPrompt } from '../lib/prompt-prefill';
import {
  DEFAULT_FAST_RETRY_SETTINGS,
  EMPTY_FAST_RETRY_RUN,
  SLOW_RETRY_MAX,
  clampLongTaskMinutes,
  fastRetryChainRemainingMs,
  fastRetryRemainingMs,
  formatRemaining,
  isFastRetryAvailable,
  loadFastRetrySettings,
  longTaskRemainingMs,
  noteBusyAndDecide,
  saveFastRetrySettings,
  type FastRetryRun,
  type FastRetrySettings,
} from '../lib/fast-retry';

type Status = 'idle' | 'submitting' | 'generating' | 'completed' | 'error';

const POLL_INTERVAL = 30000;
const MAX_POLL_TIME = 900_000;

const isHttpUrl = (url: string) => /^https?:\/\//i.test(url);

/** 参考音频槽位：稳定 id 供 React key 与删除定位（避免用数组下标） */
interface AudioSlot {
  id: string;
  url: string;
}

let audioSlotSeq = 0;
function newAudioSlot(): AudioSlot {
  audioSlotSeq += 1;
  return { id: globalThis.crypto?.randomUUID?.() ?? `audio-${audioSlotSeq}`, url: '' };
}

/**
 * 上游 error 字段可能是字符串，也可能是 {code, message} 对象。
 * W1 崩页根因：直接把对象塞进字符串 state，渲染时 errorMsg.split 抛 TypeError。
 */
function parseUpstreamError(err: unknown): { message: string; code: string } {
  return readUpstreamError(err);
}

function extractVideoUrl(data: any): string | null {
  const videoUrl =
    data?.video_url
    || data?.url
    || data?.remixed_from_video_id
    || data?.data?.video_url
    || data?.data?.url
    || data?.result?.video_url
    || data?.result?.url
    // v8.6：Infistar REST 端点把成品地址放在 metadata.url
    || data?.metadata?.url
    || data?.metadata?.video_url
    || null;
  if (!videoUrl) return null;
  return videoUrl.startsWith('http://') || videoUrl.startsWith('https://') ? videoUrl : null;
}

/** 提交一次的结果：成功拿到 id / 免费队列饱和（可重试）/ 终止性失败 */
type SubmitOutcome =
  | { kind: 'submitted'; data: any }
  | { kind: 'queue_full'; detail: string; minimum: number }
  | { kind: 'failed'; code: string; detail: string };

/**
 * 把 /v1/videos 的响应归类（对齐源站 error_taxonomy）。
 *
 * 可重试（忙轨）：所有 503（含裸 503）、429、408/425 —— 上游容量或限流，
 * 不消耗渲染配额，交给快速重试 / 长任务模式持续探测。
 * 终止性失败：401/403/404/413/422/400 等其他 4xx，立即返回最终结果。
 */
function classifySubmitResponse(resp: Response, data: any): SubmitOutcome {
  if (!resp.ok) {
    const failure = classifySubmitStatus(resp.status, data);
    // 429 与 503 一样走快速重试；终态仍记 queue_full，避免限流被算成参数错误。
    if (failure.code === 'queue_full' || failure.code === 'rate_limited') {
      return { kind: 'queue_full', detail: failure.detail, minimum: retryAfterMs(resp) };
    }
    return { kind: 'failed', code: failure.code, detail: failure.detail };
  }

  const id = data?.video_id || data?.task_id || data?.id;
  if (!id) return { kind: 'failed', code: 'no_video_id', detail: '' };
  return { kind: 'submitted', data };
}

/** 单次提交（不含队列重试） */
async function requestSubmitOnce(
  payload: Record<string, unknown>,
  apiKey: string,
  locale: string,
  paid: boolean,
  signal: AbortSignal, retries: number, source: GenerationSource,
): Promise<SubmitOutcome> {
  try {
    const init: RequestInit = {
      method: 'POST', signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    };
    // v8.6：付费档必须直连 Infistar 网关；此前固定走 Agnes 域名，
    // 即使请求体正确也会打到错误的上游。
    const resp = await (paid
      ? fetch(`${infistarBase()}/v1/videos`, init)
      : fetchWithFailback('/v1/videos', init, locale));
    if (!signal.aborted && !resp.ok) trackRequestError('simple', 'submit', resp.status, retries, source);
    let data: unknown;
    try {
      data = await resp.json();
    } catch {
      if (!resp.ok) return classifySubmitResponse(resp, {});
      return { kind: 'failed', code: 'bad_response', detail: '' };
    }
    return classifySubmitResponse(resp, data);
  } catch (error) {
    if (!signal.aborted) trackRequestError('simple', 'submit', error, retries, source);
    return { kind: 'failed', code: classifyTransportFailure(browserOnline()), detail: '' };
  }
}

export default function TextToVideo({ apiKey, domain, onFirstSuccess, onImage }: Readonly<{ apiKey: string; domain?: string; onFirstSuccess?: () => void; onImage?: () => void }>) {
  const studio = useTranslations('studio');
  const [delaySeconds, setDelaySeconds] = useState(0);
  const submission = useRef(0);
  const locked = useRef(false);
  const minimumUntil = useRef(0);
  const previous = useRef('');
  const source = useRef<GenerationSource>('new');
  const request = useRef(new AbortController());
  const pollRetries = useRef(0);
  useEffect(() => {
    if (!delaySeconds) return;
    const timer = setTimeout(() => setDelaySeconds(s => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(timer);
  }, [delaySeconds]);
  const t = useTranslations('demo');
  const locale = useLocale();
  const [model, setModel] = useState<VideoModelId>(DEFAULT_VIDEO_MODEL);
  // v8.4：付费档（Infistar）用该档选的视频模型，免费档用固定的免费模型。
  // 两档模型目录完全不同，切档时下拉整体换目录（各自的选择互不覆盖）。
  const [lane, setLane] = useState<'agnes' | 'infistar'>('agnes');
  const [paidModel, setPaidModel] = useState<string>('');
  useEffect(() => {
    const sync = () => {
      const paid = usesInfistar('video');
      setLane(paid ? 'infistar' : 'agnes');
      if (paid) {
        const m = laneModel('video');
        if (m) setPaidModel(m);
      }
    };
    sync();
    return subscribeLane(sync);
  }, []);
  const effectiveModel: VideoModelId = lane === 'infistar' && paidModel
    ? (paidModel as VideoModelId)
    : model;
  const [mode, setMode] = useState<VideoMode>('text');
  const [prompt, setPrompt] = useState('');
  // 从首页 / Showcase 带过来的预填提示词（?prompt=），水合后再注入，避免 SSR 不一致
  useEffect(() => {
    const prefill = readPrefillPrompt();
    if (prefill) setPrompt(prefill);
  }, []);
  const [duration, setDuration] = useState('5');
  // v8.6：Infistar 分辨率自由输入（各模型支持档位不同，不套 Agnes 枚举）
  const [resolution, setResolution] = useState('720p');
  const [ratio, setRatio] = useState<VideoRatio>('16:9');
  const [refImages, setRefImages] = useState<RefImageItem[]>([]);
  const [frames, setFrames] = useState<RefImageItem[]>([]);
  // 参考音频槽位：带稳定 id 的 [{id, url}]，避免用数组下标当 key
  const [audioSlots, setAudioSlots] = useState<AudioSlot[]>(() => [newAudioSlot()]);
  // v8.6：切到付费档时补一个该网关的默认分辨率；空值会由请求体回退 720p
  useEffect(() => {
    if (lane === 'infistar' && !resolution.trim()) setResolution('720p');
  }, [lane, resolution]);
  const [status, setStatus] = useState<Status>('idle');
  const [progress, setProgress] = useState(0);
  const [resultUrl, setResultUrl] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [errorCode, setErrorCode] = useState('');
  const [pollCount, setPollCount] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [lastPollStatus, setLastPollStatus] = useState('');
  const [videoId, setVideoId] = useState('');
  const [copied, setCopied] = useState(false);

  // ── 队列重试 / 快速重试 ──
  // 初值用默认，挂载后再读 localStorage（与 StudioClient 一致，避免 SSR/水合不一致）
  const [fastSettings, setFastSettings] = useState<FastRetrySettings>(DEFAULT_FAST_RETRY_SETTINGS);
  const [busyStreak, setBusyStreak] = useState(0);
  const [slowAttempt, setSlowAttempt] = useState(0);
  const [fastRun, setFastRun] = useState<{ startedAt: number; attempts: number } | null>(null);
  const [fastExpired, setFastExpired] = useState(false);
  // v8.4 接力等待中（上一轮快速窗口到期，等待下一轮开启）
  const [chainPending, setChainPending] = useState(false);
  // v8.3 长任务累计忙轨等待（展示用，与 runRef.current.busyWaitedMs 同步）
  const [busyWaitedMs, setBusyWaitedMs] = useState(0);
  const [tick, setTick] = useState(0);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startTimeRef = useRef(0);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // 最后一次已知的上游状态/进度：超时终查失败时用于区分「仍在排队」与「渲染中」（W2）
  const lastApiStatusRef = useRef('pending');
  const lastProgressRef = useRef(0);
  // 用户点「重试」后中止仍在进行的自动重试（W3）
  const abortRef = useRef(false);
  const resumeCheckedRef = useRef(false);
  // 本轮重试状态（ref 供递归提交循环读取，避免闭包拿到旧值）
  const runRef = useRef<FastRetryRun>({ ...EMPTY_FAST_RETRY_RUN });
  // 本轮提交尝试次数（含内部队列重试），用于埋点里的 retry_count
  const attemptsRef = useRef(0);
  // 作品库记录 id：本次生成的状态与结果 URL 都写回这一条
  const libraryItemIdRef = useRef('');
  const stageRef = useRef<HTMLDivElement>(null);
  const skipStageScrollRef = useRef(true);
  const fastSettingsRef = useRef(fastSettings);
  // 可被「手动开启快速重试」提前唤醒的等待器
  const sleepRef = useRef<{ timer: ReturnType<typeof setTimeout>; resolve: () => void } | null>(null);

  // 页面卸载时单镜流程仍在跑 → abandon，解释「有 start 无终态」
  useGenerationAbandon({
    active: status === 'submitting' || status === 'generating',
    tab: 'simple', source: source.current,
    model,
    startedAt: startTimeRef.current,
    hasVideoId: !!videoId,
  });

  const messages = useMessages() as any;
  const samplePrompts: string[] = messages?.demo?.video?.samplePrompts ?? [
    'Slow motion waves crashing against rocky shores at golden hour, drone shot gradually ascending to reveal the vast coastline',
    'A misty bamboo forest at dawn, soft golden light filtering through the leaves, gentle wind swaying the tall stalks',
    'Aerial drone shot flying over a turquoise mountain lake surrounded by snow-capped peaks, mirror-perfect reflections',
    'A cozy village street in autumn, warm streetlights glowing through falling golden leaves, puddles reflecting the amber light',
    'Time-lapse of a starry night sky over a desert canyon, the Milky Way slowly rotating above ancient rock formations',
  ];

  const caps = getModelCap(effectiveModel);

  // 按所选模型动态派生选项（参考源项目 useVideoModelCaps）
  const modeOptions = caps.modes.map((m) => ({ value: m.id, labelKey: m.labelKey }));
  const durationOptions = caps.durations.map((d) => ({ value: d, labelKey: `${d}s` }));
  // W5：2.5 系列只展示比例 + 720P（避免把示意像素当承诺值）
  const ratioOptions = caps.ratios.map((r) => ({
    value: r.value,
    label: formatRatioLabel(caps, r, (key) => t(key)),
  }));

  const fastMinutes = fastSettings.minutes;

  useEffect(() => {
    if (skipStageScrollRef.current) {
      skipStageScrollRef.current = false;
      return;
    }
    if (status === 'idle') return;
    scrollStageIntoView(stageRef.current);
  }, [status]);
  useEffect(() => {
    fastSettingsRef.current = fastSettings;
  }, [fastSettings]);

  // 读取上次保存的快速重试设置（自动开关 + x / y）
  useEffect(() => {
    const loaded = loadFastRetrySettings();
    fastSettingsRef.current = loaded;
    setFastSettings(loaded);
  }, []);

  // 剩余时间需要每秒重算（源项目用本地时钟，不额外轮询）：
  // 快速模式看窗口剩余、接力等待看下一轮倒计时、长任务看累计预算
  useEffect(() => {
    if (!fastRun && !chainPending && !fastSettings.longTask) return;
    setTick(Date.now());
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [fastRun, chainPending, fastSettings.longTask]);

  // 模型切换 → 修正表单默认值（选项集变化时避免非法值）
  const handleModelChange = (m: VideoModelId) => {
    setModel(m);
    const c = getModelCap(m);
    if (!c.modes.some((x) => x.id === mode)) setMode(c.modes[0].id);
    if (!c.durations.includes(duration)) setDuration(c.durations[0]);
    if (!c.ratios.some((r) => r.value === ratio)) setRatio(c.ratios[0].value);
  };

  const clearSleep = useCallback(() => {
    const s = sleepRef.current;
    if (!s) return;
    clearTimeout(s.timer);
    sleepRef.current = null;
    s.resolve();
  }, []);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (elapsedTimerRef.current) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    setStatus(state => state === 'generating' || state === 'submitting' ? 'idle' : state);
    setDelaySeconds(0);
    setFastRun(null);
    setChainPending(false);
    setBusyStreak(0);
    return () => {
      submission.current++;
      request.current.abort();
      abortRef.current = true;
      locked.current = false;
      stopPolling();
      clearSleep();
    };
  }, [apiKey, lane, domain, clearSleep, stopPolling]);

  /** 清空队列/快速重试的展示状态 */
  const resetRetryUi = useCallback(() => {
    setBusyStreak(0);
    setSlowAttempt(0);
    setFastRun(null);
    setFastExpired(false);
    setChainPending(false);
    setBusyWaitedMs(0);
  }, []);

  // 结束态统一出口：写错误面板 + 上报（W7），错误码不再只存在于内存
  const finishWithError = useCallback(
    (code: string, msg: string) => {
      locked.current = false;
      setDelaySeconds(0);
      setStatus('error');
      setErrorCode(code);
      setErrorMsg(msg);
      stopPolling();
      resetRetryUi();
      updateLibraryItem(libraryItemIdRef.current, { status: 'error', errorCode: code });
      trackDemoError({
        code, source: source.current,
        model: effectiveModel,
        tab: 'simple',
        elapsed_s: startTimeRef.current
          ? Math.floor((Date.now() - startTimeRef.current) / 1000)
          : 0,
        retry_count: Math.max(0, attemptsRef.current - 1),
      });
    },
    [effectiveModel, resetRetryUi, stopPolling],
  );

  // 成功出片的统一出口：写作品库 + 上报成功率分子（分母是 demo_video_start）
  const reportSuccess = useCallback((videoUrl: string) => {
    previous.current = '';
    locked.current = false;
    // v8.3.0：首次成功出片 → 通知外层弹一次 Infistar 介绍（外层会再做准入判断）
    onFirstSuccess?.();
    updateLibraryItem(libraryItemIdRef.current, { status: 'completed', mediaUrl: videoUrl });
    trackGenerationSuccess({
      tab: 'simple', source: source.current,
      model: effectiveModel,
      elapsed_s: startTimeRef.current
        ? Math.max(0, Math.floor((Date.now() - startTimeRef.current) / 1000))
        : 0,
      retry_count: Math.max(0, attemptsRef.current - 1),
    });
  }, [effectiveModel, onFirstSuccess]);

  // 单次状态查询（不含调度），供轮询与「超时终查」复用（W2）
  const queryStatus = useCallback(
    async (id: string) => {
      const paid = lane === 'infistar';
      const { signal } = request.current;
      const init = { signal, headers: { Authorization: `Bearer ${apiKey}` } };
      // v8.6：付费档只有 REST 端点（GET /v1/videos/{id}），且必须直连 Infistar；
      // 免费档继续走 Agnes 老网关（2.5 系列需带 model_name）。
      const path = paid
        ? `${infistarBase()}/v1/videos/${encodeURIComponent(id)}`
        : `/agnesapi?video_id=${encodeURIComponent(id)}&model_name=${encodeURIComponent(effectiveModel)}`;
      const resp = await (paid
        ? fetch(path, init)
        : fetchWithFailback(path, init, locale));
      if (!signal.aborted && !resp.ok) trackRequestError('simple', 'poll', resp.status, pollRetries.current++, source.current);
      if (!resp.ok) return { ok: false as const, httpStatus: resp.status, data: null };
      const data = await resp.json();
      return { ok: true as const, httpStatus: resp.status, data };
    },
    [apiKey, lane, locale, effectiveModel],
  );

  /**
   * W2：预算到点后强制再查一次终态。
   * 终态 completed/failed 直接收尾；查不到就按「仍在排队 / 渲染中」给出不同错误原因。
   */
  const finishTimedOutPoll = useCallback(
    async (id: string) => {
      const token = submission.current;
      let data: any = null;
      try {
        const r = await queryStatus(id);
        if (token !== submission.current) return;
        if (r.httpStatus === 401) return finishWithError('invalid_api_key', demoErrorText(t, 'invalid_api_key', ''));
        if (r.ok) data = r.data;
      } catch (error) {
        if (token !== submission.current) return;
        trackRequestError('simple', 'poll', error, pollRetries.current++, source.current);
        // 终查网络失败：退化为按最后一次已知状态分类
      }

      const apiStatus = String(data?.status || '').toLowerCase();
      const videoUrl = data && apiStatus === 'completed' ? extractVideoUrl(data) : null;
      if (videoUrl) {
        setResultUrl(videoUrl);
        setStatus('completed');
        stopPolling();
        reportSuccess(videoUrl);
        return;
      }

      if (data && apiStatus === 'failed') {
        const { message, code } = parseUpstreamError(data?.error);
        finishWithError(
          'videoFailed',
          `${t('errors.upstreamStuck')}\n${message || code || t('errors.videoFailed')}`,
        );
        return;
      }

      // 从未进入渲染（进度一直为 0）→ 上游仍在排队；否则是渲染中但超出本地预算
      const stillQueued =
        lastProgressRef.current === 0
        && (lastApiStatusRef.current === 'pending' || lastApiStatusRef.current === 'queued');

      if (stillQueued) {
        finishWithError('pollTimeoutQueued', t('errors.pollTimeoutQueued'));
        return;
      }
      finishWithError(
        'pollTimeoutRendering',
        `${t('errors.pollTimeoutRendering')}\n${t('errors.pollTimeout')}`,
      );
    },
    [finishWithError, queryStatus, reportSuccess, stopPolling, t],
  );

  /** 处理一次成功的状态查询：到终态则收尾并返回 false（不再轮询），否则返回 true */
  const applyPollData = useCallback(
    (data: any): boolean => {
      const apiStatus = String(data?.status || 'pending').toLowerCase();
      const apiProgress = data?.progress ?? 0;

      lastApiStatusRef.current = apiStatus;
      lastProgressRef.current = apiProgress;
      setProgress(apiProgress);
      setLastPollStatus(`${apiStatus} (${apiProgress}%)`);

      if (apiStatus === 'completed') {
        const videoUrl = extractVideoUrl(data);
        if (videoUrl) {
          setResultUrl(videoUrl);
          setStatus('completed');
          stopPolling();
          reportSuccess(videoUrl);
          return false;
        }
        const keys = Object.keys(data).join(', ');
        setLastPollStatus(`completed (URL not found, fields: ${keys.slice(0, 80)})`);
        return true;
      }

      if (apiStatus === 'failed') {
        // ── W1：data.error 可能是对象，必须取 message/code，不能直接塞进字符串 state ──
        const { message, code } = parseUpstreamError(data?.error);
        finishWithError(
          'videoFailed',
          message || code
            ? `${t('errors.videoFailed')}\n${message || code}`
            : t('errors.videoFailed'),
        );
        return false;
      }

      return true;
    },
    [finishWithError, reportSuccess, stopPolling, t],
  );

  const pollStatus = useCallback(
    async (id: string) => {
      const token = submission.current;
      const scheduleNextPoll = () => {
        pollTimerRef.current = setTimeout(() => pollStatus(id), POLL_INTERVAL);
      };

      if (Date.now() - startTimeRef.current > MAX_POLL_TIME) {
        await finishTimedOutPoll(id);
        return;
      }

      setPollCount((c) => c + 1);

      try {
        const { ok, httpStatus, data } = await queryStatus(id);
        if (token !== submission.current) return;

        if (!ok) {
          if (httpStatus === 401) {
            finishWithError('invalid_api_key', demoErrorText(t, 'invalid_api_key', ''));
            return;
          }
          setLastPollStatus(`HTTP ${httpStatus} (retrying...)`);
          scheduleNextPoll();
          return;
        }
        if (applyPollData(data)) scheduleNextPoll();
      } catch (error) {
        if (token !== submission.current) return;
        trackRequestError('simple', 'poll', error, pollRetries.current++, source.current);
        setLastPollStatus('network error (retrying...)');
        scheduleNextPoll();
      }
    },
    [applyPollData, finishTimedOutPoll, queryStatus, finishWithError, t],
  );

  /** 提交成功后进入生成态：起计时器 + 开始轮询 */
  const beginPolling = useCallback(
    (id: string) => {
      setVideoId(id);
      updateLibraryItem(libraryItemIdRef.current, { videoId: id, status: 'running' });
      setStatus('generating');
      startTimeRef.current = Date.now();
      lastApiStatusRef.current = 'pending';
      lastProgressRef.current = 0;
      elapsedTimerRef.current = setInterval(() => {
        setElapsedSeconds(Math.floor((Date.now() - startTimeRef.current) / 1000));
      }, 1000);
      pollStatus(id);
    },
    [pollStatus],
  );

  /** 把提交失败的 code 映射成用户可读的终态错误 */
  const finishSubmitError = useCallback(
    (code: string, detail: string) => {
      finishWithError(code, demoErrorText(t, code, detail));
    },
    [finishWithError, t],
  );

  /** 可被手动唤醒的等待（手动开启快速重试时可跳过剩余等待） */
  const wait = useCallback((ms: number) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      sleepRef.current = null;
      resolve();
    }, ms);
    sleepRef.current = { timer, resolve };
  }), []);

  /**
   * ── 队列重试循环（慢速 5×30s + 快速重试模式）──
   * 每次收到忙信号都交给 `noteBusyAndDecide`（与多镜每一段共用）；必须串行，用递归而不是 for + await。
   */
  const submitLoop = useCallback(
    async (payload: Record<string, unknown>): Promise<void> => {
      const run = runRef.current;
      const token = submission.current;
      attemptsRef.current += 1;
      const outcome = await requestSubmitOnce(payload, apiKey, locale, lane === 'infistar', request.current.signal, attemptsRef.current - 1, source.current);
      if (abortRef.current || token !== submission.current) return;

      if (outcome.kind === 'submitted') {
        trackAttempt('demo_video_submitted', 'simple', source.current, attemptsRef.current - 1);
        resetRetryUi();
        const id = String(outcome.data.video_id || outcome.data.task_id || outcome.data.id);
        beginPolling(id);
        return;
      }

      if (outcome.kind === 'failed') {
        finishSubmitError(outcome.code, outcome.detail);
        return;
      }

      // ── 上游免费队列饱和 / 限流：累计忙信号，决定下一跳节奏 ──
      const settings = fastSettingsRef.current;
      const waited = run.busyWaitedMs;
      const decision = noteBusyAndDecide(run, settings);
      setBusyStreak(run.busyStreak);

      if (decision.mode === 'exhausted') {
        const total = run.slowAttempts + run.fastAttempts;
        finishWithError(
          'queue_full',
          decision.reason === 'budget'
            ? t('errors.longTaskExpired', {
                minutes: clampLongTaskMinutes(fastSettingsRef.current.longTaskMinutes),
              })
            : `${t('errors.queueFullExhausted', { total: Math.max(total, SLOW_RETRY_MAX) })}\n${outcome.detail}`,
        );
        return;
      }

      if (decision.mode === 'fast') {
        setChainPending(false);
        setFastExpired(false);
        setFastRun({ startedAt: run.fastStartedAt, attempts: run.fastAttempts });
      } else {
        if (decision.reason === 'expired') {
          // 本轮到期：进入接力等待；距到期满 intervalMinutes 后的第一个忙信号自动开新一轮
          setFastRun(null);
          setFastExpired(true);
          setChainPending(true);
          setBusyStreak(0);
        }
        setSlowAttempt(run.slowAttempts);
      }

      // 长任务预算：只累计「排队等待」时长；渲染 / 分镜 / 配音 / 拼接不计入
      const delay = queueDelay(decision.intervalMs, attemptsRef.current, outcome.minimum, waited,
        (settings.longTask ? clampLongTaskMinutes(settings.longTaskMinutes) : 30) * 60_000);
      if (delay === null) return finishSubmitError('queue_full', outcome.detail);
      run.busyWaitedMs = waited + delay;
      setBusyWaitedMs(run.busyWaitedMs);
      minimumUntil.current = Date.now() + outcome.minimum;
      setDelaySeconds(Math.ceil(delay / 1000));
      await wait(delay);
      if (abortRef.current || token !== submission.current) return;
      setDelaySeconds(0);
      return submitLoop(payload);
    },
    [apiKey, beginPolling, finishSubmitError, finishWithError, lane, locale, resetRetryUi, t, wait],
  );

  /** 把参考音频输入收敛为合法 URL 列表（≤ 模型上限） */
  const collectAudioUrls = (): string[] =>
    audioSlots
      .map((slot) => slot.url.trim())
      .filter((u) => u.length > 0 && isHttpUrl(u))
      .slice(0, caps.maxRefAudios);

  /** 组装 /v1/videos 请求体（Agnes 2.5 或 Infistar 协议，由 lane 决定） */
  const buildSubmitPayload = (): Record<string, unknown> => buildVideoSubmitPayload({
    model: effectiveModel,
    prompt,
    mode,
    ratio,
    duration,
    refImages: refImages.map((i) => i.dataUrl),
    audios: collectAudioUrls(),
    firstFrame: frames[0]?.dataUrl,
    lastFrame: frames[1]?.dataUrl,
    lane,
    resolution,
  });

  /** 清空上一次运行的展示状态 */
  const resetRunState = () => {
    stopPolling();
    clearSleep();
    setStatus('submitting');
    setErrorMsg('');
    setErrorCode('');
    setProgress(0);
    setPollCount(0);
    setElapsedSeconds(0);
    setLastPollStatus('');
    setVideoId('');
    setCopied(false);
    resetRetryUi();
    runRef.current = { ...EMPTY_FAST_RETRY_RUN };
    attemptsRef.current = 0;
  };

  /** 生成前校验素材（对齐接口语义：reference 至少 1 图或 1 音频；keyframe 至少首帧） */
  const validateMaterials = (): boolean => {
    const showError = (code: string, msg: string) => { setStatus('error'); setErrorCode(code); setErrorMsg(msg); setVideoId(''); };
    const rawAudios = audioSlots.map((slot) => slot.url.trim()).filter(Boolean);
    if (rawAudios.some((u) => !isHttpUrl(u))) {
      showError('invalid_audio_url', t('video.audioUrlInvalid'));
      return false;
    }
    if (mode === 'image' && !refImages.length && !rawAudios.length) {
      showError('missing_ref_image', t('video.refImageRequired'));
      return false;
    }
    if (mode === 'keyframe' && !frames.length) {
      showError('missing_first_frame', t('video.keyframeRequired'));
      return false;
    }
    return true;
  };

  const handleGenerate = async () => {
    if (!prompt.trim() || !apiKey || locked.current || status === 'generating') return;

    if (lane === 'agnes' && rejectBlocked(apiKey, getAgnesBase(loadAgnesDomain()))) return;
    startTimeRef.current = Date.now();
    abortRef.current = false;

    if (!validateMaterials()) return;
    const payload = buildSubmitPayload();
    const signature = JSON.stringify(payload);
    source.current = previous.current === signature ? 'retry' : 'new';
    previous.current = signature;
    request.current = new AbortController();
    pollRetries.current = 0;
    locked.current = true;
    submission.current++;

    resetRunState();

    // 成功率分母：每次用户点击「生成」计入 1 次（只报枚举与布尔，不报 prompt 内容）
    trackGenerationStart({
      tab: 'simple',
      source: source.current,
      model: effectiveModel,
      mode,
      duration_s: Number(duration),
      ratio,
      has_ref_media:
        mode === 'image'
          ? refImages.length > 0 || audioSlots.some((s) => s.url.trim().length > 0)
          : frames.length > 0,
    });

    libraryItemIdRef.current = createLibraryItem({
      kind: 'simple',
      status: 'running',
      title: prompt.trim().slice(0, 100),
      prompt: prompt.trim().slice(0, 4000),
      model: effectiveModel,
      ratio,
      duration_s: Number(duration),
    }).id;

    await submitLoop(payload);
  };

  const handleReset = () => {
    submission.current++;
    locked.current = false;
    setDelaySeconds(0);
    request.current.abort();
    // 中止仍在进行的队列自动重试（W3）
    abortRef.current = true;
    clearSleep();
    stopPolling();
    setStatus('idle');
    setResultUrl('');
    setErrorMsg('');
    setErrorCode('');
    setProgress(0);
    setPollCount(0);
    setElapsedSeconds(0);
    setLastPollStatus('');
    setCopied(false);
    resetRetryUi();
    libraryItemIdRef.current = '';
  };

  /** 设置变更：持久化 + 供循环读取 */
  const handleFastSettingsChange = (next: FastRetrySettings) => {
    setFastSettings(next);
    fastSettingsRef.current = next;
    saveFastRetrySettings(next);
  };

  /** 一次性开启快速重试（未开自动时的手动入口，跳过剩余等待立即连打） */
  const handleStartFastRetry = () => {
    if (Date.now() < minimumUntil.current) return;
    const run = runRef.current;
    run.fastStartedAt = Date.now();
    run.fastAttempts = 0;
    run.autoOff = false;
    run.chainPending = false;
    run.chainStartedAt = 0;
    run.rounds += 1;
    setChainPending(false);
    setFastExpired(false);
    setFastRun({ startedAt: run.fastStartedAt, attempts: 0 });
    clearSleep();
  };

  /** 停止快速重试（本轮不再被自动模式拉起，接力也一并停止） */
  const handleStopFastRetry = () => {
    const run = runRef.current;
    run.fastStartedAt = 0;
    run.fastAttempts = 0;
    run.busyStreak = 0;
    run.autoOff = true;
    run.chainPending = false;
    run.chainStartedAt = 0;
    setFastRun(null);
    setBusyStreak(0);
    setFastExpired(false);
    setChainPending(false);
  };

  // W6：从 ?video_id=xxx 恢复轮询 —— 错误面板「稍后查看结果」链接指向此处，纯前端，无需后端
  useEffect(() => {
    if (resumeCheckedRef.current) return;
    if (typeof window === 'undefined' || !apiKey) return;
    resumeCheckedRef.current = true;

    const id = new URLSearchParams(window.location.search).get('video_id');
    if (!id || (lane === 'agnes' && rejectBlocked(apiKey, getAgnesBase(loadAgnesDomain())))) return;
    source.current = 'resume';
    request.current = new AbortController();
    locked.current = true;
    setVideoId(id);
    // 复用作品库里已有的记录（避免每次刷新恢复都新增一条）
    const existing = loadLibraryItems().find((i) => i.videoId === id);
    libraryItemIdRef.current = existing?.id ?? createLibraryItem({
      kind: 'simple',
      status: 'running',
      title: id,
      model: effectiveModel,
      ratio,
      duration_s: Number(duration),
      videoId: id,
    }).id;
    setStatus('generating');
    startTimeRef.current = Date.now();
    lastApiStatusRef.current = 'pending';
    lastProgressRef.current = 0;
    elapsedTimerRef.current = setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startTimeRef.current) / 1000));
    }, 1000);
    // 刷新后恢复轮询也计一次任务级 start（source=resume），避免 success 有分子没分母
    trackGenerationStart({
      tab: 'simple',
      model: effectiveModel,
      mode,
      duration_s: Number(duration),
      ratio,
      source: 'resume',
    });
    pollStatus(id);
  }, [apiKey, lane, duration, mode, effectiveModel, pollStatus, ratio]);

  const handleCopyVideoId = async () => {
    if (!videoId) return;
    try {
      await navigator.clipboard.writeText(videoId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板不可用（非 HTTPS / 权限拒绝）时忽略，ID 仍在页面上可手动复制
    }
  };

  const isBusy = status === 'submitting' || status === 'generating';
  const nowTick = tick || Date.now();
  const remainingMs = fastRun
    ? fastRetryRemainingMs(fastRun.startedAt, fastMinutes, nowTick)
    : 0;
  const chainRemainingMsValue = chainPending
    ? fastRetryChainRemainingMs(runRef.current.chainStartedAt, fastSettings.intervalMinutes, nowTick)
    : 0;
  const longTaskLeftMs = longTaskRemainingMs(runRef.current, fastSettings);
  const longTaskOn = fastSettings.longTask === true;

  const resolveRetryPhase = (): FastRetryPhase => {
    if (fastRun) return 'active';
    return isFastRetryAvailable({ ...runRef.current, busyStreak }, fastSettings)
      ? 'available'
      : 'idle';
  };
  const retryPhase = resolveRetryPhase();

  const retryLoadingLabel = (): string => {
    if (fastRun) {
      return t('errors.fastRetryActive', {
        n: fastRun.attempts,
        x: formatRemaining(remainingMs),
      });
    }
    if (chainPending) {
      return t('errors.fastRetryChainWait', {
        x: formatRemaining(chainRemainingMsValue),
        round: (runRef.current.rounds || 0) + 1,
      });
    }
    if (longTaskOn && busyWaitedMs > 0) {
      return t('errors.longTaskActive', {
        waited: formatRemaining(busyWaitedMs),
        left: formatRemaining(longTaskLeftMs),
      });
    }
    if (slowAttempt > 0) {
      return t('errors.queueFull', { current: slowAttempt, total: SLOW_RETRY_MAX });
    }
    return t('video.submitting');
  };

  const updateAudioUrl = (id: string, value: string) => {
    setAudioSlots((prev) => prev.map((slot) => (slot.id === id ? { ...slot, url: value } : slot)));
  };

  return (
    <div className="space-y-5">
      {/* 模型选择（参考源项目：选模型阶段差异说明）。
          付费档的模型在「模型档位」面板里选（可填任意 Infistar 模型 ID），
          这里只做只读展示，避免两处下拉各说一套。 */}
      {lane === 'infistar' ? (
        <div className="rounded-xl border border-rule bg-paper-3/50 px-3 py-2.5">
          <span className="block text-sm font-medium text-ink-2">{t('video.model')}</span>
          <span className="mt-0.5 block font-mono text-xs text-ink">{effectiveModel}</span>
          <span className="mt-0.5 block text-[11px] text-muted">{t('lane.paidModelHint')}</span>
        </div>
      ) : (
        <ModelPicker value={model} onChange={handleModelChange} disabled={isBusy} />
      )}

      {/* 生成模式：文生视频 / 图生视频（多图参考） / 首尾帧 */}
      <SelectorGroup
        label={t('video.mode')}
        options={modeOptions}
        value={mode}
        onChange={setMode}
        disabled={isBusy}
      />

      {mode === 'image' && (
        <div className="space-y-4">
          <RefImagesInput
            label={t('video.refImage')}
            items={refImages}
            max={caps.maxRefImages}
            onAdd={(items) => setRefImages((prev) => [...prev, ...items].slice(0, caps.maxRefImages))}
            onRemove={(index) => setRefImages((prev) => prev.filter((_, i) => i !== index))}
            disabled={isBusy}
            hint={t('video.refImagesHint', { max: caps.maxRefImages })}
          />

          {/* 参考音频：仅接受公开 http(s) URL，上游 ≤3 段 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-ink-2">{t('video.audioUrls')}</span>
              {audioSlots.length < caps.maxRefAudios && !isBusy && (
                <button
                  type="button"
                  onClick={() => setAudioSlots((prev) => [...prev, newAudioSlot()])}
                  className="text-xs text-accent hover:text-ink transition-colors"
                >
                  + {t('video.addAudio')}
                </button>
              )}
            </div>
            {audioSlots.map((slot, index) => (
              <div key={slot.id} className="flex items-center gap-2">
                <input
                  type="url"
                  value={slot.url}
                  disabled={isBusy}
                  onChange={(e) => updateAudioUrl(slot.id, e.target.value)}
                  placeholder="https://..."
                  aria-label={`${t('video.audioUrls')} ${index + 1}`}
                  className="flex-1 min-w-0 px-3 py-2 text-sm rounded-lg bg-paper border border-rule text-ink placeholder:text-muted focus:border-accent outline-none disabled:opacity-50"
                />
                {audioSlots.length > 1 && !isBusy && (
                  <button
                    type="button"
                    onClick={() => setAudioSlots((prev) => prev.filter((item) => item.id !== slot.id))}
                    aria-label={`${t('video.clearImage')} ${index + 1}`}
                    className="text-xs text-muted hover:text-danger transition-colors"
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
            <p className="text-xs text-muted">{t('video.audioUrlHint', { max: caps.maxRefAudios })}</p>
          </div>
        </div>
      )}

      {mode === 'keyframe' && (
        <RefImagesInput
          label={t('video.refImage')}
          items={frames}
          max={2}
          onAdd={(items) => setFrames((prev) => [...prev, ...items].slice(0, 2))}
          onRemove={(index) => setFrames((prev) => prev.filter((_, i) => i !== index))}
          disabled={isBusy}
          hint={t('video.keyframeHint')}
          slotLabels={[t('video.firstFrame'), t('video.lastFrame')]}
        />
      )}

      <PromptInput
        value={prompt}
        onChange={setPrompt}
        disabled={isBusy}
        placeholderKey="video.promptPlaceholder"
        suggestions={samplePrompts}
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {lane === 'infistar' ? (
          <div>
            <span className="block text-sm font-medium text-ink-2">{t('video.duration')}</span>
            <input
              type="number"
              min={1}
              max={60}
              step={1}
              value={duration}
              disabled={isBusy}
              onChange={(e) => setDuration(e.target.value)}
              className="mt-1.5 w-full px-3 py-2 text-sm rounded-lg bg-paper border border-rule text-ink placeholder:text-muted focus:border-accent outline-none disabled:opacity-50"
            />
          </div>
        ) : (
          <SelectorGroup
            label={t('video.duration')}
            options={durationOptions}
            value={duration}
            onChange={setDuration}
            disabled={isBusy}
          />
        )}
        <SelectorGroup
          label={t('video.ratio')}
          options={ratioOptions}
          value={ratio}
          onChange={setRatio}
          disabled={isBusy}
        />
      </div>

      {/* v8.6：Infistar 各模型分辨率口径不同（720p / 480p / 768p / 1920*1080…），
          改为自由输入，由上游按所选模型判定；空值回退 720p。 */}
      {lane === 'infistar' && (
        <div>
          <span className="block text-sm font-medium text-ink-2">{t('video.resolution')}</span>
          <input
            type="text"
            value={resolution}
            disabled={isBusy}
            onChange={(e) => setResolution(e.target.value)}
            placeholder="720p / 1080p / 480p / 768p / 2k / 1920*1080"
            aria-label={t('video.resolution')}
            className="mt-1.5 w-full px-3 py-2 text-sm rounded-lg bg-paper border border-rule text-ink placeholder:text-muted focus:border-accent outline-none disabled:opacity-50"
          />
        </div>
      )}

      {/* keyframe 模式比例由首帧决定：上游拒绝 aspect_ratio，必须提前讲清，
          否则用户选了竖屏却拿到方形成片会以为是 bug（历史投诉即此）。 */}
      {mode === 'keyframe' && (
        <p className="text-xs text-warning/90 leading-relaxed">
          {t('video.keyframeRatioHint')}
        </p>
      )}

      <div ref={stageRef} className="space-y-5 scroll-mt-24">
      {/* 等待期：说明必须保持标签页打开、前端 JS 依赖与自托管入口 */}
      {status === 'generating' && <WaitingNotice />}
      {status === 'submitting' && delaySeconds > 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-ink-2">
          <span>{studio('keyCheck.queue', { seconds: delaySeconds })}</span>
          <button type="button" className="underline" onClick={() => {
            updateLibraryItem(libraryItemIdRef.current, { status: 'error', errorCode: 'aborted' });
            trackAttempt('queue_cancel', 'simple', source.current);
            handleReset();
          }}>{studio('cancel')}</button>
          {onImage && <button type="button" className="underline" onClick={() => {
            trackAttempt('queue_to_image_click', 'simple', source.current);
            onImage();
          }}>{studio('keyCheck.image')}</button>}
        </div>
      )}

      {/* 快速重试 + 长任务：前者决定「多久打一次」，后者决定「总共等多久」 */}
      <FastRetryControl
        settings={fastSettings}
        onSettingsChange={handleFastSettingsChange}
        phase={retryPhase}
        attempts={fastRun?.attempts ?? 0}
        remainingMs={remainingMs}
        chainPending={chainPending}
        chainRemainingMs={chainRemainingMsValue}
        round={runRef.current.rounds || 0}
        busyWaitedMs={busyWaitedMs}
        longTaskRemainingMs={longTaskLeftMs}
        onStart={handleStartFastRetry}
        onStop={handleStopFastRetry}
        disabled={status === 'generating'}
      />

      {fastExpired && !chainPending && status === 'submitting' && (
        <p className="text-xs text-muted text-center">{t('errors.fastRetryExpired')}</p>
      )}

      {status !== 'completed' && status !== 'generating' && (
        <>
          {!apiKey && (
            <div className="rounded-xl border border-accent/25 bg-accent/5 p-3 space-y-2 text-center">
              <p className="text-sm text-ink-2">{t('apiKey.noKeyTitle')}</p>
              <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
                <button
                  type="button"
                  onClick={() => {
                    trackApiKeyPanelFocus({ tab: 'simple' });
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
            loading={status === 'submitting'}
            disabled={!prompt.trim() || !apiKey}
            label={t('video.generate')}
            loadingLabel={retryLoadingLabel()}
          />
          <p className="text-xs text-muted text-center">
            <svg className="inline w-3.5 h-3.5 me-1 -mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            {t('video.timeHint')}
          </p>
        </>
      )}

      {status === 'generating' && (
        <ProgressBar
          progress={progress}
          estimatedMinutes={Number(duration) || 5}
          pollCount={pollCount}
          elapsedSeconds={elapsedSeconds}
          lastPollStatus={lastPollStatus}
        />
      )}

      {status === 'completed' && resultUrl && (
        <MediaPreview
          type="video"
          url={resultUrl}
          apiKey={apiKey}
          onRegenerate={handleReset}
          // W4：2.5 系列 9:16 上游产物画面躺倒（容器 720×1280、无 rotation 元数据）
          orientationHint={ratio === '9:16'}
        />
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
              {/* W6：失败后保留 video_id，用户可复制并稍后回查终态 */}
              {videoId && (
                <div className="pt-1.5 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-danger/70 font-mono break-all">{videoId}</span>
                    <button
                      type="button"
                      onClick={handleCopyVideoId}
                      className="text-xs text-accent hover:text-ink transition-colors"
                    >
                      {copied ? t('copied') : t('errors.copyVideoId')}
                    </button>
                  </div>
                  <a
                    target="_blank" rel="noopener noreferrer" href={`?tab=simple&video_id=${encodeURIComponent(videoId)}`}
                    className="inline-block text-xs text-accent hover:text-ink transition-colors underline underline-offset-2"
                  >
                    {t('errors.checkLater')}
                  </a>
                </div>
              )}
            </div>
          </div>
          <button onClick={handleReset} className="mt-3 text-sm text-accent hover:text-ink transition-colors">
            {t('retry')}
          </button>
        </div>
      )}
      </div>
    </div>
  );
}
