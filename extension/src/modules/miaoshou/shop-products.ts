/**
 * 本地店铺商品库：按店铺分页同步在线商品、状态计数快照、失效标记。
 *
 * 关键口径（2026-11-26 实测）：
 * - `searchItemList` 的分页参数是 `pageNo` + `pageSize`（`page` 无效）
 * - 列表在响应顶层 `itemList`，不是 `data.list`
 * - 不传 `status` 可一次拉回全部状态；可提报只看行内 `status === 'onsale'`
 */
import type { ShopProduct } from '@/shared/types/opportunity';
import {
  MIAOSHOU_ENDPOINTS,
  extractList,
  extractTotal,
  miaoshouApi,
  normalizeShopItemRow,
  type ApiDeps,
  type ShopItemRow,
} from './opportunity-api';

/** 单页条数（实测 50 稳定） */
export const SHOP_ITEM_PAGE_SIZE = 50;

/** 同步进度 */
export interface ShopSyncProgress {
  page: number;
  fetched: number;
  total: number | null;
}

/**
 * 拉取店铺全部商品（覆盖 onsale / deleted / suspend 等状态）
 * @param shopId 妙手店铺 ID
 * @param site 站点（行内缺 site 时兜底）
 * @param deps 请求依赖
 * @param onProgress 每页进度
 * @param maxPages 安全上限
 */
export async function fetchShopProducts(
  shopId: number,
  site: string,
  deps: ApiDeps = {},
  onProgress?: (info: ShopSyncProgress) => void,
  maxPages = 40,
): Promise<ShopProduct[]> {
  const now = Date.now();
  const out: ShopProduct[] = [];
  for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
    const data = await miaoshouApi<unknown>(
      MIAOSHOU_ENDPOINTS.itemList,
      {
        form: {
          publishShopStatus: 'published',
          titleType: 'multi',
          skuNumRp: 'eq',
          shopId: [shopId],
          pageNo,
          pageSize: SHOP_ITEM_PAGE_SIZE,
        },
      },
      deps,
    );
    const rows = extractList<ShopItemRow>(data);
    out.push(...rows.map((row) => normalizeShopItemRow(row, site, now)));
    const total = extractTotal(data);
    onProgress?.({ page: pageNo, fetched: out.length, total });
    if (!rows.length) break;
    if (total != null && out.length >= total) break;
    // 无 total 时才用「本页不满」判断结束，避免 total 大于单页时提前退出
    if (total == null && rows.length < SHOP_ITEM_PAGE_SIZE) break;
  }
  // 同一商品可能在翻页期间重复返回，按 platformItemId 去重（保留后出现的状态）
  const map = new Map<string, ShopProduct>();
  for (const item of out) map.set(item.id, item);
  return [...map.values()];
}

/** 商品状态计数（妙手侧，存在轻微延迟，仅用于判断是否需要重新同步） */
export async function fetchItemStatusCounts(
  shopId: number,
  deps: ApiDeps = {},
): Promise<Record<string, number>> {
  const data = await miaoshouApi<unknown>(
    MIAOSHOU_ENDPOINTS.itemStatusCount,
    { form: { shopId: [shopId] } },
    deps,
  );
  const map =
    (data as Record<string, unknown>)?.itemStatusCntMap ??
    (data as Record<string, unknown>)?.data ??
    data;
  const out: Record<string, number> = {};
  if (map && typeof map === 'object') {
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      const n = Number(value);
      if (Number.isFinite(n)) out[key] = n;
    }
  }
  return out;
}

/**
 * 是否需要重新全量同步：超过 maxAgeHours，或状态计数发生变化
 * @param prev 上次同步记录的状态计数
 * @param next 本次读取到的状态计数
 * @param lastSyncAt 上次同步时间戳
 * @param now 当前时间戳
 * @param maxAgeHours 最大缓存时长（默认 6 小时）
 */
export function shouldResync(
  prev: Record<string, number> | null | undefined,
  next: Record<string, number>,
  lastSyncAt: number | null,
  now: number,
  maxAgeHours = 6,
): boolean {
  if (!lastSyncAt || now - lastSyncAt > maxAgeHours * 3_600_000) return true;
  if (!prev) return true;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    // deleted 计数有延迟，忽略它，只看活动状态
    if (key === 'deleted') continue;
    if ((prev[key] ?? 0) !== (next[key] ?? 0)) return true;
  }
  return false;
}

/**
 * 合并新旧商品：本次未返回的旧商品标记 deleted（保留与历史提报记录的关联）
 * @param existing 本地已有商品
 * @param incoming 本次同步结果
 * @param now 同步时间戳
 */
export function mergeShopProducts(
  existing: ShopProduct[],
  incoming: ShopProduct[],
  now: number,
): ShopProduct[] {
  const incomingIds = new Set(incoming.map((item) => item.id));
  const stale = existing
    .filter((item) => !incomingIds.has(item.id) && item.status !== 'deleted')
    .map((item) => ({ ...item, status: 'deleted' as const, synced_at: now }));
  const map = new Map<string, ShopProduct>();
  for (const item of [...stale, ...incoming]) map.set(item.id, item);
  return [...map.values()];
}

/**
 * 可提报商品：`status === 'onsale'`
 */
export function onsaleProducts(products: ShopProduct[]): ShopProduct[] {
  return products.filter((item) => item.status === 'onsale');
}

/**
 * 统计各状态数量
 */
export function countStatuses(products: ShopProduct[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of products) out[item.status] = (out[item.status] ?? 0) + 1;
  return out;
}
