/**
 * FastMoss 店铺商品抓取
 *
 * 页面：https://www.fastmoss.com/zh/shop-marketing/detail/{shopId}
 * 接口：/api/shop/v3/goods
 * - d_type=7 表示「上架中」（页面商品表默认筛选）
 * - order="<排序字段>,2"：字段 1=销量、2=销售额、3=上架时间；2 表示降序
 *
 * 接口签名（fm-sign / fm-sig / _time / cnonce）由页面桥接层生成，
 * 这里只负责构造路径、解析响应和归一化商品。
 */
import type { ProductRankingEntry, RawRankingItem, ShopSortKey } from '@/shared/types/domain';
import { normalizeFastMossItem } from './normalize';

/** 店铺抓取排序选项（label 用于界面，order 为 FastMoss 接口排序参数） */
export const SHOP_SORT_OPTIONS: ReadonlyArray<{ value: ShopSortKey; label: string; order: string }> = [
  { value: 'sale_amount', label: '销售额', order: '2,2' },
  { value: 'sold_count', label: '销量', order: '1,2' },
  { value: 'listed_at', label: '上架时间', order: '3,2' },
];

/** 店铺商品接口固定的上架状态：7=上架中 */
const SHOP_GOODS_ON_SALE_D_TYPE = '7';
/** 统计周期：-1=全部时间 */
const SHOP_GOODS_DATE_TYPE = '-1';

/** 解析后的店铺目标 */
export interface ShopTarget {
  shopId: string;
  shopUrl: string;
}

/**
 * 从店铺链接（或纯店铺 ID）解析 FastMoss 店铺
 * @param input 用户输入的链接或 ID
 */
export function parseShopTarget(input: string): ShopTarget {
  const text = input.trim();
  if (!text) throw new Error('请输入 FastMoss 店铺链接');
  const match = text.match(/shop-marketing\/detail\/(\d{6,})/) ?? text.match(/^(\d{6,})$/);
  if (!match?.[1]) {
    throw new Error(
      '无法识别店铺 ID，请粘贴形如 https://www.fastmoss.com/zh/shop-marketing/detail/8648709367591569325 的链接',
    );
  }
  const shopId = match[1];
  return {
    shopId,
    shopUrl: `https://www.fastmoss.com/zh/shop-marketing/detail/${shopId}`,
  };
}

/**
 * 批量采集入参规范化：保留勾选顺序，按店铺 ID 去重
 * @param inputs 店铺链接或纯店铺 ID 列表
 */
export function normalizeShopTargets(inputs: string[]): ShopTarget[] {
  const seen = new Set<string>();
  const targets: ShopTarget[] = [];
  for (const input of inputs) {
    const target = parseShopTarget(input);
    if (seen.has(target.shopId)) continue;
    seen.add(target.shopId);
    targets.push(target);
  }
  return targets;
}

/**
 * 取排序维度对应的接口 order 参数
 * @param sort 排序维度
 */
export function shopSortOrder(sort: ShopSortKey): string {
  return SHOP_SORT_OPTIONS.find((o) => o.value === sort)?.order ?? '2,2';
}

/**
 * 构造店铺商品分页请求路径（签名参数由页面桥接层补齐）
 * @param shopId FastMoss 店铺 ID
 * @param page 页码（从 1 开始）
 * @param pageSize 单页数量
 * @param sort 排序维度
 */
export function buildShopGoodsPath(
  shopId: string,
  page: number,
  pageSize: number,
  sort: ShopSortKey,
): string {
  const params = new URLSearchParams({
    id: shopId,
    page: String(Math.max(1, Math.floor(page))),
    pagesize: String(Math.max(1, Math.floor(pageSize))),
    date_type: SHOP_GOODS_DATE_TYPE,
    order: shopSortOrder(sort),
    d_type: SHOP_GOODS_ON_SALE_D_TYPE,
  });
  return `/api/shop/v3/goods?${params.toString()}`;
}

/** 店铺商品接口响应中的分页数据 */
export interface ShopGoodsPage {
  items: Record<string, unknown>[];
  total: number | null;
}

/**
 * 从店铺商品接口响应中取出当前页商品与总数
 * 只读 data.product_list，避免递归提取时误把 shop_info 当作商品
 * @param payload 接口响应
 */
export function extractShopGoodsPage(payload: unknown): ShopGoodsPage {
  const root = payload as { data?: Record<string, unknown> } | null;
  const data = root?.data && typeof root.data === 'object' ? root.data : {};
  const list = Array.isArray(data.product_list) ? data.product_list : [];
  const items = list.filter(
    (item): item is Record<string, unknown> => !!item && typeof item === 'object',
  );
  const rawTotal = data.total_cnt;
  const total =
    typeof rawTotal === 'number' && Number.isFinite(rawTotal)
      ? rawTotal
      : typeof rawTotal === 'string' && /^\d+$/.test(rawTotal)
        ? Number(rawTotal)
        : null;
  return { items, total };
}

/** 店铺商品 TikTok 详情页（按需求使用 /view/product 路由） */
export function buildTikTokProductUrl(productId: string): string {
  return `https://www.tiktok.com/view/product/${productId}?source=product_detail`;
}

/**
 * 店铺商品是否为上架中状态
 * @param item 原始商品
 */
export function isOnSale(item: Record<string, unknown>): boolean {
  return Number(item.off_shelves ?? 0) !== 1;
}

/**
 * 归一化店铺商品，保留上架时间、销量、销售额等店铺视角字段
 * @param item 原始商品
 * @param region 回填站点
 * @param rankPosition 店铺内排序名次
 */
export function normalizeShopItem(
  item: Record<string, unknown>,
  region: string,
  rankPosition: number,
): ProductRankingEntry {
  const entry = normalizeFastMossItem(item as RawRankingItem, region, rankPosition);
  const productId = String(item.product_id ?? item.id ?? entry.external_product_id);
  const shopInfo =
    item.shop_info && typeof item.shop_info === 'object'
      ? (item.shop_info as Record<string, unknown>)
      : null;
  const shopId = shopInfo?.seller_id ?? entry.shop?.id;
  const shopName = item.shop_name ?? shopInfo?.name ?? entry.shop?.name;
  const category = entry.category ?? null;

  entry.shop = {
    id: shopId != null ? String(shopId) : entry.shop?.id,
    name: shopName != null ? String(shopName) : entry.shop?.name,
  };
  // 需求指定使用 TikTok /view/product 详情路由（入库地址仅作展示，采集导航会走 PDP）
  entry.detail_url = buildTikTokProductUrl(entry.external_product_id);
  entry.raw_excerpt = {
    category,
    shop_id: shopId != null ? String(shopId) : null,
    sold_count: typeof item.sold_count === 'number' ? item.sold_count : null,
    sale_amount: typeof item.sale_amount === 'number' ? item.sale_amount : null,
    ctime: item.ctime ?? null,
    ctimestamp: item.ctimestamp ?? null,
    currency: item.currency ?? null,
    price: item.price ?? null,
    off_shelves: item.off_shelves ?? null,
  };
  entry.metrics = {
    ...(entry.metrics ?? {}),
    ctime: item.ctime ?? undefined,
    ctimestamp: item.ctimestamp ?? undefined,
    sold_count: item.sold_count ?? undefined,
    sale_amount: item.sale_amount ?? undefined,
    crate: item.crate ?? undefined,
    currency: item.currency ?? undefined,
    price_text: item.price ?? undefined,
    off_shelves: item.off_shelves ?? undefined,
    product_id: productId,
    shop_id: shopId != null ? String(shopId) : undefined,
    shop_name: shopName != null ? String(shopName) : undefined,
  };
  return entry;
}
