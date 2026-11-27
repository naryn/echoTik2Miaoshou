/**
 * 妙手商机提报：跨上下文共享类型（content script / background / 存储）
 *
 * 命名与设计文档 `docs/superpowers/specs/2026-11-26-miaoshou-opportunity-submit-design.md` 一致：
 * 商机（opportunity）→ 本地店铺商品库（shop_products）→ LLM 匹配 → 单条提报。
 */

/** 店铺商品状态（妙手 `status` 字段实测值） */
export type ShopProductStatus = 'onsale' | 'forsale' | 'draft' | 'suspendSales' | 'deleted';

/** 本地店铺商品（IndexedDB `shop_products`，主键 `id`） */
export interface ShopProduct {
  /** 主键：`${shop_id}:${platform_item_id}` */
  id: string;
  shop_id: number;
  /** 提报用的 TikTok 商品 ID */
  platform_item_id: string;
  /** 妙手内部商品 ID */
  item_id: string;
  site: string;
  title: string;
  /** 归一化标题（小写、去重音、压缩空白），用于匹配与展示 */
  title_norm: string;
  status: ShopProductStatus;
  /** 平台原始状态码（实测 "4"） */
  platform_status: string;
  /** 三级类目 ID */
  cid: string;
  breadcrumb: string;
  price: string;
  stock: string;
  pic_url: string;
  sku_count: string;
  has_submit_opportunity: boolean;
  gmt_platform_modified: string;
  synced_at: number;
}

/** 商机摘要（页面拉取后传给 background 打分/聚类的最小结构） */
export interface OpportunityBrief {
  id: string;
  title: string;
  keywords: string;
  site: string;
  /** 中文类目路径：家居用品 > 节日和派对用品 > 节日装饰 */
  cat: string;
  /** 三级类目 ID（用于在本店商品库里匹配同类目商品） */
  categoryLevel3?: string;
  /** 详情里的提报要求类目 */
  requiredCat?: string;
  brand?: string | null;
  searchVolume?: string;
  competitor?: string;
  videoPv?: string;
  recom?: string;
  createdAt?: string;
}

/** 商机聚类结果（background 返回） */
export interface OpportunityClusterSummary {
  id: number;
  /** 簇代表词：簇内搜索量最高商机的标题 */
  rep: string;
  /** 高频商机词（最多 6 个） */
  keywords: string[];
  opportunityCount: number;
  searchVolumeSum: number;
  competitorAvg: number;
  videoPvAvg: number;
  /** 命中「热门/缺货/趋势」的商机占比 0–1 */
  hotRatio: number;
  /** 新鲜度 0–1（越新越高） */
  freshness: number;
  /** 7 日搜索量增量（%）；首次运行无快照时为 null */
  delta7d: number | null;
  /** 0–100 */
  priority: number;
  memberIds: string[];
}

/** 聚类分析结果 */
export interface OpportunityAnalysis {
  clusters: OpportunityClusterSummary[];
  /** 单个商机优先级（0–100），按簇优先级 + 簇内搜索量排序后写入 */
  opportunityPriority: Record<string, number>;
  /** 聚类是否降级（向量不可用时按标题词重合聚簇） */
  degraded: boolean;
  /** 本次使用的商机数 */
  total: number;
}

/** 商机字段级提报要求（`getOpportunityDetail`） */
export interface OpportunityDetail {
  productCategory: string;
  productStatus: string;
  keywords: string;
  productBrand: string | null;
  actionType: string;
}

/** 远端可提报商品（`searchOpportunityItemList`） */
export interface OpportunityItem {
  platformItemId: string;
  shopId: number | string;
  shopName: string;
  title: string;
  picUrl: string;
  price: string;
  stock: string;
  hasSubmitOpportunity: boolean;
}

/** LLM 打分候选（传给 background） */
export interface MatchCandidate {
  id: string;
  title: string;
}

/** 单条匹配结果 */
export interface ScoredCandidate {
  id: string;
  title: string;
  score: number;
  /** LLM 原文依据（2–6 词），校验失败时为空 */
  evidence: string;
  reason: string;
  /** score >= 80 */
  highConfidence: boolean;
  tier: 'SAME_PRODUCT' | 'SAME_TYPE' | 'SKIPPED';
}

/** 打分结果 */
export interface ScoreResult {
  requiredType: string;
  requiredAttrs: string;
  scores: ScoredCandidate[];
  /** true 表示 LLM 不可用、已降级为词法分 */
  degraded: boolean;
  ms: number;
  error?: string;
}

/** 提报记录（`searchSubmissionRecordList`） */
export interface SubmissionRecord {
  opportunityId: string;
  platformItemId: string;
  status: 'APPROVED' | 'PENDING' | 'REJECTED' | string;
  rejectionReason: string;
  gmtSubmit: string;
}

/** 提报台账记录（本地最近 500 条） */
export interface SubmissionLedgerRecord {
  /** `${opportunity_id}:${platform_item_id}:${shop_id}` */
  id: string;
  opportunity_id: string;
  platform_item_id: string;
  shop_id: number;
  status: string;
  reason: string;
  score: number;
  title: string;
  at: number;
  dry_run: boolean;
}

/** 覆层配置（chrome.storage.local `opportunity_config`） */
export interface OpportunityConfig {
  site: string;
  /** 默认店铺；null 表示使用接口返回的第一个店铺 */
  shopId: number | null;
  /** 每个商机最多提报条数（1–5） */
  pickPerOpportunity: number;
  /** 每个方向簇最多处理的商机数 */
  opportunitiesPerCluster: number;
  /** 试运行：只出结果不提交 */
  dryRun: boolean;
  /** 提报门槛（默认 60） */
  minScore: number;
  /** 单次运行提交上限 */
  maxSubmissions: number;
  /** 提交间隔（毫秒） */
  submitIntervalMs: number;
}

/** LLM 配置（chrome.storage.local `llm_config`） */
export interface LlmConfig {
  base_url: string;
  model: string;
  embed_model: string;
  timeout_ms: number;
}

/** 店铺商品同步状态（chrome.storage.local `shop_sync_state`） */
export interface ShopSyncState {
  last_sync_at: number | null;
  total: number;
  status_counts: Record<string, number>;
}

/** 运行检查点 / 最近一次运行摘要（chrome.storage.local `opportunity_run_state`） */
export interface OpportunityRunState {
  run_id: string;
  started_at: number;
  updated_at: number;
  stage: string;
  shop_id: number;
  site: string;
  category_ids: string[];
  done_opportunity_ids: string[];
  stats: {
    submitted: number;
    approved: number;
    rejected: number;
    pending: number;
    skipped: number;
    failed: number;
  };
  dry_run: boolean;
}
