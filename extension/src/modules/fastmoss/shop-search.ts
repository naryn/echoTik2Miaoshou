/**
 * FastMoss 类目商家搜索
 *
 * 页面：https://www.fastmoss.com/zh/shop-marketing/search?seller_type=2&l1_cid=10
 * 接口：
 * - GET /api/shop/v3/search：按一级类目 + 店铺类型 + 站点分页搜索商家（销量降序）
 * - GET /api/shop/V3/categoryInfo：站点下的一级类目选项
 *
 * 签名参数由页面桥接层补齐；这里只负责构造路径与解析响应。
 */
import type { ShopSearchCategory, ShopSearchItem } from '@/shared/types/domain';

/** 商家搜索固定单页条数（与 FastMoss 页面一致） */
export const SHOP_SEARCH_PAGE_SIZE = 10;
/** 单次同步最多页数，避免误触发大量请求 */
export const SHOP_SEARCH_MAX_PAGES = 10;
/** 店铺类型：1=本土店，2=跨境店 */
export type ShopSearchSellerType = 1 | 2;

/** 同步页数收敛到 1-N 页 */
export function clampShopSearchPages(pages: number): number {
  if (!Number.isFinite(pages)) return 1;
  return Math.min(SHOP_SEARCH_MAX_PAGES, Math.max(1, Math.floor(pages)));
}

/**
 * 构造商家搜索分页路径（销量降序）
 * @param input 页码、站点、店铺类型与一级类目 ID
 */
export function buildShopSearchPath(input: {
  page: number;
  region: string;
  sellerType: ShopSearchSellerType;
  l1CategoryId: string;
}): string {
  const params = new URLSearchParams({
    page: String(Math.max(1, Math.floor(input.page))),
    pagesize: String(SHOP_SEARCH_PAGE_SIZE),
    order: '1,2',
    region: input.region.trim().toUpperCase(),
    seller_type: String(input.sellerType),
    l1_cid: input.l1CategoryId.trim(),
  });
  return `/api/shop/v3/search?${params.toString()}`;
}

/**
 * 构造站点一级类目接口路径
 * @param region 站点（如 US/MX）
 */
export function buildShopCategoryPath(region: string): string {
  const params = new URLSearchParams({ region: region.trim().toUpperCase() });
  return `/api/shop/V3/categoryInfo?${params.toString()}`;
}

/** 读取对象字段，统一兼容数字与数字字符串 */
function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/** 判断是否为普通对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 归一化单个商家搜索结果
 * 兼容店铺字段位于顶层或 shop_info 内两种结构；缺少有效店铺 ID 时返回 null。
 * @param raw 原始条目
 * @param fallbackRegion 请求站点（条目未带站点时回填）
 */
export function normalizeShopSearchItem(
  raw: Record<string, unknown>,
  fallbackRegion: string,
  fallbackSellerType: ShopSearchSellerType = 2,
): ShopSearchItem | null {
  const shopInfo = isRecord(raw.shop_info) ? raw.shop_info : {};
  const idRaw = raw.seller_id ?? shopInfo.seller_id ?? raw.shop_id ?? raw.id;
  const shopId = idRaw == null ? '' : String(idRaw).trim();
  if (!/^\d{5,}$/.test(shopId)) return null;
  const nameRaw = shopInfo.name ?? shopInfo.shop_name ?? raw.shop_name ?? raw.name;
  const avatarRaw = shopInfo.avatar ?? raw.avatar ?? raw.shop_avatar ?? '';
  const avatar = typeof avatarRaw === 'string' && /^https?:\/\//i.test(avatarRaw.trim())
    ? avatarRaw.trim()
    : '';
  const regionRaw = raw.region ?? shopInfo.region ?? fallbackRegion;
  const region = String(regionRaw).trim().toUpperCase();
  // 商家搜索口径：1=本土店，2=跨境店；接口缺字段时用本次筛选值兜底
  const sellerTypeRaw = readNumber(raw.seller_type ?? shopInfo.seller_type);
  const seller_type: ShopSearchSellerType = sellerTypeRaw === 1 ? 1 : sellerTypeRaw === 2 ? 2 : fallbackSellerType;
  const categoryRaw = shopInfo.category_name ?? raw.category_name ?? raw.category ?? '';
  const category = Array.isArray(categoryRaw)
    ? categoryRaw.filter((c) => typeof c === 'string').join(' / ')
    : String(categoryRaw ?? '').trim();
  return {
    shop_id: shopId,
    shop_name: String(nameRaw ?? '').trim() || `店铺 ${shopId}`,
    avatar,
    region: /^[A-Z]{2}$/.test(region) ? region : fallbackRegion.trim().toUpperCase(),
    seller_type,
    category,
    sold_count: readNumber(raw.sold_count),
    on_sell_product_count: readNumber(raw.on_sell_product_count ?? raw.on_sale_product_count),
  };
}

/**
 * 生成商家搜索响应的简短诊断信息（结构变化、风控或非 JSON 响应时定位问题）
 * @param payload 接口响应
 */
export function describeShopSearchPayload(payload: unknown): string {
  if (typeof payload === 'string') {
    const text = payload.trim().replace(/\s+/g, ' ').slice(0, 80);
    return `非 JSON 响应：${text || '(空)'}`;
  }
  if (!isRecord(payload)) return `响应类型 ${payload === null ? 'null' : typeof payload}`;
  const code = payload.code ?? payload.status ?? '—';
  const data = isRecord(payload.data) ? payload.data : {};
  const list = Array.isArray(data.list)
    ? data.list
    : Array.isArray(payload.list)
      ? payload.list
      : null;
  const dataKeys = Object.keys(isRecord(payload.data) ? payload.data : payload)
    .slice(0, 6)
    .join(',') || '—';
  const fields = list && isRecord(list[0]) ? Object.keys(list[0]).slice(0, 8).join(',') : '—';
  return `code=${String(code)} 字段=${dataKeys} 条数=${list ? list.length : '无 list'} 首条字段=${fields}`;
}

/** 商家搜索接口的当前页数据 */
export interface ShopSearchPage {
  items: ShopSearchItem[];
  total: number | null;
}

/**
 * 从商家搜索接口响应中取出当前页商家与总数
 * @param payload 接口响应
 * @param fallbackRegion 请求站点
 */
export function extractShopSearchPage(
  payload: unknown,
  fallbackRegion: string,
  fallbackSellerType: ShopSearchSellerType = 2,
): ShopSearchPage {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : {};
  const list = Array.isArray(data.list) ? data.list : [];
  const items: ShopSearchItem[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const item = normalizeShopSearchItem(entry, fallbackRegion, fallbackSellerType);
    if (item) items.push(item);
  }
  const total = readNumber(data.total ?? data.total_cnt);
  return { items, total };
}

/**
 * 解析站点一级类目（只保留 c_code + c_name，供下拉使用）
 * @param payload categoryInfo 接口响应
 */
export function extractShopCategories(payload: unknown): ShopSearchCategory[] {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : {};
  const list = Array.isArray(data.category) ? data.category : [];
  const seen = new Set<string>();
  const categories: ShopSearchCategory[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const id = entry.c_code == null ? '' : String(entry.c_code).trim();
    const name = entry.c_name == null ? '' : String(entry.c_name).trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    categories.push({ id, name });
  }
  return categories;
}

/** FastMoss 类目树扁平条目（供服务端做 TK → FastMoss 二级映射） */
export interface FastMossCategoryNode {
  c_code: string;
  c_name: string;
  parent_cid: string | null;
  level: number;
}

const CATEGORY_CHILD_KEYS = [
  'children',
  'child',
  // 实测 FastMoss categoryInfo 的二级类目放在 sub 字段
  'sub',
  'sub_category',
  'subCategory',
  'category_list',
  'categories',
  'list',
  'items',
];

/**
 * 递归解析 categoryInfo 的一级/二级类目树。
 * FastMoss 只有一级/二级 c_code；嵌套字段名不稳定，这里按常见键逐个探测。
 */
export function extractShopCategoryTree(payload: unknown): FastMossCategoryNode[] {
  const root = isRecord(payload) ? payload : {};
  const data = isRecord(root.data) ? root.data : {};
  const list = Array.isArray(data.category) ? data.category : [];
  const result: FastMossCategoryNode[] = [];
  const seen = new Set<string>();

  const walk = (entries: unknown[], parent: string | null, level: number): void => {
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const id = entry.c_code == null ? '' : String(entry.c_code).trim();
      const name = entry.c_name == null ? '' : String(entry.c_name).trim();
      // 兼容扁平返回（同一数组里混放一级/二级，用 parent_id 区分）
      const declaredParent = entry.parent_cid ?? entry.parent_id;
      const parentForNode =
        declaredParent == null || String(declaredParent).trim() === '' || String(declaredParent) === '0'
          ? parent
          : String(declaredParent).trim();
      const levelForNode = declaredParent == null ? level : parentForNode ? 2 : 1;
      if (id && name && !seen.has(id)) {
        seen.add(id);
        result.push({ c_code: id, c_name: name, parent_cid: parentForNode, level: levelForNode });
      }
      for (const key of CATEGORY_CHILD_KEYS) {
        const children = entry[key];
        if (Array.isArray(children) && children.length) {
          walk(children, id || parent, level + 1);
        }
      }
    }
  };

  walk(list, null, 1);
  return result;
}