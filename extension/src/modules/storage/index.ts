/**
 * 本地存储层：
 * 1. chrome.storage.local 类型化封装（客户端身份、运行检查点、Widget 偏好等少量持久状态）
 * 2. IndexedDB 轻量封装（recent_products / snapshot_previews / outbox_events / recent_task_checks / ui_cached_queries）
 */
import { browser } from 'wxt/browser';
import type {
  BatchRunQueue,
  BehaviorConfig,
  CategoryNode,
  ClientIdentity,
  ExecConfig,
  FastMossShopCacheEntry,
  FastMossProductShopCacheEntry,
  LlmConfig,
  LocalizationLlmConfig,
  MiaoshouOpenApiConfig,
  OpportunityConfig,
  OpportunityRunState,
  OpportunitySchedule,
  OpportunityWordCacheRecord,
  RunnerCheckpoint,
  ShopSearchCategory,
  ShopSearchLastSync,
  ShopSyncState,
  SubmissionLedgerRecord,
} from '@/shared/types';
import {
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_EXEC_CONFIG,
  DEFAULT_MIAOSHOU_OPENAPI_CONFIG,
  DEFAULT_SUBMIT_MIN_SCORE,
} from '@/shared/types';
import {
  channelForMode,
  DEFAULT_IMAGE_GEN_CONFIG,
  type ImageGenConfig,
  type ImageGenTask,
} from '@/shared/types/image-gen';
import type { LocalizationAppliedRecord } from '@/modules/miaoshou/product-localization';

/** 商机提报默认配置 */
export const DEFAULT_OPPORTUNITY_CONFIG: OpportunityConfig = {
  site: 'MX',
  shopId: null,
  runAllShops: false,
  pickPerOpportunity: 5,
  opportunitiesPerCluster: 10,
  dryRun: true,
  submitMode: 'dry-run',
  headerPolicy: 'none',
  dailyQuota: { PRODUCT: 5, KEYWORD: 10 },
  minScore: 60,
  submitMinScore: DEFAULT_SUBMIT_MIN_SCORE,
  maxSubmissions: 200,
  submitIntervalMs: 1500,
};

/** 本地 LLM 默认配置（商机打分优先使用本机已安装的 27B 模型） */
export const DEFAULT_LLM_CONFIG: LlmConfig = {
  base_url: 'http://127.0.0.1:11434',
  model: 'qwen3.8:27b-mlx',
  embed_model: 'bge-m3',
  timeout_ms: 60_000,
};

/**
 * 商品本地化翻译默认配置：走本机 sub2api 网关（127.0.0.1:8090），
 * 翻译质量优于本地小模型；也可切回 Ollama（api_mode=ollama）。
 * sub2api 只接受 sk- 开头的 API Key；旧版本默认值（chatgpt2api 的 Key + 8000 端口）
 * 会在 loadLocalizationConfig 中自动纠正，避免翻译一直 401。
 * 提示词留空表示使用内置默认（product-localization.ts）。
 */
export const DEFAULT_LOCALIZATION_LLM_CONFIG: LocalizationLlmConfig = {
  api_mode: 'openai',
  base_url: 'http://127.0.0.1:8090/v1',
  api_key: 'sk-c148396907f1d5e2bac153cb6fda46e3d7d33f7bc1c7e482927920464283f06d',
  model: 'gpt-6',
  temperature: 0.2,
  num_predict: 3200,
  timeout_ms: 180_000,
  system_prompt: '',
  user_prompt_template: '',
};


/** 插件内置的生产 API 地址；不向最终用户开放编辑入口。 */
export const FIXED_SERVER_URL = 'http://39.102.73.231:8010';
/** 本地开发 API 地址（设置页「开发」环境切换后使用）。 */
export const DEV_SERVER_URL = 'http://localhost:9988';

/** chrome.storage.local 键名与默认值表（类型化 schema） */
export const STORAGE_DEFAULTS = {
  install_id: null as string | null,
  client_id: null as string | null,
  client_token: null as string | null,
  /** 保留该键仅为兼容既有身份数据；实际请求始终使用 FIXED_SERVER_URL。 */
  server_url: FIXED_SERVER_URL as string,
  /** 环境切换：prod=正式（默认），dev=本地开发 */
  server_env: 'prod' as 'prod' | 'dev',
  registered_at: null as string | null,
  worker_tab_id: null as number | null,
  active_batch_id: null as string | null,
  active_task_id: null as string | null,
  runner_checkpoint: null as RunnerCheckpoint | null,
  /** 批次串行队列（任务页勾选多个批次依次执行） */
  batch_run_queue: null as BatchRunQueue | null,
  widget_preferences_by_origin: {} as Record<
    string,
    { x?: number; y?: number; collapsed?: boolean; hidden?: boolean }
  >,
  last_filters: {} as Record<string, unknown>,
  recovery_check_at: null as string | null,
  extension_version: null as string | null,
  /** EchoTik 类目树缓存（background 抓取，减少页面请求） */
  category_cache: null as { items: CategoryNode[]; fetched_at: string } | null,
  /** 英文类目树缓存（仅用于把旧记录里的英文类目名映射为中文） */
  category_cache_en: null as { items: CategoryNode[]; fetched_at: string } | null,
  /** FastMoss 一级类目缓存，与 EchoTik 类目树严格分离。 */
  fastmoss_category_cache: null as { items: CategoryNode[]; fetched_at: string } | null,
  /** FastMoss 店铺搜索的一级类目缓存（按站点，24 小时） */
  fastmoss_shop_search_categories: {} as Record<
    string,
    { items: ShopSearchCategory[]; fetched_at: string }
  >,
  /** 最近一次类目商家同步结果（店铺采集页复用，仅保留最近一次） */
  fastmoss_shop_search_last: null as ShopSearchLastSync | null,
  /** FastMoss 店铺类型缓存（seller_id → 店铺信息；seller_type 1=全托管 2=本土 3=跨境） */
  fastmoss_shop_cache: {} as Record<string, FastMossShopCacheEntry>,
  /** FastMoss 商品店铺类型缓存（product_id → 店铺类型；命中后不再访问商品详情页） */
  fastmoss_product_shop_cache: {} as Record<string, FastMossProductShopCacheEntry>,
  /** 商品店铺缓存最近一次从服务端预热的时间戳（毫秒） */
  fastmoss_product_shop_cache_at: null as number | null,
  /** 执行参数（规范 §3.7） */
  exec_config: DEFAULT_EXEC_CONFIG as ExecConfig,
  /** 行为配置（规范 §3.7） */
  behavior_config: DEFAULT_BEHAVIOR_CONFIG as BehaviorConfig,
  /** 插件设置填写的认证 Token（Bearer；为空表示未授权，不能使用插件） */
  auth_token: null as string | null,
  /** 服务端下发的设备会话凭证（单设备登录：其他设备登录后本机该会话失效） */
  auth_session_id: null as string | null,
  /** 被其他设备顶下线时展示的原因（重新激活成功后清空） */
  auth_notice: null as string | null,
  /** 认证账号角色（由 /v1/auth/me 返回，USER/ADMIN） */
  identity_role: null as string | null,
  /** 认证账号显示名 */
  identity_display_name: null as string | null,
  /** 服务端要求强制更新时缓存的版本信息（null 表示当前已是最新） */
  update_notice: null as { version: string; download_url: string; notes: string } | null,
  /** 上次检查插件更新的时间戳（毫秒） */
  update_checked_at: null as number | null,
  /** 妙手商机提报配置（站点/店铺/类目/试运行等） */
  opportunity_config: DEFAULT_OPPORTUNITY_CONFIG as OpportunityConfig,
  /** 商机运行检查点与最近一次运行摘要 */
  opportunity_run_state: null as OpportunityRunState | null,
  /** 商机定时试运行（管理台页面托管，仅 dry-run） */
  opportunity_schedule: {
    enabled: false,
    intervalMinutes: 360,
  } as OpportunitySchedule,
  /** 提报台账（最近 500 条） */
  opportunity_submissions: [] as SubmissionLedgerRecord[],
  /** 商机词提报缓存（2 天内提报过或已通过的词不再提报） */
  opportunity_word_cache: [] as OpportunityWordCacheRecord[],
  /** 每个店铺的商品同步状态（按 shopId 索引） */
  shop_sync_state: {} as Record<string, ShopSyncState>,
  /** 本地 LLM 配置（Ollama 地址/模型） */
  llm_config: DEFAULT_LLM_CONFIG as LlmConfig,
  /** 商品本地化翻译的独立模型配置（地址/模型/温度/超时/提示词） */
  localization_config: DEFAULT_LOCALIZATION_LLM_CONFIG as LocalizationLlmConfig,
  /** 妙手开放平台 AppKey/AppSecret（有开放接口的操作优先走 OpenAPI） */
  miaoshou_openapi_config: DEFAULT_MIAOSHOU_OPENAPI_CONFIG as MiaoshouOpenApiConfig,
  /** SKU 术语沉淀：按「维度||原值」索引，用于后续汇总成标准词库 */
  sku_terms: {} as Record<string, SkuTermRecord>,
  /** 本地化翻译历史：最近若干次翻译的标题与 SKU 对照，便于溯源与词库提炼 */
  localization_history: [] as LocalizationHistoryEntry[],
  /** 最近已应用的本地化结果：二次点击翻译时先展示前后对比（按 es-MX 标题匹配商品） */
  localization_applied: [] as LocalizationAppliedRecord[],
  /** 商品本地化弹窗的补充信息草稿：按原始中文标题缓存，重开弹窗可继续编辑 */
  localization_drafts: {} as Record<string, string>,
  /** 商品图 AI 重新生成的模型配置（生成源/地址/Key/模型/默认比例） */
  image_gen_config: DEFAULT_IMAGE_GEN_CONFIG as ImageGenConfig,
  /** 商品图生成任务元数据（图片字节存 IndexedDB，避免撑爆 storage quota） */
  image_gen_tasks: [] as ImageGenTask[],
};

/** 单次翻译中沉淀的 SKU 术语 */
export interface LocalizationSkuTerm {
  /** 属性维度，如「颜色」 */
  dimension: string;
  /** 原始值 */
  source: string;
  /** es-MX 译文 */
  target: string;
}

/** 一条翻译历史 */
export interface LocalizationHistoryEntry {
  id: string;
  /** 翻译时间（ISO） */
  at: string;
  /** 来源页面 */
  url: string;
  /** 原标题 */
  titleZh: string;
  /** 译后标题 */
  titleEs: string;
  /** SKU 术语条数 */
  termCount: number;
  /** SKU 术语明细 */
  terms: LocalizationSkuTerm[];
  /** 模型给出的警告 */
  warnings: string[];
}

/** SKU 术语记录（编辑页翻译时自动沉淀） */
export interface SkuTermRecord {
  /** 属性维度，如「颜色」 */
  dimension: string;
  /** 原文 */
  source: string;
  /** es-MX 译文 */
  target: string;
  /** 出现次数（同值同译累积） */
  count: number;
  /** 译文是否由 LLM 生成（false 表示命中内置词典） */
  fromLlm: boolean;
  /** 首次出现时间（ISO） */
  firstSeen: string;
  /** 最近出现时间（ISO） */
  lastSeen: string;
}

export type StorageKey = keyof typeof STORAGE_DEFAULTS;
export type StorageSchema = typeof STORAGE_DEFAULTS;

/**
 * 读取单个存储键（带默认值）
 * @param key 键名
 */
export async function storageGet<K extends StorageKey>(key: K): Promise<StorageSchema[K]> {
  const res = await browser.storage.local.get(key);
  return (res[key] as StorageSchema[K]) ?? STORAGE_DEFAULTS[key];
}

/**
 * 写入单个存储键
 * @param key 键名
 * @param value 值
 */
export async function storageSet<K extends StorageKey>(
  key: K,
  value: StorageSchema[K],
): Promise<void> {
  await browser.storage.local.set({ [key]: value });
}

/**
 * 批量读取存储键
 * @param keys 键名列表
 */
export async function storageGetMany<K extends StorageKey>(
  keys: K[],
): Promise<Pick<StorageSchema, K>> {
  const res = await browser.storage.local.get(keys);
  const out = {} as Pick<StorageSchema, K>;
  for (const k of keys) {
    out[k] = (res[k] as StorageSchema[K]) ?? STORAGE_DEFAULTS[k];
  }
  return out;
}

/**
 * 读取商品本地化模型配置。
 * 历史版本默认指向 chatgpt2api（8000 端口 + 非 sk- Key），该 Key 对 sub2api 无效，
 * 会把已保存的旧默认值就地纠正为 sub2api 配置，避免翻译一直 401。
 */
export async function loadLocalizationConfig(): Promise<LocalizationLlmConfig> {
  const stored = await storageGet('localization_config');
  const config = { ...DEFAULT_LOCALIZATION_LLM_CONFIG, ...stored };
  if (config.api_mode !== 'openai') return config;
  const legacy =
    config.api_key.trim() === 'chatgpt2api' ||
    /:8000\b/.test(config.base_url) ||
    config.model.trim() === 'gpt-6-mini';
  if (!legacy) return config;
  return {
    ...config,
    base_url: DEFAULT_LOCALIZATION_LLM_CONFIG.base_url,
    api_key: DEFAULT_LOCALIZATION_LLM_CONFIG.api_key,
    model: DEFAULT_LOCALIZATION_LLM_CONFIG.model,
  };
}

/**
 * 读取商品图生成配置。
 * 地址 / Key 留空时套用对应渠道预设；sub2api 复用商品本地化的 Sub2API 配置（同一个网关）。
 */
export async function loadImageGenConfig(): Promise<ImageGenConfig> {
  const stored = await storageGet('image_gen_config');
  const config = { ...DEFAULT_IMAGE_GEN_CONFIG, ...stored };
  // 早期版本只有 openai-images / flow-web 两档；openai-images 统一归入 sub2api 渠道
  if ((config.api_mode as unknown as string) === 'openai-images') {
    config.api_mode = 'sub2api';
  }
  // Flow 网页桥接是独立服务，不做网关兜底
  if (config.api_mode === 'flow-web') return config;
  // 地址、Key 都填了就照用
  if (config.base_url.trim() && config.api_key.trim()) return config;
  // 否则套用渠道预设（sub2api 预设了网关与 Key；gpt-chart 的 Key 仍需用户在面板里填）
  const preset = channelForMode(config.api_mode);
  if (preset?.base_url) {
    return {
      ...config,
      base_url: config.base_url.trim() || preset.base_url,
      api_key: config.api_key.trim() || preset.api_key,
    };
  }
  // 兜底：复用商品本地化的 Sub2API 配置
  const localize = await loadLocalizationConfig();
  return {
    ...config,
    base_url: config.base_url.trim() || localize.base_url,
    api_key: config.api_key.trim() || localize.api_key,
  };
}

/**
 * 读取客户端身份（聚合多个键）
 */
export async function loadClientIdentity(): Promise<ClientIdentity> {
  const s = await storageGetMany([
    'install_id',
    'client_id',
    'client_token',
    'server_url',
    'registered_at',
  ]);
  return { ...s };
}

/**
 * 保存客户端身份
 * @param id 身份信息
 */
export async function saveClientIdentity(id: Partial<ClientIdentity>): Promise<void> {
  await browser.storage.local.set(id);
}

/**
 * 读取妙手开放平台配置（AppKey/AppSecret）
 */
export async function loadMiaoshouOpenApiConfig(): Promise<MiaoshouOpenApiConfig> {
  return storageGet('miaoshou_openapi_config');
}

/**
 * 保存妙手开放平台配置
 * @param config AppKey/AppSecret/站点等
 */
export async function saveMiaoshouOpenApiConfig(
  config: MiaoshouOpenApiConfig,
): Promise<void> {
  await storageSet('miaoshou_openapi_config', config);
}

// ---------------- IndexedDB ----------------

const DB_NAME = 'echotik_miaoshou_collector';
/** v4：商机提报的店铺商品库/LLM 分数缓存/商机快照；v5：提报结果回传队列；v6：商品图生成结果 */
const DB_VERSION = 6;

/** IndexedDB store 名称枚举 */
export const IDB_STORES = [
  'recent_products',
  'snapshot_previews',
  'outbox_events',
  'recent_task_checks',
  'ui_cached_queries',
  'shop_products',
  'llm_score_cache',
  'opportunity_snapshots',
  'submission_outbox',
  'image_gen_results',
] as const;
export type IdbStore = (typeof IDB_STORES)[number];

/** outbox 事件记录 */
export interface OutboxEvent {
  event_id: string;
  kind: 'task_event' | 'task_result' | 'snapshot_entries' | 'heartbeat';
  priority: number; // 数值越小优先级越高：结果 0 > 进度 1 > 榜单 2
  payload: Record<string, unknown>;
  created_at: string;
  retries: number;
  status: 'pending' | 'sending' | 'failed';
}

/**
 * 打开（并按需初始化）IndexedDB
 */
export function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // 迁移：商品数据统一改为读取服务端，清理历史版本遗留的本地商品库
      if (db.objectStoreNames.contains('local_products')) {
        db.deleteObjectStore('local_products');
      }
      for (const store of IDB_STORES) {
        if (!db.objectStoreNames.contains(store)) {
          if (store === 'outbox_events') {
            const os = db.createObjectStore(store, { keyPath: 'event_id' });
            os.createIndex('by_priority', ['status', 'priority', 'created_at']);
          } else {
            db.createObjectStore(store, { keyPath: 'id' });
          }
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * 在指定 store 执行事务操作
 * @param store store 名
 * @param mode 事务模式
 * @param fn 操作函数
 */
async function withStore<T>(
  store: IdbStore,
  mode: IDBTransactionMode,
  fn: (os: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

/**
 * 写入/更新一条记录（upsert）
 * @param store store 名
 * @param value 记录
 */
export function idbPut<T>(store: IdbStore, value: T): Promise<IDBValidKey> {
  return withStore(store, 'readwrite', (os) => os.put(value as never));
}

/**
 * 批量写入（单事务，适合整店商品替换）
 * @param store store 名
 * @param values 记录数组
 */
export async function idbPutAll<T>(store: IdbStore, values: T[]): Promise<void> {
  if (!values.length) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      const os = tx.objectStore(store);
      for (const value of values) os.put(value as never);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * 清空 store
 * @param store store 名
 */
export function idbClear(store: IdbStore): Promise<undefined> {
  return withStore(store, 'readwrite', (os) => os.clear());
}

/**
 * 按键读取记录
 * @param store store 名
 * @param key 主键
 */
export function idbGet<T>(store: IdbStore, key: IDBValidKey): Promise<T | undefined> {
  return withStore(store, 'readonly', (os) => os.get(key)) as Promise<T | undefined>;
}

/**
 * 删除记录
 * @param store store 名
 * @param key 主键
 */
export function idbDelete(store: IdbStore, key: IDBValidKey): Promise<undefined> {
  return withStore(store, 'readwrite', (os) => os.delete(key));
}

/**
 * 读取 store 全部记录
 * @param store store 名
 */
export function idbGetAll<T>(store: IdbStore): Promise<T[]> {
  return withStore(store, 'readonly', (os) => os.getAll()) as Promise<T[]>;
}

/**
 * outbox 入队（幂等：同 event_id 覆盖）
 * @param ev 事件
 */
export function outboxEnqueue(ev: OutboxEvent): Promise<IDBValidKey> {
  return idbPut('outbox_events', ev);
}

/**
 * 读取待发送 outbox 事件并按优先级排序（结果 > 进度 > 榜单）
 */
export async function outboxPending(): Promise<OutboxEvent[]> {
  const all = await idbGetAll<OutboxEvent>('outbox_events');
  return all
    .filter((e) => e.status === 'pending' || e.status === 'failed')
    .sort((a, b) => a.priority - b.priority || a.created_at.localeCompare(b.created_at));
}

/**
 * 上报成功后删除 outbox 事件
 * @param eventId 事件 ID
 */
export function outboxAck(eventId: string): Promise<undefined> {
  return idbDelete('outbox_events', eventId);
}
