/**
 * 商机中心数据源：妙手 ERP 接口
 *
 * 数据映射（全部来自妙手，避免词与 ID 不属于同一套）：
 * - 热词：妙手商机中心「关键词」商机（opportunityType=KEYWORD），词与 platformOpportunityId 同源
 * - 高潜力：妙手商机中心「产品」商机（opportunityType=PRODUCT），本身即为可提报的潜力商品
 * - 热销：妙手「数据选品 > TikTok 热销」日榜（productSellTop），带 TikTok 商品 ID，可直接按 ID 匹配
 */
import {
  extractList,
  extractTotal,
  fetchSupportShops,
  miaoshouApi,
  MIAOSHOU_ENDPOINTS,
  type ApiDeps,
  type OpportunityRow,
} from '@/modules/miaoshou/opportunity-api';
import type {
  MarketHighPotentialRow,
  MarketHotProductRow,
  MarketKeywordRow,
} from './opportunity';

/** 妙手商机中心页面（数据来源标记） */
export const MIAOSHOU_MARKET_SOURCE_URL = 'https://erp.91miaoshou.com/tiktok/item/opportunity/index';
/** 妙手数据选品 TikTok 热销页 */
export const MIAOSHOU_HOT_SALE_URL = 'https://erp.91miaoshou.com/common/selecting_products_tiktok';

/** 商机列表单页条数（实测支持 100） */
const MARKET_MIAOSHOU_PAGE_SIZE = 100;
/** 商机列表单类最多翻页数 */
const MARKET_MIAOSHOU_MAX_PAGES = 20;
/** 热销榜默认取前 N 条 */
const MARKET_HOT_DEFAULT_LIMIT = 300;
/** 热销榜单页条数（实测支持 100） */
const MARKET_HOT_PAGE_SIZE = 100;
/** 低竞争标签（妙手关键词商机可能返回） */
const UNDISCOVERED_KEYWORD_TAGS = new Set(['low_competition', 'tag_low_supply']);
/** 妙手热销榜接口 */
const MIAOSHOU_HOT_SALE_ENDPOINT = '/common/tiktok_hot_sale/searchProductTopList';

/** 采集结果（与 MarketSyncReport 所需字段对齐） */
export interface MiaoshouMarketCollection {
  keywords: MarketKeywordRow[];
  high_potential: MarketHighPotentialRow[];
  hot_products: MarketHotProductRow[];
  is_complete: boolean;
  warnings: string[];
  source_url: string;
  captured_at: string;
}

/** 采集参数 */
export interface MiaoshouMarketOptions {
  /** 站点（MX / US ...） */
  region?: string;
  /** 商机列表每类最多翻页数 */
  maxPages?: number;
  /** 热销榜取前 N 条 */
  hotLimit?: number;
}

/** 妙手热销榜行（字段来自 `searchProductTopList`） */
export interface HotSaleItem {
  productId?: string;
  productName?: string;
  firstCoverUrl?: string;
  listThumbnail?: string;
  sellerName?: string;
  spuAvgPrice?: number | string;
  minPrice?: string;
  maxPrice?: string;
  currency?: string;
  currencySymbol?: string;
  totalSaleCnt?: string;
  totalSaleGmvAmt?: number | string;
  categoryName?: string;
  categoryId?: string;
}

/** 按服务端字段上限截断，避免单条超长导致整份快照校验失败 */
function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * 关键词商机 → 热词行
 * 妙手的关键词短语在 `title`（如 "esferas de carton navideñas"），行内的 `queryWords`
 * 是逗号分隔的切词结果（如 "Incensiere,decorativo,arabo"），不能拆成多个热词，否则会丢语义。
 * @param rows 商机列表
 */
export function keywordRowsFromOpportunities(rows: OpportunityRow[]): MarketKeywordRow[] {
  const out: MarketKeywordRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.opportunityType && row.opportunityType !== 'KEYWORD') continue;
    const leadId = String(row.platformOpportunityId ?? '').trim();
    const keyword = (
      String(row.title ?? '').trim()
      || String(row.queryWords ?? '').replace(/[,，]+/g, ' ').replace(/\s+/g, ' ').trim()
    );
    if (!leadId || !keyword || seen.has(keyword.toLowerCase())) continue;
    seen.add(keyword.toLowerCase());
    const listKind = (row.tagCodes ?? []).some((code) => UNDISCOVERED_KEYWORD_TAGS.has(code))
      ? 'undiscovered'
      : 'hot';
    out.push({
      lead_id: clip(leadId, 128),
      keyword: clip(keyword, 512),
      list_kind: listKind,
      search_volume: row.searchVolume ?? null,
      search_volume_display: clip(String(row.searchVolume ?? ''), 32),
      search_volume_ring_ratio: null,
      online_products: row.competitorProductCount ?? null,
      online_products_display: clip(String(row.competitorProductCount ?? ''), 32),
      level1_cate_name: clip(String(row.categoryNameLevel1 ?? ''), 256),
      level2_cate_name: clip(String(row.categoryNameLevel2 ?? ''), 256),
      level3_cate_name: clip(String(row.categoryNameLevel3 ?? ''), 256),
      lead_source: 'miaoshou',
      is_new_product: false,
      rank_position: out.length + 1,
    });
  }
  return out;
}

/**
 * 产品商机 → 高潜力商品
 * 妙手「产品」商机本身就是可提报给店铺的潜力商品，全部归入高潜力。
 * @param rows 产品商机列表
 */
export function highPotentialRowsFromOpportunities(rows: OpportunityRow[]): MarketHighPotentialRow[] {
  const out: MarketHighPotentialRow[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.opportunityType && row.opportunityType !== 'PRODUCT') continue;
    const leadId = String(row.platformOpportunityId ?? '').trim();
    const title = String(row.title ?? '').trim();
    if (!leadId || !title || seen.has(leadId)) continue;
    seen.add(leadId);
    out.push({
      lead_id: clip(leadId, 128),
      external_product_id: row.externalProductId ? clip(String(row.externalProductId), 128) : null,
      title: clip(title, 1024),
      image_url: clip(String(row.referenceImages?.[0] ?? ''), 4096),
      shop_name: clip(String(row.shopList?.[0]?.shopName ?? ''), 256),
      price_low: null,
      price_high: null,
      display_price: '',
      l30d_sales_volume: row.estMarketSalesVolume ?? null,
      l30d_sales_volume_display: clip(String(row.estMarketSalesVolume ?? ''), 32),
      search_volume: row.searchVolume ?? null,
      online_products: row.competitorProductCount ?? null,
      potential_score: null,
      gmv: row.estMarketGmv ?? null,
      level1_cate_name: clip(String(row.categoryNameLevel1 ?? ''), 256),
      level2_cate_name: clip(String(row.categoryNameLevel2 ?? ''), 256),
      level3_cate_name: clip(String(row.categoryNameLevel3 ?? ''), 256),
      rank_position: out.length + 1,
    });
  }
  return out;
}

/**
 * 妙手热销榜 → 热销商品行
 * @param items 热销榜原始行
 * @param startRank 起始位次（翻页时递增）
 */
export function hotProductRowsFromTopList(
  items: HotSaleItem[],
  startRank = 1,
): MarketHotProductRow[] {
  const out: MarketHotProductRow[] = [];
  for (const item of items) {
    const productId = String(item.productId ?? '').trim();
    const title = String(item.productName ?? '').trim();
    if (!productId || !title) continue;
    const avgPrice = Number(item.spuAvgPrice);
    const symbol = String(item.currencySymbol ?? item.currency ?? '');
    out.push({
      lead_id: clip(productId, 128),
      // 妙手热销榜带 TikTok 商品 ID，可直接与 FastMoss 商品按 ID 精确匹配
      external_product_id: clip(productId, 128),
      title: clip(title, 1024),
      image_url: clip(String(item.firstCoverUrl ?? item.listThumbnail ?? ''), 4096),
      shop_name: clip(String(item.sellerName ?? ''), 256),
      price: Number.isFinite(avgPrice) ? avgPrice : (item.minPrice ?? null),
      display_price: Number.isFinite(avgPrice) ? `${symbol}${avgPrice.toFixed(2)}` : '',
      sales: item.totalSaleCnt ?? null,
      sales_display: clip(String(item.totalSaleCnt ?? ''), 32),
      search_volume: null,
      online_products: null,
      level1_cate_name: clip(String(item.categoryName ?? ''), 256),
      level2_cate_name: '',
      level3_cate_name: '',
      keyword: '',
      lead_source: 'miaoshou_hot_sale',
      rank_position: startRank + out.length,
    });
  }
  return out;
}

/** 分页拉取某一类商机 */
async function fetchOpportunities(
  type: 'KEYWORD' | 'PRODUCT',
  shopIds: number[],
  deps: ApiDeps,
  maxPages: number,
): Promise<{ rows: OpportunityRow[]; complete: boolean }> {
  const rows: OpportunityRow[] = [];
  let complete = true;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await miaoshouApi<unknown>(
      MIAOSHOU_ENDPOINTS.opportunityList,
      {
        json: {
          filter: { opportunityType: type, opportunityStatus: 'ACTIVE', shopIds, tagCodes: [] },
          pagination: { page, pageSize: MARKET_MIAOSHOU_PAGE_SIZE },
        },
      },
      deps,
    );
    const list = extractList<OpportunityRow>(data);
    const total = extractTotal(data);
    rows.push(...list);
    if (!list.length) break;
    if (total != null && rows.length >= total) break;
    if (total == null && list.length < MARKET_MIAOSHOU_PAGE_SIZE) break;
    if (page === maxPages) complete = false;
  }
  return { rows, complete };
}

/**
 * 拉取妙手「数据选品 > TikTok 热销」日榜
 * @param deps HTTP 依赖
 * @param region 站点
 * @param limit 取前 N 条
 */
export async function collectHotProductsFromMiaoshou(
  deps: ApiDeps,
  region: string,
  limit: number,
): Promise<MarketHotProductRow[]> {
  const cap = Math.min(Math.max(limit, 1), 1000);
  const pages = Math.ceil(cap / MARKET_HOT_PAGE_SIZE);
  const rows: MarketHotProductRow[] = [];
  let total: number | null = null;
  for (let page = 1; page <= pages; page += 1) {
    const data = await miaoshouApi<{ productTopList?: HotSaleItem[]; total?: number | string }>(
      MIAOSHOU_HOT_SALE_ENDPOINT,
      {
        form: {
          topListType: 'productSellTop',
          region,
          categoryId: '',
          sortField: 'totalSaleCnt',
          sortType: 'desc',
          topCycleType: 'day',
          pageNo: page,
          pageSize: MARKET_HOT_PAGE_SIZE,
        },
      },
      deps,
    );
    const list = Array.isArray(data?.productTopList) ? data.productTopList : [];
    if (data?.total != null) {
      const parsed = Number(data.total);
      if (Number.isFinite(parsed)) total = parsed;
    }
    rows.push(...hotProductRowsFromTopList(list, rows.length + 1));
    if (!list.length) break;
    if (total != null && rows.length >= Math.min(total, cap)) break;
    if (list.length < MARKET_HOT_PAGE_SIZE) break;
  }
  return rows.slice(0, cap);
}

/**
 * 从妙手采集热词/高潜力/热销
 * @param deps HTTP 依赖（background 注入妙手页面桥）
 * @param options 站点、翻页上限、热销条数
 */
export async function collectMarketFromMiaoshou(
  deps: ApiDeps,
  options: MiaoshouMarketOptions = {},
): Promise<MiaoshouMarketCollection> {
  const region = String(options.region ?? 'MX').trim().toUpperCase();
  const maxPages = Math.min(Math.max(options.maxPages ?? MARKET_MIAOSHOU_MAX_PAGES, 1), 100);
  const hotLimit = Math.min(Math.max(options.hotLimit ?? MARKET_HOT_DEFAULT_LIMIT, 1), 1000);
  const shops = (await fetchSupportShops(deps)).filter(
    (shop) => String(shop.site ?? '').toUpperCase() === region,
  );
  if (!shops.length) {
    throw new Error(`妙手账号下未找到 ${region} 站点店铺，无法同步商机中心`);
  }
  const shopIds = shops.map((shop) => shop.shopId);
  const warnings: string[] = [];

  const [keywordPage, productPage, hotProducts] = await Promise.all([
    fetchOpportunities('KEYWORD', shopIds, deps, maxPages),
    fetchOpportunities('PRODUCT', shopIds, deps, maxPages),
    collectHotProductsFromMiaoshou(deps, region, hotLimit).catch((e) => {
      warnings.push(
        `妙手热销榜同步失败：${e instanceof Error ? e.message : String(e)}（热销维度将缺失）`,
      );
      return [] as MarketHotProductRow[];
    }),
  ]);
  if (!keywordPage.complete) warnings.push(`商机词超过 ${maxPages} 页，结果可能不完整`);
  if (!productPage.complete) warnings.push(`产品商机超过 ${maxPages} 页，结果可能不完整`);

  const keywords = keywordRowsFromOpportunities(keywordPage.rows);
  const highPotential = highPotentialRowsFromOpportunities(productPage.rows);
  if (!keywords.length) warnings.push('妙手商机中心未返回关键词商机');
  if (!highPotential.length) warnings.push('妙手商机中心未返回产品商机');
  if (!hotProducts.length && !warnings.some((item) => item.includes('热销榜同步失败'))) {
    warnings.push('妙手热销榜未返回数据');
  }

  return {
    keywords,
    high_potential: highPotential,
    hot_products: hotProducts,
    is_complete: keywordPage.complete && productPage.complete,
    warnings,
    source_url: MIAOSHOU_MARKET_SOURCE_URL,
    captured_at: new Date().toISOString(),
  };
}
