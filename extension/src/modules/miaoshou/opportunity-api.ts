/**
 * 妙手 ERP 商机接口封装（同源 fetch + 登录态 Cookie）
 *
 * 只做数据请求/解析，不含 DOM；content script 负责在 erp.91miaoshou.com 页面内调用。
 * 所有接口集中在 `MIAOSHOU_ENDPOINTS`，内部接口改版时只需改这里。
 */
import type {
  MiaoshouOpenApiConfig,
  OpportunityBrief,
  OpportunityItem,
  ShopProduct,
  SubmissionRecord,
} from '@/shared/types/opportunity';
import { buildMiaoshouSign } from './openapi-sign';
import { normalizeTitle } from './opportunity-match';

/** 接口基址（同源相对路径，避免硬编码域名） */
export const MIAOSHOU_API_BASE = '/api';

/** 单个请求超时 */
const DEFAULT_TIMEOUT_MS = 20_000;

/** 结构最小化的 fetch 响应（便于单测注入） */
export interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

/** fetch 实现签名 */
export type FetchLike = (url: string, init?: RequestInit) => Promise<FetchResponseLike>;

/** 请求依赖（可注入，便于单测） */
export interface ApiDeps {
  fetchImpl?: FetchLike;
  /** OpenAPI 使用的 fetch（默认全局 fetch；测试可注入） */
  openApiFetchImpl?: FetchLike;
  /** 妙手开放平台配置；配置了 AppKey/AppSecret 时优先走 OpenAPI */
  openApi?: MiaoshouOpenApiConfig;
  baseUrl?: string;
  timeoutMs?: number;
}

/** 接口路径表 */
export const MIAOSHOU_ENDPOINTS = {
  shops: '/platform/tiktok/item/opportunity/getSupportSubmitShopList',
  categoryTree: '/platform/tiktok/move/collect_box/getCategoryTreeBySite',
  opportunityList: '/platform/tiktok/item/opportunity/searchOpportunityList',
  opportunityDetail: '/platform/tiktok/item/opportunity/getOpportunityDetail',
  opportunityItems: '/platform/tiktok/item/opportunity/searchOpportunityItemList',
  submit: '/platform/tiktok/item/opportunity/submitOpportunityItem',
  submissionRecords: '/platform/tiktok/item/opportunity/searchSubmissionRecordList',
  itemList: '/platform/tiktok/item/item/searchItemList',
  itemStatusCount: '/platform/tiktok/item/item/getItemStatusCntInfo',
} as const;

/** 开放平台接口路径（AppKey 鉴权；有对应能力时优先于内部接口） */
export const MIAOSHOU_OPENAPI = {
  shops: '/open/v1/product/shop/shop/get_shop_list',
  categoryTree: '/open/v1/product/collect_box/tiktok/collect_box/get_category_tree_by_site',
} as const;

/** 妙手接口错误（code 统一为字符串，便于 UI 分流） */
export class MiaoshouApiError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MiaoshouApiError';
    this.code = code;
  }
}

/** 是否为登录失效错误 */
export function isAuthExpired(e: unknown): boolean {
  return e instanceof MiaoshouApiError && e.code === 'AUTH_EXPIRED';
}

/** 响应信封解析结果 */
export interface ApiEnvelope {
  ok: boolean;
  data?: unknown;
  reason?: string;
  code?: string | number;
}

/**
 * 解析妙手响应信封：`{result:'success'|'fail', code, reason, data}`
 * 兼容没有 result 但有 data 的接口（如 searchItemList 顶层返回 itemList）。
 * @param raw 原始 JSON
 */
export function parseEnvelope(raw: unknown): ApiEnvelope {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: '响应不是对象' };
  const obj = raw as Record<string, unknown>;
  const result = typeof obj.result === 'string' ? obj.result : '';
  const code = obj.code as string | number | undefined;
  // 内部接口用 reason，开放平台用 message
  const reason =
    typeof obj.reason === 'string'
      ? obj.reason
      : typeof obj.message === 'string'
        ? obj.message
        : undefined;
  if (result === 'success') return { ok: true, data: obj.data, code, reason };
  if (result === 'fail' || result === 'error') return { ok: false, data: obj.data, code, reason };
  // 没有 result 字段：有 data 或业务字段即视为成功
  if ('data' in obj || 'itemList' in obj || 'total' in obj) return { ok: true, data: obj, code, reason };
  return { ok: false, reason: reason ?? '未知响应格式' };
}

/**
 * 从响应里容错提取列表（`data.list` / `data.items` / `data.records` / `rows` / 直接数组）
 * @param data 已解包的数据
 */
export function extractList<T = Record<string, unknown>>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (!data || typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  for (const key of ['list', 'items', 'records', 'rows', 'itemList']) {
    if (Array.isArray(obj[key])) return obj[key] as T[];
  }
  if (obj.data) return extractList<T>(obj.data);
  return [];
}

/** 从响应里容错提取 total */
export function extractTotal(data: unknown): number | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  if (typeof obj.total === 'number') return obj.total;
  if (typeof obj.total === 'string' && obj.total.trim() !== '') {
    const n = Number(obj.total);
    return Number.isFinite(n) ? n : null;
  }
  if (obj.data) return extractTotal(obj.data);
  return null;
}

/** 对象深层查找第一个数组字段并返回（用于店铺列表这类结构不固定的响应） */
export function findArray(obj: unknown, keys: string[], depth = 0): unknown[] | null {
  if (depth > 4 || !obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return obj;
  const map = obj as Record<string, unknown>;
  for (const key of keys) {
    if (Array.isArray(map[key])) return map[key] as unknown[];
  }
  for (const value of Object.values(map)) {
    const found = findArray(value, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

/** form-urlencoded 编码：数组按 `key[0]`、`key[1]` 展开（妙手筛选参数惯例） */
export function encodeForm(params: Record<string, unknown>): string {
  const parts: string[] = [];
  const push = (key: string, value: unknown): void => {
    if (value == null) return;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  };
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) {
      value.forEach((item, index) => push(`${key}[${index}]`, item));
    } else {
      push(key, value);
    }
  }
  return parts.join('&');
}

/**
 * 统一请求：JSON / form-urlencoded 双体、超时、50001 判定、信封校验
 * @param path 相对 /api 的路径
 * @param options 请求选项
 * @param deps 可注入依赖
 */
export async function miaoshouApi<T = unknown>(
  path: string,
  options: { method?: 'GET' | 'POST'; json?: unknown; form?: Record<string, unknown>; query?: Record<string, string | number> },
  deps: ApiDeps = {},
): Promise<T> {
  const base = deps.baseUrl ?? MIAOSHOU_API_BASE;
  const fetchImpl = deps.fetchImpl ?? (fetch as unknown as FetchLike);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const method = options.method ?? (options.json || options.form ? 'POST' : 'GET');
  const query = options.query
    ? `?${new URLSearchParams(
        Object.entries(options.query).map(([k, v]) => [k, String(v)]),
      ).toString()}`
    : '';
  const url = `${base}${path}${query}`;

  const init: RequestInit = { method, credentials: 'include' };
  if (options.json !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(options.json);
  } else if (options.form) {
    init.headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    init.body = encodeForm(options.form);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: FetchResponseLike;
  try {
    res = await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (e) {
    throw new MiaoshouApiError('NETWORK', `请求失败：${(e as Error).message || path}`);
  } finally {
    clearTimeout(timer);
  }

  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new MiaoshouApiError('BAD_JSON', `响应不是 JSON（HTTP ${res.status}）`);
  }

  const envelope = parseEnvelope(raw);
  const codeText = String(envelope.code ?? '');
  if (codeText === '50001') {
    throw new MiaoshouApiError('AUTH_EXPIRED', '妙手登录已失效，请重新登录后继续');
  }
  if (!res.ok) {
    throw new MiaoshouApiError(`HTTP_${res.status}`, envelope.reason ?? `HTTP ${res.status}`);
  }
  if (!envelope.ok) {
    throw new MiaoshouApiError('API_FAIL', envelope.reason ?? '接口返回失败');
  }
  // searchItemList 这类接口数据在顶层，直接返回 data 或整个信封
  return (envelope.data ?? raw) as T;
}

/** 可提报店铺 */
export interface MiaoshouShop {
  shopId: number;
  shopName: string;
  site: string;
  siteName: string;
}

/** 是否已配置开放平台 AppKey/AppSecret */
export function openApiReady(deps: ApiDeps): boolean {
  return Boolean(deps.openApi?.app_key?.trim() && deps.openApi?.app_secret?.trim());
}

/** OpenAPI 默认 fetch（扩展 background 带 host_permissions，不走页面桥） */
function openApiFetch(deps: ApiDeps): FetchLike {
  return (
    deps.openApiFetchImpl ??
    ((url, init) => globalThis.fetch(url, init) as unknown as Promise<FetchResponseLike>)
  );
}

/**
 * 调用妙手开放平台：签名 + 超时 + 信封校验
 * @param path 开放平台路径（/open/v1/...）
 * @param body 请求体（无 body 传 undefined）
 * @param deps 依赖（必须带 openApi 配置）
 */
async function miaoshouOpenApi<T>(
  path: string,
  body: Record<string, unknown> | undefined,
  deps: ApiDeps,
): Promise<T> {  const config = deps.openApi;
  if (!config) throw new MiaoshouApiError('OPENAPI_NOT_CONFIGURED', '未配置妙手开放平台 AppKey');
  const baseUrl = config.base_url.replace(/\/+$/, '');
  const bodyJson = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sign = await buildMiaoshouSign({
    path,
    timestamp,
    appKey: config.app_key,
    appSecret: config.app_secret,
    bodyJson,
  });
  const timeoutMs = deps.timeoutMs ?? config.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: FetchResponseLike;
  try {
    res = await openApiFetch(deps)(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-app-key': config.app_key,
        'x-timestamp': timestamp,
        'x-sign': sign,
      },
      body: bodyJson || undefined,
      signal: controller.signal,
    });
  } catch (e) {
    throw new MiaoshouApiError(
      'OPENAPI_NETWORK',
      e instanceof Error ? e.message : '开放平台请求失败',
    );
  } finally {
    clearTimeout(timer);
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new MiaoshouApiError('OPENAPI_BAD_JSON', `响应不是 JSON（HTTP ${res.status}）`);
  }
  const envelope = parseEnvelope(raw);
  if (!envelope.ok) {
    throw new MiaoshouApiError(
      `OPENAPI_${String(envelope.code ?? 'FAIL')}`,
      envelope.reason ?? '开放平台接口返回失败',
    );
  }
  return (envelope.data ?? raw) as T;
}

/**
 * 开放平台店铺 → 统一店铺结构；过滤已过期/禁用的授权
 * @param row 原始店铺
 * @param fallbackSite 请求站点
 */
function mapOpenApiShop(row: unknown, fallbackSite: string): MiaoshouShop | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  const shopId = Number(r.shopId);
  if (!Number.isFinite(shopId) || shopId <= 0) return null;
  const status = String(r.status ?? '').toLowerCase();
  if (/expire|invalid|disable/.test(status)) return null;
  const expireAt = Date.parse(String(r.gmtExpire ?? ''));
  if (Number.isFinite(expireAt) && expireAt < Date.now()) return null;
  return {
    shopId,
    shopName: String(r.platformShopName ?? r.shopNick ?? ''),
    site: String(r.site ?? fallbackSite),
    siteName: String(r.siteName ?? ''),
  };
}

/**
 * 开放平台拉取店铺（分页，pageSize 上限 100）
 * @param deps 依赖（必须带 openApi 配置）
 */
async function fetchShopsViaOpenApi(deps: ApiDeps): Promise<MiaoshouShop[]> {
  const site = deps.openApi?.site?.trim() || 'MX';
  const pageSize = 100;
  const out: MiaoshouShop[] = [];
  const seen = new Set<number>();
  for (let pageNo = 1; pageNo <= 10; pageNo += 1) {
    const data = await miaoshouOpenApi<{ shopList?: unknown[] }>(
      MIAOSHOU_OPENAPI.shops,
      { platform: 'tiktok', site, pageNo, pageSize },
      deps,
    );
    const list = Array.isArray(data?.shopList) ? data.shopList : [];
    for (const row of list) {
      const shop = mapOpenApiShop(row, site);
      if (shop && !seen.has(shop.shopId)) {
        seen.add(shop.shopId);
        out.push(shop);
      }
    }
    if (list.length < pageSize) break;
  }
  return out;
}

/**
 * 拉取当前账号可提报店铺：配置了 AppKey 时优先走开放平台，失败回落页面桥
 */
export async function fetchSupportShops(deps: ApiDeps = {}): Promise<MiaoshouShop[]> {
  if (openApiReady(deps)) {
    try {
      return await fetchShopsViaOpenApi(deps);
    } catch (e) {
      // 无页面桥（如设置页测试）时把开放平台错误抛给调用方
      if (!deps.fetchImpl) throw e;
    }
  }
  const data = await miaoshouApi<unknown>(MIAOSHOU_ENDPOINTS.shops, { method: 'GET' }, deps);
  const list = findArray(data, ['supportSubmitShopList', 'shopList', 'list']) ?? [];
  return list
    .map((row) => {
      const r = row as Record<string, unknown>;
      const shopId = Number(r.shopId);
      return {
        shopId: Number.isFinite(shopId) ? shopId : 0,
        shopName: String(r.shopName ?? ''),
        site: String(r.site ?? ''),
        siteName: String(r.siteName ?? ''),
      };
    })
    .filter((s) => s.shopId > 0);
}

/** 类目树节点（扁平平铺后） */
export interface FlatCategoryNode {
  cid: string;
  name: string;
  nameChinese: string;
  /** 从一级到当前节点的中文名路径 */
  path: string[];
  level: number;
}

/**
 * 扁平化类目树：兼容 `cateTree` 以 cid 为键的对象树与数组树
 * @param raw cateTree 原始结构
 */
export function flattenCategoryTree(raw: unknown): FlatCategoryNode[] {
  const out: FlatCategoryNode[] = [];
  const tree =
    (raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).cateTree
      : undefined) ?? raw;
  const walk = (node: unknown, parents: string[], level: number): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((child) => walk(child, parents, level));
      return;
    }
    const obj = node as Record<string, unknown>;
    // 容器节点：以 cid 为键的对象树（无 cid 且无 children 时按 map 遍历）
    if (obj.cid == null) {
      if (obj.children) walk(obj.children, parents, level);
      else walk(Object.values(obj), parents, level);
      return;
    }
    const nameChinese = String(obj.nameChinese ?? obj.name ?? '');
    const path = nameChinese ? [...parents, nameChinese] : parents;
    if (obj.cid != null) {
      out.push({
        cid: String(obj.cid),
        name: String(obj.name ?? ''),
        nameChinese,
        path,
        level: level + 1,
      });
    }
    if (obj.children) walk(obj.children, path, level + 1);
  };
  walk(tree, [], 0);
  return out;
}

/** 类目解析结果 */
export interface CategoryResolveResult {
  ids: string[];
  matched: { name: string; cid: string; path: string }[];
  missing: string[];
}

/**
 * 用中文名解析三级类目 ID：
 * - `"家居用品 > 节日和派对用品 > 节日装饰"`：按路径后缀精确匹配
 * - `"节日装饰"`：按叶子名称匹配（可能命中多个类目）
 * @param nodes 扁平类目
 * @param names 配置的类目名称
 */
export function resolveCategoryIds(nodes: FlatCategoryNode[], names: string[]): CategoryResolveResult {
  const ids = new Set<string>();
  const matched: CategoryResolveResult['matched'] = [];
  const missing: string[] = [];
  for (const raw of names) {
    const name = String(raw ?? '').trim();
    if (!name) continue;
    const segments = name.split('>').map((s) => s.trim()).filter(Boolean);
    const hits = nodes.filter((node) => {
      if (segments.length >= 2) {
        if (node.path.length < segments.length) return false;
        const tail = node.path.slice(node.path.length - segments.length);
        return tail.every((part, i) => part === segments[i]);
      }
      return node.nameChinese === name;
    });
    if (!hits.length) {
      missing.push(name);
      continue;
    }
    for (const hit of hits) {
      ids.add(hit.cid);
      matched.push({ name, cid: hit.cid, path: hit.path.join(' > ') });
    }
  }
  return { ids: [...ids], matched, missing };
}

/**
 * 拉取站点类目树并扁平平铺
 * @param site 站点（MX / US ...）
 */
export async function fetchCategoryNodes(site: string, deps: ApiDeps = {}): Promise<FlatCategoryNode[]> {
  if (openApiReady(deps)) {
    try {
      const data = await miaoshouOpenApi<unknown>(
        MIAOSHOU_OPENAPI.categoryTree,
        { site },
        deps,
      );
      return flattenCategoryTree(data);
    } catch (e) {
      if (!deps.fetchImpl) throw e;
    }
  }
  const data = await miaoshouApi<unknown>(
    MIAOSHOU_ENDPOINTS.categoryTree,
    { method: 'POST', form: { site } },
    deps,
  );
  return flattenCategoryTree(data);
}

/** 商机列表行（接口原始字段的子集） */
export interface OpportunityRow {
  platformOpportunityId: string;
  title: string;
  queryWords?: string;
  site?: string;
  categoryIdLevel1?: string;
  categoryIdLevel2?: string;
  categoryIdLevel3?: string;
  categoryNameLevel1?: string;
  categoryNameLevel2?: string;
  categoryNameLevel3?: string;
  opportunityType?: string;
  opportunityStatus?: string;
  searchVolume?: string;
  competitorProductCount?: string;
  videoViewPv?: string;
  recomInfo?: string;
  gmtOpportunityCreate?: string;
  hasSubmitOpportunity?: boolean;
  /** 商机图片（产品商机用于市场快照） */
  referenceImages?: string[];
  /** 商机预估销量（字符串区间，如 `<100`） */
  estMarketSalesVolume?: string;
  /** 商机预估销售额（字符串区间） */
  estMarketGmv?: string;
  /** 商机标签文案（逗号分隔） */
  tags?: string | null;
  /** 商机标签码（热销/高潜力等分类依据） */
  tagCodes?: string[];
  /** 平台商品 ID（可能为空） */
  externalProductId?: string | null;
  /** 关联店铺 */
  shopList?: Array<{ shopId?: number; platformShopId?: string; shopName?: string }>;
}

/**
 * 商机行归一化为跨上下文使用的摘要
 * @param row 接口行
 */
export function normalizeOpportunityRow(row: OpportunityRow): OpportunityBrief {
  const cat = [row.categoryNameLevel1, row.categoryNameLevel2, row.categoryNameLevel3]
    .filter(Boolean)
    .join(' > ');
  return {
    id: String(row.platformOpportunityId),
    title: String(row.title ?? ''),
    keywords: String(row.queryWords ?? ''),
    site: String(row.site ?? ''),
    opportunityType: row.opportunityType ? String(row.opportunityType) : undefined,
    cat,
    categoryLevel3: row.categoryIdLevel3 ? String(row.categoryIdLevel3) : undefined,
    searchVolume: row.searchVolume ?? '',
    competitor: row.competitorProductCount ?? '',
    videoPv: row.videoViewPv ?? '',
    recom: row.recomInfo ?? '',
    createdAt: row.gmtOpportunityCreate ?? '',
  };
}

/** 商机分页参数 */
export interface OpportunityListQuery {
  shopIds: number[];
  categoryIds?: string[];
  page?: number;
  pageSize?: number;
  sortField?: string;
  sortType?: 'asc' | 'desc';
}

/**
 * 单页拉取商机（`shopIds` 必填，否则接口返回空）
 */
export async function fetchOpportunityPage(
  query: OpportunityListQuery,
  deps: ApiDeps = {},
): Promise<{ total: number | null; rows: OpportunityRow[] }> {
  const body = {
    filter: {
      opportunityType: 'KEYWORD',
      opportunityStatus: 'ACTIVE',
      shopIds: query.shopIds,
      ...(query.categoryIds?.length ? { categoryIds: query.categoryIds } : {}),
    },
    pagination: {
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 96,
      sortType: query.sortType ?? 'desc',
      sortField: query.sortField ?? 'searchVolume',
    },
  };
  const data = await miaoshouApi<unknown>(MIAOSHOU_ENDPOINTS.opportunityList, { json: body }, deps);
  return { total: extractTotal(data), rows: extractList<OpportunityRow>(data) };
}

/**
 * 分页拉取全部商机
 * @param query 查询条件
 * @param deps 依赖
 * @param onPage 每页回调（用于 UI 进度）
 * @param maxPages 安全上限
 */
export async function fetchAllOpportunities(
  query: OpportunityListQuery,
  deps: ApiDeps = {},
  onPage?: (info: { page: number; fetched: number; total: number | null }) => void,
  maxPages = 20,
): Promise<OpportunityRow[]> {
  const pageSize = query.pageSize ?? 96;
  const rows: OpportunityRow[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await fetchOpportunityPage({ ...query, page, pageSize }, deps);
    rows.push(...res.rows);
    onPage?.({ page, fetched: rows.length, total: res.total });
    if (!res.rows.length) break;
    if (res.total != null && rows.length >= res.total) break;
    if (res.total == null && res.rows.length < pageSize) break;
  }
  return rows;
}

/** 商机详情（提报要求） */
export async function fetchOpportunityDetail(
  platformOpportunityId: string,
  shopId: number,
  deps: ApiDeps = {},
): Promise<OpportunityBrief> {
  const data = await miaoshouApi<unknown>(
    MIAOSHOU_ENDPOINTS.opportunityDetail,
    { method: 'GET', query: { platformOpportunityId, shopId } },
    deps,
  );
  const detail =
    (data && typeof data === 'object'
      ? ((data as Record<string, unknown>).opportunityDetail ?? data)
      : {}) as Record<string, unknown>;
  const criteria = (detail.listingCriteria ?? {}) as Record<string, unknown>;
  return {
    id: platformOpportunityId,
    title: String(detail.title ?? ''),
    keywords: String(detail.queryWords ?? ''),
    site: String(detail.site ?? ''),
    cat: '',
    requiredCat: String(criteria.productCategory ?? ''),
    brand: (criteria.productBrand as string | null) ?? null,
  };
}

/**
 * 拉取某商机的可提报商品（远端权威集合，自动分页）
 */
export async function fetchOpportunityItems(
  params: { platformOpportunityId: string; site: string; shopIds: number[] },
  deps: ApiDeps = {},
  maxPages = 3,
): Promise<OpportunityItem[]> {
  const out: OpportunityItem[] = [];
  const pageSize = 96;
  for (let page = 1; page <= maxPages; page += 1) {
    const data = await miaoshouApi<unknown>(
      MIAOSHOU_ENDPOINTS.opportunityItems,
      {
        json: {
          filter: {
            platformOpportunityId: params.platformOpportunityId,
            site: params.site,
            shopIds: params.shopIds,
          },
          pagination: { page, pageSize },
        },
      },
      deps,
    );
    const rows = extractList<Record<string, unknown>>(data);
    out.push(
      ...rows.map((row) => ({
        platformItemId: String(row.platformItemId ?? ''),
        shopId: Number(row.shopId ?? 0),
        shopName: String(row.shopName ?? ''),
        title: String(row.title ?? ''),
        picUrl: String(row.picUrl ?? ''),
        price: String(row.priceIncludeVat ?? ''),
        stock: String(row.stock ?? ''),
        hasSubmitOpportunity: !!row.hasSubmitOpportunity,
      })),
    );
    const total = extractTotal(data);
    if (!rows.length || (total != null && out.length >= total) || rows.length < pageSize) break;
  }
  return out;
}

/** 单条提报结果 */
export interface SubmitResult {
  result: string;
  status: string;
  rejectionReason: string;
  submissionId: string;
}

/**
 * 提交单个商机商品
 * 注意：`result:'success'` 只代表调用成功，是否通过看 `data.submission.status`
 */
export async function submitOpportunityItem(
  params: { platformOpportunityId: string; platformItemId: string; shopId: number },
  deps: ApiDeps = {},
): Promise<SubmitResult> {
  const data = await miaoshouApi<unknown>(
    MIAOSHOU_ENDPOINTS.submit,
    {
      json: {
        platformOpportunityId: params.platformOpportunityId,
        platformItemId: params.platformItemId,
        shopId: params.shopId,
      },
    },
    deps,
  );
  const submission = ((data as Record<string, unknown>)?.submission ?? {}) as Record<string, unknown>;
  return {
    result: 'success',
    status: String(submission.status ?? ''),
    rejectionReason: String(submission.rejectionReason ?? ''),
    submissionId: String(submission.id ?? ''),
  };
}

/**
 * 拉取提报记录（自动分页），可按天数在客户端过滤
 * @param shopIds 店铺
 * @param deps 依赖
 * @param sinceDays 只保留最近 N 天（0/undefined 表示全部）
 */
export async function fetchSubmissionRecords(
  shopIds: number[],
  deps: ApiDeps = {},
  sinceDays?: number,
): Promise<SubmissionRecord[]> {
  const out: SubmissionRecord[] = [];
  const pageSize = 100;
  const cutoff = sinceDays && sinceDays > 0 ? Date.now() - sinceDays * 86_400_000 : null;
  for (let page = 1; page <= 20; page += 1) {
    const data = await miaoshouApi<unknown>(
      MIAOSHOU_ENDPOINTS.submissionRecords,
      { json: { filter: { shopIds }, pagination: { page, pageSize } } },
      deps,
    );
    const rows = extractList<Record<string, unknown>>(data);
    const total = extractTotal(data);
    for (const row of rows) {
      const gmtSubmit = String(row.gmtSubmit ?? '');
      if (cutoff != null && gmtSubmit) {
        const ts = new Date(gmtSubmit.replace(' ', 'T') + '+08:00').getTime();
        if (Number.isFinite(ts) && ts < cutoff) continue;
      }
      out.push({
        opportunityId: String(row.platformOpportunityId ?? ''),
        platformItemId: String(row.platformItemId ?? ''),
        status: String(row.status ?? ''),
        rejectionReason: String(row.rejectionReason ?? ''),
        gmtSubmit,
      });
    }
    if (!rows.length || (total != null && page * pageSize >= total) || rows.length < pageSize) break;
  }
  return out;
}

/** 店铺商品列表行（接口原始字段的子集） */
export interface ShopItemRow {
  itemId?: string;
  platformItemId?: string;
  shopId?: string | number;
  site?: string;
  status?: string;
  platformStatus?: string;
  title?: string;
  cid?: string;
  breadcrumb?: string;
  originalPrice?: string;
  salePrice?: string | null;
  stock?: string;
  picUrl?: string;
  skuCount?: string;
  gmtPlatformModified?: string;
  hasSubmitOpportunity?: boolean;
}

/**
 * 店铺商品行归一化（`status` 是唯一可提报判定依据）
 * @param row 接口行
 * @param fallbackSite 行内缺 site 时的兜底站点
 * @param now 同步时间戳
 */
export function normalizeShopItemRow(
  row: ShopItemRow,
  fallbackSite: string,
  now: number,
): ShopProduct {
  const shopId = Number(row.shopId ?? 0);
  const platformItemId = String(row.platformItemId ?? '');
  const title = String(row.title ?? '');
  const status = String(row.status ?? '');
  const allowed: ShopProduct['status'][] = ['onsale', 'forsale', 'draft', 'suspendSales', 'deleted'];
  return {
    id: `${shopId}:${platformItemId}`,
    shop_id: shopId,
    platform_item_id: platformItemId,
    item_id: String(row.itemId ?? ''),
    site: String(row.site ?? fallbackSite ?? ''),
    title,
    title_norm: normalizeTitle(title),
    status: (allowed as string[]).includes(status) ? (status as ShopProduct['status']) : 'deleted',
    platform_status: String(row.platformStatus ?? ''),
    cid: String(row.cid ?? ''),
    breadcrumb: String(row.breadcrumb ?? ''),
    price: String(row.salePrice ?? row.originalPrice ?? ''),
    stock: String(row.stock ?? ''),
    pic_url: String(row.picUrl ?? ''),
    sku_count: String(row.skuCount ?? ''),
    has_submit_opportunity: !!row.hasSubmitOpportunity,
    gmt_platform_modified: String(row.gmtPlatformModified ?? ''),
    synced_at: now,
  };
}
