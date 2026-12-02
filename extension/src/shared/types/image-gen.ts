/**
 * 商品图 AI 重新生成：公共类型与默认配置。
 *
 * 设计要点：
 * - 扩展只对接一种「通用图片接口规范」（见 modules/image-gen/protocol.ts），
 *   多渠道聚合（Gemini / OpenAI / 中转站…）由外部网关（如本机 Sub2API）负责；
 * - 生成与替换解耦：这里只负责产出图片，是否写回妙手由页面侧在用户确认后执行；
 * - 任务元数据进 chrome.storage.local，图片字节进 IndexedDB（base64 很大，避免撑爆 quota）。
 */

/** 任务状态：queued→running→done/failed；cancelled 为用户主动放弃 */
export type ImageGenStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/**
 * 生成通道：
 * - sub2api：Sub2API 网关（OpenAI Images 规范）；
 * - gpt-chart：GPTChart2API 网关（OpenAI Images 规范）；
 * - flow-web：Google Flow 网页桥接（独立协议）。
 * 前三类走同一套 OpenAI Images 协议（见 protocol.ts），仅地址/Key/模型不同。
 */
export type ImageGenApiMode = 'sub2api' | 'gpt-chart' | 'flow-web';

/** 单个生成渠道的预设（切换即套用，用户仍可在小窗里微调） */
export interface ImageGenChannelPreset {
  mode: ImageGenApiMode;
  /** 下拉里的展示名 */
  label: string;
  base_url: string;
  api_key: string;
  model: string;
  /** 是否为 Flow 网页桥接（决定是否显示项目地址、是否串行出图） */
  isFlow: boolean;
}

/**
 * 生成渠道预设表。
 * sub2api 复用本地翻译网关（127.0.0.1:8090/v1）同一枚 sk- Key；
 * gpt-chart 的 Key 由用户在面板里填写；flow-web 是本地桥接服务。
 */
export const IMAGE_GEN_CHANNELS: readonly ImageGenChannelPreset[] = [
  {
    mode: 'sub2api',
    label: 'Sub2API（OpenAI 兼容）',
    base_url: 'http://127.0.0.1:8090/v1',
    api_key: 'sk-c148396907f1d5e2bac153cb6fda46e3d7d33f7bc1c7e482927920464283f06d',
    model: 'gpt-image-1',
    isFlow: false,
  },
  {
    mode: 'gpt-chart',
    label: 'GPTChart2API',
    // 实测服务为 chatgpt2api v1.8.0，OpenAI 兼容端点在 /v1 前缀下（/v1/images/generations 等）
    base_url: 'http://127.0.0.1:8000/v1',
    api_key: '',
    model: 'gpt-image-2',
    isFlow: false,
  },
  {
    mode: 'flow-web',
    label: 'Google Flow 网页桥接',
    base_url: 'http://127.0.0.1:8001/api/v1',
    api_key: 'etm-flow-09a61c95c4bbea322e44901f',
    model: '',
    isFlow: true,
  },
];

/** 按模式取渠道预设 */
export function channelForMode(mode: ImageGenApiMode): ImageGenChannelPreset | undefined {
  return IMAGE_GEN_CHANNELS.find((channel) => channel.mode === mode);
}

/**
 * 图片生成配置。
 * sub2api / gpt-chart：base_url / api_key 留空时套用对应渠道预设；
 * flow-web：base_url 指向 Flow 桥接服务，api_key 即桥接的 X-Flow-Token。
 */
export interface ImageGenConfig {
  api_mode: ImageGenApiMode;
  /** 网关地址（带 /v1）或 Flow 桥接地址 */
  base_url: string;
  api_key: string;
  /** 网关侧的模型/渠道名；Flow 通道忽略此项 */
  model: string;
  /** 默认画面比例 */
  aspect_ratio: string;
  timeout_ms: number;
  /** Flow 项目地址；留空用桥接服务里的默认项目 */
  flow_project_url?: string;
}

/** 可选画面比例 */
export const IMAGE_ASPECT_RATIOS = ['1:1', '3:4', '4:3', '9:16', '16:9'] as const;

/**
 * 默认走本机 Google Flow 桥接（AI_Creative_Product_Factory 的 /api/v1/flow/image）。
 * 令牌只用于本机回环鉴权，可在「生成源设置」里覆盖；切回统一网关改 api_mode 即可。
 */
export const DEFAULT_IMAGE_GEN_CONFIG: ImageGenConfig = {
  api_mode: 'flow-web',
  base_url: 'http://127.0.0.1:8001/api/v1',
  api_key: 'etm-flow-09a61c95c4bbea322e44901f',
  model: 'gpt-image-2',
  aspect_ratio: '1:1',
  timeout_ms: 120_000,
  flow_project_url: '',
};

/** 一条生成任务（元数据） */
export interface ImageGenTask {
  id: string;
  model: string;
  prompt: string;
  aspect_ratio: string;
  /** 提交时的原图 URL（用于生成参考图） */
  ref_url: string;
  /** 槽位类型：主图 / SKU 图 / 描述图 */
  slot_kind?: ImageGenSlotKind;
  /** 图片在所属列表中的位置（0 起） */
  slot_index: number;
  /** 发起页地址（妙手编辑页） */
  page_url: string;
  status: ImageGenStatus;
  created_at: number;
  updated_at: number;
  attempts: number;
  error?: string;
  /** 成功后的结果元信息，字节存 IndexedDB */
  result?: { mime: string; bytes: number };
}

/** 生成结果（IndexedDB 记录） */
export interface ImageGenResult {
  id: string;
  mime: string;
  base64: string;
}

/** 图片槽位类型（与页面三类图源对应：产品图 / SKU 图 / 描述图） */
export type ImageGenSlotKind = 'product' | 'sku' | 'desc';
