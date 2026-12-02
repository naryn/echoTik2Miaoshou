/**
 * 远程 REST API 客户端（规范 §7）
 * - base URL 按环境切换（正式内置地址 / 本地开发 http://localhost:9988）
 * - 统一响应 { data, error, request_id }，zod 校验
 * - 鉴权头 X-Client-Id / X-Client-Token（token 只存 chrome.storage.local，由调用方注入）
 * - 超时 + 有限重试（仅网络错误等 retryable 情况）
 */
import type { z } from 'zod';
import { browser } from 'wxt/browser';
import {
  ActiveTaskResponseSchema,
  AdminClientListSchema,
  ApiEnvelopeSchema,
  AuthMeSchema,
  AttemptItemSchema,
  BatchDetailSchema,
  BatchItemSchema,
  ClaimTaskResponseSchema,
  ClientMeSchema,
  CollectedImageSchema,
  ProductItemSchema,
  RankHistoryResponseSchema,
  RankingPresetListSchema,
  RankingPresetSchema,
  RegisterResponseSchema,
  SnapshotCreateResponseSchema,
  SnapshotSummarySchema,
  TaskItemSchema,
  paginatedSchema,
  type ActiveTaskResponse,
  type AdminBatchQuery,
  type AdminClientList,
  type AdminProductQuery,
  type AttemptItem,
  type AuthMe,
  type BatchDetail,
  type BatchItem,
  type ClaimTaskResponse,
  type ClientMe,
  type CollectedImage,
  type Paginated,
  type ProductItem,
  type RankHistoryResponse,
  type RankingPreset,
  type RegisterResponse,
  type SnapshotCreateResponse,
  type SnapshotSummary,
  type TaskItem,
} from '@/shared/types/remote';
import { ERROR_CODES, getPeriodStartDate, getPeriodType, type ErrorCode, type RankingQuery } from '@/shared/types/domain';

/**
 * 构建 URL query string（跳过 undefined/null/空串）
 * @param params 参数表
 */
export function buildQueryString(
  params: Record<string, string | number | boolean | undefined | null>,
): string {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    usp.set(k, String(v));
  }
  const s = usp.toString();
  return s ? `?${s}` : '';
}

/** API 客户端错误（带稳定错误码与 retryable 分类） */
export class ApiError extends Error {
  constructor(
    public code: ErrorCode | string,
    message: string,
    public retryable = false,
    public httpStatus?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface PluginUpdateInfo {
  version: string;
  download_url: string;
  notes: string;
}

/** 客户端配置 */
export interface ApiClientOptions {
  /** 惰性获取 base URL（支持设置页动态修改后生效，无需重建客户端） */
  getBaseUrl: () => Promise<string>;
  timeoutMs?: number;
  maxRetries?: number;
  /** 惰性获取鉴权信息（避免在模块加载时读取 storage） */
  getAuth: () => Promise<{ client_id: string | null; client_token: string | null }>;
  /** 插件设置中填写的 auth token（Bearer 认证，所有请求携带） */
  getAuthToken?: () => Promise<string | null>;
  /** 设备标识与设备会话（单设备登录校验，所有请求携带） */
  getDeviceInfo?: () => Promise<{ device_id: string | null; session_id: string | null }>;
}

/** 默认超时与重试参数 */
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;

/**
 * 创建远程 API 客户端
 * @param opts 配置
 */
export function createApiClient(opts: ApiClientOptions) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;

  /**
   * 底层请求：超时控制 + retryable 重试 + envelope 解析
   * @param method HTTP 方法
   * @param path 路径（/v1/...）
   * @param body 请求体
   * @param schema data 字段 zod schema（可选）
   * @param auth 是否携带客户端身份头（旧版 X-Client-Id/X-Client-Token 兼容）
   */
  async function request<T>(
    method: string,
    path: string,
    body: unknown,
    schema: z.ZodType<T> | null,
    auth = true,
  ): Promise<T> {
    let attempt = 0;
    // 仅网络错误/超时/5xx 重试
    for (;;) {
      attempt += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        // 服务端据此强制更新：低于最低支持版本的请求会被 426 拒绝
        headers['X-Client-Version'] = browser.runtime.getManifest().version;
        if (auth) {
          const { client_id, client_token } = await opts.getAuth();
          if (client_id) headers['X-Client-Id'] = client_id;
          if (client_token) headers['X-Client-Token'] = client_token;
        }
        // 认证 Token（插件设置填写）：服务端优先按 Bearer 解析账号与角色
        const authToken = (await opts.getAuthToken?.()) ?? null;
        if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
        // 设备标识与设备会话：服务端据此校验“同一账号仅一台设备在线”
        const device = (await opts.getDeviceInfo?.()) ?? null;
        if (device?.device_id) headers['X-Device-Id'] = device.device_id;
        if (device?.session_id) headers['X-Session-Id'] = device.session_id;
        const baseUrl = await opts.getBaseUrl();
        const resp = await fetch(`${baseUrl}${path}`, {
          method,
          headers,
          body: body == null ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        if (resp.status === 401 || resp.status === 403) {
          // 保留服务端稳定错误码（如 SESSION_REPLACED），便于界面区分“被其他设备顶下线”
          const body: unknown = await resp.json().catch(() => null);
          const env = ApiEnvelopeSchema.safeParse(body);
          const serverError = env.success ? env.data.error : null;
          throw new ApiError(
            serverError?.code ?? ERROR_CODES.SERVER_UNAUTHORIZED,
            serverError?.message ?? `远程鉴权失败(${resp.status})`,
            false,
            resp.status,
          );
        }
        if (resp.status >= 500) {
          throw new ApiError(ERROR_CODES.SERVER_ERROR, `远程服务错误(${resp.status})`, true, resp.status);
        }
        const json: unknown = await resp.json();
        const env = ApiEnvelopeSchema.safeParse(json);
        if (!env.success) {
          throw new ApiError(ERROR_CODES.SERVER_ERROR, '远程响应格式不符合契约', false, resp.status);
        }
        if (env.data.error) {
          throw new ApiError(env.data.error.code, env.data.error.message, env.data.error.retryable ?? false, resp.status);
        }
        if (!schema) return env.data.data as T;
        const parsed = schema.safeParse(env.data.data);
        if (!parsed.success) {
          throw new ApiError(ERROR_CODES.SERVER_ERROR, `远程 data 校验失败: ${parsed.error.issues[0]?.path.join('.') ?? ''}`, false, resp.status);
        }
        return parsed.data;
      } catch (e) {
        const err =
          e instanceof ApiError
            ? e
            : new ApiError(
                ERROR_CODES.SERVER_UNREACHABLE,
                e instanceof Error ? e.message : String(e),
                true,
              );
        if (err.retryable && attempt <= maxRetries) {
          await sleep(300 * attempt);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return {
    // ---- 客户端 ----
    /** 注册安装实例，换取 client_id/client_token */
    register(installId: string, displayName: string, extensionVersion: string) {
      return request(
        'POST',
        '/v1/clients/register',
        { install_id: installId, display_name: displayName, extension_version: extensionVersion },
        RegisterResponseSchema,
        false,
      ) as Promise<RegisterResponse>;
    },
    /** 心跳上报 */
    heartbeat(payload: Record<string, unknown>) {
      return request('POST', '/v1/clients/heartbeat', payload, null);
    },
    /** 当前客户端信息 */
    me() {
      return request('GET', '/v1/clients/me', null, ClientMeSchema) as Promise<ClientMe>;
    },
    /** MV3 重启后恢复当前活动任务 */
    activeTask() {
      return request('GET', '/v1/clients/me/active-task', null, ActiveTaskResponseSchema.nullable()) as Promise<ActiveTaskResponse | null>;
    },

    // ---- 账号级榜单筛选预设 ----
    listRankingPresets(source: string) {
      return request('GET', `/v1/ranking-presets?source_platform=${encodeURIComponent(source)}`, null, RankingPresetListSchema) as Promise<{ items: RankingPreset[] }>;
    },
    saveRankingPreset(name: string, source: string, queryJson: Record<string, unknown>) {
      return request('PUT', '/v1/ranking-presets', { name, source_platform: source, query_json: queryJson }, RankingPresetSchema) as Promise<RankingPreset>;
    },
    deleteRankingPreset(presetId: string) {
      return request('DELETE', `/v1/ranking-presets/${encodeURIComponent(presetId)}`, null, null) as Promise<{ deleted: boolean }>;
    },

    // ---- 榜单快照 ----
    /**
     * 创建榜单快照
     * 服务端 SnapshotCreateRequest 要求平铺字段（region/ranking_type 必填），
     * 因此这里把 RankingQuery 的驼峰字段映射为服务端下划线字段。
     * @param payload query 榜单查询条件、filter_json 原始筛选快照、request_id 幂等键
     */
    createSnapshot(payload: {
      query: RankingQuery;
      filter_json: Record<string, unknown>;
      request_id: string;
    }) {
      const { query } = payload;
      // 新管理台将周期统一存放在 query.period；旧版则使用 rankingType/
      // periodStart。写入快照时必须同时兼容两种结构，服务端 ranking_type
      // 为必填字段，不能把 undefined 序列化后交给服务端处理。
      const rankingType = getPeriodType(query);
      if (!rankingType) {
        throw new ApiError(ERROR_CODES.SERVER_ERROR, '采集参数缺少榜单时间类型', false);
      }
      return request(
        'POST',
        '/v1/rank-snapshots',
        {
          request_id: payload.request_id,
          source_platform: query.source ?? 'ECHOTIK',
          region: query.region,
          ranking_type: rankingType,
          ranking_variant: query.rankingVariant ?? null,
          category_id: query.categoryId ?? null,
          l1_cid: query.source === 'FASTMOSS' ? query.categoryId ?? null : null,
          l2_cid: query.source === 'FASTMOSS' ? query.l2CategoryId ?? null : null,
          category_level: query.categoryLevel ?? null,
          category_name: query.categoryName ?? '',
          period_start: getPeriodStartDate(query) ?? null,
          period_end: query.period?.endDate ?? query.periodEnd ?? null,
          filter_json: payload.filter_json,
        },
        SnapshotCreateResponseSchema,
      ) as Promise<SnapshotCreateResponse>;
    },
    /**
     * 创建店铺抓取快照（复用 rank_snapshots：ranking_type=shop，ranking_variant=shop-goods）
     * @param payload 站点、店铺筛选信息与幂等键
     */
    createShopSnapshot(payload: {
      region: string;
      filter_json: Record<string, unknown>;
      request_id: string;
    }) {
      return request(
        'POST',
        '/v1/rank-snapshots',
        {
          request_id: payload.request_id,
          source_platform: 'FASTMOSS',
          region: payload.region,
          ranking_type: 'shop',
          ranking_variant: 'shop-goods',
          category_id: null,
          period_start: null,
          period_end: null,
          filter_json: payload.filter_json,
        },
        SnapshotCreateResponseSchema,
      ) as Promise<SnapshotCreateResponse>;
    },
    /** 分页批量上传榜单明细（幂等，entries 需符合服务端 EntryItem 结构：sales/gmv 为数值） */
    upsertSnapshotEntries(snapshotId: string, entries: Record<string, unknown>[], requestId: string) {
      return request(
        'POST',
        `/v1/rank-snapshots/${snapshotId}/entries:upsert`,
        { entries, request_id: requestId },
        null,
      );
    },
    /** 标记快照完成/部分完成/失败 */
    finishSnapshot(snapshotId: string, status: 'COMPLETED' | 'PARTIAL' | 'FAILED', totalEntries: number) {
      return request('POST', `/v1/rank-snapshots/${snapshotId}/finish`, {
        status,
        total_entries: totalEntries,
      }, null);
    },
    /** 历史快照查询与筛选 */
    listSnapshots(params: {
      region?: string;
      ranking_type?: string;
      category_id?: string;
      status?: string;
      source_platform?: string;
      date_from?: string;
      date_to?: string;
      page?: number;
      per_page?: number;
    }) {
      return request(
        'GET',
        `/v1/rank-snapshots${buildQueryString(params)}`,
        null,
        paginatedSchema(SnapshotSummarySchema),
      ) as Promise<Paginated<SnapshotSummary>>;
    },
    /** 管理员：跨客户端读取全部历史榜单快照（查询端点只读；创建批次/控制状态走普通 batches 端点，admin 自动放行）。 */
    adminListSnapshots(params: {
      region?: string;
      ranking_type?: string;
      category_id?: string;
      status?: string;
      source_platform?: string;
      date_from?: string;
      date_to?: string;
      page?: number;
      per_page?: number;
    }) {
      return request(
        'GET',
        `/v1/admin/rank-snapshots${buildQueryString(params)}`,
        null,
        paginatedSchema(SnapshotSummarySchema),
        false,
      ) as Promise<Paginated<SnapshotSummary>>;
    },

    // ---- 商品 ----
    /** 商品列表：服务端分页/筛选/排序 */
    listProducts(params: {
      keyword?: string;
      region?: string;
      category?: string;
      ranking_type?: string;
      snapshot_date_from?: string;
      snapshot_date_to?: string;
      rank_min?: number;
      rank_max?: number;
      erp_status?: string;
      sort?: string;
      order?: 'asc' | 'desc';
      page?: number;
      per_page?: number;
    }) {
      return request(
        'GET',
        `/v1/products${buildQueryString(params)}`,
        null,
        paginatedSchema(ProductItemSchema),
      ) as Promise<Paginated<ProductItem>>;
    },
    /** 商品榜单历史 */
    productRankHistory(productId: string) {
      return request(
        'GET',
        `/v1/products/${encodeURIComponent(productId)}/rank-history`,
        null,
        RankHistoryResponseSchema,
      ) as Promise<RankHistoryResponse>;
    },
    /** 上传图片字节到服务端 collected_images（同一客户端相同文件自动去重） */
    collectImage(payload: {
      source_url: string;
      content_base64: string;
      product_id?: string;
      title?: string;
      region?: string;
      source_platform?: string;
    }) {
      return request(
        'POST',
        '/v1/collected-images',
        payload,
        CollectedImageSchema,
      ) as Promise<CollectedImage>;
    },

    // ---- 选品模块 ----
    /** 上报商品深度验证信号（选品模块候选池数据源之一） */
    upsertSelectionSignal(payload: {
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
      raw_excerpt?: Record<string, unknown>;
    }) {
      return request('POST', '/v1/selection/signals', payload, null);
    },
    /** 生成当日选品队列（幂等） */
    generateSelectionQueue(payload: { queue_date?: string; p0_limit?: number }) {
      return request('POST', '/v1/selection/queue/generate', payload, null) as Promise<{
        queue_date: string;
        candidate_count: number;
        p0_count: number;
      }>;
    },
    /** 同步 FastMoss 一级/二级类目树（供 TK → FastMoss 映射） */
    syncFastmossCategories(payload: {
      region: string;
      categories: Array<{
        c_code: string;
        c_name: string;
        parent_cid?: string | null;
        level?: number;
      }>;
    }) {
      return request('POST', '/v1/categories/sync', payload, null) as Promise<{
        upserted: number;
        region: string;
      }>;
    },
    /** 榜单选品 v3：读取当前应采集的 TK 类目与 FastMoss l1/l2 cid */
    getRankCategoryPlan(payload: { region?: string; top_n?: number } = {}) {
      return request('POST', '/v1/selection/rank/plan', payload, null) as Promise<{
        snapshot: Record<string, unknown> | null;
        groups: Array<Record<string, unknown>>;
        collection_plan: Array<{
          tk_category_key: string;
          tk_l1_name: string;
          tk_l2_name: string;
          tk_l3_name: string;
          category_level: number;
          fastmoss_l1_cid: string | null;
          fastmoss_l2_cid: string | null;
          mapping_level: string;
          activity_score: number;
          high_potential_count: number;
          keyword_count: number;
        }>;
        warnings: string[];
      }>;
    },
    /** 榜单选品 v3：生成榜单选品表 */
    generateRankQueue(payload: { queue_date?: string; region?: string; force?: boolean } = {}) {
      return request('POST', '/v1/selection/rank/queue/generate', payload, null) as Promise<{
        queue_date: string;
        skipped: boolean;
        reason?: string;
        candidate_count: number;
        p0_count: number;
        group_count?: number;
        warnings: string[];
      }>;
    },
    /** 商机中心：上报一次同步快照（热词 + 高潜力商品 + 热销商品） */
    createMarketSnapshot(payload: {
      request_id: string;
      region: string;
      source_url: string;
      captured_at: string;
      is_complete: boolean;
      warnings: string[];
      keywords: unknown[];
      high_potential: unknown[];
      hot_products: unknown[];
    }) {
      return request('POST', '/v1/market/keywords/snapshots', payload, null) as Promise<{
        snapshot_id: string;
        region: string;
        captured_at: string;
        is_complete: boolean;
        keyword_count: number;
        hot_keyword_count: number;
        undiscovered_keyword_count: number;
        high_potential_count: number;
        hot_product_count: number;
        warnings: string[];
        created: boolean;
      }>;
    },
    /** 查询当日/指定档位队列 */
    listSelectionQueue(payload: { queue_date?: string; tier?: string; table?: 'rank' | 'shop' }) {
      return request(
        'GET',
        `/v1/selection/queue${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{ items: import('@/shared/types/messages').SelectionCandidate[] }>;
    },
    /** 跨类目池批量入池（同一账号 + 商品幂等） */
    upsertCrossCategoryPool(items: Record<string, unknown>[]) {
      return request('POST', '/v1/cross-category/pool', { items }, null) as Promise<{
        upserted: number;
        created: number;
        updated: number;
        errors: string[];
      }>;
    },
    /** 跨类目池分页查询 */
    listCrossCategoryPool(
      payload: {
        scene?: string;
        source_category?: string;
        min_score?: number;
        keyword?: string;
        region?: string;
        page?: number;
        per_page?: number;
      } = {},
    ) {
      return request(
        'GET',
        `/v1/cross-category/pool${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{
        items: import('@/shared/types/messages').CrossCategoryPoolItem[];
        total: number;
        page: number;
        per_page: number;
      }>;
    },
    /** 按当前筛选条件获取池内全部商品 ID（「勾选全部」，不受分页限制） */
    listCrossCategoryPoolIds(
      payload: {
        scene?: string;
        source_category?: string;
        min_score?: number;
        keyword?: string;
        region?: string;
      } = {},
    ) {
      return request(
        'GET',
        `/v1/cross-category/pool/ids${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{ product_ids: string[]; total: number }>;
    },
    /** 移出跨类目池 */
    deleteCrossCategoryPoolItem(poolId: string) {      return request(
        'DELETE',
        `/v1/cross-category/pool/${encodeURIComponent(poolId)}`,
        null,
        null,
      ) as Promise<{ deleted: string }>;
    },
    /** 对标/目标店铺列表 */
    listWatchlistShops(payload: { shop_type?: string } = {}) {
      return request(
        'GET',
        `/v1/watchlist-shops${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{ items: import('@/shared/types/messages').SelectionWatchlistShop[] }>;
    },
    /** 新增对标/目标店铺 */
    createWatchlistShop(payload: {
      fastmoss_shop_id: string;
      shop_name?: string;
      shop_type?: 'BENCHMARK' | 'TARGET';
      region?: string;
    }) {
      return request(
        'POST',
        '/v1/watchlist-shops',
        payload,
        null,
      ) as Promise<import('@/shared/types/messages').SelectionWatchlistShop>;
    },
    /** 删除对标/目标店铺 */
    deleteWatchlistShop(shopId: string) {
      return request(
        'DELETE',
        `/v1/watchlist-shops/${encodeURIComponent(shopId)}`,
        null,
        null,
      ) as Promise<{ deleted: string }>;
    },
    /** 店铺库列表（服务端持久化） */
    listShopLibrary(payload: {
      keyword?: string;
      seller_type?: number;
      region?: string;
      limit?: number;
      offset?: number;
    } = {}) {
      return request(
        'GET',
        `/v1/shop-library${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{
        items: import('@/shared/types').FastMossShopCacheEntry[];
        total: number;
      }>;
    },
    /** 批量 upsert 店铺库 */
    upsertShopLibraryBatch(items: import('@/shared/types/messages').ShopLibraryUpsertItem[]) {
      return request(
        'POST',
        '/v1/shop-library/batch',
        { items },
        null,
      ) as Promise<{ upserted: number }>;
    },
    /** 删除店铺库条目 */
    deleteShopLibrary(shopId: string) {
      return request(
        'DELETE',
        `/v1/shop-library/${encodeURIComponent(shopId)}`,
        null,
        null,
      ) as Promise<{ deleted: string }>;
    },
    /** 商品→店铺类型映射（用于预热本地商品缓存） */
    listProductShopMap(payload: { region?: string; limit?: number } = {}) {
      return request(
        'GET',
        `/v1/shop-library/product-map${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{ items: import('@/shared/types/messages').ProductShopMapItem[] }>;
    },
    /** 读取业务配置/运行状态（服务端持久化） */
    getClientSetting(key: 'opportunity_config' | 'opportunity_run_state') {
      return request('GET', `/v1/client-settings/${key}`, null, null) as Promise<{
        item: { key: string; value: Record<string, unknown> | null; updated_at: string | null } | null;
      }>;
    },
    /** 写入业务配置/运行状态 */
    putClientSetting(
      key: 'opportunity_config' | 'opportunity_run_state',
      value: Record<string, unknown> | null,
    ) {
      return request('PUT', `/v1/client-settings/${key}`, { value }, null) as Promise<{
        key: string;
        value: Record<string, unknown> | null;
        updated_at: string | null;
      }>;
    },
    /** 店铺同步状态列表 */
    listShopSyncStates() {
      return request('GET', '/v1/shop-sync-states', null, null) as Promise<{
        items: Array<{
          shop_id: string;
          last_sync_at: number | null;
          total: number;
          status_counts: Record<string, number>;
        }>;
      }>;
    },
    /** 批量写入店铺同步状态 */
    upsertShopSyncStatesBatch(
      items: Array<{
        shop_id: string;
        last_sync_at: number | null;
        total: number;
        status_counts: Record<string, number>;
      }>,
    ) {
      return request('POST', '/v1/shop-sync-states/batch', { items }, null) as Promise<{
        upserted: number;
      }>;
    },
    /** 商机提报台账列表 */
    listOpportunitySubmissions(limit = 500) {
      return request(
        'GET',
        `/v1/opportunity/submissions?limit=${limit}`,
        null,
        null,
      ) as Promise<{
        items: Array<{
          submission_id: string;
          opportunity_id: string;
          platform_item_id: string;
          shop_id: number;
          status: string;
          reason: string;
          score: number;
          title: string;
          at: number;
          dry_run: boolean;
        }>;
      }>;
    },
    /** 批量写入商机提报台账 */
    upsertOpportunitySubmissionsBatch(
      items: Array<{
        submission_id: string;
        opportunity_id: string;
        platform_item_id: string;
        shop_id: number;
        status: string;
        reason: string;
        score: number;
        title: string;
        at: number;
        dry_run: boolean;
      }>,
    ) {
      return request('POST', '/v1/opportunity/submissions/batch', { items }, null) as Promise<{
        upserted: number;
      }>;
    },
    /** 待深度验证的候选商品 */
    listDeepVerifyTasks(payload: { limit?: number; stale_hours?: number } = {}) {
      return request(
        'GET',
        `/v1/selection/deep-verify-tasks${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{ items: import('@/shared/types/messages').SelectionDeepVerifyTask[] }>;
    },

    /** 两段式生成第一阶段：按粗评分取榜单候选 top K */
    listRankDetailTargets(payload: { region?: string; limit?: number } = {}) {
      return request(
        'GET',
        `/v1/selection/rank/detail-targets${buildQueryString(payload as Record<string, string | number | boolean | undefined>)}`,
        null,
        null,
      ) as Promise<{ items: import('@/shared/types/messages').SelectionDeepVerifyTask[] }>;
    },

    // ---- 批次 ----
    /** 创建采集批次 */
    createBatch(payload: {
      snapshot_id?: string;
      product_ids?: string[];
      exclude_already_successful?: boolean;
      interval_seconds: { min: number; max: number };
      idempotency_key: string;
      /** 强制重抓：跳过「已采集去重」（单商品手动测试用） */
      recollect?: boolean;
    }) {
      return request('POST', '/v1/batches', payload, BatchItemSchema) as Promise<BatchItem>;
    },
    /** 批次列表（附聚合进度） */
    listBatches(params: {
      status?: string;
      date_from?: string;
      date_to?: string;
      page?: number;
      per_page?: number;
    }) {
      return request(
        'GET',
        `/v1/batches${buildQueryString(params)}`,
        null,
        paginatedSchema(BatchItemSchema),
      ) as Promise<Paginated<BatchItem>>;
    },
    /** 批次详情与聚合进度 */
    getBatch(batchId: string) {
      return request('GET', `/v1/batches/${batchId}`, null, BatchDetailSchema) as Promise<BatchDetail>;
    },
    /** 批次完整详情（batch_out + summary） */
    getBatchDetail(batchId: string) {
      return request('GET', `/v1/batches/${batchId}`, null, BatchItemSchema) as Promise<BatchItem>;
    },
    /** 批次动作：start/pause/resume/cancel */
    batchAction(batchId: string, action: 'start' | 'pause' | 'resume' | 'cancel', body: Record<string, unknown> = {}) {
      return request('POST', `/v1/batches/${batchId}/${action}`, body, BatchItemSchema) as Promise<BatchItem>;
    },
    /** 失败重抓：创建补采批次（idempotency_key 幂等，默认仅 FAILED） */
    retryFailedBatch(batchId: string, payload: { idempotency_key: string; statuses?: string[]; force?: boolean }) {
      return request('POST', `/v1/batches/${batchId}/retry-failed`, payload, BatchItemSchema) as Promise<BatchItem>;
    },
    /** 批次任务明细（按状态筛选分页） */
    listBatchTasks(batchId: string, params: { status?: string; page?: number; per_page?: number }) {
      return request(
        'GET',
        `/v1/batches/${batchId}/tasks${buildQueryString(params)}`,
        null,
        paginatedSchema(TaskItemSchema),
      ) as Promise<Paginated<TaskItem>>;
    },
    /** 采集尝试日志筛选分页 */
    listAttempts(params: {
      batch_id?: string;
      task_id?: string;
      result?: string;
      error_code?: string;
      date_from?: string;
      date_to?: string;
      page?: number;
      per_page?: number;
    }) {
      return request(
        'GET',
        `/v1/attempts${buildQueryString(params)}`,
        null,
        paginatedSchema(AttemptItemSchema),
      ) as Promise<Paginated<AttemptItem>>;
    },

    // ---- 认证（插件填写 auth token）----
    /** 设备登录：服务端绑定唯一在线设备，其他设备会话随即失效 */
    authLogin(deviceId: string) {
      return request(
        'POST',
        '/v1/auth/login',
        { device_id: deviceId },
        AuthMeSchema,
        false,
      ) as Promise<AuthMe>;
    },
    /** 查询当前 auth token 对应的账号、角色与共享客户端 ID */
    authMe() {
      return request('GET', '/v1/auth/me', null, AuthMeSchema, false) as Promise<AuthMe>;
    },
    /** 退出当前设备会话 */
    authLogout() {
      return request('POST', '/v1/auth/logout', null, null, false) as Promise<{ logged_out: boolean }>;
    },

    /** 查询内置服务当前发布的插件版本与手动下载地址。 */
    pluginUpdate() {
      return request('GET', '/v1/plugin-update', null, null, false) as Promise<PluginUpdateInfo>;
    },

    // ---- 管理员跨账号查询（auth_users.role=ADMIN）----
    /** 管理员：全量客户端列表（不含 token，用于归属筛选） */
    adminListClients() {
      return request('GET', '/v1/admin/clients', null, AdminClientListSchema, false) as Promise<AdminClientList>;
    },
    /** 管理员：全量采集批次列表（可按客户端/状态/日期筛选） */
    adminListBatches(params: AdminBatchQuery) {
      return request(
        'GET',
        `/v1/admin/batches${buildQueryString(params)}`,
        null,
        paginatedSchema(BatchItemSchema),
        false,
      ) as Promise<Paginated<BatchItem>>;
    },
    /** 管理员：任意客户端批次详情 */
    adminGetBatch(batchId: string) {
      return request(
        'GET',
        `/v1/admin/batches/${encodeURIComponent(batchId)}`,
        null,
        BatchItemSchema,
        false,
      ) as Promise<BatchItem>;
    },
    /** 管理员：任意批次任务明细分页 */
    adminListBatchTasks(
      batchId: string,
      params: { status?: string; page?: number; per_page?: number },
    ) {
      return request(
        'GET',
        `/v1/admin/batches/${encodeURIComponent(batchId)}/tasks${buildQueryString(params)}`,
        null,
        paginatedSchema(TaskItemSchema),
        false,
      ) as Promise<Paginated<TaskItem>>;
    },
    /** 管理员：全量商品筛选分页（支持批次/快照/来源平台） */
    adminListProducts(params: AdminProductQuery) {
      return request(
        'GET',
        `/v1/admin/products${buildQueryString(params)}`,
        null,
        paginatedSchema(ProductItemSchema),
        false,
      ) as Promise<Paginated<ProductItem>>;
    },

    // ---- 任务 ----
    /** 领取下一件任务（带幂等 request_id） */
    claimTask(batchId: string, clientId: string, requestId: string) {
      return request(
        'POST',
        '/v1/tasks/claim',
        { batch_id: batchId, client_id: clientId, request_id: requestId },
        ClaimTaskResponseSchema.nullable(),
      ) as Promise<ClaimTaskResponse | null>;
    },
    /** 单条重新抓取：重置任务为待抓取并跳过去重 */
    recollectTask(taskId: string) {
      return request('POST', `/v1/tasks/${taskId}/recollect`, {}, TaskItemSchema) as Promise<TaskItem>;
    },
    /** 任务心跳/阶段上报 */
    taskHeartbeat(taskId: string, payload: { attempt_id: string; lease_token: string; stage: string }) {
      return request('POST', `/v1/tasks/${taskId}/heartbeat`, payload, null);
    },
    /** 任务事件（幂等 event_id） */
    taskEvent(taskId: string, payload: { event_id: string; event_type: string; payload_json?: Record<string, unknown> }) {
      return request('POST', `/v1/tasks/${taskId}/events`, payload, null);
    },
    /** 任务最终结果（按 attempt_id 幂等） */
    taskResult(
      taskId: string,
      payload: {
        attempt_id: string;
        lease_token: string;
        result: 'SUCCESS' | 'FAILED' | 'UNKNOWN' | 'SKIPPED';
        evidence?: Record<string, unknown>;
        error_code?: string;
        elapsed_ms?: number;
      },
    ) {
      return request('POST', `/v1/tasks/${taskId}/result`, payload, null);
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/**
 * 简单 sleep
 * @param ms 毫秒
 */
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
