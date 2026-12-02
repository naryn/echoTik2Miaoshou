/**
 * 妙手内部接口客户端
 *
 * 一个对象承担全部妙手内部请求：路径校验、限速、header 策略、信封解析、
 * 错误分类、读取重试、提交不重试、审计环形缓冲。
 * 上层（runner / erp-ops / ego 页面）只依赖本客户端，不再自行拼 URL 或判 `result`。
 *
 * 会话凭据（HttpOnly Cookie）只在浏览器同源请求中自动携带，本模块从不读取或导出 Cookie。
 */
import type {
  OpportunityBrief,
  OpportunityItem,
  SubmissionRecord,
} from '@/shared/types/opportunity';
import {
  MIAOSHOU_API_BASE,
  MIAOSHOU_ENDPOINTS,
  extractList,
  extractTotal,
  findArray,
  parseEnvelope,
  type MiaoshouShop,
  type OpportunityRow,
  type ShopItemRow,
} from '../opportunity-api';
import {
  WebError,
  classifyHttpStatus,
  isLoginUrl,
  toWebError,
  type WebErrorCode,
} from './errors';
import { HeaderPolicy, type HeaderPolicyMode } from './header-policy';
import { RateLimiter } from './rate-limit';
import type { TransportResponse, WebMethod, WebTransport } from './transport';

/** 商机列表平台上限（达到该值说明可能被截断） */
export const OPPORTUNITY_TOTAL_CAP = 1000;
/** 商机遍历安全页数上限 */
export const MAX_OPPORTUNITY_PAGES = 50;
/** 单商机可提报商品最多取几页 */
export const MAX_ITEM_PAGES = 3;
/** 提报记录最多取几页 */
export const MAX_RECORD_PAGES = 20;
/** 读取失败重试间隔（毫秒） */
export const READ_RETRY_DELAYS_MS = [1000, 3000] as const;
/** 429 退避（毫秒） */
export const RATE_LIMIT_BACKOFF_MS = 5000;
/** 连续限流达到该次数后整轮停止 */
export const MAX_CONSECUTIVE_RATE_LIMITS = 3;
/** 审计环形缓冲条数 */
export const DEFAULT_AUDIT_LIMIT = 500;

/** 商机类型 */
export type OpportunityType = 'PRODUCT' | 'KEYWORD';

/** 提交结果状态（`data.submission.status` 归一化，不可判定为 UNKNOWN） */
export type SubmitStatus = 'APPROVED' | 'PENDING' | 'REJECTED' | 'UNKNOWN';

/** 审计条目 */
export interface AuditEntry {
  at: number;
  path: string;
  method: WebMethod;
  status: number;
  ms: number;
  ok: boolean;
  errorCode?: string;
  reason?: string;
  attempt: number;
}

/** 提交结果 */
export interface SubmitOutcome {
  status: SubmitStatus;
  rejectionReason: string;
  submissionId: string;
  at: number;
}

/** 归一化数值：原始字符串 + 可用于排序的数值 */
export interface NormalizedMetric {
  raw: string;
  value: number | null;
}

/**
 * 归一化金额/销量/竞品数（`"195"`、`"<100"`、`"< 10"`）
 * @param raw 原始值
 */
export function toMetric(raw: unknown): NormalizedMetric {
  const text = raw == null ? '' : String(raw).trim();
  const match = text.match(/-?\d+(?:\.\d+)?/);
  const value = match ? Number(match[0]) : null;
  return { raw: text, value: Number.isFinite(value as number) ? value : null };
}

/** 客户端配置 */
export interface MiaoshouWebClientOptions {
  transport: WebTransport;
  /** 每秒请求数（默认 1） */
  qps?: number;
  /** 抖动上限毫秒（默认 250） */
  jitterMs?: number;
  /** 读取失败重试次数（默认 2） */
  readRetry?: number;
  /** 写入头策略（默认 none） */
  headerPolicy?: HeaderPolicyMode;
  /** 单请求超时（默认 20s，由传输层兜底） */
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 审计回调（导出诊断用） */
  audit?: (entry: AuditEntry) => void;
  auditLimit?: number;
  signal?: AbortSignal;
}

/** 单次调用参数 */
interface CallArgs {
  path: string;
  method?: WebMethod;
  query?: Record<string, string | number>;
  json?: unknown;
  form?: Record<string, string | number | Array<string | number>>;
  kind: 'read' | 'write';
  /** 是否允许读取重试（提交固定 false） */
  retry: boolean;
}

/** 商机分页查询 */
export interface OpportunityPageQuery {
  shopIds: number[];
  /** 不传表示不限商机类型 */
  types?: OpportunityType[];
  categoryIds?: string[];
  page: number;
  pageSize?: number;
  sortField?: string;
  sortType?: 'asc' | 'desc';
}

/** 提交入参 */
export interface SubmitParams {
  opportunityId: string;
  itemId: string;
  shopId: number;
}

/**
 * 妙手内部接口客户端
 */
export class MiaoshouWebClient {
  private readonly transport: WebTransport;
  private readonly limiter: RateLimiter;
  private readonly headers: HeaderPolicy;
  private readonly readRetry: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly auditHook?: (entry: AuditEntry) => void;
  private readonly auditLimit: number;
  private readonly signal?: AbortSignal;
  private readonly auditLog: AuditEntry[] = [];

  constructor(options: MiaoshouWebClientOptions) {
    this.transport = options.transport;
    this.limiter = new RateLimiter({
      qps: options.qps,
      jitterMs: options.jitterMs,
      now: options.now,
      sleep: options.sleep,
    });
    this.headers = new HeaderPolicy({ mode: options.headerPolicy, now: options.now });
    this.readRetry = Math.max(0, options.readRetry ?? 2);
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.auditHook = options.audit;
    this.auditLimit = options.auditLimit ?? DEFAULT_AUDIT_LIMIT;
    this.signal = options.signal;
  }

  /** 最近审计条目（诊断导出用，不含 Cookie / 标题） */
  getAudit(): AuditEntry[] {
    return [...this.auditLog];
  }

  // ---------------- 业务接口 ----------------

  /** 可提报店铺 */
  async shops(): Promise<MiaoshouShop[]> {
    const data = await this.call<unknown>({
      path: MIAOSHOU_ENDPOINTS.shops,
      method: 'GET',
      kind: 'read',
      retry: true,
    });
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
      .filter((shop) => shop.shopId > 0);
  }

  /** 单页商机（识别平台截断） */
  async opportunityPage(query: OpportunityPageQuery): Promise<{
    total: number | null;
    rows: OpportunityRow[];
    truncated: boolean;
  }> {
    const pageSize = query.pageSize ?? 96;
    const types = query.types?.length ? query.types : undefined;
    const body = {
      filter: {
        opportunityStatus: 'ACTIVE',
        shopIds: query.shopIds,
        // 单类型按实测字段传字符串；不传表示不限类型
        ...(types && types.length === 1 ? { opportunityType: types[0] } : {}),
        ...(query.categoryIds?.length ? { categoryIds: query.categoryIds } : {}),
      },
      pagination: {
        page: query.page,
        pageSize,
        sortType: query.sortType ?? 'desc',
        sortField: query.sortField ?? 'searchVolume',
      },
    };
    const data = await this.call<unknown>({
      path: MIAOSHOU_ENDPOINTS.opportunityList,
      json: body,
      kind: 'read',
      retry: true,
    });
    const total = extractTotal(data);
    const rows = extractList<OpportunityRow>(data);
    const truncated =
      total != null && total >= OPPORTUNITY_TOTAL_CAP && rows.length > 0 && query.page * pageSize < total;
    if (truncated) {
      this.pushAudit({
        at: this.now(),
        path: MIAOSHOU_ENDPOINTS.opportunityList,
        method: 'POST',
        status: 200,
        ms: 0,
        ok: true,
        errorCode: 'TRUNCATED',
        reason: `total=${total} page=${query.page}`,
        attempt: 1,
      });
    }
    return { total, rows, truncated };
  }

  /**
   * 逐条遍历商机（识别截断后停止，不静默拉取）
   * @param query 查询条件（page 从 1 开始）
   */
  async *iterateOpportunities(
    query: Omit<OpportunityPageQuery, 'page'> & { maxPages?: number },
  ): AsyncGenerator<OpportunityRow> {
    const pageSize = query.pageSize ?? 96;
    const maxPages = query.maxPages ?? MAX_OPPORTUNITY_PAGES;
    for (let page = 1; page <= maxPages; page += 1) {
      const { rows, total, truncated } = await this.opportunityPage({ ...query, page, pageSize });
      if (!rows.length) return;
      for (const row of rows) yield row;
      if (truncated) return;
      if (total != null && page * pageSize >= total) return;
      if (total == null && rows.length < pageSize) return;
    }
  }

  /** 商机详情（提报要求） */
  async detail(opportunityId: string, shopId: number): Promise<OpportunityBrief> {
    const data = await this.call<unknown>({
      path: MIAOSHOU_ENDPOINTS.opportunityDetail,
      method: 'GET',
      query: { platformOpportunityId: opportunityId, shopId },
      kind: 'read',
      retry: true,
    });
    const detail =
      (data && typeof data === 'object'
        ? ((data as Record<string, unknown>).opportunityDetail ?? data)
        : {}) as Record<string, unknown>;
    const criteria = (detail.listingCriteria ?? {}) as Record<string, unknown>;
    return {
      id: opportunityId,
      title: String(detail.title ?? ''),
      keywords: String(detail.queryWords ?? ''),
      site: String(detail.site ?? ''),
      opportunityType: detail.opportunityType ? String(detail.opportunityType) : undefined,
      cat: '',
      requiredCat: String(criteria.productCategory ?? ''),
      brand: (criteria.productBrand as string | null) ?? null,
    };
  }

  /** 某商机的远端可提报商品（分页拉全，最多 3 页） */
  async items(query: {
    opportunityId: string;
    site: string;
    shopIds: number[];
  }): Promise<OpportunityItem[]> {
    const out: OpportunityItem[] = [];
    const pageSize = 96;
    for (let page = 1; page <= MAX_ITEM_PAGES; page += 1) {
      const data = await this.call<unknown>({
        path: MIAOSHOU_ENDPOINTS.opportunityItems,
        json: {
          filter: {
            platformOpportunityId: query.opportunityId,
            site: query.site,
            shopIds: query.shopIds,
          },
          pagination: { page, pageSize },
        },
        kind: 'read',
        retry: true,
      });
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

  /** 本店商品单页（`searchItemList`，form 体，列表在顶层 `itemList`） */
  async ownItems(
    shopId: number,
    pageNo: number,
    pageSize = 50,
  ): Promise<{ rows: ShopItemRow[]; total: number }> {
    const data = await this.call<unknown>({
      path: MIAOSHOU_ENDPOINTS.itemList,
      form: {
        publishShopStatus: 'published',
        titleType: 'multi',
        skuNumRp: 'eq',
        shopId: [shopId],
        pageNo,
        pageSize,
      },
      kind: 'read',
      retry: true,
    });
    const rows = extractList<ShopItemRow>(data);
    return { rows, total: extractTotal(data) ?? rows.length };
  }

  /** 本店商品状态计数（同步判定用） */
  async itemStatusCounts(shopId: number): Promise<Record<string, number>> {
    const data = await this.call<unknown>({
      path: MIAOSHOU_ENDPOINTS.itemStatusCount,
      form: { shopId: [shopId] },
      kind: 'read',
      retry: true,
    });
    const map =
      (data as Record<string, unknown>)?.itemStatusCntMap ??
      (data as Record<string, unknown>)?.data ??
      data;
    const out: Record<string, number> = {};
    if (map && typeof map === 'object') {
      for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
        const n = Number(value);
        if (Number.isFinite(n)) out[key] = n;
      }
    }
    return out;
  }

  /** 提报记录（分页拉全，返回结构化记录） */
  async records(query: {
    shopIds: number[];
    sinceDays?: number;
    status?: string;
    pageSize?: number;
  }): Promise<SubmissionRecord[]> {
    const out: SubmissionRecord[] = [];
    const pageSize = query.pageSize ?? 100;
    const cutoff =
      query.sinceDays && query.sinceDays > 0 ? this.now() - query.sinceDays * 86_400_000 : null;
    for (let page = 1; page <= MAX_RECORD_PAGES; page += 1) {
      const data = await this.call<unknown>({
        path: MIAOSHOU_ENDPOINTS.submissionRecords,
        json: {
          filter: {
            shopIds: query.shopIds,
            ...(query.status ? { status: query.status } : {}),
          },
          pagination: { page, pageSize },
        },
        kind: 'read',
        retry: true,
      });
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

  /**
   * 提交单个商机商品
   *
   * `result:'success'` 只代表调用成功，真实结果看 `data.submission.status`。
   * 传输失败 / 超时 / 响应不可解析一律返回 UNKNOWN，交给下轮对账，绝不再发第二次请求。
   */
  async submit(params: SubmitParams): Promise<SubmitOutcome> {
    try {
      const data = await this.call<unknown>({
        path: MIAOSHOU_ENDPOINTS.submit,
        json: {
          platformOpportunityId: params.opportunityId,
          platformItemId: params.itemId,
          shopId: params.shopId,
        },
        kind: 'write',
        retry: false,
      });
      const submission = ((data as Record<string, unknown>)?.submission ?? {}) as Record<
        string,
        unknown
      >;
      return {
        status: normalizeSubmitStatus(submission.status),
        rejectionReason: String(submission.rejectionReason ?? ''),
        submissionId: String(submission.id ?? ''),
        at: this.now(),
      };
    } catch (e) {
      const err = toWebError(e);
      if (err.code === 'NETWORK' || err.code === 'TIMEOUT' || err.code === 'BAD_JSON') {
        return {
          status: 'UNKNOWN',
          rejectionReason: err.message,
          submissionId: '',
          at: this.now(),
        };
      }
      throw err;
    }
  }

  // ---------------- 内部实现 ----------------

  /**
   * 统一调用：限速 → 传输 → 审计 → 分类 → 信封解析；读取失败按退避重试
   */
  private async call<T>(args: CallArgs): Promise<T> {
    // 接口表用 `/platform/...` 相对路径，传输层只接受 `/api/` 前缀
    const normalized: CallArgs = {
      ...args,
      path: args.path.startsWith('/api/') ? args.path : `${MIAOSHOU_API_BASE}${args.path}`,
    };
    const method: WebMethod =
      normalized.method ??
      (normalized.json !== undefined || normalized.form !== undefined ? 'POST' : 'GET');
    let attempt = 0;
    let rateLimits = 0;
    for (;;) {
      if (this.signal?.aborted) throw new WebError('ABORTED', '请求已取消');
      attempt += 1;
      try {
        const value = await this.attemptOnce<T>(normalized, method, attempt);
        rateLimits = 0;
        return value;
      } catch (e) {
        const err = toWebError(e);
        if (err.code === 'ABORTED') throw err;
        if (err.code === 'RATE_LIMITED') {
          rateLimits += 1;
          if (rateLimits >= MAX_CONSECUTIVE_RATE_LIMITS) throw err;
          await this.sleep(RATE_LIMIT_BACKOFF_MS);
          attempt -= 1;
          continue;
        }
        const retriable = args.retry && err.retriable;
        if (!retriable || attempt > this.readRetry) throw err;
        const delay = READ_RETRY_DELAYS_MS[attempt - 1] ?? READ_RETRY_DELAYS_MS[READ_RETRY_DELAYS_MS.length - 1];
        await this.sleep(delay);
      }
    }
  }

  /** 发一次请求并记录审计 */
  private async attemptOnce<T>(args: CallArgs, method: WebMethod, attempt: number): Promise<T> {
    // 先排队再计时，审计里的 ms 才是真实请求耗时
    await this.limiter.acquire();
    const startedAt = this.now();
    const audit = (fields: {
      status: number;
      ok: boolean;
      errorCode?: string;
      reason?: string;
    }): void => {
      this.pushAudit({
        at: startedAt,
        path: args.path,
        method,
        status: fields.status,
        ms: this.now() - startedAt,
        ok: fields.ok,
        errorCode: fields.errorCode,
        reason: fields.reason,
        attempt,
      });
    };

    let res: TransportResponse;
    try {
      res = await this.transport.request({
        path: args.path,
        method,
        query: args.query,
        json: args.json,
        form: args.form,
        headers: this.headers.headers(args.kind),
        timeoutMs: this.timeoutMs,
      });
    } catch (e) {
      const err = toWebError(e);
      audit({ status: 0, ok: false, errorCode: err.code, reason: err.message });
      throw err;
    }

    if (isLoginUrl(res.url)) {
      const message = '妙手登录已失效，请重新登录后继续';
      audit({ status: res.status, ok: false, errorCode: 'AUTH_EXPIRED', reason: message });
      throw new WebError('AUTH_EXPIRED', message, { status: res.status });
    }

    const httpError = classifyHttpStatus(res.status, res.text);
    if (httpError) {
      const message = httpMessage(httpError, res.status);
      audit({ status: res.status, ok: false, errorCode: httpError, reason: message });
      throw new WebError(httpError, message, { status: res.status });
    }

    let raw: unknown;
    try {
      raw = JSON.parse(res.text) as unknown;
    } catch {
      audit({ status: res.status, ok: false, errorCode: 'BAD_JSON', reason: res.text.slice(0, 500) });
      throw new WebError('BAD_JSON', `响应不是 JSON（HTTP ${res.status}）`, { status: res.status });
    }

    const envelope = parseEnvelope(raw);
    if (String(envelope.code ?? '') === '50001') {
      const message = '妙手登录已失效，请重新登录后继续';
      audit({ status: res.status, ok: false, errorCode: 'AUTH_EXPIRED', reason: message });
      throw new WebError('AUTH_EXPIRED', message, { status: res.status });
    }
    if (!res.ok) {
      const message = envelope.reason ?? `HTTP ${res.status}`;
      audit({ status: res.status, ok: false, errorCode: 'HTTP_ERROR', reason: message });
      throw new WebError('HTTP_ERROR', message, { status: res.status });
    }
    if (!envelope.ok) {
      const message = envelope.reason ?? '接口返回失败';
      audit({ status: res.status, ok: false, errorCode: 'ENVELOPE_FAIL', reason: message });
      throw new WebError('ENVELOPE_FAIL', message, { status: res.status });
    }

    audit({ status: res.status, ok: true });
    return (envelope.data ?? raw) as T;
  }

  /** 写入审计环形缓冲 */
  private pushAudit(entry: AuditEntry): void {
    this.auditLog.push(entry);
    while (this.auditLog.length > this.auditLimit) this.auditLog.shift();
    this.auditHook?.(entry);
  }
}

/** 错误码 → 用户可读文案 */
function httpMessage(code: WebErrorCode, status: number): string {
  switch (code) {
    case 'AUTH_EXPIRED':
      return '妙手登录已失效，请重新登录后继续';
    case 'RATE_LIMITED':
      return `请求被限流（HTTP ${status}），稍后重试`;
    case 'VERIFICATION_REQUIRED':
      return '妙手触发人机验证，请人工完成后继续';
    default:
      return `请求失败（HTTP ${status}）`;
  }
}

/** 提交状态归一化：未知值一律 UNKNOWN，避免误判为通过 */
export function normalizeSubmitStatus(raw: unknown): SubmitStatus {
  const text = String(raw ?? '').toUpperCase();
  if (text === 'APPROVED' || text === 'PENDING' || text === 'REJECTED') return text;
  return 'UNKNOWN';
}
