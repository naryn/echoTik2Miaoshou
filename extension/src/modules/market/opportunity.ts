/**
 * 商机中心上报行类型：与服务端快照接口（keywords / high_potential / hot_products）字段契约对齐。
 *
 * 数据来源为妙手 ERP 接口，由 `miaoshou-source.ts` 负责抓取与映射。
 */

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
