/**
 * 商机中心数据归一化：把 seller lead/list 响应行转成服务端快照接口可接收的结构。
 *
 * 三类数据共用同一接口，仅请求体不同：
 * - opportunity_type=201 → 热词（keywords）
 * - opportunity_type=202 → 热销商品卡片（hot_products）
 * - 高潜力商品页签 → 高潜力商品（high_potential，opportunity_type=3）
 */

/** 商机中心页签请求类型 */
export type MarketTab = 'high_potential' | 'hot_keywords' | 'undiscovered_keywords' | 'all_hot_products';

/** 单页条数：与服务端页签实测一致 */
export const MARKET_PAGE_SIZE = 100;

/**
 * 页签请求体模板
 * page_number / page_size 会在翻页时覆盖。
 */
export const MARKET_REQUEST_BODIES: Record<MarketTab, Record<string, unknown>> = {
  high_potential: {
    opportunity_type: 3,
    tab_code_filter: ['high_potential_products'],
    tab: 'high_potential_products',
    sort_field: 1,
    page_number: 1,
    page_size: MARKET_PAGE_SIZE,
    use_like: false,
    traffic_source: 'seller_organic',
  },
  hot_keywords: {
    opportunity_type: 2,
    tab_code_filter: ['trending_keywords', 'top_search_keywords'],
    tab: 'trending_keywords',
    sort_field: 1,
    page_number: 1,
    page_size: MARKET_PAGE_SIZE,
    use_like: false,
    traffic_source: 'seller_organic',
  },
  undiscovered_keywords: {
    opportunity_type: 2,
    tab_code_filter: ['trending_keywords', 'high_demand_low_supply_latam'],
    tab: 'trending_keywords',
    sort_field: 1,
    page_number: 1,
    page_size: MARKET_PAGE_SIZE,
    use_like: false,
    traffic_source: 'seller_organic',
  },
  all_hot_products: {
    opportunity_type: 2,
    tab_code_filter: ['trending_keywords'],
    tab: 'trending_keywords',
    sort_field: 1,
    page_number: 1,
    page_size: MARKET_PAGE_SIZE,
    use_like: false,
    traffic_source: 'seller_organic',
  },
};

/** 热词上报行（服务端 MarketKeywordItemIn） */
export interface MarketKeywordRow {
  lead_id: string;
  keyword: string;
  list_kind: 'hot' | 'undiscovered';
  search_volume: string | number | null;
  search_volume_display: string;
  search_volume_ring_ratio: string | null;
  online_products: string | number | null;
  online_products_display: string;
  level1_cate_name: string;
  level2_cate_name: string;
  level3_cate_name: string;
  lead_source: string;
  is_new_product: boolean;
  rank_position: number;
}

/** 高潜力商品上报行（服务端 MarketHighPotentialItemIn） */
export interface MarketHighPotentialRow {
  lead_id: string;
  external_product_id: string | null;
  title: string;
  image_url: string;
  shop_name: string;
  price_low: string | number | null;
  price_high: string | number | null;
  display_price: string;
  l30d_sales_volume: string | number | null;
  l30d_sales_volume_display: string;
  search_volume: string | number | null;
  online_products: string | number | null;
  potential_score: string | number | null;
  gmv: string | number | null;
  level1_cate_name: string;
  level2_cate_name: string;
  level3_cate_name: string;
  rank_position: number;
}

/** 热销商品上报行（服务端 MarketHotProductItemIn） */
export interface MarketHotProductRow {
  lead_id: string;
  external_product_id: string | null;
  title: string;
  image_url: string;
  shop_name: string;
  price: string | number | null;
  display_price: string;
  sales: string | number | null;
  sales_display: string;
  search_volume: string | number | null;
  online_products: string | number | null;
  level1_cate_name: string;
  level2_cate_name: string;
  level3_cate_name: string;
  keyword: string;
  lead_source: string;
  rank_position: number;
}

/** 接口响应解析结果 */
export interface LeadPage {
  items: Record<string, unknown>[];
  /** 接口返回的总条数（可能为空） */
  total: number | null;
  /** 接口业务码（未知结构时为 null） */
  code: number | null;
  message: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 取字符串（数字也转字符串，空值返回空串） */
function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** 按服务端字段上限截断，避免单条超长导致整份快照校验失败 */
function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** 取数字或数字字符串；其余返回 null */
function numeric(value: unknown): string | number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  return null;
}

/** 取整数（用于总数） */
function integer(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

function firstUrl(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string' && entry) return entry;
      if (isObject(entry)) {
        const nested = text(entry.url) || text(entry.pic_url) || text(entry.uri);
        if (nested) return nested;
      }
    }
  }
  if (isObject(value)) return text(value.url) || text(value.pic_url);
  return '';
}

/** 线索来源码：兼容对象与字符串 */
function leadSourceCode(value: unknown): string {
  if (typeof value === 'string') return value;
  if (isObject(value)) return text(value.code) || text(value.name) || text(value.tag_code);
  return '';
}

/** 类目名：优先平铺字段，缺失时用 categories[] 的层级节点 */
function categoryNames(item: Record<string, unknown>): {
  level1: string;
  level2: string;
  level3: string;
} {
  const categories = Array.isArray(item.categories) ? item.categories : [];
  const byLevel = (level: number): string => {
    for (const node of categories) {
      if (!isObject(node)) continue;
      if (integer(node.level) === level) return text(node.name);
    }
    return '';
  };
  return {
    level1: text(item.level1_cate_name) || byLevel(1),
    level2: text(item.level2_cate_name) || byLevel(2),
    level3: text(item.level3_cate_name) || byLevel(3),
  };
}

/** 202 卡片没有独立商品 ID，为 "0" 时按缺失处理 */
function externalProductId(value: unknown): string | null {
  const id = text(value).trim();
  return id && id !== '0' ? id : null;
}

/**
 * 从 lead/list 响应中提取行数据与总数。
 * 接口 data 结构可能随版本变化，这里按常见容器逐个尝试。
 */
export function extractLeadPage(payload: unknown): LeadPage {
  const root = isObject(payload) ? payload : {};
  const data = root.data;
  const containers: unknown[] = [
    data,
    isObject(data) ? data.data : null,
    isObject(data) ? data.list : null,
    isObject(data) ? data.items : null,
    isObject(data) ? data.leads : null,
    isObject(data) ? data.product_list : null,
    isObject(data) ? data.products : null,
  ];
  let items: Record<string, unknown>[] = [];
  for (const container of containers) {
    if (Array.isArray(container)) {
      items = container.filter(isObject);
      break;
    }
  }
  const total =
    integer(root.total_product_count) ??
    (isObject(data) ? integer(data.total_product_count) ?? integer(data.total) : null) ??
    integer(root.total);
  return {
    items,
    total,
    code: root.code === undefined ? null : integer(root.code),
    message: text(root.message),
  };
}

/** 201 热词行 */
export function normalizeKeyword(
  item: Record<string, unknown>,
  listKind: 'hot' | 'undiscovered',
  rankPosition: number,
): MarketKeywordRow | null {
  const leadId = text(item.lead_id).trim();
  const keyword = text(item.lead_name) || text(item.keyword);
  if (!leadId || !keyword) return null;
  const categories = categoryNames(item);
  const tags = Array.isArray(item.incentive_tags) ? item.incentive_tags.map(text) : [];
  return {
    lead_id: clip(leadId, 128),
    keyword: clip(keyword, 512),
    list_kind: listKind,
    search_volume: numeric(item.search_volume),
    search_volume_display: clip(text(item.search_volume_format), 32),
    search_volume_ring_ratio: clip(text(item.search_volume_ring_ratio), 32) || null,
    online_products: numeric(item.online_products),
    online_products_display: clip(text(item.online_products_format), 32),
    level1_cate_name: clip(categories.level1, 256),
    level2_cate_name: clip(categories.level2, 256),
    level3_cate_name: clip(categories.level3, 256),
    lead_source: clip(leadSourceCode(item.lead_source_tag ?? item.lead_source), 64),
    is_new_product: tags.includes('new_product_exposure') || item.is_new_create === true,
    rank_position: rankPosition,
  };
}

/** 高潜力商品行 */
export function normalizeHighPotential(
  item: Record<string, unknown>,
  rankPosition: number,
): MarketHighPotentialRow | null {
  const leadId = text(item.lead_id).trim();
  const title = text(item.lead_name) || text(item.title);
  if (!leadId || !title) return null;
  const categories = categoryNames(item);
  return {
    lead_id: clip(leadId, 128),
    external_product_id: externalProductId(item.real_external_product_id ?? item.external_product_id),
    title: clip(title, 1024),
    image_url: clip(firstUrl(item.pic_url ?? item.image_url), 4096),
    shop_name: clip(text(item.shop_name) || text(item.seller_name), 256),
    price_low: numeric(item.recommend_price_low),
    price_high: numeric(item.recommend_price_high),
    display_price: clip(text(item.display_price), 64),
    l30d_sales_volume: numeric(item.l30d_sales_volume),
    l30d_sales_volume_display: clip(text(item.l30d_sales_volume_format), 32),
    search_volume: numeric(item.search_volume),
    online_products: numeric(item.online_products),
    potential_score: numeric(item.potential_score),
    gmv: numeric(item.gmv_l30d ?? item.gmv),
    level1_cate_name: clip(categories.level1, 256),
    level2_cate_name: clip(categories.level2, 256),
    level3_cate_name: clip(categories.level3, 256),
    rank_position: rankPosition,
  };
}

/** 202 热销商品卡片行 */
export function normalizeHotProduct(
  item: Record<string, unknown>,
  rankPosition: number,
): MarketHotProductRow | null {
  const leadId = text(item.lead_id).trim();
  const title = text(item.lead_name) || text(item.title);
  if (!leadId || !title) return null;
  const categories = categoryNames(item);
  return {
    lead_id: clip(leadId, 128),
    external_product_id: externalProductId(item.real_external_product_id ?? item.external_product_id),
    title: clip(title, 1024),
    image_url: clip(firstUrl(item.pic_url ?? item.image_url), 4096),
    shop_name: clip(text(item.shop_name) || text(item.seller_name), 256),
    price: numeric(item.price ?? item.sale_price ?? item.recommend_price_low),
    display_price: clip(text(item.display_price), 64),
    sales: numeric(item.sales_volume ?? item.sold_count ?? item.l30d_sales_volume),
    sales_display: clip(
      text(item.sales_volume_format ?? item.sold_count_format ?? item.l30d_sales_volume_format),
      32,
    ),
    search_volume: numeric(item.search_volume),
    online_products: numeric(item.online_products),
    level1_cate_name: clip(categories.level1, 256),
    level2_cate_name: clip(categories.level2, 256),
    level3_cate_name: clip(categories.level3, 256),
    keyword: clip(text(item.keyword) || text(item.related_keyword), 512),
    lead_source: clip(leadSourceCode(item.lead_source_tag ?? item.lead_source), 64),
    rank_position: rankPosition,
  };
}

/** 行类型标记：供调用方按页签/opportunity_type 分派 */
export type MarketRow =
  | { kind: 'keyword'; row: MarketKeywordRow }
  | { kind: 'high_potential'; row: MarketHighPotentialRow }
  | { kind: 'hot_product'; row: MarketHotProductRow };

/**
 * 归一化单行；高潜力页签忽略 opportunity_type，其余按 201/202 分派。
 * @param tab 当前页签
 * @param item 接口行
 * @param rankPosition 列表位次（从 1 开始）
 */
export function normalizeMarketRow(
  tab: MarketTab,
  item: Record<string, unknown>,
  rankPosition: number,
): MarketRow | null {
  if (tab === 'high_potential') {
    const row = normalizeHighPotential(item, rankPosition);
    return row ? { kind: 'high_potential', row } : null;
  }
  const type = integer(item.opportunity_type);
  if (type === 201) {
    const row = normalizeKeyword(
      item,
      tab === 'undiscovered_keywords' ? 'undiscovered' : 'hot',
      rankPosition,
    );
    return row ? { kind: 'keyword', row } : null;
  }
  if (type === 202) {
    const row = normalizeHotProduct(item, rankPosition);
    return row ? { kind: 'hot_product', row } : null;
  }
  return null;
}

/** 热词去重键：归一化后的关键词 */
export function keywordKey(keyword: string): string {
  return keyword.trim().toLowerCase().replace(/\s+/g, ' ');
}
