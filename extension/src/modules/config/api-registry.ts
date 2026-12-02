/**
 * 外部接口配置注册表（唯一事实来源）
 *
 * 管理台「接口配置」页只渲染这里声明的条目，避免出现「某处能配、某处看不到」。
 * 新增一个外部依赖时，先在这里登记：地址、模型/凭证、使用模块、配置存放位置。
 */
import type {
  LlmConfig,
  LocalizationLlmConfig,
  MiaoshouOpenApiConfig,
  OpportunityConfig,
} from '@/shared/types/opportunity';

/** 分组 */
export type ApiGroup = 'llm' | 'miaoshou' | 'platform' | 'server';

/** 分组标题 */
export const API_GROUP_LABELS: Record<ApiGroup, string> = {
  llm: '本地 / 远程模型（LLM）',
  miaoshou: '妙手 ERP',
  platform: '采集平台（页面登录态）',
  server: '业务服务端',
};

/** 单条接口 */
export interface ApiCatalogEntry {
  id: string;
  group: ApiGroup;
  /** 接口名称 */
  label: string;
  /** 实际请求地址 */
  baseUrl: string;
  /** 使用的模型（LLM 类） */
  model?: string;
  /** 凭证说明（只描述状态，不展示密文） */
  credential?: string;
  /** 使用该接口的模块（页面上逐个展示） */
  usedBy: string[];
  /** 配置存放位置（chrome.storage key / 常量 / 登录态） */
  configPath: string;
  /** 是否可在「接口配置」页直接编辑 */
  editable: boolean;
  /** 是否已配置 */
  configured: boolean;
  /** 备注（限制、约定） */
  note?: string;
}

/** 注册表输入（由页面从 storage 读出后传入，保持本模块纯函数） */
export interface ApiCatalogInput {
  llm: LlmConfig;
  localization: LocalizationLlmConfig;
  openapi: MiaoshouOpenApiConfig;
  opportunity: Pick<OpportunityConfig, 'submitMode' | 'headerPolicy' | 'dailyQuota'>;
  /** 正式 / 开发 */
  serverEnv: 'prod' | 'dev';
  /** 当前生效的业务服务端地址 */
  serverUrl: string;
}

/** 妙手 Web 内部接口基址（页面同源） */
export const MIAOSHOU_WEB_ORIGIN = 'https://erp.91miaoshou.com';

/** 平台站点 */
export const ECHOTIK_ORIGIN = 'https://echotik.live';
export const FASTMOSS_ORIGIN = 'https://www.fastmoss.com';

/**
 * 构造接口清单
 * @param input 当前生效配置
 */
export function buildApiCatalog(input: ApiCatalogInput): ApiCatalogEntry[] {
  const llmReady = Boolean(input.llm.base_url.trim() && input.llm.model.trim());
  const localizeReady = Boolean(input.localization.base_url.trim());
  const openApiReady = Boolean(
    input.openapi.app_key.trim() && input.openapi.app_secret.trim(),
  );
  // 未配置时给出占位文案，避免总览里出现空白地址
  const llmBase = input.llm.base_url.trim() || '（未配置）';
  const localizeBase = input.localization.base_url.trim() || '（未配置）';
  return [
    {
      id: 'llm.score',
      group: 'llm',
      label: 'LLM 打分 / 二次复核',
      baseUrl: llmBase,
      model: input.llm.model,
      usedBy: ['商机提报（候选打分、二段复核）', '跨类目选品（轻小件判断）'],
      configPath: 'llm_config（base_url / model）',
      editable: true,
      configured: llmReady,
      note: `超时 ${input.llm.timeout_ms} ms`,
    },
    {
      id: 'llm.embed',
      group: 'llm',
      label: '向量聚类 / 候选召回（embedding）',
      baseUrl: llmBase,
      model: input.llm.embed_model,
      usedBy: ['商机提报（方向簇聚类、候选向量召回）'],
      configPath: 'llm_config.embed_model',
      editable: true,
      configured: Boolean(input.llm.base_url.trim() && input.llm.embed_model.trim()),
      note: '不可用时自动降级为词法聚类',
    },
    {
      id: 'llm.translate',
      group: 'llm',
      label: '商品本地化 / 类目适配',
      baseUrl: localizeBase,
      model: input.localization.model || '（自动选择）',
      usedBy: ['商品本地化（标题/描述/SKU 翻译）', '编辑页类目适配'],
      configPath: 'localization_config',
      editable: true,
      configured: localizeReady,
      note: `${input.localization.api_mode === 'openai' ? 'OpenAI 兼容' : 'Ollama'} 协议，超时 ${input.localization.timeout_ms} ms`,
    },
    {
      id: 'miaoshou.openapi',
      group: 'miaoshou',
      label: '妙手开放平台（AppKey）',
      baseUrl: input.openapi.base_url,
      credential: openApiReady ? `AppKey 已配置（${input.openapi.site}）` : '未配置 AppKey',
      usedBy: ['可提报店铺列表', '站点类目树'],
      configPath: 'miaoshou_openapi_config',
      editable: true,
      configured: openApiReady,
      note: '没有开放接口的操作用量会自动回落到页面桥',
    },
    {
      id: 'miaoshou.web',
      group: 'miaoshou',
      label: '妙手 ERP 内部接口（页面同源）',
      baseUrl: `${MIAOSHOU_WEB_ORIGIN}/api`,
      credential: '浏览器登录态 Cookie（HttpOnly，不读取不导出）',
      usedBy: [
        '商机提报（店铺/商机/详情/可提报商品/记录）',
        '店铺商品库同步（searchItemList / 状态计数）',
        '商机中心同步（热词/高潜力/热销）',
      ],
      configPath: '固定同源地址，无需配置',
      editable: false,
      configured: true,
      note: '客户端限速 1 QPS + 抖动，提交不重试',
    },
    {
      id: 'miaoshou.submit',
      group: 'miaoshou',
      label: '妙手提报写入（submitOpportunityItem）',
      baseUrl: `${MIAOSHOU_WEB_ORIGIN}/api/platform/tiktok/item/opportunity/submitOpportunityItem`,
      credential: '同上（页面登录态）',
      usedBy: ['商机提报（live 模式）'],
      configPath: 'opportunity_config（submitMode / headerPolicy / dailyQuota）',
      editable: true,
      configured: true,
      note: `当前模式 ${input.opportunity.submitMode ?? 'dry-run'}，写入头策略 ${input.opportunity.headerPolicy ?? 'none'}，每日上限 PRODUCT ${
        input.opportunity.dailyQuota?.PRODUCT ?? 5
      } / KEYWORD ${input.opportunity.dailyQuota?.KEYWORD ?? 10}`,
    },
    {
      id: 'server.api',
      group: 'server',
      label: '业务服务端（FastAPI）',
      baseUrl: input.serverUrl,
      credential: 'Bearer 激活认证码',
      usedBy: ['快照/批次/任务', '提报台账回传', '客户端设置与心跳', '商品列表/历史榜单'],
      configPath: `server_env（当前 ${input.serverEnv === 'dev' ? '开发' : '正式'}）`,
      editable: false,
      configured: Boolean(input.serverUrl),
      note: '切换环境在「设置 › 服务环境」',
    },
    {
      id: 'server.opportunity-outbox',
      group: 'server',
      label: '提报台账回传',
      baseUrl: `${input.serverUrl}/v1/opportunity/submissions/batch`,
      credential: '同上',
      usedBy: ['商机提报（submission_outbox → 服务端台账）'],
      configPath: 'IndexedDB submission_outbox',
      editable: false,
      configured: true,
      note: '失败按 1s/5s/30s 退避，成功后 ack',
    },
    {
      id: 'echotik.web',
      group: 'platform',
      label: 'EchoTik 页面接口',
      baseUrl: ECHOTIK_ORIGIN,
      credential: '页面登录态',
      usedBy: ['榜单采集（热销/新品/飙升）', 'EchoTik 类目树'],
      configPath: '页面同源，无需配置',
      editable: false,
      configured: true,
    },
    {
      id: 'fastmoss.web',
      group: 'platform',
      label: 'FastMoss 页面接口',
      baseUrl: FASTMOSS_ORIGIN,
      credential: '页面登录态',
      usedBy: ['店铺抓取', '商品详情深度验证', '相似商品补采', '以图搜图'],
      configPath: '页面同源，无需配置',
      editable: false,
      configured: true,
    },
  ];
}

/**
 * 按分组归并（页面渲染用）
 * @param entries 接口清单
 */
export function groupApiCatalog(entries: ApiCatalogEntry[]): {
  group: ApiGroup;
  label: string;
  items: ApiCatalogEntry[];
}[] {
  return (Object.keys(API_GROUP_LABELS) as ApiGroup[])
    .map((group) => ({
      group,
      label: API_GROUP_LABELS[group],
      items: entries.filter((entry) => entry.group === group),
    }))
    .filter((section) => section.items.length > 0);
}
