/**
 * 模型档位（Lane）：免费档 Agnes / 付费档 Infistar
 * ─────────────────────────────────────────────────────────────
 * 口径（与 docs/plans/infistar-integration.md §二 一致）：
 * - Agnes = 基础免费档，默认档，行为与接入付费档之前完全一致；
 * - Infistar = 可选付费档，**第三方付费服务**，需用户自备 API Key、按量计费；
 * - 两档共用同一套端点形状与交互，切档只换 base_url / Key / 模型名；
 * - 切档**不**改变任务流程、按钮与参数面板，也不影响免费档可用性。
 *
 * 本文件只做「档位状态 + 存储 + 地址解析」，不发请求；所有网络调用点
 * （api-client / chat-api / video-api / 各面板）从这里取 base 与模型。
 *
 * ⚠️ 位于 studio-core/：只用相对路径 import、不含任何密钥。
 */

export type LaneId = 'agnes' | 'infistar';

export interface LaneMeta {
  id: LaneId;
  /** 是否第三方付费档（UI 必须显式标注） */
  paid: boolean;
  /** i18n key（studio 命名空间） */
  labelKey: string;
  tagKey: string;
  descKey: string;
}

export const LANES: LaneMeta[] = [
  { id: 'agnes', paid: false, labelKey: 'lane.freeName', tagKey: 'lane.freeTag', descKey: 'lane.freeDesc' },
  { id: 'infistar', paid: true, labelKey: 'lane.paidName', tagKey: 'lane.paidTag', descKey: 'lane.paidDesc' },
];

export const DEFAULT_LANE: LaneId = 'agnes';

/** Infistar 网关地址（不含 /v1；各调用点沿用既有 `/v1/...` 路径）。
 *  **默认全球站**（.ai）：面向海外用户更稳；国内网络不佳时可切到 .cc。 */
export const INFISTAR_BASE_OPTIONS = ['https://infistar.ai', 'https://infistar.cc'] as const;
export const DEFAULT_INFISTAR_BASE = INFISTAR_BASE_OPTIONS[0];

/**
 * 专属注册链接（唯一对外导流地址）。
 *
 * **任何**指向 Infistar 的可点击链接都必须用它——不出现 `https://infistar.cc`
 * 这类裸域名导流，否则归因失效、用户也拿不到赠送额度。`aff` / `ref_source`
 * 参数原样保留，不做改写。
 */
export const INFISTAR_REGISTER_URL =
  'https://www.infistar.cc/register?aff=QKXYFA2A&ref_source=link';

const LANE_STORAGE_KEY = 'agnes_model_lane';
const KIND_PROVIDER_STORAGE = 'agnes_kind_providers';
const INFISTAR_KEY_STORAGE = 'infistar_api_key';
const INFISTAR_BASE_STORAGE = 'infistar_base_url';
const INFISTAR_MODEL_STORAGE = 'infistar_models';

/** 首期精选模型（下拉开箱内容；用户也可自行填入其他模型 ID）。
 *  2026-12-24：并入 Infistar 官方推荐的 8 个模型并置顶（转化优化，配套文档
 *  /guides/infistar-paid-models）；每类仍控制在 5 个，避免选择过载。
 *  与工具本体 core/config.py 的 INFISTAR_MODEL_PRESETS 保持一致。 */
export const INFISTAR_MODEL_PRESETS: Record<'text' | 'image' | 'video', string[]> = {
  text: ['deepseek-v4.1-flash', 'gemini-3.6-flash', 'gpt-5-mini', 'claude-sonnet-5', 'gemini-3-flash'],
  image: ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gemini-3.1-flash-lite-image', 'gpt-image-2', 'doubao-seedream-5-0-flash'],
  video: ['doubao-seedance-2.0-mini', 'wan3.0-video', 'happywan', 'jimeng-video-3.0', 'minimax-h3'],
};

/** 默认模型与推荐对齐（2026-12-24）：图像用按张计费的 flare（批量分镜最省），
 *  视频用原生 /v1/videos 端点的 seedance-mini（能力矩阵已确认端点形状）。 */
export const INFISTAR_DEFAULT_MODELS: Record<'text' | 'image' | 'video', string> = {
  text: 'deepseek-v4.1-flash',
  image: 'gpt-image-2.5-flare',
  video: 'doubao-seedance-2.0-mini',
};

function safeGet(key: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function safeSet(key: string, value: string): void {
  if (typeof window === 'undefined') return;
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    /* 隐私模式下写入失败：本次会话仍可用，仅不持久化 */
  }
}

export type ModelKind = 'text' | 'image' | 'video';
export type KindProviders = Record<ModelKind, LaneId>;

const DEFAULT_KIND_PROVIDERS: KindProviders = { text: 'agnes', image: 'agnes', video: 'agnes' };

/**
 * 三类各自的供应商（v8.5：与工具本体同构——文本/图像/视频可分别选免费或付费）。
 * 缺省全 agnes；旧用户只有全局 lane，此时按 lane 展开（一次性）。
 */
export function loadKindProviders(): KindProviders {
  const raw = safeGet(KIND_PROVIDER_STORAGE);
  if (!raw) {
    // 兼容：没有 per-kind 记录时，按旧的全局 lane 展开
    const legacy = loadLane();
    return { text: legacy, image: legacy, video: legacy };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<KindProviders>;
    const out = { ...DEFAULT_KIND_PROVIDERS };
    (['text', 'image', 'video'] as const).forEach((k) => {
      if (parsed[k] === 'infistar' || parsed[k] === 'agnes') out[k] = parsed[k] as LaneId;
    });
    return out;
  } catch {
    return { ...DEFAULT_KIND_PROVIDERS };
  }
}

export function saveKindProviders(next: KindProviders): void {
  safeSet(KIND_PROVIDER_STORAGE, JSON.stringify(next));
  notifyLaneChange(next);
}

/** 设置某一类的供应商 */
export function setKindProvider(kind: ModelKind, provider: LaneId): KindProviders {
  const next = { ...loadKindProviders(), [kind]: provider };
  saveKindProviders(next);
  return next;
}

/** 该类是否走付费档 */
export function usesInfistar(kind: ModelKind): boolean {
  return loadKindProviders()[kind] === 'infistar';
}

/** 一键把三类全部切回免费 */
export function resetAllToFree(): KindProviders {
  saveKindProviders({ ...DEFAULT_KIND_PROVIDERS });
  saveLane('agnes');
  return { ...DEFAULT_KIND_PROVIDERS };
}

export function loadLane(): LaneId {
  const saved = safeGet(LANE_STORAGE_KEY);
  return saved === 'infistar' ? 'infistar' : DEFAULT_LANE;
}

/** 广播「供应商 / 模型配置变了」——同页靠自定义事件，跨标签靠 storage 事件 */
function notifyLaneChange(detail?: unknown): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('agnes-lane-change', { detail }));
}

export function saveLane(id: LaneId): void {
  safeSet(LANE_STORAGE_KEY, id === 'infistar' ? 'infistar' : '');
  notifyLaneChange(id);
}

export function loadInfistarKey(): string {
  return safeGet(INFISTAR_KEY_STORAGE);
}

export function saveInfistarKey(key: string): void {
  safeSet(INFISTAR_KEY_STORAGE, key.trim());
  notifyLaneChange();
}

export function loadInfistarBase(): string {
  return safeGet(INFISTAR_BASE_STORAGE) || DEFAULT_INFISTAR_BASE;
}

export function saveInfistarBase(base: string): void {
  const value = base.trim().replace(/\/+$/, '');
  safeSet(INFISTAR_BASE_STORAGE, value && value !== DEFAULT_INFISTAR_BASE ? value : '');
  notifyLaneChange();
}

export function loadInfistarModels(): Record<'text' | 'image' | 'video', string> {
  const raw = safeGet(INFISTAR_MODEL_STORAGE);
  const out = { ...INFISTAR_DEFAULT_MODELS };
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    (['text', 'image', 'video'] as const).forEach((kind) => {
      const v = (parsed[kind] || '').trim();
      if (v) out[kind] = v;
    });
  } catch {
    /* 损坏的存储值忽略，回退默认 */
  }
  return out;
}

export function saveInfistarModels(models: Partial<Record<'text' | 'image' | 'video', string>>): void {
  const merged = { ...loadInfistarModels(), ...models };
  safeSet(INFISTAR_MODEL_STORAGE, JSON.stringify(merged));
  // 必须广播：各面板（VideoPanel / ImagePanel）在变更后重读 laneModel()，
  // 否则改了模型下拉仍按旧值出片，表现为「改了没用」。
  notifyLaneChange();
}

/** Agnes 免费档各类型的默认模型（唯一出处：设置面板展示与各面板取用共用）。
 *  文本默认对齐工具本体 core/config.py::DEFAULT_TEXT_MODEL = agnes-3.0-flash
 *  （agnes-2.5-flash 已于 2026-11-30 下线；agnes-3.1-flash 灰度中，默认仍用 3.0）。 */
export const AGNES_DEFAULT_MODELS: Record<ModelKind, string> = {
  text: 'agnes-3.0-flash',
  image: 'agnes-image-2.5-flash',
  video: 'agnes-video-2.5-flash',
};

export interface EffectiveModel {
  kind: ModelKind;
  /** 实际生效的模型 ID */
  model: string;
  /** 该模型来自哪个供应商 */
  provider: LaneId;
  /** 是否付费（Infistar 一律付费；Agnes 侧由调用方按能力表补充） */
  paid: boolean;
}

/**
 * 返回三类模型**当前实际生效**的配置。
 *
 * 供设置面板顶部「当前生效」区展示——用户改完模型能立刻看到结果，
 * 而不是只能从下拉里猜。与各面板实际取值的口径完全一致：
 * - provider = infistar → 用 Infistar 设置里选的模型；
 * - provider = agnes → 用 Agnes 默认模型。
 */
export function effectiveModels(): EffectiveModel[] {
  const providers = loadKindProviders();
  return (['text', 'image', 'video'] as const).map((kind) => {
    const provider = providers[kind];
    const paid = provider === 'infistar';
    const model = paid ? laneModel(kind, provider) : AGNES_DEFAULT_MODELS[kind];
    return { kind, model, provider, paid };
  });
}

/** 当前档位下某一类型应使用的模型 ID */
export function laneModel(kind: ModelKind, lane?: LaneId): string {
  const target = lane ?? loadKindProviders()[kind];
  if (target === 'infistar') return loadInfistarModels()[kind];
  return '';
}

/** 付费档是否已具备可用条件（有 Key 即可；连通性由「测试连接」判定） */
export function isInfistarReady(): boolean {
  return !!loadInfistarKey();
}

/** 当前档位是否可发请求（免费档永远可用） */
export function isLaneUsable(lane: LaneId = loadLane()): boolean {
  return lane !== 'infistar' || isInfistarReady();
}

/** 当前档位使用的 API Key（付费档不回落到 Agnes Key） */
export function laneApiKey(agnesKey: string, lane: LaneId = loadLane()): string {
  return lane === 'infistar' ? loadInfistarKey() : agnesKey;
}

/**
 * 付费档 base（不含 /v1）。仅付费档使用——Agnes 档的地址由
 * `api-domains.ts` 的域名选择与故障转移负责，两者不混用。
 */
export function infistarBase(): string {
  return loadInfistarBase();
}

/** 订阅档位变化（同页自定义事件 + 跨标签 storage 事件），返回取消订阅函数 */
export function subscribeLane(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = () => onChange();
  window.addEventListener('agnes-lane-change', handler);
  window.addEventListener('storage', handler);
  return () => {
    window.removeEventListener('agnes-lane-change', handler);
    window.removeEventListener('storage', handler);
  };
}
