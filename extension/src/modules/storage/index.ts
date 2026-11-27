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
  OpportunityConfig,
  OpportunityRunState,
  RunnerCheckpoint,
  ShopSearchCategory,
  ShopSearchLastSync,
  ShopSyncState,
  SubmissionLedgerRecord,
} from '@/shared/types';
import { DEFAULT_BEHAVIOR_CONFIG, DEFAULT_EXEC_CONFIG } from '@/shared/types';

/** 商机提报默认配置 */
export const DEFAULT_OPPORTUNITY_CONFIG: OpportunityConfig = {
  site: 'MX',
  shopId: null,
  pickPerOpportunity: 5,
  opportunitiesPerCluster: 10,
  dryRun: true,
  minScore: 60,
  maxSubmissions: 200,
  submitIntervalMs: 1500,
};

/** 本地 LLM 默认配置 */
export const DEFAULT_LLM_CONFIG: LlmConfig = {
  base_url: 'http://127.0.0.1:11434',
  model: 'qwen3:14b',
  embed_model: 'bge-m3',
  timeout_ms: 60_000,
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
  /** 紫鸟浏览器远程调试地址（商机中心 CDP 同步用） */
  market_cdp_endpoint: 'http://127.0.0.1:9222' as string,
  /** 妙手商机提报配置（站点/店铺/类目/试运行等） */
  opportunity_config: DEFAULT_OPPORTUNITY_CONFIG as OpportunityConfig,
  /** 商机运行检查点与最近一次运行摘要 */
  opportunity_run_state: null as OpportunityRunState | null,
  /** 提报台账（最近 500 条） */
  opportunity_submissions: [] as SubmissionLedgerRecord[],
  /** 每个店铺的商品同步状态（按 shopId 索引） */
  shop_sync_state: {} as Record<string, ShopSyncState>,
  /** 本地 LLM 配置（Ollama 地址/模型） */
  llm_config: DEFAULT_LLM_CONFIG as LlmConfig,
};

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

// ---------------- IndexedDB ----------------

const DB_NAME = 'echotik_miaoshou_collector';
/** v4：新增妙手商机提报所需的店铺商品库、LLM 分数缓存、商机快照 */
const DB_VERSION = 4;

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
