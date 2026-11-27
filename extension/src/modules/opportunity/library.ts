/**
 * 商机提报的本地库操作（只在 background 使用）：
 * - `shop_products`：店铺商品库整店替换 + 失效标记
 * - `llm_score_cache`：LLM 分数缓存（7 天 TTL）
 * - `opportunity_snapshots`：商机搜索量快照（用于 7 日趋势）
 * - `opportunity_submissions`：提报台账（chrome.storage.local）
 */
import type {
  OpportunityBrief,
  ShopProduct,
  ShopSyncState,
  SubmissionLedgerRecord,
} from '@/shared/types/opportunity';
import { idbDelete, idbGet, idbGetAll, idbPut, idbPutAll, storageGet, storageSet } from '@/modules/storage';
import { parseCount } from '@/modules/miaoshou/opportunity-priority';
import { mergeShopProducts } from '@/modules/miaoshou/shop-products';

/** 台账最多保留条数 */
const LEDGER_LIMIT = 500;

/**
 * 整店替换商品库：本次未返回的旧商品标记 deleted
 * @param shopId 店铺
 * @param items 本次同步结果（已含全部状态）
 * @param site 站点
 */
export async function replaceShopProducts(
  shopId: number,
  items: ShopProduct[],
  site: string,
): Promise<{ total: number; onsale: number; deleted: number }> {
  const now = Date.now();
  const all = await idbGetAll<ShopProduct>('shop_products');
  const existing = all.filter((item) => item.shop_id === shopId);
  const normalized = items.map((item) => ({ ...item, site: item.site || site, synced_at: now }));
  const merged = mergeShopProducts(existing, normalized, now);
  await idbPutAll('shop_products', merged);

  const counts = { total: merged.length, onsale: 0, deleted: 0 };
  for (const item of merged) {
    if (item.status === 'onsale') counts.onsale += 1;
    if (item.status === 'deleted') counts.deleted += 1;
  }
  const syncState = await storageGet('shop_sync_state');
  syncState[String(shopId)] = {
    last_sync_at: now,
    total: counts.total,
    status_counts: merged.reduce<Record<string, number>>((acc, item) => {
      acc[item.status] = (acc[item.status] ?? 0) + 1;
      return acc;
    }, {}),
  };
  await storageSet('shop_sync_state', syncState);
  return counts;
}

/**
 * 读取某店铺商品（默认只返回 onsale）
 * @param shopId 店铺
 * @param includeDeleted 是否包含已删除（统计用）
 */
export async function listShopProducts(
  shopId: number,
  includeDeleted = false,
): Promise<ShopProduct[]> {
  const all = await idbGetAll<ShopProduct>('shop_products');
  return all.filter(
    (item) => item.shop_id === shopId && (includeDeleted || item.status === 'onsale'),
  );
}

/** 店铺商品库统计 */
export async function shopProductsStats(
  shopId: number,
): Promise<{ total: number; onsale: number; deleted: number; synced_at: number | null }> {
  const all = (await idbGetAll<ShopProduct>('shop_products')).filter(
    (item) => item.shop_id === shopId,
  );
  const state = await storageGet('shop_sync_state');
  return {
    total: all.length,
    onsale: all.filter((item) => item.status === 'onsale').length,
    deleted: all.filter((item) => item.status === 'deleted').length,
    synced_at: state[String(shopId)]?.last_sync_at ?? null,
  };
}

/** 读取单个店铺的同步状态 */
export async function getShopSyncState(shopId: number): Promise<ShopSyncState | null> {
  const state = await storageGet('shop_sync_state');
  return state[String(shopId)] ?? null;
}

/** LLM 分数缓存记录 */
interface ScoreCacheRecord {
  id: string;
  score: number;
  evidence: string;
  reason: string;
  created_at: number;
  expire_at: number;
}

/** 分数缓存 TTL：7 天 */
const SCORE_TTL_MS = 7 * 86_400_000;

/** 分数缓存键 */
export function scoreCacheKey(opportunityId: string, productId: string): string {
  return `${opportunityId}\u0000${productId}`;
}

/**
 * 读取分数缓存（过期视为不存在）
 * @param opportunityId 商机
 * @param productId 商品
 */
export async function readScoreCache(
  opportunityId: string,
  productId: string,
): Promise<ScoreCacheRecord | null> {
  const record = await idbGet<ScoreCacheRecord>(
    'llm_score_cache',
    scoreCacheKey(opportunityId, productId),
  );
  if (!record || record.expire_at < Date.now()) return null;
  return record;
}

/**
 * 写入分数缓存
 */
export async function writeScoreCache(
  opportunityId: string,
  productId: string,
  value: { score: number; evidence: string; reason: string },
): Promise<void> {
  const now = Date.now();
  await idbPut<ScoreCacheRecord>('llm_score_cache', {
    id: scoreCacheKey(opportunityId, productId),
    ...value,
    created_at: now,
    expire_at: now + SCORE_TTL_MS,
  });
}

/** 商机快照记录 */
interface OpportunitySnapshot {
  id: string;
  opportunity_id: string;
  snapshot_date: string;
  search_volume: number;
  competitor: number;
  at: number;
}

/**
 * 记录当日商机快照（同一商机同一天幂等覆盖）
 * @param rows 商机
 * @param now 当前时间戳
 */
export async function saveOpportunitySnapshots(
  rows: OpportunityBrief[],
  now = Date.now(),
): Promise<number> {
  if (!rows.length) return 0;
  const date = new Date(now).toISOString().slice(0, 10);
  const records = rows.map<OpportunitySnapshot>((row) => ({
    id: `${row.id}\u0000${date}`,
    opportunity_id: row.id,
    snapshot_date: date,
    search_volume: parseCount(row.searchVolume),
    competitor: parseCount(row.competitor),
    at: now,
  }));
  await idbPutAll('opportunity_snapshots', records);
  return records.length;
}

/**
 * 读取 7 天前的搜索量快照（5–10 天窗口内，取最接近 7 天的一条）
 * @param now 当前时间戳
 */
export async function loadPreviousVolumes(now = Date.now()): Promise<Record<string, number>> {
  const all = await idbGetAll<OpportunitySnapshot>('opportunity_snapshots');
  const target = now - 7 * 86_400_000;
  const best = new Map<string, OpportunitySnapshot>();
  for (const snapshot of all) {
    const ts = new Date(`${snapshot.snapshot_date}T00:00:00+08:00`).getTime();
    if (!Number.isFinite(ts)) continue;
    if (ts > target + 2 * 86_400_000 || ts < target - 2 * 86_400_000) continue;
    const prev = best.get(snapshot.opportunity_id);
    if (!prev || Math.abs(ts - target) < Math.abs(new Date(`${prev.snapshot_date}T00:00:00+08:00`).getTime() - target)) {
      best.set(snapshot.opportunity_id, snapshot);
    }
  }
  const out: Record<string, number> = {};
  for (const [id, snapshot] of best) out[id] = snapshot.search_volume;
  return out;
}

/**
 * 清理 60 天前的商机快照
 * @param now 当前时间戳
 */
export async function pruneOpportunitySnapshots(now = Date.now()): Promise<void> {
  const cutoff = new Date(now - 60 * 86_400_000).toISOString().slice(0, 10);
  const all = await idbGetAll<OpportunitySnapshot>('opportunity_snapshots');
  for (const snapshot of all) {
    if (snapshot.snapshot_date < cutoff) await idbDelete('opportunity_snapshots', snapshot.id);
  }
}

/**
 * 追加提报台账（同三元组覆盖，超过 500 条截断最早的）
 * @param record 台账记录
 */
export async function appendSubmissionLedger(record: SubmissionLedgerRecord): Promise<void> {
  const list = await storageGet('opportunity_submissions');
  const next = [record, ...list.filter((item) => item.id !== record.id)];
  await storageSet('opportunity_submissions', next.slice(0, LEDGER_LIMIT));
}

/**
 * 读取本地台账里已提交过的 (商机, 商品) 集合
 * @param withinMs 只取最近 N 毫秒的记录（默认 24 小时）
 */
export async function recentSubmittedPairs(withinMs = 86_400_000): Promise<Set<string>> {
  const list = await storageGet('opportunity_submissions');
  const cutoff = Date.now() - withinMs;
  return new Set(
    list
      .filter((item) => !item.dry_run && item.at >= cutoff)
      .map((item) => `${item.opportunity_id}:${item.platform_item_id}`),
  );
}
