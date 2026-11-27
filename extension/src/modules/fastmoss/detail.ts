/**
 * FastMoss 商品详情页深度验证解析
 *
 * 页面：https://www.fastmoss.com/zh/e-commerce/detail/{product_id}
 * 数据：详情页会触发多个接口，content script 已把它们的完整响应（fullBody）
 *       保留在捕获记录里，本模块把多个响应合并成一个深度验证信号，供上报
 *       /v1/selection/signals 使用。
 *
 * 已探测到的真实接口与字段（2026-11 实测，标准版账号）：
 *   - GET /api/goods/v3/baseInfo  → data.product.launch_time（unix 秒）、review_count
 *   - GET /api/goods/v3/overview  → data.overview.sold_count/author_count、
 *       data.chart_list[]（每日 dt/sold_count/inc_author_count/inc_aweme_count...）
 *   - GET /api/goods/v3/author    → data.list[].sold_count（按销量降序，用于 TOP1/TOP3 占比）
 */

/** 上报给 /v1/selection/signals 的深度验证信号（与服务端 SignalUpsertRequest 对齐） */
export interface DetailSignal {
  external_product_id: string;
  region: string;
  platform?: string;
  sold_count_inc_rate?: number;
  author_count?: number;
  top1_author_share?: number;
  top3_author_share?: number;
  comment_growth?: number;
  author_adoption_growth?: number;
  sales_series?: number[];
  /** FastMoss 数据总览选择「近7天」后的总销量。 */
  seven_day_sales?: number;
  /** 营销策略 → 成交渠道占比 → 商品卡（0-100）。 */
  product_card_share?: number;
  raw_excerpt?: Record<string, unknown>;
}

/** 解析后的商品详情目标 */
export interface DetailTarget {
  productId: string;
  productUrl: string;
}

/** 捕获到的一条详情接口（来自 content script 的 fullBody） */
export interface CapturedDetail {
  url: string;
  fullBody?: unknown;
}

/**
 * 从链接（或纯商品 ID）解析 FastMoss 商品详情目标
 * @param input 用户输入的详情页链接或商品 ID
 */
export function parseDetailTarget(input: string): DetailTarget {
  const text = input.trim();
  if (!text) throw new Error('请输入 FastMoss 商品详情链接或商品 ID');
  // 真实详情路由：/zh/e-commerce/detail/{id}；兼容历史路由与纯 ID。
  const match =
    text.match(/\/e-commerce\/detail\/(\d{6,})/i)
    ?? text.match(/\/detail\/(\d{6,})/i)
    ?? text.match(/(?:\/|\b)(?:goods|product|item)-?detail\/(\d{6,})/i)
    ?? text.match(/^(\d{6,})$/);
  if (!match?.[1]) {
    throw new Error('无法识别商品 ID，请粘贴 FastMoss 商品详情页链接或商品 ID');
  }
  const productId = match[1];
  return {
    productId,
    productUrl: `https://www.fastmoss.com/zh/e-commerce/detail/${productId}`,
  };
}

/** 尽力把值转成数字（兼容带 % 的字符串） */
function toNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value.replace(/[^\d.\-]/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** 保留两位小数的百分比 */
function roundPercent(n: number): number {
  return Math.round(n * 100) / 100;
}

/** FastMoss 字段会随前端版本变化，按常见字段名读取百分比。 */
function readPercent(record: Record<string, unknown>): number | undefined {
  for (const key of [
    'percentage', 'percent', 'share', 'ratio', 'rate', 'proportion',
    'sold_count_rate', 'sale_count_rate', 'sales_rate', 'value',
  ]) {
    const value = toNum(record[key]);
    if (value === undefined) continue;
    // 有些接口用 0-1 小数，有些直接返回百分数。
    return roundPercent(value > 0 && value <= 1 ? value * 100 : value);
  }
  return undefined;
}

/**
 * 从 overview 的未知嵌套结构里找「商品卡」渠道占比。
 * 同时兼容中文标签、英文标签和常见的 product_card/goods_card 字段。
 */
function findProductCardShare(value: unknown, depth = 0): number | undefined {
  if (depth > 8 || value == null) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findProductCardShare(item, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;

  for (const [key, raw] of Object.entries(record)) {
    if (!/product.?card|goods.?card|商品卡/i.test(key)) continue;
    const direct = toNum(raw);
    if (
      direct !== undefined
      && (/share|ratio|rate|percent|proportion|占比/i.test(key) || /^(?:product|goods).?card$/i.test(key))
    ) {
      return roundPercent(direct > 0 && direct <= 1 ? direct * 100 : direct);
    }
    if (raw && typeof raw === 'object') {
      const nested = readPercent(raw as Record<string, unknown>);
      if (nested !== undefined) return nested;
    }
  }

  const label = [record.name, record.label, record.title, record.type_name, record.channel_name, record.source_name]
    .filter((part): part is string => typeof part === 'string')
    .join(' ');
  if (/product\s*card|goods\s*card|商品卡/i.test(label)) {
    const found = readPercent(record);
    if (found !== undefined) return found;
  }

  for (const child of Object.values(record)) {
    const found = findProductCardShare(child, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** unix 秒 → 服务端可解析的 yyyy-MM-dd HH:mm:ss（UTC） */
function unixToDateTime(ts: number): string {
  const d = new Date(ts * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * 把捕获到的多条详情接口响应合并为一个深度验证信号。
 *
 * @param calls 捕获到的详情接口（url + fullBody）
 * @param productId 商品 ID
 * @param region 站点
 */
export function normalizeDetailSignals(
  calls: CapturedDetail[],
  productId: string,
  region: string,
): DetailSignal {
  const signal: DetailSignal = {
    external_product_id: productId,
    region,
    platform: 'tiktok',
  };

  let totalSold: number | undefined;
  const authorSolds: number[] = [];
  let chartList: Record<string, unknown>[] = [];
  let overviewPriority = -1;
  let launchTs: number | undefined;
  let reviewCount: number | undefined;

  for (const call of calls) {
    const body = call.fullBody;
    if (!body || typeof body !== 'object') continue;
    const url = call.url;
    const data = (body as { data?: unknown }).data;
    const record = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;

    // 基础信息：上架时间 / 评论数
    if (url.includes('/api/goods/v3/baseInfo') || url.includes('/api/goods/v3/base')) {
      const product = record.product as Record<string, unknown> | undefined;
      if (product) {
        launchTs ??= toNum(product.launch_time);
        reviewCount ??= toNum(product.review_count);
      }
      continue;
    }

    // 概览：商品总销量 + 达人总数 + 每日曲线（销量 / 达人采纳）
    if (url.includes('/api/goods/v3/overview')) {
      const dType = new URL(url, 'https://www.fastmoss.com').searchParams.get('d_type');
      // 页面初始常先发 d_type=28，随后点击「近7天」发 d_type=7；必须让后者覆盖前者。
      const priority = dType === '7' ? 2 : 1;
      if (priority < overviewPriority) continue;
      overviewPriority = priority;
      const overview = record.overview as Record<string, unknown> | undefined;
      if (overview) {
        totalSold = toNum(overview.sold_count) ?? totalSold;
        signal.author_count ??= toNum(overview.author_count);
      }
      if (Array.isArray(record.chart_list)) {
        chartList = record.chart_list as Record<string, unknown>[];
      }
      signal.product_card_share = findProductCardShare(record) ?? signal.product_card_share;
      continue;
    }

    // 达人列表：每个达人的销量（用于 TOP1/TOP3 占比，列表按销量降序）
    if (url.includes('/api/goods/v3/author') && !url.includes('authorChart')) {
      if (Array.isArray(record.list)) {
        for (const item of record.list) {
          const sold = toNum((item as Record<string, unknown>).sold_count);
          if (sold !== undefined) authorSolds.push(sold);
        }
      }
      continue;
    }
  }

  // 近 7 天销量曲线（时间正序）
  const series = chartList
    .slice(-7)
    .map((d) => toNum(d.sold_count))
    .filter((n): n is number => n !== undefined);
  if (series.length) signal.sales_series = series;
  // capture 流程会先明确切到 d_type=7，因此 overview.sold_count 即近 7 天销量。
  // 若接口未给 overview 汇总，则用每日增量曲线合计兜底。
  signal.seven_day_sales = totalSold
    ?? (series.length ? series.reduce((sum, value) => sum + value, 0) : undefined);

  // 达人采纳增长：近 7 天新增带货达人数合计
  const incAuthors = chartList
    .slice(-7)
    .map((d) => toNum(d.inc_author_count))
    .filter((n): n is number => n !== undefined);
  if (incAuthors.length) {
    signal.author_adoption_growth = incAuthors.reduce((a, b) => a + b, 0);
  }

  // TOP1/TOP3 达人销量占比（%）：相对商品总销量
  if (totalSold && totalSold > 0 && authorSolds.length) {
    const sorted = [...authorSolds].sort((a, b) => b - a);
    signal.top1_author_share = roundPercent((sorted[0]! / totalSold) * 100);
    if (sorted.length >= 3) {
      const top3 = sorted[0]! + sorted[1]! + sorted[2]!;
      signal.top3_author_share = roundPercent((top3 / totalSold) * 100);
    }
  }

  // 上架时间：unix 秒 → 服务端可解析字符串，放进 raw_excerpt 顶层
  // （服务端 assemble_signal 从 raw_excerpt.launch_time 读取）。
  const rawExcerpt: Record<string, unknown> = {};
  if (launchTs !== undefined) rawExcerpt.launch_time = unixToDateTime(launchTs);
  if (reviewCount !== undefined) rawExcerpt.review_count = reviewCount;
  if (signal.seven_day_sales !== undefined) rawExcerpt.seven_day_sales = signal.seven_day_sales;
  if (signal.product_card_share !== undefined) rawExcerpt.product_card_share = signal.product_card_share;
  if (Object.keys(rawExcerpt).length) signal.raw_excerpt = rawExcerpt;

  return signal;
}

/**
 * 判断捕获的详情信号是否携带了足以参与选品打分的核心字段
 * @param signal 归一化信号
 */
export function hasUsableDetailSignal(signal: DetailSignal): boolean {
  return (
    (signal.sales_series !== undefined && signal.sales_series.length >= 3)
    || signal.seven_day_sales !== undefined
    || signal.product_card_share !== undefined
    || signal.top1_author_share !== undefined
    || signal.author_adoption_growth !== undefined
    || signal.raw_excerpt?.launch_time !== undefined
  );
}

/**
 * 从捕获到的详情接口中提取站点（baseInfo/base 的 data.product.region）。
 * @param calls 捕获到的详情接口
 */
export function extractRegion(calls: CapturedDetail[]): string | undefined {
  for (const call of calls) {
    const body = call.fullBody;
    if (!body || typeof body !== 'object') continue;
    if (!call.url.includes('/api/goods/v3/baseInfo') && !call.url.includes('/api/goods/v3/base')) continue;
    const data = (body as { data?: unknown }).data;
    const record = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const product = record.product as Record<string, unknown> | undefined;
    const region = product?.region;
    if (typeof region === 'string' && region) return region;
  }
  return undefined;
}

/**
 * 从捕获到的详情接口中提取商品关联店铺 ID（base/baseInfo 的 shop.seller_id）。
 * 用于进入店铺详情页判断店铺类型（写死要求：只收跨境店）。
 * @param calls 捕获到的详情接口
 */
export function extractShopId(calls: CapturedDetail[]): string | undefined {
  const asShopId = (value: unknown): string | undefined => {
    const text = value === undefined || value === null ? '' : String(value);
    return /^\d{5,}$/.test(text) ? text : undefined;
  };
  for (const call of calls) {
    if (!call.url.includes('/api/goods/v3/base')) continue;
    const body = call.fullBody;
    if (!body || typeof body !== 'object') continue;
    const data = (body as { data?: unknown }).data;
    const record = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
    const product = record.product as Record<string, unknown> | undefined;
    const shop = (record.shop ?? product?.shop) as Record<string, unknown> | undefined;
    const shopId = asShopId(
      record.seller_id ?? product?.seller_id ?? shop?.seller_id ?? shop?.shop_id ?? shop?.id,
    );
    if (shopId) return shopId;
  }
  return undefined;
}
