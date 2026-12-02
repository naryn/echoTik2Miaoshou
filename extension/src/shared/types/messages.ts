/**
 * 扩展内部消息协议（type-safe message map）
 * 约定：所有 chrome.runtime.sendMessage 消息均为 { type, payload } 信封，
 * 响应为 { ok: true, data } 或 { ok: false, error: { code, message } }。
 */
import type {
  RankingQuery,
  RankingSource,
  RankingPage,
  RuntimePublicState,
  RunnerCheckpoint,
  BatchRunQueue,
  CategoryNode,
  FastMossShopCacheEntry,
  ProductRankingEntry,
  ShopCollectProgress,
  ShopSearchCategory,
  ShopSearchItem,
  ShopSearchLastSync,
  ShopSortKey,
} from './domain';
import type { RankingPreset } from './remote';
import type {
  LlmConfig,
  OpportunityAnalysis,
  OpportunityBrief,
  OpportunitySchedule,
  ScoreResult,
  ShopProduct,
  ShopSyncState,
  SubmissionLedgerRecord,
  OpportunityWordSubmission,
} from './opportunity';
import type { ErpOp, ErpOpParams } from '@/modules/miaoshou/erp-ops';
import type {
  AdminBatchQuery,
  AdminClientList,
  AdminProductQuery,
  AttemptItem,
  AuthMe,
  BatchItem,
  ClientMe,
  CollectedImage,
  Paginated,
  ProductItem,
  RankHistoryResponse,
  SnapshotSummary,
  TaskItem,
} from './remote';
import type { DebugLogEntry } from '@/modules/debug/log';
import type {
  ProductLocalizationInput,
  ProductLocalizationResult,
} from '@/modules/miaoshou/product-localization';
import type { CategoryFitInput, CategoryFitResult } from '@/modules/miaoshou/category-fit';
import type { ImageGenConfig, ImageGenSlotKind, ImageGenTask } from './image-gen';

/** 消息信封 */
export interface MessageEnvelope<K extends keyof MessageMap> {
  type: K;
  payload: MessageMap[K]['req'];
}

/** 统一响应包装 */
export type MessageResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string } };

/** 消息映射表：req 为请求 payload，res 为成功时 data 内容 */
export interface MessageMap {
  // ---- 通用 ----
  ping: { req: void; res: { pong: true; ts: string } };

  // ---- UI → background ----
  'client.getState': { req: void; res: RuntimePublicState };
  'client.testConnection': { req: void; res: { connected: boolean; latency_ms: number } };
  'client.updateServerUrl': { req: { server_url: string }; res: { saved: true } };
  'client.setServerEnv': { req: { env: 'prod' | 'dev' }; res: { saved: true; base_url: string } };
  'plugin.checkUpdate': { req: void; res: { version: string; download_url: string; notes: string; update_available: boolean } };
  'runner.start': { req: { batchId: string }; res: { started: true } };
  'runner.pause': { req: void; res: { paused: true } };
  'runner.resume': { req: void; res: { resumed: true } };
  'runner.cancel': { req: void; res: { cancelled: true } };
  'runner.getCheckpoint': { req: void; res: RunnerCheckpoint };
  'ranking.startCollect': { req: { query: RankingQuery }; res: { snapshot_local_id: string } };
  'ranking.runPresetBatch': { req: { queries: RankingQuery[] }; res: { started: number } };
  'ranking.presetBatchProgress': { req: void; res: { running: boolean; current: number; total: number; completed: number; failed: number; errors: string[] } };
  'rankingPreset.list': { req: { source: RankingSource }; res: { items: RankingPreset[] } };
  'rankingPreset.save': { req: { name: string; query: RankingQuery; source: RankingSource }; res: RankingPreset };
  'rankingPreset.delete': { req: { preset_id: string }; res: { deleted: boolean } };
  'ranking.getProgress': {
    req: void;
    res: {
      running: boolean;
      fetched: number;
      limit: number;
      page: number;
      done: boolean;
      reason?: string;
    };
  };
  /** 店铺抓取：打开店铺页并分页抓取全部在售商品，每次点击创建新快照 */
  'shop.startCollect': {
    req: { shop_url: string; sort: ShopSortKey };
    res: { started: true };
  };
  /** 多店铺串行采集：按入参顺序逐家抓取，一家结束自动开始下一家 */
  'shop.startBatchCollect': {
    req: { shop_urls: string[]; sort: ShopSortKey };
    res: { started: true; total: number };
  };
  'shop.getProgress': { req: void; res: ShopCollectProgress };
  /** 校验店铺类型并补充到「店铺库」（以 FastMoss 店铺详情接口为准） */
  'shop.verifyShopInfo': {
    req: { shop_url: string };
    res: {
      shop_id: string;
      shop_name?: string;
      seller_type: number;
      cross_border: boolean;
      /** 店铺库中已存在且已核实，未重复请求/写入 */
      existing?: boolean;
    };
  };
  /** 取消进行中的店铺抓取（已抓数据保留并标 PARTIAL） */
  'shop.cancelCollect': { req: void; res: { cancelled: true } };
  /** 读取指定站点的一级类目（用于类目商家同步，本地缓存 24 小时） */
  'shopSearch.categories': {
    req: { region: string };
    res: { items: ShopSearchCategory[]; cached: boolean };
  };
  /** 同步指定类目/店铺类型/站点的商家列表（只读，不自动加入对标店铺） */
  'shopSearch.sync': {
    req: { region: string; seller_type: 1 | 2; l1_cid: string; pages: number };
    res: { items: ShopSearchItem[]; total: number | null; warnings: string[] };
  };
  /** 读取最近一次类目商家同步结果（仅本地存储，不触发网络） */
  'shopSearch.lastResult': { req: void; res: ShopSearchLastSync | null };
  'widget.openDashboard': { req: void; res: { opened: true } };
  'widget.locateWorkerTab': { req: void; res: { focused: boolean } };
  /** 在新标签页打开外部链接（content script 无法访问 tabs API） */
  'tabs.open': { req: { url: string }; res: { opened: true } };

  // ---- 数据查询类（UI → background → 远程 REST 薄透传，规范 §7） ----
  /** 历史榜单快照筛选分页 */
  'snapshot.list': {
    req: {
      source_platform?: string;
      region?: string;
      ranking_type?: string;
      category_id?: string;
      status?: string;
      date_from?: string;
      date_to?: string;
      page?: number;
      per_page?: number;
    };
    res: Paginated<SnapshotSummary>;
  };
  /** 读取当前页面筛选并启动采集（source 决定读哪个平台的页面） */
  'snapshot.createFromCurrent': {
    req: { source?: RankingSource; overrides?: Partial<RankingQuery> } | void;
    res: { started: true };
  };
  /** 取消进行中的榜单分页抓取（已抓数据保留并标 PARTIAL） */
  'ranking.cancelCollect': { req: void; res: { cancelled: true } };
  /** 预览榜单首页（仅抓取不归一化入库，不写远程快照） */
  'ranking.preview': {
    req: { query: RankingQuery };
    res: { items: ProductRankingEntry[]; total?: number; hasMore: boolean };
  };
  /** 经后台读取指定来源的页面筛选；后台会恢复未注入的 content script。 */
  'ranking.readPageSelection': { req: { source: RankingSource }; res: Partial<RankingQuery> };
  /** EchoTik 类目树（background 抓取 + chrome.storage.local 缓存） */
  'echotik.getCategories': {
    req: { force?: boolean } | void;
    res: { items: CategoryNode[]; cached: boolean; fetched_at: string };
  };
  /** 按榜单渠道获取分类；缓存按渠道隔离。 */
  'ranking.getCategories': {
    req: { source: RankingSource; force?: boolean };
    res: { items: CategoryNode[]; cached: boolean; fetched_at: string };
  };
  /** 已注册的榜单来源平台（UI 平台下拉用） */
  'ranking.sources': {
    req: void;
    res: {
      items: {
        id: RankingSource;
        label: string;
        origin: string;
        boardUrl: string;
        available: boolean;
        unavailableReason?: string;
      }[];
    };
  };
  // ---- FastMoss 页面桥（ISOLATED content script ↔ background） ----
  /** 读取页面捕获到的榜单接口调用（用于回放模板） */
  'fastmoss.readCapturedCalls': {
    req: void;
    res: { calls: FastMossCapturedCall[] };
  };
  /** 在页面上下文回放请求（携带页面登录态） */
  'fastmoss.fetchApi': {
    req: {
      path: string;
      params?: Record<string, string | number>;
      method?: 'GET' | 'POST';
      body?: unknown;
      /** 回放时需要携带的签名头（_time / cnonce / fm-sign 等） */
      headers?: Record<string, string>;
    };
    res: unknown;
  };
  /** 读取 FastMoss 榜单页 URL 中的筛选条件 */
  'fastmoss.readPageSelection': { req: void; res: Partial<RankingQuery> };
  /** 设置 FastMoss 商家搜索页的卖家类型筛选项 */
  'fastmoss.setShopSellerType': {
    req: { label: '跨境店' | '本土店' | '不限' };
    res: { applied: boolean; current: string; diagnostics?: string };
  };
  /** FastMoss 登录态探测 */
  'fastmoss.checkLogin': { req: void; res: { logged_in: boolean; evidence: string } };
  /** FastMoss 滑块/人机验证探测；只报告状态，不尝试绕过验证。 */
  'fastmoss.checkChallenge': {
    req: void;
    res: { state: 'CLEAR' | 'CHALLENGE' | 'ACCESS_RESTRICTED'; evidence: string };
  };
  /** 任意网页图片角标发起 FastMoss 搜图：background 下载图片并在新标签页自动完成图搜 */
  'fastmoss.imageSearch': {
    req: { source_url: string };
    res: { tab_id: number };
  };
  /** background → FastMoss 搜索页 content script：注入图片并触发图搜（携带图片字节） */
  'fastmoss.runImageSearch': {
    req: { content_base64: string; mime: string; filename: string };
    res: { done: true };
  };
  /** 1688 以图搜图：background 下载图片，打开首页并用 CDP 可信事件完成「hover 相机 → 粘贴 → 点搜索」 */
  'imageSearch1688.open': {
    req: { image_url: string };
    res: { tab_id: number };
  };
  // ---- 妙手 ERP 页面桥（background → erp.91miaoshou.com content script） ----
  /** 在妙手「TikTok 采集箱」按商品标题搜索：打开/复用标签页，填入标题并点击搜索 */
  'miaoshou.searchTitle': {
    req: { title: string };
    res: { tab_id: number; searched: boolean; reason?: MiaoshouCollectBoxFailReason };
  };
  /** background → 妙手 ERP content script：填入产品标题筛选并点击搜索 */
  'miaoshou.fillCollectBoxSearch': {
    req: { title: string };
    res: { searched: boolean; reason?: MiaoshouCollectBoxFailReason };
  };
  // ---- 选品模块（模块一）----
  /** 采集当前 FastMoss 详情页的深度验证信号并上报（返回是否可用） */
  'selection.captureDetail': {
    req: { product_id?: string; tab_id?: number } | void;
    res: { external_product_id: string; usable: boolean };
  };
  /** 手动生成当日队列（幂等：重跑覆盖当日旧队列） */
  'selection.queueGenerate': {
    req: { queue_date?: string; p0_limit?: number } | void;
    res: { queue_date: string; candidate_count: number; p0_count: number };
  };
  /** 查询当日/指定档位队列 */
  'selection.listQueue': {
    req: { queue_date?: string; tier?: string };
    res: { items: SelectionCandidate[] };
  };
  /** 对标/目标店铺列表 */
  'selection.listWatchlistShops': {
    req: { shop_type?: string } | void;
    res: { items: SelectionWatchlistShop[] };
  };
  /** 新增对标/目标店铺（重复添加返回已有记录） */
  'selection.addWatchlistShop': {
    req: {
      fastmoss_shop_id: string;
      shop_name?: string;
      shop_type?: 'BENCHMARK' | 'TARGET';
      region?: string;
      seller_type?: 1 | 2;
    };
    res: SelectionWatchlistShop;
  };
  /** 删除对标/目标店铺 */
  'selection.deleteWatchlistShop': { req: { shop_id: string }; res: { deleted: string } };
  /** 店铺库列表（服务端持久化；失败时调用方降级本地缓存） */
  'shop.libraryList': {
    req: { keyword?: string; seller_type?: number; region?: string; limit?: number; offset?: number } | void;
    res: { items: FastMossShopCacheEntry[]; total: number };
  };
  /** 批量 upsert 店铺库（按 client_id + shop_id 幂等） */
  'shop.libraryUpsertBatch': {
    req: { items: ShopLibraryUpsertItem[] };
    res: { upserted: number };
  };
  /** 删除店铺库条目 */
  'shop.libraryDelete': { req: { shop_id: string }; res: { deleted: string } };
  /** 商品→店铺类型映射（用于预热本地商品缓存） */
  'shop.productShopMap': {
    req: { region?: string; limit?: number } | void;
    res: { items: ProductShopMapItem[] };
  };
  /** 把本地业务数据（商机配置/运行状态/店铺同步状态/提报台账）推送到服务端 */
  'business.push': { req: void; res: { pushed: number } };
  /** 从服务端恢复业务数据到本地（离线时保留本地） */
  'business.restore': { req: void; res: { restored: string[] } };
  /** 待深度验证的候选商品（近 N 小时无信号） */
  'selection.deepVerifyTasks': {
    req: { limit?: number; stale_hours?: number } | void;
    res: { items: SelectionDeepVerifyTask[] };
  };
  /** 一键全流程：榜单采集 → 批量详情验证 → 生成队列 */
  'selection.runPipeline': {
    req: { include_ranking?: boolean; verify_limit?: number; ranking_limit?: number } | void;
    res: SelectionPipelineState;
  };
  // ---- 跨类目选品（FastMoss 各类目新品榜 → 轻小件判断 → 独立池）----
  /** 启动跨类目选品：按勾选类目逐类抓新品榜，硬门槛 + LLM 判断后入池 */
  'crossCategory.run': {
    req: {
      categories: { id: string; name: string }[];
      region?: string;
      limit_per_category?: number;
      price_cap?: number;
      min_score?: number;
      model?: string;
      extra_block_keywords?: string[];
    };
    res: CrossCategoryRunState;
  };
  /** 跨类目选品进度（UI 轮询） */
  'crossCategory.progress': { req: void; res: CrossCategoryRunState };
  /** 取消跨类目选品 */
  'crossCategory.cancel': { req: void; res: CrossCategoryRunState };
  /** 本地 Ollama 模型列表与默认 27B 选择 */
  'crossCategory.models': {
    req: void;
    res: { models: string[]; model: string; preferred: boolean; note: string };
  };
  /** 跨类目池分页查询 */
  'crossCategory.listPool': {
    req: {
      scene?: string;
      source_category?: string;
      min_score?: number;
      keyword?: string;
      region?: string;
      page?: number;
      per_page?: number;
    } | void;
    res: { items: CrossCategoryPoolItem[]; total: number; page: number; per_page: number };
  };
  /** 按当前筛选条件一次性获取池内全部商品 ID（供「勾选全部」，不受分页限制） */
  'crossCategory.listPoolIds': {
    req: {
      scene?: string;
      source_category?: string;
      min_score?: number;
      keyword?: string;
      region?: string;
    } | void;
    res: { product_ids: string[]; total: number };
  };
  /** 移出跨类目池 */
  'crossCategory.deletePoolItem': { req: { pool_id: string }; res: { deleted: string } };
  /** 跨类目池批量创建 ERP 采集批次并立即启动（同一商品自动去重） */
  'crossCategory.createBatch': {
    req: { product_ids: string[] };
    res: { batch_id: string; closed_batch_ids?: string[]; total: number };
  };
  // ---- 商机中心（妙手接口，扩展侧执行）----
  /** 同步商机中心：抓取热词 + 高潜力商品 + 热销商品并生成快照 */
  'market.sync': { req: { region?: string; max_pages?: number } | void; res: MarketSyncReport };
  /** 全流程进度（UI 轮询） */
  'selection.pipelineProgress': { req: void; res: SelectionPipelineState };
  /** 取消全流程 */
  'selection.cancelPipeline': { req: void; res: SelectionPipelineState };
  /** 商品列表（服务端分页/筛选，普通账号自动按自身数据隔离） */
  'product.list': {
    req: {
      keyword?: string;
      region?: string;
      category?: string;
      ranking_type?: string;
      ranking_variant?: string;
      source_platform?: string;
      snapshot_id?: string;
      batch_id?: string;
      snapshot_date_from?: string;
      snapshot_date_to?: string;
      rank_min?: number;
      rank_max?: number;
      erp_status?: string;
      sort?: string;
      order?: 'asc' | 'desc';
      page?: number;
      per_page?: number;
    };
    res: Paginated<ProductItem>;
  };
  /** 商品榜单历史（普通账号自动按自身快照隔离） */
  'product.rankHistory': { req: { product_id: string }; res: RankHistoryResponse };
  /** 单件商品直接采集（商品列表页测试 ERP 采集用：建单商品批次并立即启动） */
  'product.collectSingle': {
    req: { external_product_id: string; region: string };
    res: { batch_id: string; closed_batch_ids?: string[] };
  };
  /** 图片收集：background 拉取图片字节并上传到服务端 collected_images */
  'product.collectImage': {
    req: {
      source_url: string;
      product_id?: string;
      title?: string;
      region?: string;
      source_platform?: string;
    };
    res: CollectedImage;
  };
  /** 批次列表（附聚合进度） */
  'batch.list': {
    req: { status?: string; date_from?: string; date_to?: string; page?: number; per_page?: number };
    res: Paginated<BatchItem>;
  };
  /** 批次详情（含聚合进度） */
  'batch.get': { req: { batch_id: string }; res: BatchItem };
  /** 创建采集批次（idempotency_key 由前端生成 UUID 传入） */
  'batch.create': {
    req: {
      snapshot_id?: string;
      product_ids?: string[];
      exclude_already_successful?: boolean;
      interval_seconds?: { min: number; max: number };
      idempotency_key: string;
    };
    res: BatchItem;
  };
  /** 批次控制（按 §8.2 状态机语义，服务端校验） */
  'batch.start': { req: { batch_id: string }; res: BatchItem };
  'batch.recollectTask': { req: { task_id: string }; res: TaskItem };
  'batch.pause': { req: { batch_id: string }; res: BatchItem };
  'batch.resume': { req: { batch_id: string }; res: BatchItem };
  'batch.cancel': { req: { batch_id: string }; res: BatchItem };
  /** 失败重抓：创建补采批次（idempotency_key 由前端生成） */
  'batch.retryFailed': {
    req: { batch_id: string; idempotency_key: string; statuses?: string[]; force?: boolean };
    res: BatchItem;
  };
  /** 批次任务明细（状态筛选分页） */
  'batch.tasks': {
    req: { batch_id: string; status?: string; page?: number; per_page?: number };
    res: Paginated<TaskItem>;
  };
  /** 勾选多个批次依次执行：创建队列并启动第一个，完成后自动开始下一个 */
  'batch.runQueue': { req: { batch_ids: string[] }; res: BatchRunQueue };
  /** 读取批次队列状态（null 表示无队列记录） */
  'batch.runQueueStatus': { req: void; res: BatchRunQueue | null };
  /** 取消队列中尚未开始的批次，当前批次继续执行 */
  'batch.cancelRunQueue': { req: void; res: BatchRunQueue | null };
  /** 清除已结束队列的展示记录 */
  'batch.dismissRunQueue': { req: void; res: { cleared: true } };
  /** 采集尝试日志筛选分页 */
  'attempt.list': {
    req: {
      batch_id?: string;
      task_id?: string;
      result?: string;
      error_code?: string;
      date_from?: string;
      date_to?: string;
      page?: number;
      per_page?: number;
    };
    res: Paginated<AttemptItem>;
  };
  /** 当前客户端信息（远程 /v1/clients/me） */
  'client.me': { req: void; res: ClientMe };
  // ---- 认证 Token（插件设置填写，Bearer 认证）----
  /** 查询当前 token 的账号/角色/共享客户端 */
  'auth.me': { req: void; res: AuthMe };
  /** 保存并验证 auth token；成功后切换账号身份 */
  'auth.setToken': { req: { token: string }; res: AuthMe };
  /** 清除 auth token（退出授权） */
  'auth.clear': { req: void; res: { ok: boolean } };
  // ---- 管理员跨账号查询（auth_users.role=ADMIN，admin.* 消息走 /v1/admin/* 只读查询；写操作复用普通 batch.* 消息，admin 自动放行跨客户端控制）----
  /** 管理员：全量客户端列表 */
  'admin.listClients': { req: void; res: AdminClientList };
  /** 管理员：全量采集批次列表 */
  'admin.listBatches': { req: AdminBatchQuery; res: Paginated<BatchItem> };
  /** 管理员：任意批次详情 */
  'admin.getBatch': { req: { batch_id: string }; res: BatchItem };
  /** 管理员：任意批次任务明细 */
  'admin.batchTasks': {
    req: { batch_id: string; status?: string; page?: number; per_page?: number };
    res: Paginated<TaskItem>;
  };
  /** 管理员：全量商品列表 */
  'admin.listProducts': { req: AdminProductQuery; res: Paginated<ProductItem> };
  /** 管理员：全量历史榜单快照 */
  'admin.listSnapshots': { req: MessageMap['snapshot.list']['req']; res: Paginated<SnapshotSummary> };
  /** 手动触发 outbox 补传（返回本次成功补传条数） */
  'outbox.flush': { req: void; res: { synced: number; remaining: number } };
  /** 页面环境探测：EchoTik 登录态 / TikTok 工作 Tab / 妙手检测 / 服务器连通 */
  'env.check': {
    req: void;
    res: {
      echotik: { tab_found: boolean; logged_in: boolean | null; evidence: string };
      tiktok: { worker_tab_found: boolean; tab_id: number | null };
      miaoshou: { checked: boolean; available: boolean | null; evidence: string };
      server: { connected: boolean; latency_ms: number | null };
    };
  };

  // ---- 妙手商机提报：管理台 → background（background 注入妙手页面完成同源请求）----
  /** 妙手 ERP 业务操作（店铺/商机/提报/商品库同步），仅管理员可用 */
  'miaoshou.erp': {
    req: { [K in ErpOp]: { op: K; params: ErpOpParams<K> } }[ErpOp];
    res: unknown;
  };
  /** 测试妙手开放平台 AppKey（直接调 OpenAPI，不走页面桥） */
  'miaoshou.testOpenApi': {
    req: undefined;
    res: {
      shops: number;
      sample: { shopId: number; shopName: string; site: string }[];
    };
  };
  /** 整店替换本地商品库（本次未返回的旧商品标记 deleted） */
  'shopProducts.replace': {
    req: { shopId: number; site: string; items: ShopProduct[] };
    res: { total: number; onsale: number; deleted: number };
  };
  /** 读取店铺商品（默认仅 onsale） */
  'shopProducts.list': {
    req: { shopId: number; includeDeleted?: boolean };
    res: { items: ShopProduct[] };
  };
  'shopProducts.stats': {
    req: { shopId: number };
    res: { total: number; onsale: number; deleted: number; synced_at: number | null };
  };
  'shopProducts.syncState': { req: { shopId: number }; res: ShopSyncState | null };
  /** 商机聚类 + 方向优先级（background 内调 bge-m3，零向量方差时自动降权） */
  'opportunity.analyze': {
    req: { rows: OpportunityBrief[] };
    res: OpportunityAnalysis;
  };
  /** 候选打分：向量召回 → 分批 LLM → 确定性校验 → 二段复核 → 取 topN */
  'opportunity.matchCandidates': {
    req: { opportunity: OpportunityBrief; candidates: { id: string; title: string }[]; minScore: number; pick: number };
    res: ScoreResult;
  };
  /** LLM 连接测试（Ollama /api/tags） */
  'opportunity.llmTest': {
    req: { config?: Partial<LlmConfig> } | void;
    res: { connected: boolean; model: string; ms: number; error?: string };
  };
  /** 追加提报台账 */
  'opportunity.saveSubmissions': {
    req: { records: SubmissionLedgerRecord[] };
    res: { saved: number };
  };
  /** 合并远端对账结果到本地台账（只改状态，不写 outbox） */
  'opportunity.reconcileSubmissions': {
    req: { records: SubmissionLedgerRecord[] };
    res: { merged: number };
  };
  /** 保存商机定时试运行配置（background 创建/清理 alarm；仅 dry-run） */
  'opportunity.schedule': {
    req: { schedule: OpportunitySchedule };
    res: { schedule: OpportunitySchedule; next_run_at: number | null };
  };
  /** 读取本地台账中已提交过的 (商机, 商品) 组合 */
  'opportunity.submittedPairs': {
    req: { withinHours?: number } | void;
    res: { pairs: string[] };
  };
  /** 读取需要跳过的商机词（2 天内提报过或已提报通过） */
  'opportunity.submittedWords': {
    req: { shopId: number; withinHours?: number };
    res: { words: string[] };
  };
  /** 写入商机词提报缓存（通过的词永久跳过） */
  'opportunity.saveWords': {
    req: { records: OpportunityWordSubmission[] };
    res: { saved: number };
  };
  /** 商品本地化（标题/描述/SKU 翻译）：content script 提取页面信息，background 调翻译模型 */
  'productLocalize.run': {
    req: { input: ProductLocalizationInput };
    res: ProductLocalizationResult;
  };
  /** 商品本地化模型连接测试（按 localization_config 的地址/协议/模型） */
  'productLocalize.test': {
    req: void;
    res: { connected: boolean; model: string; ms: number; error?: string };
  };
  /** 编辑页类目适配：当前类目不在允许清单时，用本地 LLM 推荐三级类目 */
  'categoryFit.run': {
    req: { input: CategoryFitInput };
    res: CategoryFitResult;
  };
  // ---- 商品图 AI 重新生成（妙手编辑页图片角标 / 对比确认替换）----
  /** 提交一张图片的重新生成任务（异步，排队执行） */
  'imageGen.submit': {
    req: {
      prompt: string;
      ref_url: string;
      slot_kind?: ImageGenSlotKind;
      slot_index: number;
      page_url: string;
      aspect_ratio?: string;
    };
    res: { task: ImageGenTask };
  };
  /** 读取某页面发起的全部任务（content script 轮询刷新角标） */
  'imageGen.list': {
    req: { page_url?: string } | void;
    res: { tasks: ImageGenTask[] };
  };
  /** 读取生成结果（base64 图片） */
  'imageGen.result': {
    req: { id: string };
    res: { mime: string; base64: string } | null;
  };
  /** 放弃任务（用户点「放弃」） */
  'imageGen.cancel': { req: { id: string }; res: { ok: true } };
  /** 删除任务与结果 */
  'imageGen.remove': { req: { id: string }; res: { ok: true } };
  /** 读取远端图片为 dataURL（撤销替换时重新上传原图用） */
  'imageGen.fetchImage': { req: { url: string }; res: { data_url: string } };
  /** 读取图片生成配置 */
  'imageGen.config.get': { req: void; res: ImageGenConfig };
  /** 保存图片生成配置 */
  'imageGen.config.set': { req: ImageGenConfig; res: ImageGenConfig };
  /** 图片生成源连接测试 */
  'imageGen.test': {
    req: void;
    res: { connected: boolean; ms: number; error?: string };
  };
  // ---- 调试日志（跨上下文环形缓冲） ----
  'debug.readLogs': { req: { limit?: number }; res: { items: DebugLogEntry[] } };
  'debug.clearLogs': { req: void; res: { ok: true } };

  // ---- background → EchoTik content script ----
  'echotik.checkLogin': {
    req: void;
    res: { loggedIn: boolean; evidence: string };
  };
  'echotik.readPageSelection': { req: void; res: Partial<RankingQuery> };
  'echotik.fetchApi': {
    req: { path: string; params: Record<string, string | number>; lang?: 'zh-CN' | 'en' };
    res: unknown;
  };

  // ---- background → TikTok content script ----
  'tiktok.probe': {
    req: { expectedProductId: string };
    res: {
      state: 'READY' | 'CHALLENGE' | 'ACCESS_RESTRICTED' | 'MISMATCH' | 'LOADING' | 'REGION_UNAVAILABLE';
      productId?: string;
      reason?: string;
      evidence?: string;
    };
  };
  'tiktok.detectMiaoshou': {
    req: { timeoutMs?: number } | void;
    res: { available: boolean; evidence: string; reason?: string };
  };
  'tiktok.submitCollect': {
    req: { findButtonTimeoutMs?: number; feedbackTimeoutMs?: number } | void;
    res: { submitted: boolean; evidence?: string; errorCode?: string };
  };
  'tiktok.verifyCollect': {
    req: { productId: string };
    res: { state: 'CONFIRMED' | 'NOT_CONFIRMED' | 'UNKNOWN'; evidence?: string };
  };

  // ---- content script → background 事件 ----
  'cs.contentReady': {
    req: { site: 'echotik' | 'tiktok'; url: string };
    res: { ack: true };
  };
  'tiktok.pageReady': {
    req: { productId: string; url: string };
    res: { ack: true };
  };
  'tiktok.challenge': {
    req: { kind: 'CHALLENGE' | 'ACCESS_RESTRICTED'; evidence: string; url: string };
    res: { ack: true };
  };
  'tiktok.challengeResolved': { req: { url: string }; res: { ack: true } };
  'tiktok.regionUnavailable': {
    req: { evidence: string; url: string; productId?: string };
    res: { ack: true };
  };

  // ---- background → 所有订阅方广播（widget/sidepanel 只读） ----
  'runtime.state.push': { req: RuntimePublicState; res: void };
}

/** 妙手采集箱标题搜索失败原因（DOM 自动化无法完成时返回，供 UI 给出对应指引） */
export type MiaoshouCollectBoxFailReason =
  | 'NOT_LOGGED_IN'
  | 'INPUT_NOT_FOUND'
  | 'TITLE_MODE_NOT_FOUND'
  | 'TITLE_MODE_NOT_SWITCHED'
  | 'SEARCH_BUTTON_NOT_FOUND';

/** 允许 content script 发起的 EchoTik 接口路径白名单前缀（MAIN world 桥共用） */
export const ECHOTIK_ALLOWED_PATHS = [
  '/api/v1/data/products/leaderboard/top-sold',
  '/api/v1/data/products/leaderboard/hot-sell',
  '/api/v1/data/products/leaderboard/news-burst',
  '/api/v1/data/products/product-category',
  '/api/v1/data/products',
] as const;

/**
 * 校验接口路径是否在白名单内（防任意 URL 请求）
 * @param path 待校验路径
 */
export function isAllowedEchoTikPath(path: string): boolean {
  return ECHOTIK_ALLOWED_PATHS.some(
    (p) => path === p || (path.startsWith('/api/v1/data/products') && path === p),
  );
}

/** MAIN world 桥消息协议常量（固定协议 + nonce） */
export const PAGE_BRIDGE = {
  /** ISOLATED → MAIN 请求类型 */
  REQUEST: 'ECHOTIK_EXT_BRIDGE_REQUEST',
  /** MAIN → ISOLATED 响应类型 */
  RESPONSE: 'ECHOTIK_EXT_BRIDGE_RESPONSE',
} as const;

/** FastMoss 页面桥协议常量（MAIN world 钩子 ↔ ISOLATED world） */
export const FAST_MOSS_BRIDGE = {
  /** 读取已捕获的接口调用 */
  LIST: 'TK_FM_LIST',
  LIST_RESULT: 'TK_FM_LIST_RESULT',
  /** 在页面上下文回放请求 */
  FETCH: 'TK_FM_FETCH',
  FETCH_RESULT: 'TK_FM_FETCH_RESULT',
} as const;

/** FastMoss 捕获到的接口调用（跨 world 传输结构） */
export interface FastMossCapturedCall {
  method: 'GET' | 'POST';
  url: string;
  body?: string;
  /** 请求头（仅保留签名/鉴权相关，如 _time / cnonce / fm-sign） */
  headers?: Record<string, string>;
  topKeys?: string[];
  /** 详情页相关接口的完整响应体（选品深度验证用，仅 isDetailUrl 命中时保留） */
  fullBody?: unknown;
  status?: number;
  at: string;
}

/** FastMoss 页面桥请求体 */
export interface FastMossBridgeRequest {
  type: typeof FAST_MOSS_BRIDGE.LIST | typeof FAST_MOSS_BRIDGE.FETCH;
  nonce: string;
  /** FETCH 时使用 */
  method?: 'GET' | 'POST';
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/** FastMoss 页面桥响应体 */
export interface FastMossBridgeResponse {
  type: typeof FAST_MOSS_BRIDGE.LIST_RESULT | typeof FAST_MOSS_BRIDGE.FETCH_RESULT;
  nonce: string;
  ok: boolean;
  data?: unknown;
  error?: string;
  status?: number;
}

/** 选品候选池/队列条目（服务端 candidate_out 结构） */
export interface SelectionCandidate {
  candidate_id: string;
  client_id: string;
  product_id: string;
  source: string;
  queue_date: string;
  tier: string;
  hard_filter: Record<string, unknown> | null;
  score: Record<string, unknown> | null;
  /** P0 不足每日下限时补入的条目（未通过 is_emerging） */
  backfilled?: boolean;
  entered_at: string;
  product?: {
    id: string;
    platform: string;
    region: string;
    external_product_id: string;
    title: string;
    shop_name: string;
    image_url: string;
    detail_url: string;
  };
}

/** 店铺库单条写入（扩展本地缓存 → 服务端） */
export interface ShopLibraryUpsertItem {
  shop_id: string;
  shop_name?: string;
  shop_avatar?: string;
  region?: string;
  /** FastMoss 口径：0 未知 / 1 全托管 / 2 本土 / 3 跨境 */
  seller_type?: number;
  /** fastmoss=已按店铺详情核实；watchlist=对标店铺列表推断值 */
  source?: 'fastmoss' | 'watchlist';
}

/** 商品→店铺类型映射（服务端 products 表提取，用于预热本地商品缓存） */
export interface ProductShopMapItem {
  product_id: string;
  shop_id: string;
  shop_name?: string;
  region?: string;
  seller_type: number;
}

/** 对标/目标店铺（服务端 watchlist_shop_out + 已采集商品数） */
export interface SelectionWatchlistShop {
  shop_id: string;
  client_id: string;
  shop_type: 'BENCHMARK' | 'TARGET';
  fastmoss_shop_id: string;
  shop_name: string;
  region: string;
  /** 店铺类型：1 本土店，2 跨境店 */
  seller_type: 1 | 2;
  created_at: string;
  product_count?: number;
}

/** 待深度验证的候选商品 */
export interface SelectionDeepVerifyTask {
  product_id: string;
  external_product_id: string;
  region: string;
  title: string;
  shop_name: string;
  image_url: string;
  detail_url: string;
  best_rank: number | null;
  last_seen_at: string | null;
}

/** 商机中心同步结果（服务端快照元数据） */
export interface MarketSyncReport {
  snapshot_id: string;
  region: string;
  captured_at: string;
  is_complete: boolean;
  warnings: string[];
  keyword_count: number;
  hot_keyword_count: number;
  undiscovered_keyword_count: number;
  high_potential_count: number;
  hot_product_count: number;
  /** request_id 重复上报时为 false */
  created: boolean;
}

/** 选品全流程进度 */
export interface SelectionPipelineState {
  running: boolean;
  stage: 'IDLE' | 'RANKING' | 'DETAIL' | 'QUEUE' | 'DONE' | 'FAILED' | 'CANCELLED';
  label: string;
  total: number;
  done: number;
  failed: number;
  message: string;
  errors: string[];
  started_at?: string | null;
  finished_at?: string | null;
}

/** 跨类目选品：单个类目的执行进度 */
export interface CrossCategoryCategoryState {
  id: string;
  name: string;
  status: 'PENDING' | 'COLLECT' | 'JUDGE' | 'DONE' | 'FAILED' | 'CANCELLED';
  /** 抓取到的榜单条数 */
  collected: number;
  /** 硬门槛剔除条数 */
  gated: number;
  /** 送入 LLM 判断条数 */
  judged: number;
  /** 判定通过条数 */
  approved: number;
  /** 模型缺项丢弃条数 */
  dropped: number;
  message: string;
}

/** 跨类目选品运行进度 */
export interface CrossCategoryRunState {
  running: boolean;
  stage: 'IDLE' | 'COLLECT' | 'JUDGE' | 'SAVE' | 'DONE' | 'FAILED' | 'CANCELLED';
  label: string;
  /** 计划抓取的类目数（采集阶段） */
  total: number;
  /** 已完成类目数 */
  done: number;
  /** 已抓取榜单条数 */
  collected: number;
  /** 已送入 LLM 判断条数 */
  judged: number;
  /** 判定通过并入池条数 */
  approved: number;
  failed: number;
  message: string;
  errors: string[];
  /** 每个类目的执行进度 */
  categories: CrossCategoryCategoryState[];
  started_at?: string | null;
  finished_at?: string | null;
  /** 本次使用的本地模型 */
  model?: string;
}

/** 跨类目池条目（服务端 cross_category_out 结构） */
export interface CrossCategoryPoolItem {
  pool_id: string;
  client_id: string;
  product_id: string;
  source_category_id: string;
  source_category_name: string;
  product_category: string;
  scenes: string[];
  light_small: boolean;
  score: number;
  reason: string;
  price: number | null;
  sales: number | null;
  rank_position: number | null;
  snapshot_id: string | null;
  judged_at: string;
  created_at: string;
  updated_at: string;
  product?: {
    id: string;
    platform: string;
    region: string;
    external_product_id: string;
    title: string;
    shop_name: string;
    /** 店铺类型：0 未知 / 1 全托管 / 2 本土 / 3 跨境（池内仅返回 3） */
    seller_type: number;
    image_url: string;
    detail_url: string;
  };
}

/** MAIN world 桥请求体（EchoTik 页面同源请求） */
export interface PageBridgeRequest {
  type: typeof PAGE_BRIDGE.REQUEST;
  nonce: string;
  path: string;
  params: Record<string, string | number>;
  /** 响应语言：默认 zh-CN；en 仅用于拉取英文类目名做中文对照 */
  lang?: 'zh-CN' | 'en';
}

/** MAIN world 桥响应体 */
export interface PageBridgeResponse {
  type: typeof PAGE_BRIDGE.RESPONSE;
  nonce: string;
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}
