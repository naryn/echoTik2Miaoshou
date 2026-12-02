/**
 * FastMoss 适配器（页面桥接 + 请求模板回放）
 *
 * FastMoss 没有公开的榜单接口文档，且接口路径/参数会随前端版本变化，
 * 因此这里采用「抓取页面自身真实请求 → 回放该请求并改写分页参数」的方式：
 * 1. content script 在页面里挂钩 fetch/XHR，记录榜单相关请求（含完整 URL 模板）；
 * 2. 适配器取最近一次榜单请求作为模板，替换分页/站点/周期参数后重放；
 * 3. 响应结构未知，用结构无关的递归提取找商品数组（见 normalize.ts）。
 *
 * 这样即使 FastMoss 改字段名也能工作；若模板缺失会给出明确的可操作错误。
 */
import {
  ERROR_CODES,
  getPeriodStartDate,
  getPeriodType,
  type ProductRankingEntry,
  type CategoryNode,
  type RankingCapabilities,
  type RankingPage,
  type RankingQuery,
  type IRankingAdapter,
} from '@/shared/types';
import { normalizeFastMossItem, extractProductItems, readCrossBorderFlag } from './normalize';

/** content script 捕获到的一次接口调用 */
export interface CapturedApiCall {
  method: 'GET' | 'POST';
  /** 完整 URL（含 query），用于回放 */
  url: string;
  /** POST 请求体（JSON 字符串） */
  body?: string;
  /** 捕获到的签名请求头（回放时原样带回） */
  headers?: Record<string, string>;
  /** 响应顶层字段名（用于诊断） */
  topKeys?: string[];
  status?: number;
  at: string;
}

/** FastMoss 传输层：经 content script 在页面上下文发同源请求 */
export interface FastMossTransport {
  request(payload: {
    path: string;
    params: Record<string, string | number>;
    method?: 'GET' | 'POST';
    body?: unknown;
    /** 回放时携带的签名头（_time / cnonce / fm-sign 等） */
    headers?: Record<string, string>;
  }): Promise<unknown>;
  /** 读取页面捕获到的接口调用 */
  readCapturedCalls(): Promise<CapturedApiCall[]>;
  /** 读取页面 URL 中的筛选条件 */
  readPageSelection(): Promise<Partial<RankingQuery>>;
  /** 抓取前检测页面是否出现滑块/人机验证。 */
  checkChallenge(): Promise<{ state: 'CLEAR' | 'CHALLENGE' | 'ACCESS_RESTRICTED'; evidence: string }>;
}

/** 适配器版本（模板机制变更时递增） */
const ADAPTER_VERSION = 'fastmoss-adapter/0.1.0-template-replay';

/** 单页条数上限（实测 pagesize=20 返回空列表，统一按 10 条/页） */
const MAX_PAGE_SIZE = 10;

/** 可能的“页码”参数名（回放时命中即改写；实测 FastMoss 用 page） */
const PAGE_PARAM_NAMES = ['page', 'pageNum', 'page_no', 'pageNo', 'current', 'currentPage', 'offset', 'start'];
/** 可能的“每页条数”参数名（实测 FastMoss 用 pagesize） */
const PER_PAGE_PARAM_NAMES = ['pagesize', 'per_page', 'perPage', 'pageSize', 'page_size', 'limit', 'size', 'count'];
/** 可能的“站点/国家”参数名 */
const REGION_PARAM_NAMES = ['region', 'country', 'country_code', 'countryCode', 'market', 'area'];
/** 可能的“周期类型”参数名（实测 FastMoss 用 date_type，值 1/2/3 = 日/周/月） */
const PERIOD_TYPE_PARAM_NAMES = ['date_type', 'dateType', 'time_type', 'timeType', 'period', 'date_range', 'dateRange'];
/** 可能的“周期值”参数名（实测 FastMoss 榜单用 date_value；新品榜用 start_date/end_date） */
const PERIOD_VALUE_PARAM_NAMES = ['date_value', 'dateValue', 'date'];
/** 可能的“分类”参数名（实测 FastMoss 用 l1_cid/l2_cid/l3_cid） */
const CATEGORY_PARAM_NAMES = ['l1_cid', 'l2_cid', 'l3_cid', 'category_id', 'categoryId', 'cate_id', 'cateId', 'category'];

/** 周期类型 → FastMoss date_type 枚举（实测：1 日 / 2 周 / 3 月） */
const DATE_TYPE_VALUE: Record<string, number> = { daily: 1, weekly: 2, monthly: 3 };

/** 榜单变体 → 实测接口路径（切换变体时改写模板路径） */
const KNOWN_ENDPOINTS: Record<string, string> = {
  'top-sold': '/api/goods/saleRank',
  'hot-sell': '/api/goods/popRank',
  'news-burst': '/api/goods/newProduct',
  'video-rank': '/api/video/hotGoodsVideoGroupByProduct',
};

/** 参数结构相同、可直接互换的两个畅销/热销接口 */
const SALE_RANK_FAMILY = ['/api/goods/saleRank', '/api/goods/popRank'];

/** 榜单变体 → 实测 order 参数（1,2 = 销量降序；4,2 = 热度降序） */
const ORDER_BY_VARIANT: Record<string, string> = {
  'top-sold': '1,2',
  'hot-sell': '4,2',
};

/**
 * 已由 2026-11-07 的 FastMoss 页面 bundle 确认的一级类目。
 *
 * FastMoss 的分类接口不是稳定公开接口；这个枚举让采集器在它不可用时仍
 * 能展示、保存和回放一级类目。二、三级分类继续由页面 URL 的 l2_cid/l3_cid
 * 透传，避免把猜测的 ID 固化到扩展中。
 */
/**
 * FastMoss 墨西哥站一级类目（2026-11 以服务端已同步的 MX 类目树为准）。
 *
 * 早前版本这里误混入了另一套类目编号（如把 17 当电脑办公、23 当宠物用品），
 * 会让「类目新品榜」抓到错误品类；现按服务端真实树固化，缺少一级类的商品
 * 仍可通过「全部」或页面读取补充。改动请同步 server 的 fastmoss MX 类目数据。
 */
export const FAST_MOSS_L1_CATEGORIES: CategoryNode[] = [
  ['2', '女装与女士内衣'], ['3', '男装与男士内衣'], ['4', '儿童时尚'], ['5', '穆斯林时尚'],
  ['6', '鞋靴'], ['7', '箱包'], ['8', '时尚配件'], ['9', '运动与户外'],
  ['10', '居家日用'], ['11', '厨房用品'], ['12', '家纺布艺'], ['13', '家电'],
  ['14', '美妆个护'], ['15', '电脑办公'], ['16', '手机与数码'], ['17', '宠物用品'],
  ['18', '母婴用品'], ['19', '玩具和爱好'], ['20', '家具'], ['21', '五金工具'],
  ['22', '家装建材'], ['23', '汽车与摩托车'], ['24', '食品饮料'], ['25', '保健'],
  ['26', '图书&杂志&音频'], ['27', '虚拟商品'], ['28', '珠宝与衍生品'], ['30', '收藏品'],
  ['31', '二手'], ['2344592', '预订和优惠券'],
].map(([value, label]) => ({ value, label }));

/** 不依赖页面请求捕获的销量榜模板；页面首屏为 SSR 时也能直接采集。 */
const DEFAULT_TEMPLATES: Record<string, CapturedApiCall> = {
  'top-sold': {
  method: 'GET',
  url: 'https://www.fastmoss.com/api/goods/saleRank?page=1&pagesize=10&order=1%2C2&seller_type=2',
  at: 'bootstrap',
  },
  'hot-sell': { method: 'GET', url: 'https://www.fastmoss.com/api/goods/popRank?page=1&pagesize=10&order=4%2C2&seller_type=2', at: 'bootstrap' },
  'news-burst': { method: 'GET', url: 'https://www.fastmoss.com/api/goods/newProduct?rank_type=11&page=1&pagesize=10&order=1%2C2&seller_type=2', at: 'bootstrap' },
  'video-rank': { method: 'GET', url: 'https://www.fastmoss.com/api/video/hotGoodsVideoGroupByProduct?rank_type=7&page=1&pagesize=10&order=1%2C2&seller_type=2', at: 'bootstrap' },
};

/**
 * 把领域层日期翻译成 FastMoss 榜单接口的 date_value（yyyy-MM-dd）
 * 日榜/周榜都用起始日；月榜用起始月份 yyyy-MM
 * @param query 领域查询
 */
function formatPeriodValue(query: RankingQuery): string | undefined {
  const start = getPeriodStartDate(query);
  if (!start) return undefined;
  const type = getPeriodType(query) ?? 'daily';
  if (type === 'monthly') return start.slice(0, 7);
  return start;
}

/**
 * 计算新品榜需要的 start_date / end_date 区间（FastMoss 新品榜接口按起止日期查询）
 * - 日榜：start=end=起始日
 * - 周榜：end=起始日+6
 * - 月榜：end=当月月末
 * @param query 领域查询
 */
function formatPeriodRange(query: RankingQuery): { start: string; end: string } | undefined {
  const start = getPeriodStartDate(query);
  if (!start) return undefined;
  const explicitEnd = query.period?.endDate
    ?? (query.periodEnd && /^\d{8}$/.test(query.periodEnd)
      ? `${query.periodEnd.slice(0, 4)}-${query.periodEnd.slice(4, 6)}-${query.periodEnd.slice(6, 8)}`
      : undefined);
  if (explicitEnd && /^\d{4}-\d{2}-\d{2}$/.test(explicitEnd)) {
    return { start, end: explicitEnd };
  }
  const startDate = new Date(`${start}T00:00:00Z`);
  if (Number.isNaN(startDate.getTime())) return undefined;
  const fmt = (d: Date): string => d.toISOString().slice(0, 10);
  const type = getPeriodType(query) ?? 'daily';
  const end = new Date(startDate);
  if (type === 'weekly') end.setUTCDate(end.getUTCDate() + 6);
  else if (type === 'monthly') end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { start: fmt(startDate), end: fmt(end) };
}

/**
 * 判断一次捕获的请求是否像榜单数据请求
 * @param call 捕获记录
 */
export function isRankingCall(call: CapturedApiCall): boolean {
  if (!call?.url) return false;
  // 榜单/商品列表类关键字
  return /rank|ranking|product|goods|list|hot|sale|item/i.test(call.url);
}

/**
 * 在 query 参数集合中按候选名改写参数；返回是否命中
 * @param params 参数集合
 * @param names 候选参数名
 * @param apply 取新值（当前旧值用于判断 offset 之类的语义）
 */
function overrideParam(
  params: URLSearchParams,
  names: string[],
  apply: (oldRaw: string) => string | null,
): boolean {
  for (const name of names) {
    if (!params.has(name)) continue;
    const next = apply(params.get(name) ?? '');
    if (next != null) params.set(name, next);
    return true;
  }
  return false;
}

/**
 * 基于捕获模板构造分页请求地址
 * 页码类型自动识别：offset/start 型按 (page-1)*perPage 计算
 * @param template 捕获到的请求
 * @param page 目标页码（从 1 开始）
 * @param perPage 每页条数
 * @param query 查询条件
 */
export function buildReplayUrl(
  template: CapturedApiCall,
  page: number,
  perPage: number,
  query: RankingQuery,
): { path: string; params: Record<string, string | number> } {
  const url = new URL(template.url, 'https://www.fastmoss.com');
  // 已捕获路径与目标榜单接口的关系：
  // - 同一接口 → 保持
  // - saleRank ↔ popRank（参数结构相同）→ 改写路径
  // - newProduct 等参数结构不同的接口 → 不允许跨接口复用模板，提示重新捕获
  const variant = String(query.rankingVariant ?? '');
  const target = variant ? KNOWN_ENDPOINTS[variant] : undefined;
  const captured = url.pathname;
  if (target && captured !== target && Object.values(KNOWN_ENDPOINTS).includes(captured)) {
    const sameFamily = SALE_RANK_FAMILY.includes(captured) && SALE_RANK_FAMILY.includes(target);
    if (sameFamily) {
      url.pathname = target;
    } else {
      throw Object.assign(
        new Error(`当前捕获的接口与所选榜单不匹配：请打开对应的 FastMoss 页面并切换一次筛选后重试`),
        { code: ERROR_CODES.RANKING_SOURCE_NO_CAPTURE },
      );
    }
  }
  // 分页参数：offset/start 型按 (page-1)*perPage 计算，其余按页码
  for (const name of PAGE_PARAM_NAMES) {
    if (!url.searchParams.has(name)) continue;
    const isOffset = name === 'offset' || name === 'start';
    url.searchParams.set(name, isOffset ? String((page - 1) * perPage) : String(page));
  }
  overrideParam(url.searchParams, PER_PAGE_PARAM_NAMES, () => String(perPage));
  // 直连模板没有 region，而 FastMoss 的榜单接口必须携带当前站点区域。
  // 捕获到的请求则保留参数名并覆写值。
  const replacedRegion = overrideParam(url.searchParams, REGION_PARAM_NAMES, () => query.region);
  if (!replacedRegion && query.region) url.searchParams.set('region', query.region);
  // 周期：类型转枚举值（1/2/3），值按日/周/月格式化
  const dateType = DATE_TYPE_VALUE[getPeriodType(query) ?? ''];
  if (dateType != null) overrideParam(url.searchParams, PERIOD_TYPE_PARAM_NAMES, () => String(dateType));
  const periodValue = formatPeriodValue(query);
  if (periodValue) overrideParam(url.searchParams, PERIOD_VALUE_PARAM_NAMES, () => periodValue);
  // 新品榜按起止日期查询（start_date / end_date）
  const range = formatPeriodRange(query);
  if (range) {
    if (url.pathname === KNOWN_ENDPOINTS['news-burst'] || url.searchParams.has('start_date')) {
      url.searchParams.set('start_date', range.start);
    }
    if (url.pathname === KNOWN_ENDPOINTS['news-burst'] || url.searchParams.has('end_date')) {
      url.searchParams.set('end_date', range.end);
    }
  }
  if (url.pathname === KNOWN_ENDPOINTS['news-burst']) url.searchParams.set('rank_type', '11');
  if (url.pathname === KNOWN_ENDPOINTS['video-rank']) {
    url.searchParams.set('rank_type', '7');
    url.searchParams.delete('date_type');
    url.searchParams.delete('date_value');
    url.searchParams.delete('start_date');
    url.searchParams.delete('end_date');
  }
  // 分类：站点约定 l1_cid/l2_cid/l3_cid，l1_cid=all 表示全部分类（等同不筛选）
  if (query.l2CategoryId) {
    // 类目驱动采集：显式下发 l1+l2，并清掉模板里可能残留的三级过滤
    url.searchParams.delete('l3_cid');
    if (query.categoryId && query.categoryId !== 'all') {
      url.searchParams.set('l1_cid', query.categoryId);
    }
    url.searchParams.set('l2_cid', query.l2CategoryId);
  } else if (query.categoryId && query.categoryId !== 'all') {
    // 模板已带分类参数（如从分类列表页捕获的 l1_cid）→ 就地替换；
    // 模板未带分类参数（如榜单页切换分类前的请求）→ 按站点页面约定补 l1_cid
    const replaced = overrideParam(url.searchParams, CATEGORY_PARAM_NAMES, () => query.categoryId!);
    if (!replaced) url.searchParams.set('l1_cid', query.categoryId);
  }
  // 排序：仅对已知变体改写 order（格式如 1,2）
  if (url.searchParams.has('order') && ORDER_BY_VARIANT[variant]) {
    url.searchParams.set('order', ORDER_BY_VARIANT[variant]!);
  }
  // 跨境/本土筛选：各榜单页面统一带 seller_type，同时补 is_cross_border 兼容新品榜等接口
  if (query.sellerType) {
    url.searchParams.set('seller_type', query.sellerType === 'local' ? '1' : '2');
    url.searchParams.set('is_cross_border', query.sellerType === 'cross-border' ? '1' : '0');
  }
  const params: Record<string, string | number> = {};
  url.searchParams.forEach((value, key) => {
    params[key] = value;
  });
  return { path: url.pathname + url.search, params: {} };
}

/**
 * 判断响应是否为 FastMoss 风控拦截（实测被拦时返回 code=MSG_SAFE_0001，data 为占位对象）
 * @param payload 接口响应
 */
export function isRiskBlocked(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const code = (payload as Record<string, unknown>).code;
  return typeof code === 'string' && /MSG_SAFE/i.test(code);
}

/**
 * 判断响应是否要求登录（实测深翻页/未登录会返回 MAG_AUTH_xxxx，但仍带部分数据）
 * @param payload 接口响应
 */
export function isAuthRequired(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const code = (payload as Record<string, unknown>).code;
  return typeof code === 'string' && /MAG_AUTH/i.test(code);
}

/** 风控拦截时的重试次数（实测 MSG_SAFE 为间歇性拦截，稍等重试通常可恢复） */
const RISK_RETRY_TIMES = 2;
/** 风控重试间隔区间（毫秒） */
const RISK_RETRY_MIN_MS = 1500;
const RISK_RETRY_MAX_MS = 3000;

/**
 * 随机等待
 * @param min 最小毫秒
 * @param max 最大毫秒
 */
function randomSleep(min: number, max: number): Promise<void> {
  const delay = min + Math.floor(Math.random() * (max - min + 1));
  return new Promise((resolve) => setTimeout(resolve, delay));
}

/** 详情页「相似商品」同源接口 */
const SIMILAR_ENDPOINT = '/api/goods/v3/similarity';
/** 相似商品单批条数（与详情页一致，每次 6 个） */
const SIMILAR_PAGE_SIZE = 6;
/** 单个种子最多翻多少页相似商品，用于凑满 6 个跨境店 */
const SIMILAR_MAX_PAGES = 3;
/** 单次榜单采集最多用多少个榜单商品作为种子补采相似商品 */
const SIMILAR_MAX_SEEDS = 12;
/** 相似商品接口调用间隔（毫秒）：低频请求，降低触发风控概率 */
const SIMILAR_CALL_MIN_MS = 1200;
const SIMILAR_CALL_MAX_MS = 2200;
/** 查询相似商品所属店铺类型的调用间隔（毫秒） */
const SHOP_CHECK_MIN_MS = 300;
const SHOP_CHECK_MAX_MS = 700;
/**
 * 相似商品补采的总时间预算（毫秒）。
 * 补采属“锦上添花”：命中率低时要逐条查商品/店铺详情，若无上限会连续跑数分钟，
 * 界面上只有进度数字不动，看起来像卡死。超时直接返回已采集部分。
 */
const SIMILAR_BUDGET_MS = 60_000;

/** 相似商品所属店铺检查结果 */
export interface SimilarShopCheck {
  /** 是否跨境店（写死要求：非跨境不收录） */
  cross_border: boolean;
  /** 店铺信息（用于补全相似商品缺失的店铺字段） */
  shop?: { id?: string; name?: string };
  /** 店铺类型原始值：1=全托管，2=本土，3=跨境 */
  seller_type?: number;
}

/** 相似商品补采结束原因 */
export type SimilarStopReason =
  /** 补满目标条数 */
  | 'LIMIT'
  /** 达到时间预算，提前结束 */
  | 'BUDGET'
  /** 触发风控 */
  | 'RISK'
  /** 会员额度/登录权限限制 */
  | 'AUTH'
  /** 用户取消 */
  | 'CANCELLED'
  /** 请求失败 */
  | 'ERROR'
  /** 种子全部处理完 */
  | 'DONE'
  /** 相似列表无更多数据 */
  | 'NO_DATA';

/** 相似商品补采统计（用于界面展示跳过/补采明细） */
export interface SimilarExpansionStats {
  /** 实际参与补采的种子数 */
  seeds: number;
  /** 相似列表返回并扫描过的商品条数 */
  scanned: number;
  /** 扫描后未收录的条数（重复/非跨境/无法确认） */
  skipped: number;
  /** 最终补采收录条数 */
  added: number;
  /** 结束原因 */
  stop: SimilarStopReason;
}

/** 相似商品补采参数 */
export interface SimilarExpansionOptions {
  /** 站点（回填到没有 region 字段的相似商品） */
  region: string;
  /** 追加条目的起始名次（紧随榜单原有条目） */
  startRank: number;
  /** 最多补采多少条 */
  maxEntries: number;
  /** 已补采条数变化回调（用于进度展示） */
  onProgress?: (added: number) => void;
  /** 补采统计回调（结束及每次进度刷新时调用） */
  onStats?: (stats: SimilarExpansionStats) => void;
  /** 取消检查 */
  shouldStop?: () => boolean;
  /**
   * 相似商品列表未带店铺信息时，按商品详情页关联店铺查询是否跨境。
   * 返回 undefined 表示无法确认，此时按非跨境丢弃（写死要求）。
   */
  checkShop?: (productId: string) => Promise<SimilarShopCheck | undefined>;
}

/**
 * 用榜单商品作种子，通过详情页「相似商品」接口补采商品。
 *
 * 新品榜在部分类目只有寥寥数条，详情页的相似商品列表（每页 6 个）可以
 * 作为补充候选。每个种子最多翻 3 页，直到补满 6 个跨境店商品；按外部
 * 商品 ID 去重。写死要求：只收录跨境店商品——接口带 is_cross_border 时
 * 直接判断，否则通过 checkShop 沿商品详情页关联店铺查询店铺类型。
 *
 * @param transport FastMoss 页面桥传输层
 * @param seeds 榜单已采集到的商品（按顺序取前若干个作为种子）
 * @param options 补采参数
 */
export async function collectSimilarRankingEntries(
  transport: FastMossTransport,
  seeds: ProductRankingEntry[],
  options: SimilarExpansionOptions,
): Promise<ProductRankingEntry[]> {
  const out: ProductRankingEntry[] = [];
  const seen = new Set(seeds.map((seed) => seed.external_product_id));
  const uniqueSeeds = seeds
    .filter((seed) => /^\d{6,}$/.test(seed.external_product_id))
    .slice(0, SIMILAR_MAX_SEEDS);

  // 总时间预算：超出后不再发起新请求，直接返回已补采部分
  const startedAt = Date.now();
  const overBudget = (): boolean => Date.now() - startedAt >= SIMILAR_BUDGET_MS;
  // 扫描统计：scanned 为相似列表返回并处理过的商品数，跳过数 = scanned - added
  let scanned = 0;
  let stopReason: SimilarStopReason = 'DONE';
  const report = (): void => {
    options.onStats?.({
      seeds: uniqueSeeds.length,
      scanned,
      skipped: Math.max(0, scanned - out.length),
      added: out.length,
      stop: stopReason,
    });
  };

  // 额度/风控/取消导致的整体中止标记：一旦置位，不再处理后续种子
  let aborted = false;
  for (let index = 0; index < uniqueSeeds.length && !aborted; index++) {
    const seed = uniqueSeeds[index]!;
    if (out.length >= options.maxEntries) {
      stopReason = 'LIMIT';
      break;
    }
    if (options.shouldStop?.()) {
      stopReason = 'CANCELLED';
      break;
    }
    if (overBudget()) {
      stopReason = 'BUDGET';
      break;
    }
    // 单个种子内已收录的跨境店商品数，达到 6 个即停止翻页
    let acceptedForSeed = 0;

    for (let page = 1; page <= SIMILAR_MAX_PAGES; page++) {
      if (out.length >= options.maxEntries || options.shouldStop?.() || overBudget()) {
        stopReason = out.length >= options.maxEntries
          ? 'LIMIT'
          : options.shouldStop?.()
            ? 'CANCELLED'
            : 'BUDGET';
        aborted = true;
        break;
      }
      if (acceptedForSeed >= SIMILAR_PAGE_SIZE) break;

      const params = new URLSearchParams({
        product_id: seed.external_product_id,
        page: String(page),
        pagesize: String(SIMILAR_PAGE_SIZE),
        region: options.region,
      });
      let payload: unknown;
      try {
        payload = await transport.request({
          path: `${SIMILAR_ENDPOINT}?${params.toString()}`,
          params: {},
          method: 'GET',
        });
      } catch {
        // 相似商品属于补量，单次失败直接停止，不影响榜单主体入库
        stopReason = 'ERROR';
        aborted = true;
        break;
      }
      if (isRiskBlocked(payload)) {
        stopReason = 'RISK';
        aborted = true;
        break;
      }
      // 相似商品接口在会员额度用尽后返回 MAG_AUTH，但仍可能带部分数据：
      // 先处理这批数据，再停止后续请求，避免丢弃已返回的相似商品。
      const authLimited = isAuthRequired(payload);
      const items = extractProductItems(payload);
      if (!items.length) {
        if (authLimited) {
          stopReason = 'AUTH';
          aborted = true;
        } else {
          stopReason = 'NO_DATA';
        }
        break;
      }

      for (const item of items) {
        if (out.length >= options.maxEntries || options.shouldStop?.() || overBudget()) {
          aborted = true;
          break;
        }
        const entry = normalizeFastMossItem(item, options.region, options.startRank + out.length);
        const productId = entry.external_product_id;
        scanned += 1;
        if (!productId || seen.has(productId)) continue;

        // 写死：只收录跨境店商品；榜单接口明确标记本土店（is_cross_border=0）时丢弃
        const crossBorder = readCrossBorderFlag(item);
        if (crossBorder === false) continue;
        if (crossBorder === undefined) {
          if (!options.checkShop) continue;
          let info: SimilarShopCheck | undefined;
          try {
            info = await options.checkShop(productId);
          } catch {
            stopReason = 'ERROR';
            aborted = true;
            break;
          }
          if (!info?.cross_border) continue;
          if (info.shop) {
            entry.shop = {
              id: info.shop.id ?? entry.shop?.id,
              name: info.shop.name ?? entry.shop?.name,
            };
          }
          if (info.seller_type !== undefined) {
            entry.raw_excerpt = { ...(entry.raw_excerpt ?? {}), seller_type: info.seller_type };
          }
          await randomSleep(SHOP_CHECK_MIN_MS, SHOP_CHECK_MAX_MS);
        }

        seen.add(productId);
        // 标记来源，便于后续排查“这些商品不是榜单原生条目”
        entry.raw_excerpt = {
          ...(entry.raw_excerpt ?? {}),
          similar_of: seed.external_product_id,
        };
        out.push(entry);
        acceptedForSeed += 1;
        if (acceptedForSeed >= SIMILAR_PAGE_SIZE) break;
      }
      options.onProgress?.(out.length);
      report();
      if (aborted) break;
      // 额度已用尽：只保留本次返回的部分相似商品，不再请求后续页/种子
      if (authLimited) {
        stopReason = 'AUTH';
        aborted = true;
        break;
      }
      // 本种子已凑满 6 个跨境店，无需继续翻页
      if (acceptedForSeed >= SIMILAR_PAGE_SIZE) break;
      // 本页不足 6 条说明相似列表已到底，本种子无需继续翻页
      if (items.length < SIMILAR_PAGE_SIZE) break;
      // 还有下一页且本种子未凑满 6 个跨境店，稍后再翻
      await randomSleep(SIMILAR_CALL_MIN_MS, SIMILAR_CALL_MAX_MS);
    }

    if (aborted || out.length >= options.maxEntries || options.shouldStop?.()) break;
    // 最后一个种子之后不再等待，避免无意义的空转
    if (index < uniqueSeeds.length - 1) {
      await randomSleep(SIMILAR_CALL_MIN_MS, SIMILAR_CALL_MAX_MS);
    }
  }
  // 兜底判定结束原因（正常跑完/补满/取消/超时）
  if (stopReason === 'DONE' || stopReason === 'NO_DATA') {
    if (out.length >= options.maxEntries) stopReason = 'LIMIT';
    else if (options.shouldStop?.()) stopReason = 'CANCELLED';
    else if (overBudget()) stopReason = 'BUDGET';
  }
  report();
  return out;
}

/**
 * 创建 FastMoss 适配器
 * @param transport 页面桥传输层
 */
export function createFastMossAdapter(transport: FastMossTransport): IRankingAdapter {
  /**
   * 选出一个可用的请求模板：优先最近一次带分页参数的榜单请求
   */
  async function pickTemplate(query: RankingQuery): Promise<CapturedApiCall> {
    const calls = (await transport.readCapturedCalls()).filter(isRankingCall);
    const target = KNOWN_ENDPOINTS[String(query.rankingVariant ?? 'top-sold')];
    const matching = target ? calls.filter((c) => new URL(c.url, 'https://www.fastmoss.com').pathname === target) : calls;
    const withPaging = matching.filter((c) => PAGE_PARAM_NAMES.some((n) => c.url.includes(`${n}=`)));
    const template = withPaging[withPaging.length - 1] ?? matching[matching.length - 1];
    // saleslist 初始数据由 Next.js SSR 返回，不会触发浏览器 fetch/XHR；此时
    // 使用已验证的 endpoint，由 MAIN world 桥按当前时间生成 fm-sign。
    return template ?? DEFAULT_TEMPLATES[String(query.rankingVariant ?? 'top-sold')] ?? DEFAULT_TEMPLATES['top-sold']!;
  }

  /**
   * 读取单页数据
   * @param query 查询条件
   * @param page 页码（从 1 开始）
   */
  async function fetchPage(query: RankingQuery, page: number): Promise<RankingPage> {
    const challenge = await transport.checkChallenge();
    if (challenge.state !== 'CLEAR') {
      throw Object.assign(
        new Error(`FastMoss 需要完成滑块/人机验证后才能采集：${challenge.evidence}`),
        { code: ERROR_CODES.RANKING_SOURCE_VERIFICATION_REQUIRED },
      );
    }
    const template = await pickTemplate(query);
    const perPage = Math.min(MAX_PAGE_SIZE, Math.max(1, query.perPage ?? 10));
    const { path } = buildReplayUrl(template, page, perPage, query);
    let payload: unknown;
    // 实测 MSG_SAFE_0001 多为间歇性风控，稍等重试即可恢复（签名本身可跨页复用）
    for (let attempt = 0; ; attempt++) {
      payload = await transport.request({
        path,
        params: {},
        method: template.method,
        body: template.body ? JSON.parse(template.body) : undefined,
        // 带上页面捕获的签名头，避免裸 fetch 被风控拦截
        headers: template.headers,
      });
      if (!isRiskBlocked(payload)) break;
      const latestChallenge = await transport.checkChallenge();
      if (latestChallenge.state !== 'CLEAR') {
        throw Object.assign(
          new Error(`FastMoss 需要完成滑块/人机验证后才能采集：${latestChallenge.evidence}`),
          { code: ERROR_CODES.RANKING_SOURCE_VERIFICATION_REQUIRED },
        );
      }
      if (attempt >= RISK_RETRY_TIMES) {
        throw Object.assign(
          new Error('FastMoss 接口被风控拦截：请在榜单页切换一次筛选（重新生成请求签名）后重试'),
          { code: ERROR_CODES.RANKING_SOURCE_UNAUTHORIZED },
        );
      }
      await randomSleep(RISK_RETRY_MIN_MS, RISK_RETRY_MAX_MS);
    }
    // 深翻页/未登录：接口返回 MAG_AUTH_xxxx（仍可能带部分数据），按权限受限处理
    if (isAuthRequired(payload)) {
      const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      const rawCode = typeof record.code === 'string' ? record.code : 'MAG_AUTH';
      const rawMsg = typeof record.msg === 'string' ? record.msg : '';
      throw Object.assign(
        new Error(
          `FastMoss 提示登录/权限不足（${rawCode}${rawMsg ? `：${rawMsg}` : ''}），` +
            `请在该 FastMoss 标签页确认已登录有榜单权限的账号后重试`,
        ),
        { code: 'PERMISSION_LIMIT' },
      );
    }
    const items = extractProductItems(payload);
    return {
      records: items,
      hasMore: items.length >= perPage,
      page,
      total: undefined,
    };
  }

  return {
    /** 能力声明（FastMoss 目前按商品榜三期/周期维度暴露） */
    async capabilities(): Promise<RankingCapabilities> {
      return {
        variants: ['top-sold', 'hot-sell', 'news-burst', 'video-rank'],
        timeTypes: ['daily', 'weekly', 'monthly'],
        orderFields: { 'top-sold': ['sales', 'gmv'], 'hot-sell': ['sales', 'gmv'] },
        maxPerPage: MAX_PAGE_SIZE,
        adapterVersion: ADAPTER_VERSION,
      };
    },

    /** 读取页面 URL 中的筛选条件（由 content script 解析） */
    async readCurrentPageSelection(): Promise<Partial<RankingQuery>> {
      return transport.readPageSelection().catch(() => ({}));
    },

    /** 单页抓取 */
    fetchRankingPage(query: RankingQuery, _cursor?: string, page = 1): Promise<RankingPage> {
      return fetchPage(query, page);
    },

    /** 归一化单条（region 缺省回填查询站点） */
    normalize(item, query, rankPosition) {
      return normalizeFastMossItem(item, query.region, rankPosition);
    },

    /** 分页聚合：去重、按 limit 截断、支持取消 */
    async fetchAllRankings(query, onProgress, shouldStop) {
      const perPage = Math.min(MAX_PAGE_SIZE, Math.max(1, query.perPage ?? 10));
      const maxPages = Math.max(1, query.maxPages ?? 100);
      const startRank = Math.max(1, query.startRank || 1);
      const startPage = Math.floor((startRank - 1) / perPage) + 1;
      const entries: ProductRankingEntry[] = [];
      const seen = new Set<string>();
      let reason = 'REACHED_LIMIT';
      for (let page = startPage; page < startPage + maxPages; page++) {
        if (shouldStop?.()) {
          reason = 'CANCELLED';
          break;
        }
        let pageResult: RankingPage;
        try {
          pageResult = await fetchPage(query, page);
        } catch (err) {
          const code = (err as { code?: string }).code;
          // 权限受限（MAG_AUTH）保留已抓数据，与 EchoTik 的 PARTIAL 语义一致
          if (code === ERROR_CODES.RANKING_SOURCE_VERIFICATION_REQUIRED) reason = 'WAITING_VERIFICATION';
          else if (code === 'PERMISSION_LIMIT' && entries.length) reason = 'PERMISSION_LIMIT';
          // 首页错误必须保留底层错误码，便于区分页面桥、签名、风控或响应结构，
          // 不再把所有问题都吞成无信息的 FAILED。
          else if (entries.length) reason = 'PARTIAL_ERROR';
          else reason = `FAILED_${code ?? 'UNKNOWN'}`;
          break;
        }
        if (!pageResult.records.length) {
          reason = 'NO_MORE_DATA';
          break;
        }
        for (const record of pageResult.records) {
          if (entries.length >= query.limit) break;
          // 写死：只保留跨境店商品；榜单接口明确标记本土店时直接丢弃
          if (readCrossBorderFlag(record) === false) continue;
          const entry = normalizeFastMossItem(record, query.region, entries.length + 1);
          if (seen.has(entry.external_product_id)) continue;
          seen.add(entry.external_product_id);
          entries.push(entry);
        }
        onProgress?.(entries.length, page);
        if (entries.length >= query.limit) {
          reason = 'REACHED_LIMIT';
          break;
        }
        if (!pageResult.hasMore) {
          reason = 'NO_MORE_DATA';
          break;
        }
        // 低频翻页，降低风控概率
        await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 1500)));
      }
      return { entries, reason };
    },

    /** 返回从 FastMoss 榜单筛选器提取并核验过的一级类目。 */
    async fetchCategories() {
      return FAST_MOSS_L1_CATEGORIES;
    },
  };
}
