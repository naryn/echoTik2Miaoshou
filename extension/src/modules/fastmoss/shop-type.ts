/**
 * FastMoss 店铺类型解析与缓存
 *
 * 榜单/相似商品接口本身不返回店铺类型，需要沿商品详情页关联的店铺
 * 再查一次店铺基础信息：
 * - GET /api/goods/v3/base?product_id={id} → data.shop.seller_id
 * - GET /api/shop/v3/base?id={seller_id}   → data.is_cross_board
 *
 * is_cross_board：1=全托管店，2=本土店，3=跨境店（与 FastMoss 店铺详情页一致）。
 * 解析结果按 seller_id 缓存，避免同一店铺反复请求。
 */
import type { FastMossProductShopCacheEntry, FastMossShopCacheEntry } from '@/shared/types';

/** 店铺类型：全托管店 */
export const SHOP_TYPE_FULLY_MANAGED = 1;
/** 店铺类型：本土店 */
export const SHOP_TYPE_LOCAL = 2;
/** 店铺类型：跨境店（写死：只有该类型商品允许入库） */
export const SHOP_TYPE_CROSS_BOARD = 3;

/** 把接口返回的店铺类型统一转为数字 */
export function parseShopType(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/** 是否为跨境店（写死判定） */
export function isCrossBoardShopType(value: unknown): boolean {
  return parseShopType(value) === SHOP_TYPE_CROSS_BOARD;
}

/** 店铺类型展示文案 */
export function shopTypeLabel(value: unknown): string {
  switch (parseShopType(value)) {
    case SHOP_TYPE_FULLY_MANAGED:
      return '全托管店';
    case SHOP_TYPE_LOCAL:
      return '本土店';
    case SHOP_TYPE_CROSS_BOARD:
      return '跨境店';
    default:
      return '未知';
  }
}

/** FastMoss 店铺详情页链接 */
export function buildShopDetailUrl(shopId: string): string {
  return `https://www.fastmoss.com/zh/shop-marketing/detail/${encodeURIComponent(shopId)}`;
}

/** 店铺类型解析所需的同源请求函数（由 background 注入页面桥） */
export type ShopTypeFetcher = (path: string) => Promise<unknown>;

/** 解析器选项 */
export interface ShopTypeResolverOptions {
  /** 取消检查 */
  shouldStop?: () => boolean;
  /** 已持久化的商品 → 店铺类型缓存（命中后不再访问详情页） */
  initialProductCache?: Record<string, FastMossProductShopCacheEntry>;
}

/** 店铺类型解析器 */
export interface ShopTypeResolver {
  /** 按商品 ID 解析其详情页关联的店铺（商品 → 店铺 → 类型） */
  resolveProduct(productId: string): Promise<FastMossShopCacheEntry | undefined>;
  /** 按店铺 ID 解析类型 */
  resolveShop(shopId: string): Promise<FastMossShopCacheEntry | undefined>;
  /** 是否因风控/登录失效停止后续请求 */
  isBlocked(): boolean;
  /** 输出最新缓存与是否有变更（调用方负责持久化） */
  snapshot(): {
    cache: Record<string, FastMossShopCacheEntry>;
    changed: boolean;
    productCache: Record<string, FastMossProductShopCacheEntry>;
    productChanged: boolean;
  };
}

/** 判断响应是否为普通对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 取出接口 data；风控（MSG_SAFE）/权限（MAG_AUTH）视为阻断。
 * @param payload 接口响应
 */
function readData(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  const code = payload.code;
  if (typeof code === 'string' && /MSG_SAFE|MAG_AUTH/i.test(code)) return null;
  return isRecord(payload.data) ? payload.data : null;
}

/**
 * 创建店铺类型解析器
 * @param fetcher 同源请求函数
 * @param initialCache 已持久化的店铺缓存
 * @param options 选项
 */
export function createShopTypeResolver(
  fetcher: ShopTypeFetcher,
  initialCache: Record<string, FastMossShopCacheEntry>,
  options: ShopTypeResolverOptions = {},
): ShopTypeResolver {
  const cache: Record<string, FastMossShopCacheEntry> = { ...initialCache };
  const productCache: Record<string, FastMossProductShopCacheEntry> = {
    ...(options.initialProductCache ?? {}),
  };
  const pending = new Map<string, Promise<FastMossShopCacheEntry | undefined>>();
  let changed = false;
  let productChanged = false;
  let blocked = false;

  /**
   * 解析店铺类型（缓存优先）
   * @param shopId FastMoss 店铺 ID（seller_id）
   */
  async function resolveShop(shopId: string): Promise<FastMossShopCacheEntry | undefined> {
    if (blocked || options.shouldStop?.()) return undefined;
    if (!/^\d{5,}$/.test(shopId)) return undefined;
    const cached = cache[shopId];
    // 对标店铺同步来的类型未经 FastMoss 核实，需重新请求店铺详情确认后覆盖
    if (cached && cached.source !== 'watchlist') return cached;
    const inflight = pending.get(shopId);
    if (inflight) return inflight;

    const task = (async () => {
      let payload: unknown;
      try {
        payload = await fetcher(`/api/shop/v3/base?id=${encodeURIComponent(shopId)}`);
      } catch {
        blocked = true;
        return undefined;
      }
      const data = readData(payload);
      if (!data) {
        blocked = true;
        return undefined;
      }
      const sellerType = parseShopType(data.is_cross_board);
      if (sellerType === undefined) return undefined;
      const entry: FastMossShopCacheEntry = {
        shop_id: String(data.seller_id ?? shopId),
        shop_name: typeof data.shop_name === 'string' ? data.shop_name : undefined,
        shop_avatar: typeof data.shop_avatar === 'string' ? data.shop_avatar : undefined,
        region: typeof data.region === 'string' ? data.region : undefined,
        seller_type: sellerType,
        updated_at: new Date().toISOString(),
        source: 'fastmoss',
      };
      cache[entry.shop_id] = entry;
      changed = true;
      return entry;
    })();

    pending.set(shopId, task);
    try {
      return await task;
    } finally {
      pending.delete(shopId);
    }
  }

  /**
   * 解析商品详情页关联店铺（商品 → seller_id → 店铺类型）
   * @param productId FastMoss 商品 ID
   */
  async function resolveProduct(productId: string): Promise<FastMossShopCacheEntry | undefined> {
    if (blocked || options.shouldStop?.()) return undefined;
    if (!/^\d{6,}$/.test(productId)) return undefined;

    // 商品库命中：直接复用商品 → 店铺类型，不再访问商品详情页/店铺详情页
    const cachedProduct = productCache[productId];
    if (cachedProduct) {
      return {
        shop_id: cachedProduct.shop_id,
        shop_name: cachedProduct.shop_name,
        region: cachedProduct.region,
        seller_type: cachedProduct.seller_type,
        updated_at: cachedProduct.updated_at,
      };
    }

    let payload: unknown;
    try {
      payload = await fetcher(`/api/goods/v3/base?product_id=${encodeURIComponent(productId)}`);
    } catch {
      blocked = true;
      return undefined;
    }
    const data = readData(payload);
    if (!data) {
      blocked = true;
      return undefined;
    }
    const shop = isRecord(data.shop) ? data.shop : {};
    const shopIdRaw = shop.seller_id ?? shop.shop_id;
    const shopId = shopIdRaw == null ? '' : String(shopIdRaw);
    const info = await resolveShop(shopId);
    if (!info) return undefined;

    // 商品详情自带店铺名/头像/站点，补进缓存，后续同店铺商品可直接复用
    const name = typeof shop.name === 'string' ? shop.name : undefined;
    const avatar = typeof shop.avatar === 'string' ? shop.avatar : undefined;
    const region = typeof shop.region === 'string' ? shop.region : undefined;
    const merged: FastMossShopCacheEntry = {
      ...info,
      shop_name: info.shop_name ?? name,
      shop_avatar: info.shop_avatar ?? avatar,
      region: info.region ?? region,
    };
    if (name || avatar || region) {
      cache[info.shop_id] = merged;
      changed = true;
    }
    // 写入商品库：后续同商品直接命中，不再访问商品详情页
    productCache[productId] = {
      product_id: productId,
      shop_id: merged.shop_id,
      shop_name: merged.shop_name,
      region: merged.region,
      seller_type: merged.seller_type,
      updated_at: new Date().toISOString(),
    };
    productChanged = true;
    return merged;
  }

  return {
    resolveProduct,
    resolveShop,
    isBlocked: () => blocked,
    snapshot: () => ({ cache, changed, productCache, productChanged }),
  };
}
