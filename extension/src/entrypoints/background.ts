/**
 * MV3 Service Worker 入口：事件注册、客户端注册、调度协调、outbox 同步
 *
 * 核心原则（规范 §1/§8）：
 * - 所有监听器顶层同步注册；状态持久化到 chrome.storage.local
 * - 任务生命周期采用"阶段 checkpoint + 消息事件推进"：每个阶段完成时持久化并触发下一阶段，
 *   SW 被终止后由 alarm/onStartup/tabs 事件触发 reconcile() 续接
 * - 不把任务生命周期放在一次未受控 async 调用里
 */
import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import {
  loadClientIdentity,
  outboxAck,
  outboxEnqueue,
  outboxPending,
  saveClientIdentity,
  FIXED_SERVER_URL,
  DEV_SERVER_URL,
  DEFAULT_LOCALIZATION_LLM_CONFIG,
  loadLocalizationConfig,
  loadImageGenConfig,
  loadMiaoshouOpenApiConfig,
  storageGet,
  storageGetMany,
  storageSet,
  type OutboxEvent,
} from '@/modules/storage';
import { createApiClient, ApiError, type ApiClient } from '@/modules/api/client';
import { collectMarketFromMiaoshou } from '@/modules/market/miaoshou-source';
import { createEchoTikAdapter, type EchoTikTransport } from '@/modules/echotik/adapter';
import {
  collectSimilarRankingEntries,
  createFastMossAdapter,
  isAuthRequired,
  isRiskBlocked,
  type FastMossTransport,
  type CapturedApiCall,
} from '@/modules/fastmoss/adapter';
import {
  buildShopGoodsPath,
  extractShopGoodsPage,
  isOnSale,
  normalizeShopItem,
  normalizeShopTargets,
  parseShopTarget,
  SHOP_SORT_OPTIONS,
  type ShopTarget,
} from '@/modules/fastmoss/shop';
import {
  buildShopCategoryPath,
  buildShopSearchPath,
  clampShopSearchPages,
  describeShopSearchPayload,
  extractShopCategories,
  extractShopCategoryTree,
  extractShopSearchPage,
  type ShopSearchSellerType,
} from '@/modules/fastmoss/shop-search';
import {
  createShopTypeResolver,
  isCrossBoardShopType,
  parseShopType,
  shopTypeLabel,
} from '@/modules/fastmoss/shop-type';import {
  extractRegion,
  extractShopId,
  hasUsableDetailSignal,
  normalizeDetailSignals,
  parseDetailTarget,
  type CapturedDetail,
} from '@/modules/fastmoss/detail';
import {
  IMAGE_SEARCH_ENTRY_URL,
  hasCrossBorderFilter,
  imageSearchFileName,
  sniffImageSearchMime,
  validateImageSearchBytes,
} from '@/modules/fastmoss/image-search';
import { createRankingAdapter, resolveSource, type RankingTransports } from '@/modules/ranking/registry';
import { RANKING_SOURCE_META, sourceMeta } from '@/modules/ranking/sources';
import { ensureSingleTikTokTab, clearWorkerTabIfMatches, resolveDetailUrl } from '@/modules/tiktok/tab-manager';
import { dlog, clearDebugLogs, readDebugLogs } from '@/modules/debug/log';
import {
  appendSubmissionLedger,
  listShopProducts,
  loadPreviousVolumes,
  markOpportunityWords,
  mergeSubmissionLedger,
  pruneOpportunitySnapshots,
  readScoreCache,
  recentSubmittedPairs,
  replaceShopProducts,
  saveOpportunitySnapshots,
  SCORE_TTL_HIGH_MS,
  SCORE_TTL_LOW_MS,
  shopProductsStats,
  getShopSyncState,
  skippedOpportunityWords,
  writeScoreCache,
} from '@/modules/opportunity/library';
import { clusterOpportunities } from '@/modules/miaoshou/opportunity-cluster';
import {
  createErpFetch,
  fetchInErpPage,
  type ErpBridgeRequest,
  type ErpBridgeResult,
} from '@/modules/miaoshou/erp-bridge';
import { runErpOp, type ErpOp, type ErpOpsDeps } from '@/modules/miaoshou/erp-ops';
import { MiaoshouWebClient } from '@/modules/miaoshou/web/client';
import { createMiaoshouClientRegistry } from '@/modules/miaoshou/web/client-registry';
import {
  decideOpportunityAutoRun,
  normalizeOpportunitySchedule,
} from '@/modules/miaoshou/opportunity-schedule';
import { BackgroundBridgeTransport } from '@/modules/miaoshou/web/transport';
import { SubmissionClaims, createStorageClaimStore } from '@/modules/miaoshou/web/rate-limit';
import {
  SubmissionOutbox,
  createIndexedDbOutboxStore,
  toOutboxItem,
} from '@/modules/miaoshou/web/outbox';
import { resolveSubmitMode } from '@/modules/miaoshou/web/policy';
import { fetchSupportShops } from '@/modules/miaoshou/opportunity-api';
import { rankClusters, rankOpportunities } from '@/modules/miaoshou/opportunity-priority';
import {
  chatJson,
  chatJsonOpenAI,
  embedTexts,
  listOllamaModels,
  SCORE_PROMPT_VERSION,
  scoreAndPick,
  testLlm,
} from '@/modules/llm/client';
import {
  chooseCrossCategoryModel,
  judgeCrossCategoryItems,
  type CrossCategoryApprovedItem,
  type CrossCategorySourceItem,
} from '@/modules/llm/cross-category';
import {
  applySkuDictionary,
  buildLocalizationMessages,
  mergeSkuMappings,
  parseLocalizationPayload,
  resolveSkuMappingConflicts,
  translateSkuItems,
} from '@/modules/miaoshou/product-localization';
import {
  buildCategoryFitMessages,
  detectCategoryMismatch,
  parseCategoryFitPayload,
} from '@/modules/miaoshou/category-fit';
import { recordSkuTerms } from '@/modules/miaoshou/sku-terms';
import {
  cancelImageGenTask,
  getImageGenResult,
  listImageGenTasks,
  removeImageGenTask,
  resumeImageGenQueue,
  submitImageGenTask,
} from '@/modules/image-gen/queue';
import { fetchImageReference, testImageProvider } from '@/modules/image-gen/providers';
import { appendLocalizationHistory, buildSkuTerms } from '@/modules/miaoshou/localization-history';
import {
  createTaskStateMachine,
  isTerminal,
  recoveryTargetStage,
  transition,
  type TaskStateMachine,
} from '@/modules/runner/state-machine';
import { sendMsg, wrapHandler } from '@/shared/messaging';
import type {
  MessageMap,
  SelectionPipelineState,
  MarketSyncReport,
  SelectionWatchlistShop,
  CrossCategoryRunState,
  CrossCategoryCategoryState,
} from '@/shared/types/messages';
import type { LlmConfig } from '@/shared/types/opportunity';
import {
  ERROR_CODES,
  type AuthMe,
  type BatchRunQueue,
  type CategoryNode,
  type FastMossProductShopCacheEntry,
  type FastMossShopCacheEntry,
  type ProductItem,
  type ProductRankingEntry,
  type RankingQuery,
  type RankingSource,
  type RunnerCheckpoint,
  type RuntimePublicState,
  type ShopCollectProgress,
  type ShopSearchCategory,
  type ShopSearchItem,
  type ShopSearchLastSync,
  type ShopSortKey,
  type TaskStatus,
  DEFAULT_SUBMIT_MIN_SCORE,
} from '@/shared/types';

const EXT_VERSION = '0.3.0';
const ALARM_TICK = 'echotik-tick';
/** 商机定时试运行 alarm（管理台页面托管，只跑 dry-run） */
const OPPORTUNITY_AUTO_ALARM = 'opportunity-auto-run';
/** 强制更新检查间隔（自动检查，用户手动检测不受此限制） */
const UPDATE_CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** 图片收集单张上限（与服务端 MAX_IMAGE_BYTES 保持一致） */
const MAX_IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024;
/** 妙手 ERP「TikTok 采集箱」：按标题搜索的落地页 */
const MIAOSHOU_COLLECT_BOX_URL = 'https://erp.91miaoshou.com/tiktok/collect_box/items';
/** 妙手 ERP 商机中心：商机提报请求通道与市场同步的落地页 */
const MIAOSHOU_OPPORTUNITY_URL = 'https://erp.91miaoshou.com/tiktok/item/opportunity/index';

/** 按运行浏览器的本地日历获取昨日，日榜只请求已完整结算的日期。 */
function yesterdayDate(): string {
  const date = new Date();
  date.setDate(date.getDate() - 1);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 按浏览器本地日历返回 N 天前，供新品榜滚动窗口使用。 */
function dateDaysAgo(days: number): string {
  const date = new Date();
  date.setDate(date.getDate() - days);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 仅比较数字语义版本；发布版本均使用 major.minor.patch。 */
function isVersionNewer(candidate: string, current: string): boolean {
  const c = candidate.split('.').map((part) => Number(part) || 0);
  const v = current.split('.').map((part) => Number(part) || 0);
  for (let index = 0; index < Math.max(c.length, v.length); index += 1) {
    if ((c[index] ?? 0) !== (v[index] ?? 0)) return (c[index] ?? 0) > (v[index] ?? 0);
  }
  return false;
}

/** 把图片字节编码为 base64（分块避免超长参数导致栈溢出）。 */
function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * 批量执行预设时，日榜日期始终滚动到昨日。
 * 预设保存的是筛选配置而非历史日期，避免旧预设在每天运行时仍请求保存当日的未结算榜单。
 */
function withYesterdayForDailyPreset(query: RankingQuery): RankingQuery {
  const periodType = query.period?.type ?? query.rankingType;
  if (periodType !== 'daily') return query;
  const date = yesterdayDate();
  return {
    ...query,
    period: { ...query.period, type: 'daily', startDate: date },
    // 兼容仍读取旧字段的适配器与历史预设。
    periodStart: date.replaceAll('-', ''),
    periodEnd: date.replaceAll('-', ''),
  };
}

/**
 * 从已缓存的类目树解析指定类目所属的一级类目名称
 * 快照创建时把名称一并写进 filter_json，历史榜单列表即使没有分类树缓存也能显示中文名
 * @param source 榜单来源（决定读哪份分类树缓存）
 * @param categoryId 类目 ID（可能属于二级/三级）
 * @returns 一级类目名称；未命中返回 null
 */
async function resolveTopCategoryLabel(
  source: RankingSource,
  categoryId?: string,
): Promise<string | null> {
  if (!categoryId) return null;
  const cache = await storageGet(
    source === 'FASTMOSS' ? 'fastmoss_category_cache' : 'category_cache',
  );
  for (const top of cache?.items ?? []) {
    if (top.value === categoryId) return top.label;
    const stack = [...(top.children ?? [])];
    while (stack.length) {
      const node = stack.pop()!;
      if (node.value === categoryId) return top.label;
      stack.push(...(node.children ?? []));
    }
  }
  return null;
}

/** DNR 规则里用到的字段子集（避免依赖 chrome.* 全局类型） */
interface DnrRemoveHeaderRule {
  id: number;
  priority: number;
  action: { type: 'modifyHeaders'; requestHeaders: { header: string; operation: 'remove' }[] };
  condition: { urlFilter: string; resourceTypes: string[] };
}

/** 声明式网络规则 API 子集 */
interface DnrApi {
  updateDynamicRules(options: {
    removeRuleIds: number[];
    addRules: DnrRemoveHeaderRule[];
  }): Promise<void>;
}

/**
 * 允许扩展直连本地 Ollama。
 *
 * Chrome 对扩展发出的跨域 POST 仍会附加 `Origin: chrome-extension://...`，
 * 而 Ollama 默认只放行 localhost 来源，会直接返回 403（GET /api/tags 不受影响，所以连接测试能过）。
 * 用 DNR 移除发往本地 Ollama 的 Origin / Referer 头即可正常调用 /api/chat 与 /api/embed。
 */
async function installOllamaOriginBypass(): Promise<void> {
  const dnr = (browser as unknown as { declarativeNetRequest?: DnrApi }).declarativeNetRequest;
  if (!dnr) return;
  const rule = (id: number, urlFilter: string): DnrRemoveHeaderRule => ({
    id,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'Origin', operation: 'remove' },
        { header: 'Referer', operation: 'remove' },
      ],
    },
    condition: { urlFilter, resourceTypes: ['xmlhttprequest', 'other'] },
  });
  try {
    await dnr.updateDynamicRules({
      removeRuleIds: [910, 911],
      addRules: [rule(910, '||127.0.0.1:11434'), rule(911, '||localhost:11434')],
    });
  } catch {
    // 权限缺失或浏览器不支持时静默跳过（LLM 会走词法降级）
  }
}

export default defineBackground(() => {
  // 详情页自动采集去重：productId -> 上次采集时间戳（SW 重启即清空，可接受）
  const detailCapturedRecently = new Map<string, number>();

  // 移除直连本地 Ollama 的 Origin 头，避免 Ollama 因来源限制返回 403
  void installOllamaOriginBypass();

  // ---------------- 顶层同步注册所有监听器（MV3 硬性要求） ----------------
  browser.runtime.onInstalled.addListener(() => {
    void handleInstalled();
  });
  browser.runtime.onStartup.addListener(() => {
    void reconcile('onStartup');
    void syncOpportunityAlarm('onStartup');
  });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_TICK) {
      void handleTick();
      // 图片生成与账号授权无关，单独兜底推进（SW 被回收后靠这里续跑）
      void resumeImageGenQueue().catch(() => undefined);
    }
    if (alarm.name === 'runner-next') void handleRunnerNextAlarm();
    if (alarm.name === OPPORTUNITY_AUTO_ALARM) void handleOpportunityAutoRunAlarm();
  });
  browser.tabs.onRemoved.addListener((tabId) => {
    void clearWorkerTabIfMatches(tabId).then(() => reconcile('tabs.onRemoved'));
  });
  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'complete') void reconcile('tabs.onUpdated');
    // FastMoss 商品详情页加载完成后，自动采集深度验证信号（去重 + 延时等待接口落库）。
    // 采集前会步进滚动触发懒加载，一次拿全 baseInfo/overview/author（销量曲线、上架时间、达人占比等）。
    const url = tab?.url ?? '';
    if (/^https:\/\/www\.fastmoss\.com\/.*\/e-commerce\/detail\/\d{6,}/.test(url)) {
      // 全流程在后台标签页自行采集，避免自动采集重复上报
      if (tab?.active === false) return;
      let productId: string;
      try {
        productId = parseDetailTarget(url).productId;
      } catch {
        return;
      }
      const last = detailCapturedRecently.get(productId) ?? 0;
      if (Date.now() - last < 5 * 60 * 1000) return; // 5 分钟内不重复采集
      detailCapturedRecently.set(productId, Date.now());
      setTimeout(() => {
        void captureFastMossDetailSignal(tabId, productId, true).catch(() => null);
      }, 4_000);
    }
  });
  browser.runtime.onMessage.addListener((msg: { type?: string; payload?: unknown }, sender, sendResponse) => {
    void routeMessage(msg, sender).then(sendResponse);
    return true; // 异步响应
  });
  // 注意：manifest 中 action 绑定 popup（Chrome 不允许 default_popup 与
  // openPanelOnActionClick 并存），管理台经 popup 内"打开管理台"按钮以独立窗口打开

  // 周期 alarm：reconcile + outbox 同步（周期 1 分钟，≥ 0.5 分钟约束）
  void browser.alarms.create(ALARM_TICK, { periodInMinutes: 1 });
  // 商机定时试运行：SW 重启后按保存的配置恢复/清理 alarm（不立即触发）
  void syncOpportunityAlarm('startup').catch(() => undefined);
  // 启动即校验一次版本，保证旧版本一打开就被拦在使用入口之外
  void checkForceUpdate(true);

  // ---------------- 认证 Token ----------------

  /**
   * 确保本机安装标识存在
   * 单设备登录以 install_id 作为设备标识，同一浏览器资料下保持稳定
   */
  async function ensureInstallId(): Promise<string> {
    let installId = await storageGet('install_id');
    if (!installId) {
      installId = crypto.randomUUID();
      await storageSet('install_id', installId);
    }
    return installId;
  }

  /**
   * 安装/更新处理：生成 install_id，并尝试用已填写的 auth token 绑定账号身份。
   * 不主动打开任何第三方页面，避免安装后打断用户当前浏览。
   */
  async function handleInstalled(): Promise<void> {
    await storageSet('extension_version', EXT_VERSION);
    await ensureInstallId();
    await refreshAuthIdentity().catch(() => null);
    await syncOpportunityAlarm('onInstalled').catch(() => undefined);
  }

  /** 是否“账号已在其他设备登录”错误 */
  function isSessionReplaced(e: unknown): boolean {
    return e instanceof ApiError && e.code === ERROR_CODES.SESSION_REPLACED;
  }

  /**
   * 检查服务端最新插件版本；本地落后时写入强制更新提示并广播
   * @param force 是否忽略检查间隔立即请求（启动、手动检测时使用）
   * @returns 服务端版本信息（含 update_available）；请求失败返回 null
   */
  async function checkForceUpdate(
    force = false,
  ): Promise<{
    version: string;
    download_url: string;
    notes: string;
    update_available: boolean;
  } | null> {
    if (!force) {
      const last = await storageGet('update_checked_at');
      if (last && Date.now() - last < UPDATE_CHECK_INTERVAL_MS) return null;
    }
    const update = await getApi()
      .pluginUpdate()
      .catch(() => null);
    // 网络异常时保留上次结论，避免误放行（旧版本继续使用）或误拦截（服务端抖动）
    if (!update) return null;
    await storageSet('update_checked_at', Date.now());
    const outOfDate = isVersionNewer(update.version, EXT_VERSION);
    await storageSet(
      'update_notice',
      outOfDate
        ? { version: update.version, download_url: update.download_url, notes: update.notes }
        : null,
    );
    if (outOfDate) await broadcastState();
    return { ...update, update_available: outOfDate };
  }

  /**
   * 强制更新门禁：本地版本落后时拒绝执行采集/上传等写操作
   */
  async function assertUpToDate(): Promise<void> {
    const notice = await storageGet('update_notice');
    if (!notice) return;
    throw new ApiError(
      ERROR_CODES.PLUGIN_UPDATE_REQUIRED,
      `插件版本过低（当前 v${EXT_VERSION}），请先更新到 v${notice.version}`,
    );
  }

  /**
   * 被其他设备顶下线：清除本机授权与会话并写入提示，停止所有远程操作
   */
  async function handleAuthKicked(): Promise<void> {
    await storageSet('auth_token', null);
    await storageSet('auth_session_id', null);
    await storageSet(
      'auth_notice',
      '账号已在其他设备登录，本设备已退出登录；如需继续使用请重新激活。',
    );
    await clearClientBinding();
    await broadcastState();
  }

  /** 把认证身份写入本地（账号共享 client_id、角色、显示名与设备会话） */
  async function applyAuthMe(me: AuthMe): Promise<void> {
    await saveClientIdentity({
      client_id: me.client_id,
      client_token: null,
      registered_at: me.registered_at ?? new Date().toISOString(),
    });
    await storageSet('identity_role', me.role === 'ADMIN' ? 'ADMIN' : 'USER');
    await storageSet('identity_display_name', me.display_name ?? null);
    if (me.session_id) await storageSet('auth_session_id', me.session_id);
  }

  /**
   * 设备登录：绑定本机为账号唯一在线设备（其他设备会被顶下线）
   * @throws ApiError token 无效或网络失败时抛出
   */
  async function loginAuthIdentity(): Promise<AuthMe> {
    const deviceId = await ensureInstallId();
    const me = await getApi().authLogin(deviceId);
    await applyAuthMe(me);
    return me;
  }

  /**
   * 校验当前设备会话并刷新本地身份
   * @throws ApiError token 无效/会话被顶替或网络失败时抛出
   */
  async function fetchAuthIdentity(): Promise<AuthMe> {
    const me = await getApi().authMe();
    await applyAuthMe(me);
    return me;
  }

  /**
   * 刷新认证身份：未填写 token 或 token 无效时清空身份绑定（保留 token 供设置页修正）
   */
  async function refreshAuthIdentity(): Promise<AuthMe | null> {
    const token = await storageGet('auth_token');
    if (!token) {
      await clearClientBinding();
      return null;
    }
    try {
      const me = await fetchAuthIdentity();
      // 老版本升级/账号首次启用单设备登录：服务端还没有会话时补一次设备登录
      if (!me.session_id) return await loginAuthIdentity();
      return me;
    } catch (e) {
      if (isSessionReplaced(e)) {
        await handleAuthKicked();
        return null;
      }
      if (e instanceof ApiError && e.code === ERROR_CODES.SERVER_UNAUTHORIZED) {
        await clearClientBinding();
        return null;
      }
      // 网络异常：保留本地绑定，避免瞬时离线导致界面掉线
      return null;
    }
  }

  /**
   * 清空本地身份绑定（client_id/token/角色/显示名），不删除 auth token 本身
   */
  async function clearClientBinding(): Promise<void> {
    await saveClientIdentity({ client_id: null, client_token: null, registered_at: null });
    await storageSet('identity_role', null);
    await storageSet('identity_display_name', null);
  }

  // ---------------- API 客户端 ----------------

  let cachedApi: ApiClient | null = null;

  /**
   * 解析当前服务地址：按设置页环境切换（prod=正式 / dev=本地开发）返回。
   */
  async function resolveServerUrl(): Promise<string> {
    return (await storageGet('server_env')) === 'dev' ? DEV_SERVER_URL : FIXED_SERVER_URL;
  }

  /**
   * 获取远程 API 客户端（base URL 与鉴权均在请求时惰性读取，配置变更即时生效）
   */
  function getApi(): ApiClient {
    return (cachedApi ??= createApiClient({
      // 服务地址按环境切换惰性读取，切换后即时生效。
      getBaseUrl: resolveServerUrl,
      getAuth: async () => {
        const s = await storageGetMany(['client_id', 'client_token']);
        return { client_id: s.client_id, client_token: s.client_token };
      },
      // 插件设置填写的认证 Token：所有请求以 Bearer 发送
      getAuthToken: () => storageGet('auth_token'),
      // 设备标识与设备会话：服务端校验同一账号仅一台设备在线
      getDeviceInfo: async () => {
        const s = await storageGetMany(['install_id', 'auth_session_id']);
        return { device_id: s.install_id, session_id: s.auth_session_id };
      },
    }));
  }

  // ---------------- reconcile（防抖锁） ----------------

  let reconcileRunning = false;
  let reconcileQueued = false;

  /**
   * 状态协调：读服务端 active-task、比对本地 checkpoint，决定恢复/等待/终止
   * 带去重锁，避免并发执行（规范 §8.3）
   * @param trigger 触发来源（日志用）
   */
  async function reconcile(trigger: string): Promise<void> {
    if (reconcileRunning) {
      reconcileQueued = true;
      return;
    }
    reconcileRunning = true;
    try {
      do {
        reconcileQueued = false;
        await reconcileOnce(trigger);
      } while (reconcileQueued);
    } finally {
      reconcileRunning = false;
    }
  }

  /**
   * reconcile 单次执行体
   * @param trigger 触发来源
   */
  async function reconcileOnce(trigger: string): Promise<void> {
    const identity = await loadClientIdentity();
    if (!identity.client_id) return; // 未注册态：等待注册
    const checkpoint = await loadCheckpoint();
    if (!checkpoint.active_batch_id || !checkpoint.runner_stage) {
      return; // 无活动批次
    }
    if (checkpoint.paused) return; // 用户暂停：不自动推进

    if (checkpoint.runner_stage === 'IDLE') {
      // 空闲检查点仍绑定批次时，主动领取下一件；若批次已终态，claimAndStart
      // 会清理 active_batch_id，顶部“当前批次”随之消失。
      await scheduleClaimNext(checkpoint.active_batch_id);
      return;
    }

    let active: Awaited<ReturnType<ApiClient['activeTask']>> = null;
    try {
      active = await getApi().activeTask();
    } catch {
      return; // 远端不可达：等下个 tick
    }

    if (!active) {
      // 服务端无活动任务：本地 checkpoint 停留在非终态则清理并尝试 claim 下一件
      await saveCheckpoint({ ...checkpoint, runner_stage: 'IDLE', active_task_id: null, attempt_id: null, lease_token: null });
      await scheduleClaimNext(checkpoint.active_batch_id);
      return;
    }

    // 服务端有活动任务：比对本地阶段决定是否续接
    const serverStage = active.status as TaskStatus;
    if (isTerminal(serverStage)) {
      await saveCheckpoint({ ...checkpoint, runner_stage: 'IDLE', active_task_id: null });
      await scheduleClaimNext(checkpoint.active_batch_id);
      return;
    }
    // 本地任务与服务端不一致：以服务端为准重建 checkpoint
    if (checkpoint.active_task_id !== active.task_id) {
      await saveCheckpoint({
        ...checkpoint,
        active_task_id: active.task_id,
        attempt_id: active.attempt_id ?? null,
        lease_token: active.lease_token ?? null,
        runner_stage: serverStage,
        product: active.product ?? null,
        updated_at: new Date().toISOString(),
      });
    }
    // 验证等待中：不推进，由 content script 的 challengeResolved 事件驱动
    if (serverStage === 'WAITING_VERIFICATION') return;
    // 其余非终态：按阶段续接（幂等，重复推进由服务端 attempt/lease 防护）
    await advanceRunner('reconcile:' + trigger);
  }

  // ---------------- Runner 调度（阶段 checkpoint + 消息推进） ----------------

  /**
   * 读取运行检查点
   */
  async function loadCheckpoint(): Promise<RunnerCheckpoint> {
    const cp = await storageGet('runner_checkpoint');
    return (
      cp ?? {
        active_batch_id: null,
        active_task_id: null,
        attempt_id: null,
        lease_token: null,
        runner_stage: 'IDLE',
        worker_tab_id: null,
        product: null,
        next_run_at: null,
        paused: false,
        updated_at: new Date().toISOString(),
      }
    );
  }

  /**
   * 持久化运行检查点（每次阶段迁移必须调用）
   * @param cp 检查点
   */
  async function saveCheckpoint(cp: RunnerCheckpoint): Promise<void> {
    cp.updated_at = new Date().toISOString();
    await storageSet('runner_checkpoint', cp);
    await storageSet('active_batch_id', cp.active_batch_id);
    await storageSet('active_task_id', cp.active_task_id);
    await storageSet('worker_tab_id', cp.worker_tab_id);
    await broadcastState();
  }

  /** 当前任务状态机实例（SW 内存态，恢复时由 checkpoint 重建） */
  let currentSm: TaskStateMachine | null = null;

  /** 运行器串行锁：避免 tabs.onUpdated / pageReady / reconcile 重入导致状态机非法跳变 */
  let runnerBusy = false;
  let runnerQueued = false;

  /** 领取任务锁：进程内定时器与 alarm 可能同时到期 */
  let claimInFlight = false;

  /**
   * 推进 Runner 一个阶段（串行执行；重入时排队再跑一次）
   * @param why 推进原因（日志用）
   */
  async function advanceRunner(why: string): Promise<void> {
    if (runnerBusy) {
      runnerQueued = true;
      return;
    }
    runnerBusy = true;
    try {
      await runStage(why);
    } finally {
      runnerBusy = false;
      if (runnerQueued) {
        runnerQueued = false;
        void runStage('queued');
      }
    }
  }

  /**
   * 按 checkpoint 执行一次阶段推进（仅由串行锁内部调用）
   * @param why 推进原因（日志用）
   */
  async function runStage(why: string): Promise<void> {
    const cp = await loadCheckpoint();
    if (!cp.active_batch_id || cp.paused) return;
    const stage = cp.runner_stage;
    // 调试日志：记录每次推进的触发原因与当前阶段，便于排查“任务卡住/没动作”
    await dlog('background', 'runStage', {
      why,
      stage,
      task: cp.active_task_id?.slice(0, 12),
      tab: cp.worker_tab_id,
      product: cp.product?.external_product_id,
    });
    if (!stage || stage === 'IDLE') {
      await scheduleClaimNext(cp.active_batch_id);
      return;
    }
    if (!cp.active_task_id || !cp.attempt_id || !cp.lease_token || !cp.product) return;

    // 重建/校正内存状态机
    if (!currentSm || currentSm.taskId !== cp.active_task_id) {
      currentSm = createTaskStateMachine(cp.active_task_id, cp.attempt_id, stage as TaskStatus);
    }

    try {
      switch (stage as TaskStatus) {
        case 'LEASED':
        case 'NAVIGATING': {
          // 导航到商品页（checkpoint 先行）；已在 NAVIGATING 时不重复转换
          if (currentSm.status === 'LEASED') transition(currentSm, 'NAVIGATING', why);
          await saveCheckpoint({ ...cp, runner_stage: 'NAVIGATING' });
          const tabId = await ensureSingleTikTokTab(
            resolveDetailUrl(cp.product.external_product_id, cp.product.detail_url),
          );
          await saveCheckpoint({ ...(await loadCheckpoint()), worker_tab_id: tabId });
          // 保留 probe：PAGE_READY 必须等页面就绪/妙手按钮出现
          await probeAndAdvance(tabId, cp.product.external_product_id);
          break;
        }
        case 'PAGE_READY': {
          const cp2 = await loadCheckpoint();
          if (!cp2.worker_tab_id) {
            await dlog('background', 'PAGE_READY：未找到工作 Tab', { task: cp2.active_task_id });
            return;
          }
          const ec = await storageGet('exec_config');
          const detectTimeoutMs = Math.max(1, ec.button_detect_timeout_sec) * 1000;
          await dlog('background', 'PAGE_READY：开始检测妙手按钮', {
            productId: cp2.product?.external_product_id,
            tabId: cp2.worker_tab_id,
            detectTimeoutMs,
          });
          const miaoshou = await sendMsg('tiktok.detectMiaoshou', { timeoutMs: detectTimeoutMs }, cp2.worker_tab_id);
          await dlog('background', 'PAGE_READY：妙手按钮检测结果', miaoshou);
          if (!miaoshou.available) {
            await finishTask('FAILED', { evidence: miaoshou.evidence, error_code: ERROR_CODES.MIAOSHOU_UNAVAILABLE });
            return;
          }
          if (currentSm.status === 'PAGE_READY') {
            transition(currentSm, 'SUBMITTING', miaoshou.evidence);
            await saveCheckpoint({ ...(await loadCheckpoint()), runner_stage: 'SUBMITTING' });
            await advanceRunner('submitting');
          }
          break;
        }
        case 'SUBMITTING': {
          const cp2 = await loadCheckpoint();
          if (!cp2.worker_tab_id) {
            await dlog('background', 'SUBMITTING：未找到工作 Tab', { task: cp2.active_task_id });
            return;
          }
          const ec = await storageGet('exec_config');
          const submitOpts = {
            findButtonTimeoutMs: Math.max(1, ec.button_detect_timeout_sec) * 1000,
            feedbackTimeoutMs: Math.max(1, ec.submit_result_wait_sec) * 1000,
          };
          await dlog('background', 'SUBMITTING：点击妙手采集', {
            productId: cp2.product?.external_product_id,
            tabId: cp2.worker_tab_id,
            ...submitOpts,
          });
          // 简化：点妙手按钮后直接 SUBMITTED，不做 verifyCollect fallback
          const submission = await sendMsg('tiktok.submitCollect', submitOpts, cp2.worker_tab_id);
          await dlog('background', 'SUBMITTING：妙手点击结果', submission);
          if (currentSm.status === 'SUBMITTING') transition(currentSm, 'SUBMITTED', submission.evidence);
          await saveCheckpoint({ ...(await loadCheckpoint()), runner_stage: 'SUBMITTED' });
          await advanceRunner('submitted');
          break;
        }
        case 'SUBMITTED': {
          // 简化：砍掉 verify ERP → SUCCESS/FAILED，直接 SUCCESS。
          // 点击后的结果等待已在 SUBMITTING（submit_result_wait_sec）完成，
          // 这里不再叠加固定停留，避免每件商品白等 4-6 秒。
          await dlog('background', 'SUBMITTED：提交完成进入 SUCCESS', {});
          await finishTask('SUCCESS', { evidence: '已点击采集并等待提交结果（简化模式）' });
          break;
        }
        case 'WAITING_VERIFICATION':
          // 等待人工验证：由 tiktok.challengeResolved 事件推进，不轮询
          return;
        case 'RECOVERING': {
          const cp2 = await loadCheckpoint();
          if (!cp2.worker_tab_id || !cp2.product) return;
          const probe = await sendMsg(
            'tiktok.probe',
            { expectedProductId: cp2.product.external_product_id },
            cp2.worker_tab_id,
          );
          if (probe.state === 'READY') {
            const target = recoveryTargetStage(stage as TaskStatus);
            if (target === 'UNKNOWN') {
              await finishTask('UNKNOWN', { evidence: '验证恢复时处于提交阶段，无法判定是否已提交' });
            } else {
              await saveCheckpoint({ ...(await loadCheckpoint()), runner_stage: target });
              await advanceRunner('recovered');
            }
          } else if (probe.state === 'CHALLENGE' || probe.state === 'ACCESS_RESTRICTED') {
            // 持续受限：保持等待，不循环强刷（规范 T12）
            await saveCheckpoint({ ...(await loadCheckpoint()), runner_stage: 'WAITING_VERIFICATION' });
          }
          break;
        }
        default:
          return;
      }
    } catch (e) {
      const err = e as Error;
      // 阶段推进失败：记录失败事件并终结当前任务（幂等）
      await finishTask('FAILED', { evidence: err.message?.slice(0, 200), error_code: 'RUNNER_STAGE_ERROR' }).catch(() => undefined);
    }
  }

  /**
   * 导航后探测页面就绪/验证状态并推进
   * 主动轮询到 page_wait_timeout_sec：SPA 路由跳转期间 probe 会返回 LOADING，
   * 若只探测一次就返回，后续只能等 reconcile 的 1 分钟 tick 或 content script 事件，
   * 表现为“两件商品之间卡很久”。
   * @param tabId worker tab
   * @param expectedProductId 期望商品 ID
   */
  async function probeAndAdvance(tabId: number, expectedProductId: string): Promise<void> {
    const ec = await storageGet('exec_config');
    const deadline = Date.now() + Math.max(1, ec.page_wait_timeout_sec) * 1000;
    const pollIntervalMs = 500;
    /** 导航刚切到新商品时旧文档可能先应答 probe，给 3s 宽限再判定商品不匹配 */
    const MISMATCH_GRACE_MS = 3_000;
    try {
      let probe: Awaited<ReturnType<typeof sendMsg<'tiktok.probe'>>> | null = null;
      let mismatchSince: number | null = null;
      // 页面对齐前持续轮询；content script 尚未注入时同样重试，而不是直接放弃
      while (!probe || probe.state === 'LOADING' || probe.state === 'MISMATCH') {
        if (probe && Date.now() >= deadline) break;
        if (probe?.state === 'MISMATCH') {
          mismatchSince ??= Date.now();
          if (Date.now() - mismatchSince > MISMATCH_GRACE_MS) break;
        } else {
          mismatchSince = null;
        }
        try {
          probe = await sendMsg('tiktok.probe', { expectedProductId }, tabId);
        } catch (e) {
          if (Date.now() >= deadline) throw e;
          await dlog('background', 'TikTok 页面探测失败，稍后重试', {
            productId: expectedProductId,
            tabId,
            error: (e as Error)?.message ?? String(e),
          });
          await new Promise((r) => setTimeout(r, pollIntervalMs));
          continue;
        }
        if (probe.state === 'LOADING' || probe.state === 'MISMATCH') {
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
      }
      if (!probe) return;

      // 轮询超时仍未就绪：明确失败并让批次前进。
      // 之前这里直接 return，任务会停在 NAVIGATING，只能等 1 分钟一次 reconcile，
      // 而且 reconcile 会重新导航 → 再等一轮超时，表现为“一直卡在检测不到状态”。
      if (probe.state === 'LOADING') {
        const evidence = `等待页面就绪超时（${ec.page_wait_timeout_sec}s）：${probe.reason ?? '页面仍在加载'}`;
        await dlog('background', 'TikTok 页面就绪等待超时，判定失败', {
          productId: expectedProductId,
          tabId,
          evidence,
        });
        await finishTask('FAILED', { evidence, error_code: ERROR_CODES.TIMEOUT });
        return;
      }

      const cp = await loadCheckpoint();
      if (probe.state === 'READY') {
        if (currentSm && currentSm.status === 'NAVIGATING') {
          transition(currentSm, 'PAGE_READY', probe.evidence);
        }
        await saveCheckpoint({ ...cp, runner_stage: 'PAGE_READY', last_probe_evidence: probe.evidence });
        await advanceRunner('page-ready');
      } else if (probe.state === 'CHALLENGE' || probe.state === 'ACCESS_RESTRICTED') {
        if (currentSm && currentSm.status === 'NAVIGATING') {
          transition(currentSm, 'WAITING_VERIFICATION', probe.evidence);
        }
        await saveCheckpoint({
          ...cp,
          runner_stage: 'WAITING_VERIFICATION',
          // 记录命中规则，便于从本地存储直接诊断误判
          last_probe_evidence: `${probe.state}: ${probe.evidence ?? ''}`,
        });
        await notifyUser('TikTok 验证/访问限制', '请在 TikTok 工作页完成人工验证，扩展将自动恢复。');
        await broadcastState();
      } else if (probe.state === 'MISMATCH') {
        await finishTask('FAILED', { evidence: probe.reason ?? '商品 ID 不匹配', error_code: ERROR_CODES.TIKTOK_PRODUCT_MISMATCH });
      } else if (probe.state === 'REGION_UNAVAILABLE') {
        await stopForRegionUnavailable(probe.evidence);
      }
    } catch (e) {
      // content script 始终未就绪：等 tabs.onUpdated/reconcile 兜底
      await dlog('background', 'TikTok 页面探测失败', {
        productId: expectedProductId,
        tabId,
        error: (e as Error)?.message ?? String(e),
      });
    }
  }

  /**
   * 完成任务：上报结果（幂等 attempt_id）→ 清理 checkpoint → 计划下一件
   * @param result 终态结果
   * @param extra 证据与错误码
   */
  async function finishTask(
    result: 'SUCCESS' | 'FAILED' | 'UNKNOWN' | 'SKIPPED',
    extra: { evidence?: string; error_code?: string },
  ): Promise<void> {
    const cp = await loadCheckpoint();
    if (!cp.active_task_id || !cp.attempt_id) return;
    const payload = {
      attempt_id: cp.attempt_id,
      lease_token: cp.lease_token ?? '',
      result,
      // 服务端字段名为 evidence（此前误用 evidence_json，导致证据被忽略、库里只剩 {}）
      evidence: {
        message: extra.evidence ?? '',
        stage: cp.runner_stage ?? '',
      },
      error_code: extra.error_code,
      elapsed_ms: 0,
    };
    // 结果上报失败时写入 outbox，绝不丢弃（规范 §9：结果未送达不领取下一件）
    try {
      await getApi().taskResult(cp.active_task_id, payload);
    } catch (e) {
      await outboxEnqueue({
        event_id: crypto.randomUUID(),
        kind: 'task_result',
        priority: 0,
        payload: { task_id: cp.active_task_id, ...payload },
        created_at: new Date().toISOString(),
        retries: 0,
        status: 'pending',
      });
      if (e instanceof ApiError && e.retryable) {
        // 网络类失败：不领取下一件，等待 outbox 补传成功
        await saveCheckpoint({ ...cp, runner_stage: 'IDLE', active_task_id: null, paused: true });
        await notifyUser('远程同步中断', '结果上报失败已缓存，恢复后自动补传；批次已暂停。');
        return;
      }
    }
    currentSm = null;
    await saveCheckpoint({ ...cp, runner_stage: 'IDLE', active_task_id: null, attempt_id: null, lease_token: null, product: null });
    // 任务间隔从下一件开始前计时（规范 §5.4）；读取设置页执行参数
    const ec = await storageGet('exec_config');
    const minMs = Math.max(1, ec.interval_min_sec) * 1000;
    const maxMs = Math.max(minMs, ec.interval_max_sec * 1000);
    const interval = minMs + Math.random() * (maxMs - minMs);
    const nextRunAt = new Date(Date.now() + interval).toISOString();
    await saveCheckpoint({ ...(await loadCheckpoint()), next_run_at: nextRunAt });
    // chrome.alarms 对秒级延迟的调度精度很差（最短可靠粒度约 30s），
    // 直接把 2-4s 的间隔交给 alarm 会让两件商品之间凭空多等半分钟。
    // 因此主通道用进程内定时器；alarm 延后 5s 作为 SW 被回收后的兜底唤醒，
    // 定时器正常触发时会清掉它，避免两条通道同时领取造成重复任务。
    await browser.alarms.create('runner-next', { when: Date.now() + interval + 5_000 });
    setTimeout(() => {
      void (async () => {
        await browser.alarms.clear('runner-next').catch(() => undefined);
        await handleRunnerNextAlarm();
      })();
    }, interval);
  }

  /**
   * 商品在当前国家/地区不可用：暂停批次并终结当前任务
   * 之所以暂停而不是直接取消，是为了让用户确认站点/地区后可继续或手动停止
   * @param evidence 页面提示证据
   */
  async function stopForRegionUnavailable(evidence?: string): Promise<void> {
    const cp = await loadCheckpoint();
    if (!cp.active_batch_id) return;
    if (cp.paused && !cp.active_task_id) return;
    // 先本地暂停，确保后续 tick 不会再领取任务
    await saveCheckpoint({ ...(await loadCheckpoint()), paused: true });
    await getApi().batchAction(cp.active_batch_id, 'pause', {}).catch(() => undefined);
    const cur = await loadCheckpoint();
    if (cur.active_task_id && cur.attempt_id) {
      await finishTask('FAILED', {
        evidence: (evidence ?? '商品在当前国家/地区不可用').slice(0, 200),
        error_code: ERROR_CODES.PRODUCT_REGION_UNAVAILABLE,
      }).catch(() => undefined);
    }
    await notifyUser(
      '商品在当前地区不可用',
      'TikTok 提示该商品未在此国家/地区提供，已自动暂停批次；请确认榜单站点后继续或停止。',
    );
    await broadcastState();
  }

  /**
   * 计划领取下一件任务（由 alarm/checkpoint 到期触发）
   * @param batchId 批次 ID
   */
  async function scheduleClaimNext(batchId: string): Promise<void> {
    await saveCheckpoint({ ...(await loadCheckpoint()), next_run_at: null });
    await claimAndStart(batchId);
  }

  /**
   * runner-next alarm 触发：到达任务间隔后领取下一件
   */
  async function handleRunnerNextAlarm(): Promise<void> {
    const cp = await loadCheckpoint();
    if (!cp.active_batch_id || cp.paused) return;
    if (cp.active_task_id) return; // 有进行中任务，由 reconcile 处理
    await claimAndStart(cp.active_batch_id);
  }

  // ---------------- 批次串行队列（勾选多个批次依次执行） ----------------

  /** 批次终态集合：队列据此推进下一个 */
  const BATCH_TERMINAL_STATUSES = new Set(['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED']);
  /** 队列推进互斥：避免终态回调与 tick 同时启动两个批次 */
  let queueAdvancing = false;
  let queueAdvanceQueued = false;

  /** 读取批次队列 */
  async function loadBatchQueue(): Promise<BatchRunQueue | null> {
    return storageGet('batch_run_queue');
  }

  /** 保存批次队列 */
  async function saveBatchQueue(queue: BatchRunQueue | null): Promise<void> {
    await storageSet('batch_run_queue', queue);
  }

  /**
   * 批次到达终态后更新队列项，供任务页展示
   * @param batchId 批次 ID
   * @param status 批次终态
   */
  async function markQueueItemDone(batchId: string, status: string): Promise<void> {
    const queue = await loadBatchQueue();
    const item = queue?.items.find((i) => i.batch_id === batchId && i.state === 'RUNNING');
    if (!queue || !item) return;
    item.state = 'DONE';
    item.batch_status = status;
    item.finished_at = new Date().toISOString();
    await saveBatchQueue(queue);
  }

  /**
   * 用户主动停止队列中的当前批次时终止整个队列，避免点“停止”后又自动开始下一批
   * @param batchId 被停止的批次
   */
  async function abortBatchQueue(batchId: string): Promise<void> {
    const queue = await loadBatchQueue();
    if (!queue?.active) return;
    if (!queue.items.some((i) => i.batch_id === batchId && i.state === 'RUNNING')) return;
    for (const item of queue.items) {
      if (item.state === 'WAITING' || item.state === 'RUNNING') {
        item.state = 'CANCELLED';
        item.finished_at = new Date().toISOString();
      }
    }
    queue.active = false;
    await saveBatchQueue(queue);
    await notifyUser('批次队列已停止', '当前批次被手动停止，队列中后续批次不再自动执行。');
  }

  /**
   * 推进队列：启动下一个等待中的批次（串行锁，避免并发启动）
   * @param trigger 触发来源（日志用）
   */
  async function advanceBatchQueue(trigger: string): Promise<void> {
    if (queueAdvancing) {
      queueAdvanceQueued = true;
      return;
    }
    queueAdvancing = true;
    try {
      do {
        queueAdvanceQueued = false;
        await advanceBatchQueueOnce(trigger);
      } while (queueAdvanceQueued);
    } finally {
      queueAdvancing = false;
    }
  }

  /**
   * 队列推进单次执行体：仅启动下一个批次，领取首件交给 runner
   * @param trigger 触发来源（日志用）
   */
  async function advanceBatchQueueOnce(trigger: string): Promise<void> {
    const queue = await loadBatchQueue();
    if (!queue?.active) return;
    // 已有执行中的批次：等终态回调或 tick 推进
    if (queue.items.some((i) => i.state === 'RUNNING')) return;

    const clientId = await storageGet('client_id');
    if (!clientId) return;

    while (true) {
      const next = queue.items.find((i) => i.state === 'WAITING');
      if (!next) {
        queue.active = false;
        await saveBatchQueue(queue);
        const done = queue.items.filter((i) => i.state === 'DONE').length;
        const skipped = queue.items.filter((i) => i.state === 'SKIPPED').length;
        const failed = queue.items.filter((i) => i.state === 'FAILED').length;
        await notifyUser('批次队列已结束', `完成 ${done} 个 · 跳过 ${skipped} 个 · 失败 ${failed} 个`);
        await broadcastState();
        return;
      }
      next.state = 'RUNNING';
      next.started_at = new Date().toISOString();
      await saveBatchQueue(queue);
      try {
        await getApi().batchAction(next.batch_id, 'start', { client_id: clientId });
        await saveCheckpoint({
          ...(await loadCheckpoint()),
          active_batch_id: next.batch_id,
          paused: false,
          runner_stage: 'IDLE',
          next_run_at: null,
        });
        await dlog('background', '批次队列：开始执行', { trigger, batchId: next.batch_id });
        // 领取首件不阻塞消息响应；领取失败由 tick 重试
        void claimAndStart(next.batch_id).catch((e) =>
          dlog('background', '批次队列：领取首件失败', {
            batchId: next.batch_id,
            error: (e as Error)?.message ?? String(e),
          }),
        );
        return;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        next.error = message;
        next.finished_at = new Date().toISOString();
        // 状态冲突类错误跳过该批次继续；网络等异常终止队列，避免整队连续失败
        const skippable = e instanceof ApiError
          && ['BATCH_ALREADY_ACTIVE', 'INVALID_STATE', 'NOT_FOUND', 'EMPTY_BATCH'].includes(String(e.code));
        next.state = skippable ? 'SKIPPED' : 'FAILED';
        await saveBatchQueue(queue);
        await dlog('background', '批次队列：批次启动失败', { trigger, batchId: next.batch_id, error: message });
        if (!skippable) {
          for (const item of queue.items) {
            if (item.state === 'WAITING') {
              item.state = 'CANCELLED';
              item.finished_at = new Date().toISOString();
            }
          }
          queue.active = false;
          await saveBatchQueue(queue);
          await notifyUser('批次队列已停止', `批次 ${next.batch_id.slice(0, 8)} 启动失败：${message}`);
          await broadcastState();
          return;
        }
      }
    }
  }

  /**
   * 周期兜底：SW 重启等导致终态回调丢失时，核对执行中批次并推进队列
   */
  async function reconcileBatchQueue(): Promise<void> {
    const queue = await loadBatchQueue();
    if (!queue?.active) return;
    const running = queue.items.find((i) => i.state === 'RUNNING');
    if (!running) {
      await advanceBatchQueue('tick');
      return;
    }
    // 每次 tick 都核对服务端状态：终态回调可能因 SW 回收或领取 409 丢失
    const batch = await getApi().getBatch(running.batch_id).catch(() => null);
    if (batch) {
      if (BATCH_TERMINAL_STATUSES.has(batch.status)) {
        const cp = await loadCheckpoint();
        if (cp.active_batch_id === running.batch_id) {
          await saveCheckpoint({
            ...cp,
            active_batch_id: null,
            active_task_id: null,
            attempt_id: null,
            lease_token: null,
            runner_stage: 'IDLE',
            paused: false,
            next_run_at: null,
          });
          currentSm = null;
        }
        await markQueueItemDone(running.batch_id, batch.status);
        await advanceBatchQueue('tick');
        return;
      }
      const cp = await loadCheckpoint();
      if (!cp.active_batch_id) {
        // 批次仍在执行但本地检查点丢失（SW 重启等）：重新绑定并领取下一件
        await saveCheckpoint({
          ...cp,
          active_batch_id: running.batch_id,
          paused: false,
          runner_stage: 'IDLE',
          next_run_at: null,
        });
        await claimAndStart(running.batch_id).catch(() => undefined);
      }
      return;
    }
    // 查询不到批次：检查点仍绑定它时下轮再试，避免网络抖动误判队列失败
    const cp = await loadCheckpoint();
    if (cp.active_batch_id === running.batch_id) return;
    running.state = 'FAILED';
    running.error = '批次查询失败或已删除';
    running.finished_at = new Date().toISOString();
    await saveBatchQueue(queue);
    await advanceBatchQueue('tick');
  }

  /**
   * 领取下一件任务并进入导航阶段；无任务则检查批次终态
   * 进程内定时器与 runner-next alarm 可能同时触发，这里用锁保证只领一次，
   * 否则会一次性领走两件任务并互相覆盖 checkpoint。
   * @param batchId 批次 ID
   */
  async function claimAndStart(batchId: string): Promise<void> {
    if (claimInFlight) return;
    claimInFlight = true;
    try {
      await claimAndStartInner(batchId);
    } finally {
      claimInFlight = false;
    }
  }

  /**
   * claimAndStart 的实际执行体（仅由锁内部调用）
   * @param batchId 批次 ID
   */
  async function claimAndStartInner(batchId: string): Promise<void> {
    const identity = await loadClientIdentity();
    if (!identity.client_id) return;
    const cp = await loadCheckpoint();
    if (cp.paused) return;
    // 先确认 outbox 无未送达结果（规范 §9）
    const pending = await outboxPending();
    if (pending.some((e) => e.kind === 'task_result')) return;

    const task = await getApi()
      .claimTask(batchId, identity.client_id, crypto.randomUUID())
      .catch((e) => {
        // 最后一次结果落库后服务端已把批次置为终态，再次领取会返回 409；
        // 这里视为“无可领取任务”继续走终态收敛，否则检查点与队列会卡在运行中。
        if (e instanceof ApiError && e.code === 'BATCH_NOT_RUNNING') return null;
        throw e;
      });
    if (!task) {
      // 无可领取任务：查询批次是否到达终态
      const batch = await getApi().getBatch(batchId).catch(() => null);
      if (batch && ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED'].includes(batch.status)) {
        await saveCheckpoint({
          ...(await loadCheckpoint()),
          active_batch_id: null,
          runner_stage: 'IDLE',
          paused: false,
        });
        await notifyUser('批次完成', `批次 ${batchId.slice(0, 8)} 已到达终态 ${batch.status}`);
        await markQueueItemDone(batchId, batch.status);
        // 等 claim 锁释放后再启动下一批，否则 claimAndStart 会被 claimInFlight 提前拦截
        setTimeout(() => void advanceBatchQueue('batch-terminal'), 0);
      }
      return;
    }
    await saveCheckpoint({
      ...cp,
      active_task_id: task.task_id,
      attempt_id: task.attempt_id,
      lease_token: task.lease_token,
      runner_stage: 'LEASED',
      product: {
        external_product_id: task.product.external_product_id,
        region: task.product.region,
        detail_url: task.product.detail_url,
      },
    });
    currentSm = createTaskStateMachine(task.task_id, task.attempt_id, 'LEASED');
    await advanceRunner('claimed');
  }

  // ---------------- 周期 tick：reconcile + outbox 同步 + 心跳 ----------------

  /**
   * 周期任务：outbox 补传（优先级：结果>进度>榜单）→ reconcile → 心跳
   */
  async function handleTick(): Promise<void> {
    const authToken = await storageGet('auth_token');
    if (!authToken) return; // 未授权：不轮询、不执行任何远程操作
    // 每个周期校验设备会话：账号在其他设备登录后，本机立即停止远程操作
    await refreshAuthIdentity().catch(() => null);
    // 自动检查插件版本（10 分钟一次），落后时写入强制更新提示
    await checkForceUpdate();
    if (!(await storageGet('client_id'))) return; // 未授权/被顶下线：等待重新激活
    await syncOutbox();
    // 提报结果回传：上次运行遗留的条目在启动后补发，失败保留
    await submissionOutbox()
      .flush()
      .catch(() => undefined);
    // 业务数据同步（商机配置/运行状态/店铺同步状态/提报台账），最多每 5 分钟一次
    if (Date.now() - businessPushAt > 5 * 60 * 1000) {
      businessPushAt = Date.now();
      await pushBusinessData().catch(() => 0);
    }
    // 单个环节失败不能阻断队列兜底（例如领取接口 409），否则 tick 整体中断
    await reconcile('alarm').catch((e) =>
      dlog('background', 'reconcile 失败', { error: (e as Error)?.message ?? String(e) }),
    );
    await reconcileBatchQueue().catch(() => undefined);
    await getApi()
      .heartbeat({
        browser_state: 'alive',
        active_batch_id: (await loadCheckpoint()).active_batch_id,
        active_task_id: (await loadCheckpoint()).active_task_id,
        extension_version: EXT_VERSION,
      })
      .catch(() => undefined);
  }

  /**
   * outbox 幂等补传：成功（服务端幂等接受）后删除
   */
  async function syncOutbox(): Promise<void> {
    const pending = await outboxPending();
    for (const ev of pending.slice(0, 20)) {
      try {
        if (ev.kind === 'task_result') {
          const { task_id, ...payload } = ev.payload as { task_id: string } & Record<string, unknown>;
          await getApi().taskResult(task_id, payload as never);
        } else if (ev.kind === 'task_event') {
          const { task_id, ...payload } = ev.payload as { task_id: string } & Record<string, unknown>;
          await getApi().taskEvent(task_id, payload as never);
        }
        await outboxAck(ev.event_id);
      } catch (e) {
        if (e instanceof ApiError && !e.retryable) {
          // 非重试错误（如幂等冲突说明服务端已收到）：确认删除
          await outboxAck(ev.event_id);
        }
        // retryable 错误保留下个 tick
      }
    }
  }

  /** 业务数据上次推送时间（内存节流） */
  let businessPushAt = 0;

  /**
   * 把本地业务数据推送到服务端：
   * 商机配置/运行状态、店铺同步状态、商机提报台账。
   * 本地仍保留数据可离线使用；服务端不可用时静默，下个周期重试。
   * @returns 推送成功的条目数（用于日志/反馈）
   */
  async function pushBusinessData(): Promise<number> {
    let pushed = 0;
    try {
      const [config, runState, syncState, submissions] = await Promise.all([
        storageGet('opportunity_config'),
        storageGet('opportunity_run_state'),
        storageGet('shop_sync_state'),
        storageGet('opportunity_submissions'),
      ]);
      await getApi().putClientSetting(
        'opportunity_config',
        config as unknown as Record<string, unknown>,
      );
      pushed += 1;
      if (runState) {
        await getApi().putClientSetting(
          'opportunity_run_state',
          runState as unknown as Record<string, unknown>,
        );
        pushed += 1;
      }
      const syncItems = Object.entries(syncState).map(([shopId, item]) => ({
        shop_id: shopId,
        last_sync_at: item.last_sync_at,
        total: item.total,
        status_counts: item.status_counts ?? {},
      }));
      if (syncItems.length) {
        await getApi().upsertShopSyncStatesBatch(syncItems);
        pushed += syncItems.length;
      }
      if (submissions.length) {
        await getApi().upsertOpportunitySubmissionsBatch(
          submissions.map((item) => ({
            submission_id: item.id,
            opportunity_id: item.opportunity_id,
            platform_item_id: item.platform_item_id,
            shop_id: item.shop_id,
            status: item.status,
            reason: item.reason,
            score: item.score,
            title: item.title,
            at: item.at,
            dry_run: item.dry_run,
          })),
        );
        pushed += submissions.length;
      }
    } catch {
      // 服务端不可用时静默，下个周期重试
    }
    return pushed;
  }

  /**
   * 从服务端恢复业务数据到本地。
   * 配置/运行状态以服务端为准；店铺同步状态按最近同步时间合并；
   * 提报台账按 id 合并，保留本地更新的条目。失败时保留本地数据。
   * @returns 实际恢复的键名列表
   */
  async function restoreBusinessData(): Promise<string[]> {
    const restored: string[] = [];
    try {
      const [configRes, runRes, syncRes, subRes] = await Promise.all([
        getApi().getClientSetting('opportunity_config'),
        getApi().getClientSetting('opportunity_run_state'),
        getApi().listShopSyncStates(),
        getApi().listOpportunitySubmissions(500),
      ]);
      if (configRes.item?.value) {
        await storageSet('opportunity_config', configRes.item.value as never);
        restored.push('opportunity_config');
      }
      if (runRes.item?.value) {
        await storageSet('opportunity_run_state', runRes.item.value as never);
        restored.push('opportunity_run_state');
      }
      if (syncRes.items.length) {
        const local = await storageGet('shop_sync_state');
        const merged = { ...local };
        for (const item of syncRes.items) {
          const prev = merged[item.shop_id];
          // 以最近同步时间为准，避免旧数据覆盖新数据
          if (!prev || (item.last_sync_at ?? 0) >= (prev.last_sync_at ?? 0)) {
            merged[item.shop_id] = {
              last_sync_at: item.last_sync_at,
              total: item.total,
              status_counts: item.status_counts ?? {},
            };
          }
        }
        await storageSet('shop_sync_state', merged);
        restored.push('shop_sync_state');
      }
      if (subRes.items.length) {
        const local = await storageGet('opportunity_submissions');
        const byId = new Map(local.map((item) => [item.id, item]));
        for (const item of subRes.items) {
          if (byId.has(item.submission_id)) continue;
          byId.set(item.submission_id, {
            id: item.submission_id,
            opportunity_id: item.opportunity_id,
            platform_item_id: item.platform_item_id,
            shop_id: item.shop_id,
            status: item.status,
            reason: item.reason,
            score: item.score,
            title: item.title,
            at: item.at,
            dry_run: item.dry_run,
          });
        }
        const merged = [...byId.values()].sort((a, b) => b.at - a.at).slice(0, 500);
        await storageSet('opportunity_submissions', merged);
        restored.push('opportunity_submissions');
      }
    } catch {
      // 离线时保留本地数据
    }
    return restored;
  }

  // ---------------- 榜单抓取 ----------------
  /** 榜单采集明细统计（界面展示榜单条数、店铺校验过滤、相似商品补采与跳过数） */
  interface RankingStats {
    /** 榜单接口原始条数 */
    rank: number;
    /** 店铺校验后保留的跨境店条数 */
    kept: number;
    /** 店铺校验后因非跨境被移除条数 */
    removed: number;
    /** 参与补采的种子数 */
    similarSeeds: number;
    /** 相似列表扫描条数 */
    similarScanned: number;
    /** 相似列表跳过条数（重复/非跨境/无法确认） */
    similarSkipped: number;
    /** 相似商品补采收录条数 */
    similarAdded: number;
    /** 未补采原因或补采结束原因 */
    similarStop: string;
  }

  /**
   * 创建空的统计对象（每次采集重置）
   */
  function emptyRankingStats(): RankingStats {
    return {
      rank: 0,
      kept: 0,
      removed: 0,
      similarSeeds: 0,
      similarScanned: 0,
      similarSkipped: 0,
      similarAdded: 0,
      similarStop: '',
    };
  }

  let rankingProgress = {
    running: false,
    fetched: 0,
    limit: 0,
    page: 0,
    done: false,
    reason: '',
    stats: emptyRankingStats(),
  };
  let rankingCancelled = false;
  let shopProgress: ShopCollectProgress = {
    running: false,
    shop_id: '',
    shop_name: '',
    page: 0,
    fetched: 0,
    total: null,
    done: false,
    reason: '',
  };
  let shopCancelled = false;
  let presetBatchProgress = { running: false, current: 0, total: 0, completed: 0, failed: 0, errors: [] as string[] };

  /**
   * 执行榜单抓取：EchoTik 分页 → 远程快照（部分上传失败保留 PARTIAL）
   * @param query 查询条件
   * @param options.resetCancel 是否重置取消标记（跨类目流程复用同一标记时传 false）
   * @returns 快照 ID、抓取条目与结束原因（验证未完成时 snapshotId 为空）
   */
  async function runRankingCollect(
    query: RankingQuery,
    options: { resetCancel?: boolean } = {},
  ): Promise<{ snapshotId: string; entries: ProductRankingEntry[]; reason: string }> {
    if (options.resetCancel !== false) rankingCancelled = false;
    rankingProgress = {
      running: true,
      fetched: 0,
      limit: query.limit,
      page: 0,
      done: false,
      reason: '',
      stats: emptyRankingStats(),
    };
    const source = resolveSource(query);
    const transports = createRankingTransports();
    const adapter = createRankingAdapter(source, transports);
    const identity = await loadClientIdentity();
    if (!identity.client_id) throw new Error(ERROR_CODES.NOT_REGISTERED);
    const pageSelection = await adapter.readCurrentPageSelection(0);
    if (!pageSelection.region) {
      throw Object.assign(
        new Error('未能从当前页面顶部国家/站点选择器读取站点，请先在来源页面选择国家后重试'),
        { code: ERROR_CODES.RANKING_SOURCE_BAD_RESPONSE },
      );
    }
    // 平台页面顶部的国家选择器是唯一真值，不允许面板或预设的旧站点覆盖它。
    query = { ...query, region: pageSelection.region };
    // 榜单采集只允许跨境店，忽略面板/预设传入的 sellerType
    query = { ...query, sellerType: 'cross-border' };

    // FastMoss 容易在密集接口调用前触发滑块。每次采集先刷新榜单页并等待
    // 人工验证完成，再创建快照、请求 API，避免产生 0 条 FAILED 快照。
    if (source === 'FASTMOSS') {
      const ready = await refreshFastMossAndAwaitVerification();
      if (!ready) {
        return { snapshotId: '', entries: [], reason: 'WAITING_VERIFICATION' };
      }
    }

    // 把一级分类名写进 filter_json：服务端历史榜单列表直接展示中文名，
    // 不再依赖前端分类树缓存（EchoTik 缓存缺失时会退化成“分类 600001”）
    const categoryLabel = await resolveTopCategoryLabel(source, query.categoryId);
    const snapshot = await getApi().createSnapshot({
      query,
      filter_json: {
        ...(query as unknown as Record<string, unknown>),
        ...(categoryLabel ? { categoryLabel } : {}),
      },
      request_id: crypto.randomUUID(),
    });
    let entries: ProductRankingEntry[] = [];
    let reason = 'UNKNOWN';
    let total: number | undefined;
    let uploaded = 0;
    let uploadFailed = false;
    try {
      const result = await adapter.fetchAllRankings(
        query,
        (fetched, page) => {
          rankingProgress = { ...rankingProgress, fetched, page };
          void broadcastState();
        },
        () => rankingCancelled,
      );
      entries = result.entries;
      reason = result.reason;
      total = result.total;
      rankingProgress = {
        ...rankingProgress,
        stats: { ...rankingProgress.stats, rank: entries.length, kept: entries.length },
      };
      // 榜单商品：店铺库缺失时补抓店铺信息，并按店铺实际类型只保留跨境店
      if (source === 'FASTMOSS' && entries.length) {
        rankingProgress = { ...rankingProgress, reason: 'VERIFYING_SHOPS' };
        void broadcastState();
        const before = entries.length;
        entries = await ensureRankingShopsInLibrary(
          entries,
          transports.fastmoss,
          () => rankingCancelled,
        );
        // 恢复榜单原始结束原因，后续由补采/上传阶段再更新
        rankingProgress = {
          ...rankingProgress,
          reason,
          stats: {
            ...rankingProgress.stats,
            kept: entries.length,
            removed: before - entries.length,
          },
        };
        void broadcastState();
        if (entries.length !== before) {
          void dlog('fastmoss', '榜单店铺校验完成', {
            before,
            after: entries.length,
            removed: before - entries.length,
            variant: query.rankingVariant,
            category: query.categoryName ?? query.categoryId ?? '',
          });
        }
        // 已确认店铺类型的榜单商品写入商品库，后续同款商品无需再访问详情页
        await seedProductShopCache(entries);
      }
      // 榜单条数不足时用已采商品作种子，补采详情页「相似商品」（每件最多 6 个），
      // 并入同一快照，避免选品候选过少；商品库（products）不是榜单，不参与补采。
      if (
        source === 'FASTMOSS'
        && query.rankingVariant !== 'products'
        && entries.length > 0
        && entries.length < query.limit
      ) {
        const baseCount = entries.length;
        // 相似商品列表不带店铺信息：按商品详情页关联店铺查询类型（带持久化缓存），
        // 写死只收录跨境店（is_cross_board=3）。
        rankingProgress = { ...rankingProgress, reason: 'SUPPLEMENTING_SIMILAR' };
        void broadcastState();
        // 先用服务端商品库预热商品→店铺缓存，减少详情页请求
        await ensureProductShopMapLoaded();
        const shopCache = await storageGet('fastmoss_shop_cache');
        const productCache = await storageGet('fastmoss_product_shop_cache');
        const shopResolver = createShopTypeResolver(
          (path) => transports.fastmoss.request({ path, params: {}, method: 'GET' }),
          shopCache,
          {
            shouldStop: () => rankingCancelled,
            initialProductCache: productCache,
          },
        );
        const extra = await collectSimilarRankingEntries(transports.fastmoss, entries, {
          region: query.region,
          startRank: baseCount + 1,
          maxEntries: query.limit - baseCount,
          onProgress: (added) => {
            rankingProgress = {
              ...rankingProgress,
              fetched: baseCount + added,
              reason: 'SUPPLEMENTING_SIMILAR',
            };
            void broadcastState();
          },
          onStats: (stats) => {
            rankingProgress = {
              ...rankingProgress,
              stats: {
                ...rankingProgress.stats,
                similarSeeds: stats.seeds,
                similarScanned: stats.scanned,
                similarSkipped: stats.skipped,
                similarAdded: stats.added,
                similarStop: stats.stop,
              },
            };
          },
          shouldStop: () => rankingCancelled,
          checkShop: async (productId) => {
            const info = await shopResolver.resolveProduct(productId);
            if (!info) return undefined;
            return {
              cross_border: isCrossBoardShopType(info.seller_type),
              seller_type: info.seller_type,
              shop: { id: info.shop_id, name: info.shop_name },
            };
          },
        }).catch(() => [] as ProductRankingEntry[]);
        const shopSnapshot = shopResolver.snapshot();
        if (shopSnapshot.changed) {
          const changedShops = Object.values(shopSnapshot.cache).filter((item) => {
            const prev = shopCache[item.shop_id];
            return !prev || prev.seller_type !== item.seller_type || prev.updated_at !== item.updated_at;
          });
          await storageSet('fastmoss_shop_cache', shopSnapshot.cache).catch(() => undefined);
          void pushShopLibrary(changedShops);
        }
        if (shopSnapshot.productChanged) {
          await storageSet('fastmoss_product_shop_cache', shopSnapshot.productCache).catch(
            () => undefined,
          );
        }
        if (extra.length) {
          entries.push(...extra);
          void dlog('fastmoss', '相似商品补采完成', {
            base: baseCount,
            added: extra.length,
            variant: query.rankingVariant,
            category: query.categoryName ?? query.categoryId ?? '',
            shop_cache: Object.keys(shopSnapshot.cache).length,
          });
        }
        // 补采结束：额度/权限中断优先标 PERMISSION_LIMIT；达到上限按 REACHED_LIMIT；
        // 否则若补到了相似商品，用 SIMILAR_SUPPLEMENTED 区分“榜单本身没数据”。
        if (shopResolver.isBlocked() && entries.length < query.limit) {
          reason = 'PERMISSION_LIMIT';
        } else if (extra.length && entries.length < query.limit) {
          reason = 'SIMILAR_SUPPLEMENTED';
        }
        rankingProgress = {
          ...rankingProgress,
          reason: entries.length >= query.limit ? 'REACHED_LIMIT' : reason,
        };
        void broadcastState();
      } else if (source === 'FASTMOSS') {
        // 未进入补采：记录原因，界面显示“未补采”及具体原因，避免误以为任务卡住
        rankingProgress = {
          ...rankingProgress,
          stats: {
            ...rankingProgress.stats,
            similarStop: query.rankingVariant === 'products'
              ? 'SKIPPED_PRODUCTS_LIST'
              : entries.length === 0
                ? 'SKIPPED_NO_ENTRIES'
                : 'SKIPPED_LIMIT',
          },
        };
        void broadcastState();
      }
      // 分批上传（每批 50 条）；必须先转换为服务端 EntryItem 结构
      for (let i = 0; i < entries.length; i += 50) {
        const chunk = entries.slice(i, i + 50).map(toRemoteEntry);
        try {
          await getApi().upsertSnapshotEntries(snapshot.snapshot_id, chunk, crypto.randomUUID());
          uploaded += chunk.length;
        } catch {
          uploadFailed = true;
          break;
        }
      }
    } catch (e) {
      // 快照已创建：后续抓取/上传异常时标记 FAILED，避免历史快照长期停留在 CAPTURING
      await getApi().finishSnapshot(snapshot.snapshot_id, 'FAILED', 0).catch(() => undefined);
      throw e;
    }
    const finalStatus = reason.startsWith('FAILED_')
      ? 'FAILED'
      : uploadFailed || reason === 'CANCELLED' || reason === 'PERMISSION_LIMIT' || reason === 'WAITING_VERIFICATION'
        ? 'PARTIAL'
        : 'COMPLETED';
    await getApi().finishSnapshot(snapshot.snapshot_id, finalStatus, uploaded).catch(() => undefined);
    const finalReason = uploadFailed ? 'UPLOAD_PARTIAL' : reason;
    rankingProgress = { ...rankingProgress, running: false, done: true, reason: finalReason, fetched: entries.length };
    await broadcastState();
    void total;
    return { snapshotId: snapshot.snapshot_id, entries, reason: finalReason };
  }

  /**
   * 将归一化榜单条目转换为服务端 entries:upsert 的 EntryItem 结构
   * 服务端 sales/gmv 是数值字段（int/float），而本地归一化结构为 { value, raw }；
   * 直接上传对象会被服务端 422 拒绝，导致快照无明细、批次无法创建。
   * @param e 归一化条目
   */
  function toRemoteEntry(e: ProductRankingEntry): Record<string, unknown> {
    const salesValue = e.sales?.value;
    return {
      external_product_id: e.external_product_id,
      // 不传 platform，使用服务端默认值 tiktok（避免大小写不一致产生重复商品）
      region: e.region,
      title: e.title || null,
      shop_id: e.shop?.id ?? null,
      shop_name: e.shop?.name ?? null,
      image_url: e.image_url ?? null,
      // 非 US 站点可能没有可用的详情模板，留空由服务端保留历史值
      detail_url: e.detail_url ?? null,
      rank_position: e.rank_position,
      // 销量字段服务端要求整数
      sales: typeof salesValue === 'number' ? Math.round(salesValue) : null,
      gmv: e.gmv?.value ?? null,
      metrics_json: e.metrics ?? null,
      raw_excerpt: {
        category: e.category ?? null,
        sales_raw: e.sales?.raw ?? null,
        gmv_raw: e.gmv?.raw ?? null,
        ...(e.raw_excerpt ?? {}),
      },
    };
  }

  /**
   * 判断缓存的类目树是否为英文（老版本缓存需刷新为中文）
   * @param items 类目树
   */
  function isEnglishCategoryTree(items: CategoryNode[]): boolean {
    const sample = (items.find((i) => i.value)?.label ?? '').trim();
    return /[A-Za-z]/.test(sample);
  }

  /**
   * 新批次前置检查：单客户端只允许一个活跃批次。
   * 上次异常退出（SW 重启/页面停滞）会留下僵尸 RUNNING 批次，直接阻塞新批次创建，
   * 这里先结束它再继续，并把被结束的批次回传给界面；
   * PAUSED 属于用户主动暂停，不自动结束，改为明确提示。
   * @returns 被结束的残留批次 ID
   */
  async function prepareBatchSlot(): Promise<string[]> {
    const cp = await loadCheckpoint();
    if (cp.active_task_id) {
      throw new Error('当前有任务正在执行，请先完成或暂停后再试');
    }
    const api = getApi();
    const closed: string[] = [];
    const running = await api.listBatches({ status: 'RUNNING', per_page: 100 });
    for (const b of running.items) {
      await api.batchAction(b.batch_id, 'cancel', { client_id: await storageGet('client_id') });
      closed.push(b.batch_id);
    }
    const paused = await api.listBatches({ status: 'PAUSED', per_page: 100 });
    if (paused.items.length > 0) {
      throw new Error(
        `存在已暂停的批次 ${paused.items[0]!.batch_id}，请先在「任务」页停止后再试`,
      );
    }
    if (closed.length > 0) {
      // 清掉旧检查点，避免残留的 task/lease 让新批次无法推进
      await saveCheckpoint({
        ...(await loadCheckpoint()),
        active_batch_id: null,
        active_task_id: null,
        runner_stage: 'IDLE',
        paused: false,
      });
    }
    return closed;
  }

  /**
   * 单件商品直接采集：解析服务端商品 → 创建单商品批次（强制重抓）→ 启动并领取首件
   * 用于在「商品列表」页快速验证 TikTok 详情页 + 妙手 ERP 采集链路
   * @param externalProductId TikTok 商品 ID
   * @param region 站点（配合外部 ID 精确定位服务端商品）
   */
  async function collectSingleProduct(
    externalProductId: string,
    region: string,
  ): Promise<{ batch_id: string; closed_batch_ids?: string[] }> {
    const closed = await prepareBatchSlot();
    const api = getApi();
    // 本地商品记录只有外部 ID，需先从服务端商品表解析内部 product_id
    const found = await api.listProducts({ keyword: externalProductId, region, per_page: 20 });
    const hit = found.items.find((p) => p.external_product_id === externalProductId);
    if (!hit) {
      throw new Error('该商品尚未同步到服务端（榜单明细未上传），请先重新采集榜单后再试');
    }
    const ec = await storageGet('exec_config');
    const batch = await api.createBatch({
      product_ids: [hit.id],
      interval_seconds: { min: ec.interval_min_sec, max: ec.interval_max_sec },
      idempotency_key: crypto.randomUUID(),
      // 手动测试需要真正执行一次，跳过去重
      recollect: true,
    });
    await dlog('background', '单商品采集：已创建 ERP 批次', {
      batchId: batch.batch_id,
      productId: externalProductId,
    });
    await api.batchAction(batch.batch_id, 'start', { client_id: await storageGet('client_id') });
    await saveCheckpoint({
      ...(await loadCheckpoint()),
      active_batch_id: batch.batch_id,
      paused: false,
      runner_stage: 'IDLE',
    });
    await dlog('background', '单商品采集：开始领取任务', { batchId: batch.batch_id, productId: externalProductId });
    await claimAndStart(batch.batch_id);
    await broadcastState();
    return { batch_id: batch.batch_id, closed_batch_ids: closed.length ? closed : undefined };
  }

  /**
   * 跨类目池批量创建 ERP 采集批次并立即启动。
   * 与单商品采集共用前置检查：结束残留 RUNNING 批次、拒绝 PAUSED 批次。
   * @param productIds 服务端商品 ID 列表（同一商品自动去重）
   */
  async function createBatchFromPool(
    productIds: string[],
  ): Promise<{ batch_id: string; closed_batch_ids?: string[]; total: number }> {
    const ids = [...new Set((productIds ?? []).filter((id) => Boolean(id)))];
    if (!ids.length) {
      throw new Error('请先勾选要抓取的商品');
    }
    const closed = await prepareBatchSlot();
    const ec = await storageGet('exec_config');
    const api = getApi();
    const batch = await api.createBatch({
      product_ids: ids,
      interval_seconds: { min: ec.interval_min_sec, max: ec.interval_max_sec },
      idempotency_key: crypto.randomUUID(),
      exclude_already_successful: false,
    });
    await dlog('background', '跨类目池：已创建 ERP 批次', {
      batchId: batch.batch_id,
      total: ids.length,
    });
    await api.batchAction(batch.batch_id, 'start', { client_id: await storageGet('client_id') });
    await saveCheckpoint({
      ...(await loadCheckpoint()),
      active_batch_id: batch.batch_id,
      paused: false,
      runner_stage: 'IDLE',
    });
    await claimAndStart(batch.batch_id);
    await broadcastState();
    return {
      batch_id: batch.batch_id,
      closed_batch_ids: closed.length ? closed : undefined,
      total: batch.summary?.total ?? ids.length,
    };
  }

  /**
   * 判断错误是否为「content script 失联」（扩展重载或页面未注入脚本时出现）
   * @param e 异常
   */
  function isMissingReceiver(e: unknown): boolean {
    const msg = String((e as Error)?.message ?? e);
    return msg.includes('Receiving end does not exist') || msg.includes('Could not establish connection');
  }

  /**
   * 等待标签页加载完成（轮询 status）
   * @param tabId 标签页 ID
   * @param timeoutMs 超时（毫秒）
   */
  async function waitTabLoaded(tabId: number, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const t = await browser.tabs.get(tabId);
      if (t.status === 'complete') {
        // 页面 complete 后给 content script 一点注册时间
        await new Promise((r) => setTimeout(r, 400));
        return;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  /**
   * 向 EchoTik 标签页发送请求；content script 失联时自动刷新页面后重试一次
   * @param tabId 标签页 ID
   * @param payload 请求负载
   */
  async function sendToEchoTikTab(
    tabId: number,
    payload: { path: string; params: Record<string, string | number>; lang?: 'zh-CN' | 'en' },
  ): Promise<unknown> {
    try {
      return await sendMsg('echotik.fetchApi', payload, tabId);
    } catch (e) {
      if (!isMissingReceiver(e)) throw e;
      // 扩展刚重载时旧页面的 content script 已失效：刷新后轮询等待脚本就绪再重试
      await browser.tabs.reload(tabId);
      await waitTabLoaded(tabId);
      let lastError: unknown = e;
      for (let i = 0; i < 6; i++) {
        try {
          return await sendMsg('echotik.fetchApi', payload, tabId);
        } catch (err) {
          lastError = err;
          if (!isMissingReceiver(err)) throw err;
          await new Promise((r) => setTimeout(r, 600));
        }
      }
      throw lastError;
    }
  }

  /**
   * 查找可用的 EchoTik 标签页
   * 登录 Cookie（echotik_session/token）是 host-only，仅挂在 echotik.live 主域；
   * www 等子域不携带登录态，命中后接口会按 Visitor 权限返回 HTML 拦截页，
   * 因此优先选主域页面，其次优先榜单页（/board、/products）。
   */
  async function findEchoTikTab(): Promise<{ id?: number; url?: string } | null> {
    const tabs = await browser.tabs.query({
      url: ['https://echotik.live/*', 'https://*.echotik.live/*'],
    });
    const candidates = tabs.filter((t) => t.id != null);
    /** 打分：主域 +10；榜单/商品页 +5 */
    const score = (t: { url?: string }): number => {
      const u = t.url ?? '';
      let s = 0;
      if (/^https:\/\/echotik\.live(\/|$)/.test(u)) s += 10;
      if (/\/(board|products)([/?#]|$)/.test(u)) s += 5;
      return s;
    };
    candidates.sort((a, b) => score(b) - score(a));
    return candidates[0] ?? null;
  }

  /**
   * 创建 EchoTik 传输层：定位 echotik.live Tab 并桥接 content script 发同源请求
   */
  function createEchoTikTransport(): EchoTikTransport {
    return {
      async request(path, params, lang) {
        const tab = await findEchoTikTab();
        if (!tab?.id) {
          throw Object.assign(new Error('未找到 EchoTik 页面，请先打开 https://echotik.live/board'), {
            code: ERROR_CODES.ECHOTIK_NETWORK,
          });
        }
        if (!/^https:\/\/echotik\.live(\/|$)/.test(tab.url ?? '')) {
          throw Object.assign(
            new Error('当前 EchoTik 页面在 www 等子域，没有登录态；请打开 https://echotik.live/board 后重试'),
            { code: ERROR_CODES.ECHOTIK_NETWORK },
          );
        }
        return sendToEchoTikTab(tab.id, { path, params, lang });
      },
      async readPageSelection() {
        return readRankingPageSelection('ECHOTIK').catch(() => ({}) as Partial<RankingQuery>);
      },
    };
  }

  /**
   * 创建 FastMoss 传输层：定位 fastmoss.com Tab 并桥接 content script
   */
  function createFastMossTransport(): FastMossTransport {
    return {
      async request(payload) {
        const tab = await findRankingTab('FASTMOSS');
        if (!tab?.id) {
          throw Object.assign(new Error('未找到 FastMoss 页面，请先打开 https://www.fastmoss.com/e-commerce/saleslist'), {
            code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
          });
        }
        return sendToFastMossTab(tab.id, payload);
      },
      async readCapturedCalls() {
        const tab = await findRankingTab('FASTMOSS');
        if (!tab?.id) return [] as CapturedApiCall[];
        return sendMsg('fastmoss.readCapturedCalls', undefined, tab.id)
          .then((r) => r.calls as CapturedApiCall[])
          .catch(() => [] as CapturedApiCall[]);
      },
      async readPageSelection() {
        return readRankingPageSelection('FASTMOSS').catch(() => ({}) as Partial<RankingQuery>);
      },
      async checkChallenge() {
        const tab = await findRankingTab('FASTMOSS');
        if (!tab?.id) {
          throw Object.assign(new Error('未找到 FastMoss 页面，无法检查滑块验证'), {
            code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
          });
        }
        return sendMsg('fastmoss.checkChallenge', undefined, tab.id);
      },
    };
  }

  /**
   * 组装各来源平台传输层（注册表按 source 取用）
   */
  function createRankingTransports(): RankingTransports {
    return { echotik: createEchoTikTransport(), fastmoss: createFastMossTransport() };
  }

  /**
   * 步进滚动 FastMoss 详情页，触发懒加载区块（达人分布 / 视频 / 评论等
   * IntersectionObserver），以便一次拿全深度验证接口。
   */
  async function scrollFastMossDetail(tabId: number): Promise<void> {
    try {
      await browser.scripting.executeScript({
        target: { tabId },
        func: async () => {
          const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
          for (let i = 0; i < 40; i++) {
            window.scrollTo(0, window.scrollY + 600);
            await sleep(160);
            if (window.scrollY + window.innerHeight >= document.body.scrollHeight) break;
          }
          window.scrollTo(0, document.body.scrollHeight);
          return true;
        },
      });
    } catch {
      // 注入失败（页面未就绪/权限受限）时忽略，仍尝试读取已捕获的调用
    }
    await new Promise((r) => setTimeout(r, 2_500));
  }

  /**
   * 明确把数据总览切到「近7天」。FastMoss 详情页默认可能仍请求 d_type=28，
   * 只看标签文案不足以保证接口周期正确。
   */
  async function selectFastMossSevenDayOverview(tabId: number): Promise<void> {
    try {
      await browser.scripting.executeScript({
        target: { tabId },
        func: () => {
          const candidates = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], div, span'))
            .filter((el) => (el.textContent ?? '').trim() === '近7天');
          const target = candidates.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width)[0];
          target?.click();
          return Boolean(target);
        },
      });
      await new Promise((r) => setTimeout(r, 2_500));
    } catch {
      // 页面结构变化时仍继续读取已捕获接口，缺字段会在服务端标为 P1 待观察。
    }
  }

  /** 从已渲染的中文详情页兜底读取两个硬过滤指标。 */
  async function readRenderedSelectionMetrics(
    tabId: number,
  ): Promise<{ seven_day_sales?: number; product_card_share?: number }> {
    try {
      const results = await browser.scripting.executeScript({
        target: { tabId },
        func: () => {
          const text = document.body?.innerText ?? '';
          const number = (raw?: string): number | undefined => {
            if (!raw) return undefined;
            const cleaned = raw.replaceAll(',', '').trim();
            const value = Number(cleaned.replace(/[^\d.\-]/g, ''));
            if (!Number.isFinite(value)) return undefined;
            if (/万/.test(cleaned)) return value * 10_000;
            if (/k/i.test(cleaned)) return value * 1_000;
            return value;
          };

          const channelStart = text.indexOf('成交渠道占比');
          const channelEnd = text.indexOf('成交占比', channelStart + 6);
          const channelText = channelStart >= 0
            ? text.slice(channelStart, channelEnd > channelStart ? channelEnd : channelStart + 1_500)
            : '';
          const cardMatch = channelText.match(/商品卡\s*([\d.]+)%\s*([\d,.万kK+-]+)/);

          const overviewStart = text.indexOf('\n概览\n', Math.max(channelEnd, 0));
          const overviewText = overviewStart >= 0 ? text.slice(overviewStart, overviewStart + 500) : '';
          const overviewMatch = overviewText.match(/概览\s*([\d,.万kK+-]+)/);

          // 概览尚未渲染时，成交渠道三行销量之和就是同一周期的总销量。
          const channelSales = Array.from(channelText.matchAll(/(?:商品卡|店铺自营号|达人带货)\s*[\d.]+%\s*([\d,.万kK+-]+)/g))
            .map((match) => number(match[1]))
            .filter((value): value is number => value !== undefined);
          return {
            seven_day_sales: number(overviewMatch?.[1])
              ?? (channelSales.length ? channelSales.reduce((sum, value) => sum + value, 0) : undefined),
            product_card_share: number(cardMatch?.[1]),
          };
        },
      });
      return results[0]?.result ?? {};
    } catch {
      return {};
    }
  }

  /**
   * 采集 FastMoss 详情页的深度验证信号并上报（选品模块数据源之一）。
   * @param tabId 指定标签页（缺省自动查找 FastMoss 详情页 tab）
   * @param productId 指定商品 ID（缺省从 tab URL 解析）
   * @param scrollFirst 采集前是否先滚动触发懒加载（自动采集用，一次拿全）
   * @param regionOverride 指定站点（批量采集时商品归属站点以榜单数据为准）
   */
  async function captureFastMossDetailSignal(
    tabId?: number,
    productId?: string,
    scrollFirst = false,
    regionOverride?: string,
  ): Promise<{
    external_product_id: string;
    usable: boolean;
    /** 已判定为非跨境店，调用方应直接跳过，不要重试 */
    skipped?: 'NOT_CROSS_BORDER';
  }> {
    let tab: { id?: number; url?: string } | null = null;
    if (tabId != null) {
      tab = await browser.tabs.get(tabId).catch(() => null);
    }
    if (!tab?.id) {
      const tabs = await browser.tabs.query({ url: ['https://www.fastmoss.com/*'] });
      tab = tabs.find((t) => t.id != null && /\/e-commerce\/detail\//.test(t.url ?? '')) ?? null;
    }
    if (!tab?.id) {
      throw new Error('未找到 FastMoss 商品详情页，请先打开详情页');
    }

    const resolvedId = productId ?? parseDetailTarget(tab.url ?? '').productId;
    // 自动采集：先切到近 7 天，再滚动触发营销策略/概览懒加载。
    if (scrollFirst) {
      await selectFastMossSevenDayOverview(tab.id);
      await scrollFastMossDetail(tab.id);
    }
    // 读取捕获到的详情接口（含 fullBody），可能因 content script 未就绪而失败
    const raw = await sendMsg('fastmoss.readCapturedCalls', undefined, tab.id)
      .catch(() => ({ calls: [] as import('@/shared/types/messages').FastMossCapturedCall[] }));
    const calls: CapturedDetail[] = (raw.calls ?? []).map((c) => ({ url: c.url, fullBody: c.fullBody }));

    const region =
      regionOverride
      || extractRegion(calls)
      || (await readRankingPageSelection('FASTMOSS').catch(() => ({}) as Partial<RankingQuery>)).region
      || '';
    if (!region) throw new Error('未能识别站点，请确认已打开 FastMoss 商品详情页');

    // 写死要求：只处理跨境店商品。商品库优先（命中后不再查详情/店铺接口）；
    // 没有记录时用详情页关联的 seller_id 查店铺详情，并同时写入店铺库与商品库。
    await ensureProductShopMapLoaded();
    const productCache = await storageGet('fastmoss_product_shop_cache');
    const cachedProduct = productCache[resolvedId];
    if (cachedProduct) {
      if (!isCrossBoardShopType(cachedProduct.seller_type)) {
        void dlog('fastmoss', '详情商品非跨境店，已跳过（商品库命中）', {
          product_id: resolvedId,
          shop_id: cachedProduct.shop_id,
          seller_type: cachedProduct.seller_type,
        });
        return { external_product_id: resolvedId, usable: false, skipped: 'NOT_CROSS_BORDER' };
      }
    } else {
      const shopId = extractShopId(calls);
      if (shopId) {
        const shopCache = await storageGet('fastmoss_shop_cache');
        let shopEntry: FastMossShopCacheEntry | undefined = shopCache[shopId];
        if (shopEntry && !isCrossBoardShopType(shopEntry.seller_type)) {
          void dlog('fastmoss', '详情商品非跨境店，已跳过', {
            product_id: resolvedId,
            shop_id: shopId,
            seller_type: shopEntry.seller_type,
          });
          return { external_product_id: resolvedId, usable: false, skipped: 'NOT_CROSS_BORDER' };
        }
        if (!shopEntry) {
          const check = await verifyShopType(tab.id, shopId);
          if (check.status === 'NOT_CROSS_BORDER') {
            void dlog('fastmoss', '详情商品非跨境店，已跳过', {
              product_id: resolvedId,
              shop_id: shopId,
              seller_type: check.entry?.seller_type,
            });
            return { external_product_id: resolvedId, usable: false, skipped: 'NOT_CROSS_BORDER' };
          }
          shopEntry = check.entry;
        }
        if (shopEntry) {
          productCache[resolvedId] = {
            product_id: resolvedId,
            shop_id: shopEntry.shop_id,
            shop_name: shopEntry.shop_name,
            region: shopEntry.region ?? region,
            seller_type: shopEntry.seller_type,
            updated_at: new Date().toISOString(),
          };
          await storageSet('fastmoss_product_shop_cache', productCache).catch(() => undefined);
        }
      }
    }

    const signal = normalizeDetailSignals(calls, resolvedId, region);
    const rendered = await readRenderedSelectionMetrics(tab.id);
    signal.seven_day_sales ??= rendered.seven_day_sales;
    signal.product_card_share ??= rendered.product_card_share;
    if (signal.seven_day_sales !== undefined || signal.product_card_share !== undefined) {
      signal.raw_excerpt = {
        ...(signal.raw_excerpt ?? {}),
        ...(signal.seven_day_sales === undefined ? {} : { seven_day_sales: signal.seven_day_sales }),
        ...(signal.product_card_share === undefined ? {} : { product_card_share: signal.product_card_share }),
      };
    }
    const hasSignal = hasUsableDetailSignal(signal);
    if (hasSignal) await getApi().upsertSelectionSignal(signal);
    // 选品流水线只有拿齐两项新增硬过滤指标才算本商品验证完成；
    // 其它旧信号仍照常入库，供原有增速/达人/上架时间评分使用。
    const usable = hasSignal
      && signal.seven_day_sales !== undefined
      && signal.product_card_share !== undefined;
    return { external_product_id: resolvedId, usable };
  }

  // ---------------- 选品全流程（榜单采集 → 批量详情验证 → 生成队列） ----------------

  /** 全流程状态（内存态，UI 轮询读取） */
  let pipelineState: SelectionPipelineState = {
    running: false,
    stage: 'IDLE',
    label: '未运行',
    total: 0,
    done: 0,
    failed: 0,
    message: '',
    errors: [],
  };
  /** 全流程取消标记 */
  let pipelineCancelled = false;

  /** 局部更新全流程状态 */
  function patchPipeline(patch: Partial<SelectionPipelineState>): void {
    pipelineState = { ...pipelineState, ...patch };
  }

  /** 确保存在一个 FastMoss 榜单页；没有则在后台打开榜单页 */
  async function ensureFastMossRankTab(categoryId = '10'): Promise<number> {
    const boardUrl = new URL('https://www.fastmoss.com/zh/e-commerce/newProducts');
    boardUrl.searchParams.set('region', 'MX');
    boardUrl.searchParams.set('page', '1');
    boardUrl.searchParams.set('l1_cid', categoryId);
    boardUrl.searchParams.set('is_cross_border', '1');
    boardUrl.searchParams.set('seller_type', '2');
    boardUrl.searchParams.set('pagesize', '10');
    boardUrl.searchParams.set('columnKey', '1');
    boardUrl.searchParams.set('field', 'sold_count_show');
    boardUrl.searchParams.set('order', '1,2');
    boardUrl.searchParams.set('start_date', dateDaysAgo(7));
    boardUrl.searchParams.set('end_date', dateDaysAgo(0));
    const existing = await findRankingTab('FASTMOSS');
    if (existing?.id) {
      await browser.tabs.update(existing.id, { url: boardUrl.href });
      await waitTabLoaded(existing.id, 30_000);
      await new Promise((r) => setTimeout(r, 2_500));
      return existing.id;
    }
    const created = await browser.tabs.create({
      url: boardUrl.href,
      active: false,
    });
    if (!created.id) throw new Error('无法打开 FastMoss 榜单页');
    await waitTabLoaded(created.id, 30_000);
    await new Promise((r) => setTimeout(r, 2_500));
    return created.id;
  }

  /** 验证出现时把专用详情标签页切到前台，便于用户直接完成滑块。 */
  async function focusDetailVerificationTab(tabId: number): Promise<void> {
    const tab = await browser.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab?.windowId != null) {
      await browser.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
    }
  }

  /**
   * 检查当前详情页验证状态；出现验证时聚焦并暂停，验证通过后原地继续。
   */
  async function awaitDetailVerification(tabId: number, externalProductId: string): Promise<void> {
    let focused = false;
    const ready = await awaitFastMossClear(tabId, (reason) => {
      if (reason === 'WAITING_VERIFICATION') {
        patchPipeline({
          label: '等待人工验证',
          message: `商品 ${externalProductId} 触发 FastMoss 验证，请在已打开的标签页完成验证`,
        });
        if (!focused) {
          focused = true;
          void focusDetailVerificationTab(tabId);
        }
      } else if (reason === 'CONTENT_SCRIPT_MISSING' || reason === 'REFRESHING_FASTMOSS') {
        patchPipeline({ label: '恢复详情页', message: `正在重新连接商品 ${externalProductId}` });
      } else if (!reason && focused) {
        patchPipeline({ label: '验证已通过', message: `继续采集商品 ${externalProductId}` });
      }
    }, () => pipelineCancelled);
    if (pipelineCancelled) throw new Error('CANCELLED');
    if (!ready) {
      throw new Error(`商品 ${externalProductId} 的 FastMoss 验证等待超时，请完成验证后重新运行`);
    }
  }

  /**
   * 在同一个专用标签页串行采集商品详情；验证时暂停并从当前商品恢复。
   * @param tabId 本轮流水线复用的详情标签页
   * @param externalProductId FastMoss 商品 ID
   * @param region 商品所属站点（以榜单数据为准）
   */
  async function captureDetailInReusableTab(
    tabId: number,
    externalProductId: string,
    region: string,
  ): Promise<boolean> {
    // 商品库已判定非跨境店：直接跳过，不再打开详情页
    const productCache = await storageGet('fastmoss_product_shop_cache');
    const cachedProduct = productCache[externalProductId];
    if (cachedProduct && !isCrossBoardShopType(cachedProduct.seller_type)) {
      patchPipeline({
        message: `商品 ${externalProductId} 不是跨境店商品，已跳过详情页`,
      });
      return true;
    }
    await browser.tabs.update(tabId, {
      url: `https://www.fastmoss.com/zh/e-commerce/detail/${externalProductId}`,
      active: false,
    });
    await waitTabLoaded(tabId, 30_000);
    await new Promise((r) => setTimeout(r, 2_000));
    await awaitDetailVerification(tabId, externalProductId);

    // content script 可能尚未就绪；缺核心指标时检查是否刚触发验证，验证后重试当前商品。
    for (let attempt = 0; attempt < 3; attempt++) {
      if (pipelineCancelled) return false;
      const res = await captureFastMossDetailSignal(tabId, externalProductId, true, region);
      if (res.usable) return true;
      if (res.skipped === 'NOT_CROSS_BORDER') {
        patchPipeline({
          message: `商品 ${externalProductId} 不是跨境店商品，已跳过`,
        });
        return true;
      }
      await awaitDetailVerification(tabId, externalProductId);
      await new Promise((r) => setTimeout(r, 1_500));
    }
    return false;
  }

  /**
   * 同步商机中心：全部通过妙手接口抓取热词/高潜力商品（商机中心）与热销商品
   * （数据选品热销日榜），生成服务端快照。
   * 只负责上报，不生成队列；失败信息通过 warnings 返回，调用方自行决定是否继续。
   */
  async function syncMarketOpportunity(input: {
    region?: string;
    max_pages?: number;
  }): Promise<MarketSyncReport> {
    const region = (input.region ?? 'MX').trim().toUpperCase();
    const collection = await collectMarketFromMiaoshou(
      { fetchImpl: createErpFetch(erpFetchViaTab) },
      { region, maxPages: input.max_pages },
    );
    const snapshot = await getApi().createMarketSnapshot({
      request_id: crypto.randomUUID(),
      region,
      source_url: collection.source_url,
      captured_at: collection.captured_at,
      is_complete: collection.is_complete,
      warnings: collection.warnings,
      keywords: collection.keywords,
      high_potential: collection.high_potential,
      hot_products: collection.hot_products,
    });
    return {
      snapshot_id: snapshot.snapshot_id,
      region: snapshot.region,
      captured_at: snapshot.captured_at,
      is_complete: snapshot.is_complete,
      warnings: snapshot.warnings,
      keyword_count: snapshot.keyword_count,
      hot_keyword_count: snapshot.hot_keyword_count,
      undiscovered_keyword_count: snapshot.undiscovered_keyword_count,
      high_potential_count: snapshot.high_potential_count,
      hot_product_count: snapshot.hot_product_count,
      created: snapshot.created,
    };
  }

  /**
   * 一键全流程：FastMoss 四榜采集 → 批量详情页深度验证 → 生成当日队列。
   * 立即返回初始状态，实际流程在后台异步推进，UI 轮询进度。
   */
  async function runSelectionPipeline(payload: {
    include_ranking?: boolean;
    verify_limit?: number;
    ranking_limit?: number;
  }): Promise<SelectionPipelineState> {
    if (pipelineState.running) return pipelineState;
    pipelineCancelled = false;
    const verifyLimit = Math.min(Math.max(payload.verify_limit ?? 30, 1), 50);
    const rankingLimit = Math.min(Math.max(payload.ranking_limit ?? 50, 10), 200);
    pipelineState = {
      running: true,
      stage: 'RANKING',
      label: '准备中',
      total: 0,
      done: 0,
      failed: 0,
      message: '',
      errors: [],
      started_at: new Date().toISOString(),
      finished_at: null,
    };

    void (async () => {
      let detailTabId: number | undefined;
      /** 商机中心同步警告：不阻断后续流程，最终汇总到完成提示 */
      const marketWarnings: string[] = [];
      try {
        if (payload.include_ranking !== false) {
          const variants = ['top-sold', 'hot-sell', 'news-burst', 'video-rank'];
          patchPipeline({
            stage: 'RANKING',
            total: 0,
            done: 0,
            message: '同步商机中心（热词/高潜力/热销）',
          });
          // 商机中心数据更新快，每次全流程都重新抓；失败不阻断后续抓榜
          try {
            const market = await syncMarketOpportunity({ region: 'MX' });
            marketWarnings.push(...market.warnings);
            patchPipeline({
              message: `商机中心已同步：热词 ${market.keyword_count} 条、高潜力 ${market.high_potential_count} 条、热销 ${market.hot_product_count} 条`,
            });
          } catch (e) {
            marketWarnings.push(
              `商机中心同步失败：${e instanceof Error ? e.message : String(e)}（榜单采集继续，市场维度将缺失）`,
            );
          }
          patchPipeline({ message: '读取商机中心类目采集计划' });
          // 先把 FastMoss 类目树同步到服务端，映射才能解析出二级 cid
          await syncFastMossCategoryTree('MX').catch(() => 0);
          // 类目驱动：再让服务端按最新商机中心快照给出活跃类目与 FastMoss 二级 cid
          const plan = await getApi().getRankCategoryPlan({ region: 'MX', top_n: 15 });
          const targets = plan.collection_plan ?? [];
          if (!targets.length) {
            const reason = plan.warnings?.length
              ? plan.warnings.join('；')
              : '没有可采集的类目，请先同步商机中心并同步 FastMoss 类目树';
            throw new Error([...marketWarnings, reason].join('；'));
          }
          patchPipeline({
            total: targets.length * variants.length,
            message: `共 ${targets.length} 个类目，逐类目采集四榜`,
          });
          await ensureFastMossRankTab();
          for (let t = 0; t < targets.length; t++) {
            const target = targets[t]!;
            for (let i = 0; i < variants.length; i++) {
              if (pipelineCancelled) throw new Error('CANCELLED');
              const variant = variants[i]!;
              patchPipeline({
                label: `榜单采集（${t + 1}/${targets.length} 类目 · ${i + 1}/${variants.length}）`,
                message: `${target.tk_l3_name || target.tk_l2_name || target.tk_l1_name} / ${variant}`,
              });
              const baseQuery: RankingQuery = {
                source: 'FASTMOSS',
                region: 'MX',
                categoryId: target.fastmoss_l1_cid ?? target.fastmoss_l2_cid ?? 'all',
                l2CategoryId: target.fastmoss_l2_cid ?? undefined,
                categoryLevel: (target.category_level === 3 ? 3 : 2) as 1 | 2 | 3,
                categoryName: [target.tk_l1_name, target.tk_l2_name, target.tk_l3_name]
                  .filter(Boolean)
                  .join('/'),
                sellerType: 'cross-border',
                rankingVariant: variant,
                rankingType: 'daily',
                period: { type: 'daily' },
                startRank: 1,
                limit: rankingLimit,
                perPage: 10,
              };
              // 新品榜按用户指定的滚动近 7 天上新窗口；其余三榜仍取昨日完整日榜。
              const query = variant === 'news-burst'
                ? {
                    ...baseQuery,
                    period: { type: 'daily' as const, startDate: dateDaysAgo(7), endDate: dateDaysAgo(0) },
                  }
                : withYesterdayForDailyPreset(baseQuery);
              await runRankingCollect(query);
              if (rankingProgress.reason === 'WAITING_VERIFICATION') {
                throw new Error('FastMoss 需要人工完成滑块验证，请打开 FastMoss 页面验证后重试');
              }
              patchPipeline({ done: t * variants.length + i + 1 });
            }
          }
        }

        if (pipelineCancelled) throw new Error('CANCELLED');
        patchPipeline({
          stage: 'DETAIL',
          label: '深度验证',
          total: 0,
          done: 0,
          failed: 0,
          message: '读取待验证商品',
        });
        // 两段式生成：先按粗评分取榜单候选 top K 补详情，再生成终评队列
        const tasks =
          payload.include_ranking === false
            ? ((await getApi().listDeepVerifyTasks({ limit: verifyLimit })).items ?? [])
            : ((await getApi().listRankDetailTargets({ region: 'MX', limit: verifyLimit })).items ?? []);
        patchPipeline({
          total: tasks.length,
          message: tasks.length ? '' : '没有需要深度验证的商品',
        });
        if (tasks.length) {
          const detailTab = await browser.tabs.create({ active: false });
          detailTabId = detailTab.id;
          if (!detailTabId) throw new Error('无法创建 FastMoss 详情采集标签页');
        }
        for (let i = 0; i < tasks.length; i++) {
          if (pipelineCancelled) throw new Error('CANCELLED');
          const task = tasks[i]!;
          patchPipeline({
            label: `深度验证（${i + 1}/${tasks.length}）`,
            message: task.title || task.external_product_id,
          });
          const ok = await captureDetailInReusableTab(
            detailTabId!,
            task.external_product_id,
            task.region,
          );
          patchPipeline({ done: i + 1, failed: pipelineState.failed + (ok ? 0 : 1) });
          await new Promise((r) => setTimeout(r, 800));
        }

        if (pipelineCancelled) throw new Error('CANCELLED');
        patchPipeline({ stage: 'QUEUE', label: '生成队列', message: '正在按类目驱动模型打分分档' });
        // 榜单表 v3 与对标店铺表分开生成；v3 重跑只覆盖 rank-v3 当日行
        const rankGenerated = await getApi().generateRankQueue({ region: 'MX' });
        const shopGenerated = await getApi().generateSelectionQueue({});
        const warnings = [...marketWarnings, ...(rankGenerated.warnings ?? [])];
        const warningText = warnings.length ? `；${warnings.join('；')}` : '';
        patchPipeline({
          running: false,
          stage: 'DONE',
          label: '完成',
          message: `榜单候选 ${rankGenerated.candidate_count} 条（P0 ${rankGenerated.p0_count} 条），店铺候选 ${shopGenerated.candidate_count} 条${warningText}`,
          finished_at: new Date().toISOString(),
        });
      } catch (e) {
        const cancelled = pipelineCancelled || (e instanceof Error && e.message === 'CANCELLED');
        const text = e instanceof Error ? e.message : String(e);
        patchPipeline({
          running: false,
          stage: cancelled ? 'CANCELLED' : 'FAILED',
          label: cancelled ? '已取消' : '失败',
          message: text,
          errors: cancelled ? pipelineState.errors : [...pipelineState.errors, text],
          finished_at: new Date().toISOString(),
        });
      } finally {
        if (detailTabId != null) {
          await browser.tabs.remove(detailTabId).catch(() => undefined);
        }
      }
    })();

    return pipelineState;
  }

  const FASTMOSS_SETTLE_MS = 2_000;
  const FASTMOSS_VERIFICATION_WAIT_MS = 5 * 60_000;

  // ---------------- 跨类目选品（类目新品榜 → 轻小件判断 → 独立池） ----------------

  /** 跨类目选品状态（内存态，UI 轮询读取） */
  let crossCategoryState: CrossCategoryRunState = {
    running: false,
    stage: 'IDLE',
    label: '未运行',
    total: 0,
    done: 0,
    collected: 0,
    judged: 0,
    approved: 0,
    failed: 0,
    message: '',
    errors: [],
    categories: [],
  };
  /** 跨类目选品取消标记 */
  let crossCategoryCancelled = false;

  /** 局部更新跨类目选品状态 */
  function patchCrossCategory(patch: Partial<CrossCategoryRunState>): void {
    crossCategoryState = { ...crossCategoryState, ...patch };
  }

  /** 更新单个类目的执行进度（保持数组不可变，便于 UI 轮询） */
  function patchCrossCategoryCategory(
    categoryId: string,
    patch: Partial<CrossCategoryCategoryState>,
  ): void {
    crossCategoryState = {
      ...crossCategoryState,
      categories: crossCategoryState.categories.map((row) =>
        row.id === categoryId ? { ...row, ...patch } : row,
      ),
    };
  }

  /**
   * 商机匹配使用的本地模型：优先本机 27B（结果缓存 10 分钟），读取失败退回配置模型。
   * 不回写 llm_config，避免影响其它功能。
   */
  let opportunityChatModel: { at: number; model: string } | null = null;
  async function resolveOpportunityChatLlm(): Promise<LlmConfig> {
    const base = await storageGet('llm_config');
    if (opportunityChatModel && Date.now() - opportunityChatModel.at < 10 * 60_000) {
      return { ...base, model: opportunityChatModel.model };
    }
    try {
      const models = await listOllamaModels(base.base_url);
      const choice = chooseCrossCategoryModel(models, base.model);
      opportunityChatModel = { at: Date.now(), model: choice.model };
      return { ...base, model: choice.model };
    } catch {
      return base;
    }
  }

  /**
   * 选择本次判断使用的本地模型：手动指定优先，否则自动挑 27B。
   * 不改写全局 llm_config，避免影响商机匹配。
   */
  async function resolveCrossCategoryModel(override?: string): Promise<{
    config: LlmConfig;
    note: string;
  }> {
    const base = await storageGet('llm_config');
    const manual = (override ?? '').trim();
    if (manual) {
      return { config: { ...base, model: manual }, note: `使用手动选择模型：${manual}` };
    }
    try {
      const models = await listOllamaModels(base.base_url);
      const choice = chooseCrossCategoryModel(models, base.model);
      return { config: { ...base, model: choice.model }, note: choice.note };
    } catch (e) {
      return {
        config: base,
        note: `读取本地模型列表失败（${e instanceof Error ? e.message : String(e)}），暂用 ${base.model}`,
      };
    }
  }

  /**
   * 启动跨类目选品：勾选类目逐个抓新品榜（近 7 天、跨境店），
   * 确定性硬门槛过滤大件/高价，再用本地 LLM 判断轻小件与场景，通过即入池。
   */
  async function runCrossCategory(payload: {
    categories: { id: string; name: string }[];
    region?: string;
    limit_per_category?: number;
    price_cap?: number;
    min_score?: number;
    model?: string;
    extra_block_keywords?: string[];
  }): Promise<CrossCategoryRunState> {
    if (crossCategoryState.running) return crossCategoryState;
    const seenCategoryIds = new Set<string>();
    const categories = (payload.categories ?? [])
      .filter((c) => c && String(c.id).trim())
      .map((c) => ({
        id: String(c.id).trim(),
        name: String(c.name ?? '').trim() || String(c.id).trim(),
      }))
      .filter((c) => {
        if (seenCategoryIds.has(c.id)) return false;
        seenCategoryIds.add(c.id);
        return true;
      });
    if (!categories.length) throw new Error('请至少勾选一个类目');
    const region = (payload.region || 'MX').trim().toUpperCase() || 'MX';
    const limitPerCategory = Math.min(Math.max(payload.limit_per_category ?? 100, 10), 100);
    const priceCap = Math.min(Math.max(payload.price_cap ?? 500, 0), 100_000);
    const minScore = Math.min(Math.max(payload.min_score ?? 60, 0), 100);
    const extraKeywords = (payload.extra_block_keywords ?? [])
      .map((k) => String(k).trim())
      .filter(Boolean);
    const { config, note } = await resolveCrossCategoryModel(payload.model);

    crossCategoryCancelled = false;
    crossCategoryState = {
      running: true,
      stage: 'COLLECT',
      label: '准备中',
      total: categories.length,
      done: 0,
      collected: 0,
      judged: 0,
      approved: 0,
      failed: 0,
      message: note,
      errors: [],
      categories: categories.map((category) => ({
        id: category.id,
        name: category.name,
        status: 'PENDING' as const,
        collected: 0,
        gated: 0,
        judged: 0,
        approved: 0,
        dropped: 0,
        message: '待处理',
      })),
      started_at: new Date().toISOString(),
      finished_at: null,
      model: config.model,
    };

    void (async () => {
      const errors: string[] = [];
      const collectedItems: CrossCategorySourceItem[] = [];
      const approvedItems: CrossCategoryApprovedItem[] = [];
      const failureStreak = { count: 0 };
      let gatedTotal = 0;
      let aborted = false;
      try {
        const identity = await loadClientIdentity();
        if (!identity.client_id) throw new Error(ERROR_CODES.NOT_REGISTERED);
        await ensureFastMossRankTab(categories[0]!.id);

        for (let index = 0; index < categories.length; index += 1) {
          if (crossCategoryCancelled) throw new Error('CANCELLED');
          const category = categories[index]!;
          patchCrossCategory({
            stage: 'COLLECT',
            label: `类目采集（${index + 1}/${categories.length}）`,
            message: category.name,
          });
          patchCrossCategoryCategory(category.id, {
            status: 'COLLECT',
            message: '正在抓取近 7 天跨境新品榜',
          });
          const query: RankingQuery = {
            source: 'FASTMOSS',
            region,
            categoryId: category.id,
            categoryLevel: 1,
            categoryName: category.name,
            sellerType: 'cross-border',
            rankingVariant: 'news-burst',
            rankingType: 'daily',
            // 新品榜取滚动近 7 天，与每日选品的新品窗口一致
            period: { type: 'daily', startDate: dateDaysAgo(7), endDate: dateDaysAgo(0) },
            startRank: 1,
            limit: limitPerCategory,
            perPage: 10,
          };
          const result = await runRankingCollect(query, { resetCancel: false });
          if (result.reason === 'WAITING_VERIFICATION') {
            patchCrossCategoryCategory(category.id, {
              status: 'FAILED',
              message: '等待人工完成滑块验证',
            });
            throw new Error('FastMoss 需要人工完成滑块验证，请打开 FastMoss 页面验证后重试');
          }
          const failed = result.reason.startsWith('FAILED_');
          if (failed) {
            errors.push(`${category.name}：${result.reason}`);
            patchCrossCategory({ failed: crossCategoryState.failed + 1 });
          }
          const entries: CrossCategorySourceItem[] = result.entries.map((entry) => ({
            external_product_id: entry.external_product_id,
            region: entry.region || region,
            title: entry.title ?? '',
            price:
              typeof entry.metrics?.price === 'number' ? entry.metrics.price : undefined,
            sales: entry.sales?.value ?? undefined,
            rank_position: entry.rank_position,
            image_url: entry.image_url,
            detail_url: entry.detail_url,
            shop_id: entry.shop?.id,
            shop_name: entry.shop?.name,
            category: entry.category,
            source_category_id: category.id,
            source_category_name: category.name,
            product_category: entry.category ?? '',
            snapshot_id: result.snapshotId || undefined,
          }));
          collectedItems.push(...entries);
          patchCrossCategory({
            collected: collectedItems.length,
            message: `${category.name} 已抓取 ${entries.length} 条`,
          });
          patchCrossCategoryCategory(category.id, {
            status: entries.length ? 'JUDGE' : failed ? 'FAILED' : 'DONE',
            collected: entries.length,
            message: entries.length
              ? failed
                ? `采集异常（${result.reason}），已抓 ${entries.length} 条，继续筛选`
                : `抓取 ${entries.length} 条，开始 LLM 筛选`
              : failed
                ? result.reason
                : '没有抓到条目',
          });
          if (!entries.length) {
            patchCrossCategory({ done: index + 1 });
            continue;
          }
          if (crossCategoryCancelled) throw new Error('CANCELLED');

          patchCrossCategory({
            stage: 'JUDGE',
            label: `LLM 筛选（${index + 1}/${categories.length}）`,
            message: `${category.name}：抓取 ${entries.length} 条，开始硬过滤与判断（${config.model}）`,
          });
          const judged = await judgeCrossCategoryItems(entries, config, {
            minScore,
            priceCap,
            extraBlockKeywords: extraKeywords,
            shouldStop: () => crossCategoryCancelled,
            failureStreak,
            onProgress: (text) => {
              patchCrossCategoryCategory(category.id, { message: text });
              patchCrossCategory({ message: `${category.name}：${text}` });
            },
          });
          approvedItems.push(...judged.approved);
          errors.push(...judged.errors);
          gatedTotal += judged.gated;
          patchCrossCategoryCategory(category.id, {
            status: judged.aborted ? 'FAILED' : 'DONE',
            collected: entries.length,
            gated: judged.gated,
            judged: judged.judged,
            approved: judged.approved.length,
            dropped: judged.dropped,
            message: judged.aborted
              ? 'LLM 连续失败，已中止'
              : `${failed ? '采集异常；' : ''}过滤 ${judged.gated} 条 · 送判 ${judged.judged} 条 · 通过 ${judged.approved.length} 条`,
          });
          patchCrossCategory({
            done: index + 1,
            judged: crossCategoryState.judged + judged.judged,
            approved: approvedItems.length,
            message: `${category.name}：过滤 ${judged.gated} 条，送判 ${judged.judged} 条，通过 ${judged.approved.length} 条`,
          });
          if (judged.aborted) {
            aborted = true;
            break;
          }
          if (crossCategoryCancelled) break;
        }

        // 即使判断被取消/中止，也先保存已通过的条目，避免浪费已完成的 LLM 调用
        if (approvedItems.length) {
          patchCrossCategory({ stage: 'SAVE', label: '入池', message: '正在写入跨类目池' });
          let saved = 0;
          for (let start = 0; start < approvedItems.length; start += 100) {
            const chunk = approvedItems.slice(start, start + 100);
            try {
              const res = await getApi().upsertCrossCategoryPool(
                chunk as unknown as Record<string, unknown>[],
              );
              saved += res.upserted;
              errors.push(...res.errors);
            } catch (e) {
              errors.push(
                `入池第 ${start + 1}-${start + chunk.length} 条失败：${e instanceof Error ? e.message : String(e)}`,
              );
              patchCrossCategory({ failed: crossCategoryState.failed + 1 });
            }
          }
          patchCrossCategory({ approved: saved });
        }

        if (crossCategoryCancelled) throw new Error('CANCELLED');
        if (aborted) {
          throw new Error('LLM 连续失败，已中止判断；已保存此前通过的结果，请检查 Ollama 后重试');
        }
        patchCrossCategory({
          running: false,
          stage: 'DONE',
          label: '完成',
          message: `采集 ${collectedItems.length} 条，硬门槛剔除 ${gatedTotal} 条，入池 ${crossCategoryState.approved} 条`,
          finished_at: new Date().toISOString(),
        });
      } catch (e) {
        const cancelled =
          crossCategoryCancelled || (e instanceof Error && e.message === 'CANCELLED');
        const text = e instanceof Error ? e.message : String(e);
        // 中断时把仍在进行中的类目标记为取消/失败，避免 UI 停留在“抓取中/筛选中”
        for (const row of crossCategoryState.categories) {
          if (row.status !== 'COLLECT' && row.status !== 'JUDGE') continue;
          patchCrossCategoryCategory(row.id, {
            status: cancelled ? 'CANCELLED' : 'FAILED',
            message: cancelled ? '已取消' : text,
          });
        }
        patchCrossCategory({
          running: false,
          stage: cancelled ? 'CANCELLED' : 'FAILED',
          label: cancelled ? '已取消' : '失败',
          message: cancelled
            ? `已取消；此前判定通过的 ${crossCategoryState.approved} 条已保存`
            : text,
          errors: cancelled ? errors : [...errors, text],
          failed: crossCategoryState.failed + (cancelled ? 0 : 1),
          finished_at: new Date().toISOString(),
        });
      }
    })();

    return crossCategoryState;
  }

  /**
   * 刷新 FastMoss 榜单页，等待可能出现的滑块验证被用户完成。
   * 仅轮询页面状态，不模拟或绕过验证；超时后保留“等待验证”状态供用户重试。
   */
  async function refreshFastMossAndAwaitVerification(): Promise<boolean> {
    const tab = await findRankingTab('FASTMOSS');
    if (!tab?.id) {
      throw Object.assign(new Error('未找到 FastMoss 榜单页，请先打开后再采集'), {
        code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
      });
    }
    rankingProgress = { ...rankingProgress, reason: 'REFRESHING_FASTMOSS' };
    await broadcastState();
    // 保留当前榜单页的站点/分类/日期，仅强制补上跨境店筛选后再刷新
    const current = await browser.tabs.get(tab.id).catch(() => null);
    if (current?.url) {
      const next = new URL(current.url);
      next.searchParams.set('is_cross_border', '1');
      next.searchParams.set('seller_type', '2');
      if (next.href !== current.url) {
        await browser.tabs.update(tab.id, { url: next.href });
      } else {
        await browser.tabs.reload(tab.id);
      }
    } else {
      await browser.tabs.reload(tab.id);
    }
    await waitTabLoaded(tab.id, 30_000);
    const ready = await awaitFastMossClear(tab.id, (reason) => {
      rankingProgress = { ...rankingProgress, reason };
    });
    if (!ready) {
      rankingProgress = {
        ...rankingProgress,
        running: false,
        done: true,
        reason: 'WAITING_VERIFICATION',
      };
      await broadcastState();
    }
    return ready;
  }

  /**
   * 轮询 FastMoss 页面验证状态，等待人工完成滑块并稳定一段时间。
   * 仅观察页面状态，不模拟或绕过验证。
   * @param tabId FastMoss 标签页
   * @param onReason 状态变化回调（用于更新对应任务的进度文案）
   */
  async function awaitFastMossClear(
    tabId: number,
    onReason: (reason: string) => void,
    shouldStop: () => boolean = () => false,
  ): Promise<boolean> {
    const startedAt = Date.now();
    let clearSince: number | null = null;
    let missingHits = 0;
    let missingSince: number | null = null;
    let reloadAttempted = false;
    let lastReason = '';
    const setReason = (reason: string) => {
      if (reason === lastReason) return;
      lastReason = reason;
      onReason(reason);
    };
    while (Date.now() - startedAt < FASTMOSS_VERIFICATION_WAIT_MS) {
      if (shouldStop()) return false;
      let state: 'CLEAR' | 'CHALLENGE' | 'ACCESS_RESTRICTED';
      try {
        state = (await sendMsg('fastmoss.checkChallenge', undefined, tabId)).state;
        missingHits = 0;
        missingSince = null;
      } catch (e) {
        if (!isMissingReceiver(e)) throw e;
        missingHits += 1;
        missingSince ??= Date.now();
        // 刷新后仍长时间无法连接页面脚本，直接失败并给出可操作提示，避免一直卡住
        if (Date.now() - missingSince > 30_000) {
          throw new Error('无法连接 FastMoss 页面脚本，请确认店铺页已打开并刷新后重试');
        }
        // 扩展重载后，已打开的 FastMoss 页面不会自动重新注入 content script；
        // 连续失联时刷新一次页面，让脚本重新注入。
        if (!reloadAttempted && missingHits >= 2) {
          reloadAttempted = true;
          setReason('REFRESHING_FASTMOSS');
          await broadcastState();
          try {
            await browser.tabs.reload(tabId);
            await waitTabLoaded(tabId, 20_000);
          } catch {
            // 页面已关闭等场景交给后续重试与超时处理
          }
        } else if (missingHits >= 6) {
          setReason('CONTENT_SCRIPT_MISSING');
          await broadcastState();
        }
        await new Promise((resolve) => setTimeout(resolve, 700));
        continue;
      }
      if (state === 'CLEAR') {
        // 要连续保持一段时间无验证，避免刷新或刚通过滑块后立即发 API 又触发挑战。
        clearSince ??= Date.now();
        if (Date.now() - clearSince < FASTMOSS_SETTLE_MS) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        setReason('');
        await broadcastState();
        return true;
      }
      clearSince = null;
      setReason('WAITING_VERIFICATION');
      await broadcastState();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return false;
  }

  /**
   * 定位或打开指定店铺的 FastMoss 页面。
   * 已打开同店铺页面时直接复用；否则优先复用其他店铺页，避免堆积标签页。
   * @param shopUrl 店铺详情页
   * @param shopId 店铺 ID
   */
  async function ensureShopTab(shopUrl: string, shopId: string): Promise<number> {
    const tabs = await browser.tabs.query({ url: ['https://www.fastmoss.com/*'] });
    const sameShop = tabs.find((t) => t.id != null && (t.url ?? '').includes(`/shop-marketing/detail/${shopId}`));
    if (sameShop?.id != null) {
      // 被 Chrome 休眠/丢弃的标签页需要重新加载，否则 content script 不可用
      const detail = await browser.tabs.get(sameShop.id).catch(() => null);
      if (detail?.discarded) {
        await browser.tabs.reload(sameShop.id);
      }
      await waitTabLoaded(sameShop.id);
      return sameShop.id;
    }
    const anyShop = tabs.find((t) => t.id != null && /shop-marketing\/detail\//.test(t.url ?? ''));
    if (anyShop?.id != null) {
      await browser.tabs.update(anyShop.id, { url: shopUrl });
      await waitTabLoaded(anyShop.id, 30_000);
      return anyShop.id;
    }
    // 设为前台标签页，避免后台标签被浏览器冻结导致 content script 不注入
    const created = await browser.tabs.create({ url: shopUrl, active: true });
    if (created.id == null) {
      throw Object.assign(new Error('打开 FastMoss 店铺页面失败'), {
        code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
      });
    }
    await waitTabLoaded(created.id, 30_000);
    return created.id;
  }

  /** FastMoss 店铺搜索类目缓存时长 */
  const SHOP_SEARCH_CATEGORY_TTL_MS = 24 * 60 * 60 * 1000;

  /**
   * 构造 FastMoss 商家搜索页地址（打开新标签页时沿用筛选条件）
   * @param sellerType 店铺类型（1 本土 / 2 跨境）
   * @param l1Cid 一级类目 ID
   */
  function shopSearchUrl(sellerType: number, l1Cid: string): string {
    const params = new URLSearchParams({
      seller_type: String(sellerType),
      page: '1',
      l1_cid: l1Cid,
      pagesize: '10',
    });
    return `https://www.fastmoss.com/zh/shop-marketing/search?${params.toString()}`;
  }

  /**
   * 定位一个可用于调用 FastMoss 接口的标签页。
   * 优先复用商家搜索页，其次任意 FastMoss 页（保留登录态）；都没有时新开商家搜索页。
   * @param url 新开标签页时的地址
   */
  async function ensureFastMossApiTab(url: string): Promise<number> {
    const tabs = await browser.tabs.query({
      url: ['https://www.fastmoss.com/*', 'https://*.fastmoss.com/*'],
    });
    const usable = tabs.filter((t) => t.id != null);
    // 只复用商家搜索页；没有时新开，避免把用户的店铺详情页导航走
    const pick = usable.find((t) => /\/shop-marketing\/search/i.test(t.url ?? ''));
    if (pick?.id != null) {
      const detail = await browser.tabs.get(pick.id).catch(() => null);
      if (detail?.discarded) await browser.tabs.reload(pick.id);
      await waitTabLoaded(pick.id, 30_000);
      return pick.id;
    }
    const created = await browser.tabs.create({ url, active: false });
    if (created.id == null) {
      throw Object.assign(new Error('打开 FastMoss 商家搜索页失败'), {
        code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
      });
    }
    await waitTabLoaded(created.id, 30_000);
    return created.id;
  }

  /**
   * 确保存在一个可用于发起妙手同源请求的标签页：
   * 优先复用商机页，其次任意妙手页；没有则后台新开商机页。
   * 被 Chrome 丢弃（discarded）或未加载完成的标签会先恢复。
   */
  async function ensureErpTab(): Promise<number> {
    const tabs = await browser.tabs.query({ url: ['https://erp.91miaoshou.com/*'] });
    const usable = tabs.filter((tab) => tab.id != null);
    const preferred = usable.find((tab) => (tab.url ?? '').includes('/tiktok/item/opportunity/'))
      ?? usable[0];
    if (preferred?.id != null) {
      const detail = await browser.tabs.get(preferred.id).catch(() => null);
      if (detail) {
        if (detail.discarded) await browser.tabs.reload(preferred.id).catch(() => undefined);
        if (detail.discarded || detail.status !== 'complete') {
          await waitTabLoaded(preferred.id, 20_000);
        }
        return preferred.id;
      }
    }
    const created = await browser.tabs.create({ url: MIAOSHOU_OPPORTUNITY_URL, active: false });
    if (created.id == null) {
      throw Object.assign(new Error('打开妙手商机页失败，请确认已登录妙手 ERP'), {
        code: 'ERP_TAB_UNAVAILABLE',
      });
    }
    await waitTabLoaded(created.id, 30_000);
    return created.id;
  }

  /**
   * 在妙手页面内执行同源请求（scripting 注入，携带页面登录 Cookie）
   * 标签导航/被丢弃导致注入失败时刷新标签后重试一次。
   * @param req 请求参数
   */
  async function erpFetchViaTab(req: ErpBridgeRequest): Promise<ErpBridgeResult> {
    const run = async (): Promise<ErpBridgeResult> => {
      const tabId = await ensureErpTab();
      const results = await browser.scripting.executeScript({
        target: { tabId },
        func: fetchInErpPage,
        args: [req],
      });
      const result = results[0]?.result as ErpBridgeResult | undefined;
      if (!result) throw new Error('妙手页面请求未返回结果');
      return result;
    };
    try {
      return await run();
    } catch (firstError) {
      const tabs = await browser.tabs
        .query({ url: ['https://erp.91miaoshou.com/*'] })
        .catch(() => []);
      const tabId = tabs.find((tab) => tab.id != null)?.id;
      if (tabId == null) throw firstError;
      await browser.tabs.reload(tabId).catch(() => undefined);
      await waitTabLoaded(tabId, 20_000).catch(() => undefined);
      return run();
    }
  }

  /** 提报结果回传队列（IndexedDB → 服务端台账，懒初始化） */
  let submissionOutboxRef: SubmissionOutbox | null = null;

  /**
   * 妙手内部接口客户端：按写入头策略复用
   *
   * 1 QPS 限速器与审计缓冲挂在实例上，若每次 ERP 操作都新建实例，
   * 连续读取不会真正限速，审计也会被逐次丢弃。
   */
  let miaoshouClientRegistry: ((mode: 'none' | 'replay') => MiaoshouWebClient) | null = null;

  /**
   * 取得当前策略对应的妙手客户端
   * @param mode 写入头策略
   */
  function miaoshouWebClient(mode: 'none' | 'replay'): MiaoshouWebClient {
    if (!miaoshouClientRegistry) {
      miaoshouClientRegistry = createMiaoshouClientRegistry(
        (policy) =>
          new MiaoshouWebClient({
            transport: new BackgroundBridgeTransport(erpFetchViaTab),
            headerPolicy: policy,
          }),
      );
    }
    return miaoshouClientRegistry(mode);
  }

  /**
   * 取得提报回传队列实例
   */
  function submissionOutbox(): SubmissionOutbox {
    if (!submissionOutboxRef) {
      submissionOutboxRef = new SubmissionOutbox({
        store: createIndexedDbOutboxStore(),
        send: async (items) => {
          await getApi().upsertOpportunitySubmissionsBatch(items);
        },
        onError: (e) => {
          void dlog('miaoshou', '提报台账回传失败，保留在 outbox', {
            error: (e as Error)?.message ?? String(e),
          });
        },
      });
    }
    return submissionOutboxRef;
  }

  /** 内容脚本就绪等待上限：扩展重载/页面刷新后 FastMoss SPA 注入需要时间 */
  const CONTENT_SCRIPT_READY_TIMEOUT_MS = 20_000;  /**
   * 等待标签页内容脚本恢复响应：仅对「接收端不存在」重试，其他错误立即抛出。
   * 扩展重载后旧 content script 会失效，刷新后的新脚本需要时间注入，
   * 固定次数短重试会在页面加载完成前放弃并暴露底层的英文连接错误。
   * @param send 实际发送函数
   * @param timeoutMs 总等待上限
   */
  async function retryMissingReceiver<T>(
    send: () => Promise<T>,
    timeoutMs = CONTENT_SCRIPT_READY_TIMEOUT_MS,
  ): Promise<T> {
    const start = Date.now();
    let lastError: unknown;
    for (;;) {
      try {
        return await send();
      } catch (e) {
        if (!isMissingReceiver(e)) throw e;
        lastError = e;
        if (Date.now() - start >= timeoutMs) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw new Error(
      `FastMoss 页面脚本未就绪，请刷新 FastMoss 页面后重试（${(lastError as Error)?.message ?? lastError}）`,
    );
  }

  /**
   * 单次检查 FastMoss 人机验证：有验证就让用户先完成，不做长轮询等待。
   * @param tabId FastMoss 标签页
   */
  async function assertFastMossClear(tabId: number): Promise<void> {
    const check = (): Promise<{ state: 'CLEAR' | 'CHALLENGE' | 'ACCESS_RESTRICTED' }> =>
      sendMsg('fastmoss.checkChallenge', undefined, tabId);
    let state: 'CLEAR' | 'CHALLENGE' | 'ACCESS_RESTRICTED';
    try {
      state = (await check()).state;
    } catch (e) {
      if (!isMissingReceiver(e)) throw e;
      // 扩展重载后已打开的 FastMoss 页不会自动重注入 content script，刷新后等待新脚本就绪
      await browser.tabs.reload(tabId).catch(() => undefined);
      state = (await retryMissingReceiver(check)).state;
    }
    if (state !== 'CLEAR') {
      throw new Error('FastMoss 页面存在人机验证，请先在 FastMoss 页面完成验证后重试');
    }
  }

  /**
   * 读取站点一级类目并缓存 24 小时
   * @param region 站点（两位国家代码）
   */
  async function loadShopSearchCategories(
    region: string,
  ): Promise<{ items: ShopSearchCategory[]; cached: boolean }> {
    const key = region.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(key)) throw new Error('站点需为两位国家代码，如 MX/US');
    const cache = await storageGet('fastmoss_shop_search_categories');
    const hit = cache[key];
    if (
      hit &&
      hit.items.length &&
      Date.now() - Date.parse(hit.fetched_at) < SHOP_SEARCH_CATEGORY_TTL_MS
    ) {
      return { items: hit.items, cached: true };
    }
    const tabId = await ensureFastMossApiTab(shopSearchUrl(2, '10'));
    await assertFastMossClear(tabId);
    const response = await sendToFastMossTab(tabId, { path: buildShopCategoryPath(key) });
    const items = extractShopCategories(response);
    if (!items.length) throw new Error('未能读取 FastMoss 类目列表，请确认 FastMoss 页面已加载后重试');
    await storageSet('fastmoss_shop_search_categories', {
      ...cache,
      [key]: { items, fetched_at: new Date().toISOString() },
    });
    return { items, cached: false };
  }

  /**
   * 同步站点 FastMoss 一级/二级类目树到服务端，供 TK 类目映射使用。
   * 类目树变化不频繁，同一会话内只同步一次。
   */
  let fastmossCategorySyncedRegion = '';
  async function syncFastMossCategoryTree(region: string): Promise<number> {
    const key = region.trim().toUpperCase();
    if (fastmossCategorySyncedRegion === key) return 0;
    const tabId = await ensureFastMossApiTab(shopSearchUrl(2, '10'));
    await assertFastMossClear(tabId);
    const response = await sendToFastMossTab(tabId, { path: buildShopCategoryPath(key) });
    const categories = extractShopCategoryTree(response);
    if (!categories.length) {
      throw new Error('未能读取 FastMoss 类目树，请确认 FastMoss 页面已加载后重试');
    }
    const result = await getApi().syncFastmossCategories({ region: key, categories });
    fastmossCategorySyncedRegion = key;
    return result.upserted;
  }

  /**
   * 同步指定类目的商家列表（只读）：逐页请求并按店铺 ID 去重。
   * 某页失败时保留已取数据并返回警告，不自动加入对标店铺。
   * @param input 站点、店铺类型、一级类目与页数
   */
  async function syncShopSearch(input: {
    region: string;
    seller_type: ShopSearchSellerType;
    l1_cid: string;
    pages: number;
  }): Promise<{ items: ShopSearchItem[]; total: number | null; warnings: string[] }> {
    const region = input.region.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(region)) throw new Error('站点需为两位国家代码，如 MX/US');
    const l1Cid = input.l1_cid.trim();
    if (!/^\d+$/.test(l1Cid)) throw new Error('请输入有效的类目 ID');
    const sellerType: ShopSearchSellerType = input.seller_type === 1 ? 1 : 2;
    const pages = clampShopSearchPages(input.pages);

    const tabId = await ensureFastMossApiTab(shopSearchUrl(sellerType, l1Cid));
    await assertFastMossClear(tabId);

    const seen = new Set<string>();
    const items: ShopSearchItem[] = [];
    const warnings: string[] = [];
    let total: number | null = null;

    // 页面筛选不会跟随 URL，主动把「卖家类型」切到跨境店
    const sellerTypeLabel = sellerType === 2 ? '跨境店' : '本土店';
    const switchSellerType = async (): Promise<{
      applied: boolean;
      current: string;
      diagnostics?: string;
    }> => {
      try {
        return await sendMsg('fastmoss.setShopSellerType', { label: sellerTypeLabel }, tabId);
      } catch (e) {
        if (!isMissingReceiver(e)) throw e;
        await browser.tabs.reload(tabId).catch(() => undefined);
        return retryMissingReceiver(() =>
          sendMsg('fastmoss.setShopSellerType', { label: sellerTypeLabel }, tabId),
        );
      }
    };
    const sellerTypeSwitch = await switchSellerType().catch((e) => ({
      applied: false,
      current: e instanceof Error ? e.message : String(e),
      diagnostics: '设置卖家类型失败',
    }));
    if (!sellerTypeSwitch.applied) {
      warnings.push(
        `未能自动切换卖家类型为${sellerTypeLabel}${sellerTypeSwitch.diagnostics ? `（${sellerTypeSwitch.diagnostics}）` : ''}，本次结果可能包含其他类型店铺`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (let page = 1; page <= pages; page++) {
      try {
        const response = await sendToFastMossTab(tabId, {
          path: buildShopSearchPath({ page, region, sellerType, l1CategoryId: l1Cid }),
        });
        const parsed = extractShopSearchPage(response, region, sellerType);
        if (parsed.total != null) total = parsed.total;
        let added = 0;
        for (const item of parsed.items) {
          if (seen.has(item.shop_id)) continue;
          seen.add(item.shop_id);
          items.push(item);
          added += 1;
        }
        if (!parsed.items.length) {
          // 带诊断信息，便于区分真实空结果与接口结构变化/风控
          warnings.push(`第 ${page} 页未解析到商家（${describeShopSearchPayload(response)}）`);
        }
        // 空页或整页重复说明已到结果末尾，提前结束
        if (!parsed.items.length || added === 0) break;
        if (total != null && items.length >= total) break;
      } catch (e) {
        warnings.push(`第 ${page} 页：${e instanceof Error ? e.message : String(e)}`);
        break;
      }
      if (page < pages) {
        await new Promise((r) => setTimeout(r, 700 + Math.random() * 600));
      }
    }
    if (!items.length) {
      // 风控验证会让接口返回非预期内容，优先给出可操作的提示
      const state = await sendMsg('fastmoss.checkChallenge', undefined, tabId)
        .then((r) => r.state)
        .catch(() => null);
      void dlog('background', '类目商家同步未取到商家', {
        region,
        sellerType,
        l1Cid,
        pages,
        state,
        warnings,
      });
      if (state === 'CHALLENGE' || state === 'ACCESS_RESTRICTED') {
        throw new Error('FastMoss 页面触发了人机验证/访问限制，请先在该标签页完成验证后重试');
      }
      throw new Error(
        warnings[0] ? `未同步到商家：${warnings[0]}` : '未同步到商家，请检查类目、店铺类型与站点',
      );
    }
    // 供店铺采集页复用最近一次结果；类目名优先取已有缓存
    const categories = await storageGet('fastmoss_shop_search_categories');
    const categoryName = categories[region]?.items.find((c) => c.id === l1Cid)?.name;
    const lastSync: ShopSearchLastSync = {
      items,
      total,
      warnings,
      filters: {
        region,
        seller_type: sellerType,
        l1_cid: l1Cid,
        pages,
        ...(categoryName ? { category_name: categoryName } : {}),
      },
      fetched_at: new Date().toISOString(),
    };
    await storageSet('fastmoss_shop_search_last', lastSync);
    // 同步结果一并写入店铺库（类型为商家搜索口径映射，采集命中后会按店铺详情核实）
    await syncSearchShopsToLibrary(items);
    void dlog('background', '类目商家同步完成', {
      region,
      sellerType,
      l1Cid,
      pages,
      count: items.length,
      warnings: warnings.length,
    });
    return { items, total, warnings };
  }

  /** 单店采集结果（批量队列据此汇总成功/失败） */
  interface ShopCollectResult {
    shopId: string;
    shopName: string;
    uploaded: number;
    reason: string;
    snapshotId?: string;
  }

  /** 正常走完（不代表失败）的采集结束原因 */
  const SHOP_COLLECT_DONE_REASONS = new Set(['COMPLETED', 'NO_MORE_PAGES', 'NO_MORE_DATA']);
  /** 需要人工处理后重试的结束原因：批量队列遇到时停止后续店铺 */
  const SHOP_COLLECT_ABORT_REASONS = new Set([
    'WAITING_VERIFICATION',
    'CONTENT_SCRIPT_MISSING',
    'PERMISSION_LIMIT',
  ]);

  /**
   * 用榜单商品补种子商品库（product_id → 店铺类型）。
   * 榜单商品已带 seller_id 且已完成店铺类型校验，后续同款商品可直接命中。
   * @param entries 已通过店铺校验的榜单商品
   */
  async function seedProductShopCache(entries: ProductRankingEntry[]): Promise<void> {
    if (!entries.length) return;
    try {
      const cache = await storageGet('fastmoss_product_shop_cache');
      const now = new Date().toISOString();
      let changed = false;
      for (const entry of entries) {
        const shopId = entry.shop?.id;
        const sellerType = parseShopType(entry.raw_excerpt?.seller_type);
        const productId = entry.external_product_id;
        if (!shopId || sellerType === undefined || !productId) continue;
        if (cache[productId]) continue;
        cache[productId] = {
          product_id: productId,
          shop_id: shopId,
          shop_name: entry.shop?.name,
          region: entry.region,
          seller_type: sellerType,
          updated_at: now,
        };
        changed = true;
      }
      if (changed) await storageSet('fastmoss_product_shop_cache', cache);
    } catch {
      // 商品库缓存失败不影响采集
    }
  }

  /** 写入店铺信息缓存（按 seller_id 覆盖，供「店铺库」页面展示） */
  async function upsertShopCache(entry: FastMossShopCacheEntry): Promise<void> {
    try {
      const cache = await storageGet('fastmoss_shop_cache');
      const prev = cache[entry.shop_id];
      // 已存在且关键字段未变化：跳过写入，避免同一店铺反复覆盖（updated_at 抖动）
      if (
        prev
        && prev.seller_type === entry.seller_type
        && (prev.shop_name ?? '') === (entry.shop_name ?? '')
        && (prev.shop_avatar ?? '') === (entry.shop_avatar ?? '')
        && (prev.region ?? '') === (entry.region ?? '')
        && prev.source === entry.source
      ) {
        return;
      }
      await storageSet('fastmoss_shop_cache', { ...cache, [entry.shop_id]: entry });
      // 本地写入成功后异步推送到服务端；失败静默，由店铺库页面全量补传兜底
      void pushShopLibrary([entry]);
    } catch {
      // 缓存失败不影响采集本身
    }
  }

  /**
   * 把店铺库条目推送到服务端（批量 upsert）。
   * 服务端不可用时静默失败：本地缓存仍然可用，店铺库页面打开时会全量补传。
   * @param entries 需要同步的店铺条目
   */
  async function pushShopLibrary(entries: FastMossShopCacheEntry[]): Promise<void> {
    if (!entries.length) return;
    try {
      await getApi().upsertShopLibraryBatch(
        entries.map((entry) => ({
          shop_id: entry.shop_id,
          shop_name: entry.shop_name,
          shop_avatar: entry.shop_avatar,
          region: entry.region,
          seller_type: entry.seller_type,
          source: entry.source ?? 'fastmoss',
        })),
      );
    } catch {
      // 服务端不可用不阻塞采集
    }
  }

  /** 商品店铺缓存预热有效期（24 小时） */
  const PRODUCT_SHOP_MAP_TTL_MS = 24 * 60 * 60 * 1000;

  /**
   * 从服务端预热商品→店铺类型缓存。
   * 本地缓存为空或超过 24 小时才请求，拉取后合并写回；失败沿用本地缓存。
   */
  async function ensureProductShopMapLoaded(): Promise<void> {
    try {
      const last = await storageGet('fastmoss_product_shop_cache_at');
      if (last && Date.now() - last < PRODUCT_SHOP_MAP_TTL_MS) return;
      const res = await getApi().listProductShopMap({ limit: 5000 });
      if (res.items.length) {
        const cache = await storageGet('fastmoss_product_shop_cache');
        const now = new Date().toISOString();
        let changed = false;
        for (const item of res.items) {
          if (!item.product_id || !item.shop_id) continue;
          const prev = cache[item.product_id];
          if (prev && prev.shop_id === item.shop_id && prev.seller_type === item.seller_type) {
            continue;
          }
          cache[item.product_id] = {
            product_id: item.product_id,
            shop_id: item.shop_id,
            shop_name: item.shop_name,
            region: item.region,
            seller_type: item.seller_type,
            updated_at: now,
          };
          changed = true;
        }
        if (changed) await storageSet('fastmoss_product_shop_cache', cache);
      }
      await storageSet('fastmoss_product_shop_cache_at', Date.now());
    } catch {
      // 服务端不可用时沿用本地商品缓存
    }
  }

  /**
   * 把「对标店铺」列表同步进店铺库，便于统一查看与复用。
   *
   * 服务端 watchlist 的 seller_type 口径是 1 本土 / 2 跨境，而店铺库使用
   * FastMoss 的 1 全托管 / 2 本土 / 3 跨境，因此按 1→2、2→3 映射。
   * 已存在的店铺保留其 FastMoss 真实类型，不被 watchlist 推断值覆盖。
   * @param items 对标/目标店铺列表
   */
  async function syncWatchlistShopsToLibrary(items: SelectionWatchlistShop[]): Promise<void> {
    if (!items?.length) return;
    try {
      const cache = await storageGet('fastmoss_shop_cache');
      const added: FastMossShopCacheEntry[] = [];
      for (const item of items) {
        const shopId = String(item.fastmoss_shop_id || item.shop_id || '').trim();
        // 店铺库以 FastMoss 数字店铺 ID 为键，非数字 ID（如同步结果的别名）跳过
        if (!/^\d{5,}$/.test(shopId)) continue;
        if (cache[shopId]) continue;
        const entry: FastMossShopCacheEntry = {
          shop_id: shopId,
          shop_name: item.shop_name || undefined,
          region: item.region || undefined,
          seller_type: item.seller_type === 1 ? 2 : 3,
          updated_at: item.created_at || new Date().toISOString(),
          // 标记来源：采集命中后会重新走店铺详情核实并覆盖为真实类型
          source: 'watchlist',
        };
        cache[shopId] = entry;
        added.push(entry);
      }
      if (added.length) {
        await storageSet('fastmoss_shop_cache', cache);
        void pushShopLibrary(added);
      }
    } catch {
      // 店铺库同步失败不影响对标店铺本身
    }
  }

  /**
   * 把「类目商家同步」结果写入店铺库。
   *
   * 商家搜索口径 1=本土 / 2=跨境，而店铺库使用 FastMoss 的
   * 1=全托管 / 2=本土 / 3=跨境，因此按 1→2、2→3 映射。
   * 标记 source=watchlist（推断值），采集命中后会重新核实为真实类型；
   * 店铺库已有的记录不覆盖。
   * @param items 商家同步结果
   */
  async function syncSearchShopsToLibrary(items: ShopSearchItem[]): Promise<void> {
    if (!items?.length) return;
    try {
      const cache = await storageGet('fastmoss_shop_cache');
      const added: FastMossShopCacheEntry[] = [];
      for (const item of items) {
        const shopId = String(item.shop_id || '').trim();
        if (!/^\d{5,}$/.test(shopId) || cache[shopId]) continue;
        const entry: FastMossShopCacheEntry = {
          shop_id: shopId,
          shop_name: item.shop_name || undefined,
          shop_avatar: item.avatar || undefined,
          region: item.region || undefined,
          seller_type: item.seller_type === 1 ? 2 : 3,
          updated_at: new Date().toISOString(),
          source: 'watchlist',
        };
        cache[shopId] = entry;
        added.push(entry);
      }
      if (added.length) {
        await storageSet('fastmoss_shop_cache', cache);
        void pushShopLibrary(added);
      }
    } catch {
      // 店铺库写入失败不影响同步结果本身
    }
  }

  /**
   * 榜单商品店铺补全：商品所属店铺不在店铺库时，按店铺详情接口补抓并缓存；
   * 最终只保留跨境店（seller_type=3）商品，写死口径不依赖榜单筛选条件。
   *
   * 店铺解析接口异常（风控/登录失效/网络）时停止继续补抓，此时对未解析到的
   * 商品退回榜单原始 is_cross_border 标记兜底，避免整批数据全部丢失。
   * @param entries 榜单商品
   * @param transport FastMoss 页面桥传输层
   * @param shouldStop 取消检查
   */
  async function ensureRankingShopsInLibrary(
    entries: ProductRankingEntry[],
    transport: FastMossTransport,
    shouldStop?: () => boolean,
  ): Promise<ProductRankingEntry[]> {
    const initial = await storageGet('fastmoss_shop_cache');
    const resolver = createShopTypeResolver(
      (path) => transport.request({ path, params: {}, method: 'GET' }),
      initial,
      { shouldStop },
    );
    const shopIds = Array.from(
      new Set(
        entries
          .map((entry) => entry.shop?.id)
          .filter((id): id is string => !!id && /^\d{5,}$/.test(id)),
      ),
    );
    for (const shopId of shopIds) {
      if (shouldStop?.()) break;
      const cached = initial[shopId];
      await resolver.resolveShop(shopId);
      // 仅对实际发起网络请求的店铺降低请求频率
      if (!cached) {
        await new Promise((resolve) => setTimeout(resolve, 250 + Math.random() * 300));
      }
    }
    const snapshot = resolver.snapshot();
    if (snapshot.changed) {
      const changedShops = Object.values(snapshot.cache).filter((item) => {
        const prev = initial[item.shop_id];
        return !prev || prev.seller_type !== item.seller_type || prev.updated_at !== item.updated_at;
      });
      await storageSet('fastmoss_shop_cache', snapshot.cache).catch(() => undefined);
      void pushShopLibrary(changedShops);
    }

    const kept: ProductRankingEntry[] = [];
    for (const entry of entries) {
      const shopId = entry.shop?.id;
      const info = shopId ? snapshot.cache[shopId] : undefined;
      if (info) {
        if (info.seller_type !== 3) continue;
        entry.shop = { id: info.shop_id, name: entry.shop?.name ?? info.shop_name };
        entry.raw_excerpt = { ...(entry.raw_excerpt ?? {}), seller_type: info.seller_type };
        kept.push(entry);
        continue;
      }
      // 未能解析店铺：仅保留榜单明确标记为跨境店的条目，并补写 seller_type=3，
      // 保证后续商品入库与跨类目池列表过滤口径一致（只展示跨境店）。
      if (String(entry.raw_excerpt?.is_cross_border ?? '') === '1') {
        entry.raw_excerpt = { ...(entry.raw_excerpt ?? {}), seller_type: 3 };
        kept.push(entry);
      }
    }
    // 过滤后重新编号，避免名次出现空洞
    kept.forEach((entry, index) => {
      entry.rank_position = index + 1;
    });
    return kept;
  }

  /**
   * 以 FastMoss 店铺详情接口为准校验店铺类型。
   * 不依赖榜单/商家同步列表的筛选条件（is_cross_border、seller_type），
   * 避免筛选条件失效时把本土店当成跨境店。
   * @param tabId 已打开且通过验证的 FastMoss 店铺页标签
   * @param shopId 店铺 ID（seller_id）
   */
  async function verifyShopType(
    tabId: number,
    shopId: string,
  ): Promise<{
    status: 'CROSS_BORDER' | 'NOT_CROSS_BORDER' | 'BLOCKED' | 'UNKNOWN';
    reason?: string;
    entry?: FastMossShopCacheEntry;
  }> {
    let payload: unknown;
    try {
      payload = await sendToFastMossTab(tabId, {
        path: `/api/shop/v3/base?id=${encodeURIComponent(shopId)}`,
      });
    } catch {
      return { status: 'UNKNOWN' };
    }
    if (isRiskBlocked(payload)) return { status: 'BLOCKED', reason: 'WAITING_VERIFICATION' };
    if (isAuthRequired(payload)) return { status: 'BLOCKED', reason: 'PERMISSION_LIMIT' };
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { status: 'UNKNOWN' };
    }
    const data = (payload as Record<string, unknown>).data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { status: 'UNKNOWN' };
    const record = data as Record<string, unknown>;
    const sellerType = parseShopType(record.is_cross_board);
    if (sellerType === undefined) return { status: 'UNKNOWN' };

    const entry: FastMossShopCacheEntry = {
      shop_id: String(record.seller_id ?? shopId),
      shop_name: typeof record.shop_name === 'string' ? record.shop_name : undefined,
      shop_avatar: typeof record.shop_avatar === 'string' ? record.shop_avatar : undefined,
      region: typeof record.region === 'string' ? record.region : undefined,
      seller_type: sellerType,
      updated_at: new Date().toISOString(),
      source: 'fastmoss',
    };
    await upsertShopCache(entry);
    return {
      status: isCrossBoardShopType(sellerType) ? 'CROSS_BORDER' : 'NOT_CROSS_BORDER',
      entry,
    };
  }

  /**
   * 执行单店商品抓取：打开店铺页 → 分页调用 /api/shop/v3/goods → 保存为快照
   * 每次调用都会创建新快照，不覆盖历史；无商品时不创建空快照。
   * 调用方需先完成占用检查并初始化 shopProgress。
   * @param input 店铺链接与排序维度
   */
  async function collectShopProducts(input: { shop_url: string; sort: ShopSortKey }): Promise<ShopCollectResult> {
    const target = parseShopTarget(input.shop_url);
    const sortLabel = SHOP_SORT_OPTIONS.find((o) => o.value === input.sort)?.label ?? input.sort;
    const pageSize = 10;

    let snapshotId: string | undefined;
    let uploaded = 0;
    let skipped = 0;
    let reason = 'UNKNOWN';
    let uploadFailed = false;
    try {
      const tabId = await ensureShopTab(target.shopUrl, target.shopId);
      const ready = await awaitFastMossClear(tabId, (nextReason) => {
        shopProgress = { ...shopProgress, reason: nextReason };
      });
      if (!ready) {
        const timeoutReason = shopProgress.reason === 'WAITING_VERIFICATION'
          ? 'WAITING_VERIFICATION'
          : 'CONTENT_SCRIPT_MISSING';
        shopProgress = { ...shopProgress, running: false, done: true, reason: timeoutReason };
        await broadcastState();
        return { shopId: target.shopId, shopName: shopProgress.shop_name, uploaded: 0, reason: timeoutReason };
      }

      // 以店铺详情为准校验类型：只有跨境店才继续采集商品
      const shopCheck = await verifyShopType(tabId, target.shopId);
      if (shopCheck.status !== 'CROSS_BORDER') {
        const reason = shopCheck.status === 'BLOCKED'
          ? (shopCheck.reason ?? 'WAITING_VERIFICATION')
          : shopCheck.status === 'NOT_CROSS_BORDER'
            ? `NOT_CROSS_BORDER:${shopTypeLabel(shopCheck.entry?.seller_type)}`
            : 'SHOP_TYPE_UNKNOWN';
        shopProgress = {
          ...shopProgress,
          running: false,
          done: true,
          shop_name: shopCheck.entry?.shop_name ?? shopProgress.shop_name,
          reason,
        };
        await broadcastState();
        return {
          shopId: target.shopId,
          shopName: shopCheck.entry?.shop_name ?? '',
          uploaded: 0,
          reason,
        };
      }
      shopProgress = {
        ...shopProgress,
        shop_name: shopCheck.entry?.shop_name ?? shopProgress.shop_name,
      };
      await broadcastState();

      let page = 1;
      let total: number | null = null;
      let collectedRaw = 0;
      let region = '';
      while (page <= 300) {
        if (shopCancelled) {
          reason = 'CANCELLED';
          break;
        }
        const response = await sendToFastMossTab(tabId, {
          path: buildShopGoodsPath(target.shopId, page, pageSize, input.sort),
        });
        const { items, total: pageTotal } = extractShopGoodsPage(response);
        if (pageTotal != null && pageTotal >= 0) total = pageTotal;
        if (items.length === 0) {
          reason = total == null ? 'NO_MORE_DATA' : 'NO_MORE_PAGES';
          break;
        }
        collectedRaw += items.length;
        const onSaleItems = items.filter(isOnSale);
        skipped += items.length - onSaleItems.length;
        if (!snapshotId) {
          const sample = onSaleItems[0] ?? items[0]!;
          region = String(sample.region ?? 'MX');
          const shopInfo =
            sample.shop_info && typeof sample.shop_info === 'object'
              ? (sample.shop_info as Record<string, unknown>)
              : null;
          const shopName = shopCheck.entry?.shop_name
            || String(sample.shop_name ?? shopInfo?.name ?? '');
          const snapshot = await getApi().createShopSnapshot({
            region,
            filter_json: {
              shop_id: target.shopId,
              shop_name: shopName,
              shop_url: target.shopUrl,
              // 店铺类型来自店铺详情校验（1=全托管 2=本土 3=跨境）
              seller_type: shopCheck.entry?.seller_type,
              sort: input.sort,
              sort_label: sortLabel,
              d_type: 7,
              date_type: -1,
              pagesize: pageSize,
              total,
            },
            request_id: crypto.randomUUID(),
          });
          snapshotId = snapshot.snapshot_id;
          shopProgress = { ...shopProgress, shop_name: shopName, total, snapshot_id: snapshotId };
          await broadcastState();
        }
        const entries = onSaleItems.map((item, index) =>
          normalizeShopItem(item, region, uploaded + index + 1),
        );
        for (let i = 0; i < entries.length; i += 50) {
          const chunk = entries.slice(i, i + 50).map(toRemoteEntry);
          try {
            await getApi().upsertSnapshotEntries(snapshotId, chunk, crypto.randomUUID());
            uploaded += chunk.length;
          } catch {
            uploadFailed = true;
            break;
          }
        }
        shopProgress = { ...shopProgress, page, fetched: uploaded, total, skipped };
        await broadcastState();
        if (uploadFailed) {
          reason = 'UPLOAD_PARTIAL';
          break;
        }
        if (total != null && collectedRaw >= total) {
          reason = 'COMPLETED';
          break;
        }
        // 接口若对 pagesize 有上限，按实际返回条数推算是否已到末页
        if (total != null && items.length < pageSize && page * Math.max(items.length, 1) >= total) {
          reason = 'NO_MORE_PAGES';
          break;
        }
        page += 1;
        // 控制请求节奏，降低触发风控的概率
        await new Promise((resolve) => setTimeout(resolve, 800 + Math.random() * 700));
      }
    } catch (e) {
      if (snapshotId) {
        await getApi().finishSnapshot(snapshotId, uploaded > 0 ? 'PARTIAL' : 'FAILED', uploaded).catch(() => undefined);
      }
      shopProgress = {
        ...shopProgress,
        running: false,
        done: true,
        reason: `FAILED: ${(e as Error).message}`,
        snapshot_id: snapshotId,
      };
      await broadcastState();
      throw e;
    }

    if (!snapshotId) {
      const emptyReason = reason === 'UNKNOWN' ? 'NO_MORE_DATA' : reason;
      shopProgress = {
        ...shopProgress,
        running: false,
        done: true,
        reason: emptyReason,
      };
      await broadcastState();
      return { shopId: target.shopId, shopName: shopProgress.shop_name, uploaded: 0, reason: emptyReason };
    }
    const finalStatus = reason === 'CANCELLED' || reason === 'UPLOAD_PARTIAL'
      ? 'PARTIAL'
      : uploaded > 0
        ? 'COMPLETED'
        : 'FAILED';
    await getApi().finishSnapshot(snapshotId, finalStatus, uploaded).catch(() => undefined);
    const finalReason = uploadFailed ? 'UPLOAD_PARTIAL' : reason;
    shopProgress = {
      ...shopProgress,
      running: false,
      done: true,
      fetched: uploaded,
      skipped,
      reason: finalReason,
      snapshot_id: snapshotId,
    };
    await broadcastState();
    void dlog('background', '店铺抓取完成', {
      shopId: target.shopId,
      snapshotId,
      uploaded,
      skipped,
      reason,
    });
    return {
      shopId: target.shopId,
      shopName: shopProgress.shop_name,
      uploaded,
      reason: finalReason,
      snapshotId,
    };
  }

  /**
   * 串行抓取多家店铺商品：一家结束（成功或失败）后自动开始下一家。
   * 单店调用时行为与旧版单店采集一致；批量时失败店铺只记录，不中断队列。
   * @param targets 已去重的店铺目标（按勾选顺序）
   * @param sort 排序维度
   */
  async function runShopCollectQueue(targets: ShopTarget[], sort: ShopSortKey): Promise<void> {
    if (!targets.length) throw new Error('请至少选择一家店铺');
    if (shopProgress.running) throw new Error('已有店铺抓取正在进行，请等待完成');
    if (rankingProgress.running) throw new Error('榜单采集正在进行，请完成后再抓取店铺');

    const batch = targets.length > 1
      ? { total: targets.length, index: 1, completed: 0, skipped: 0, failed: 0, errors: [] as string[], finished: false }
      : undefined;
    shopCancelled = false;
    shopProgress = {
      running: true,
      shop_id: targets[0]!.shopId,
      shop_name: '',
      page: 0,
      fetched: 0,
      total: null,
      skipped: 0,
      done: false,
      reason: 'REFRESHING_FASTMOSS',
      batch: batch ? { ...batch } : undefined,
    };
    await broadcastState();

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i]!;
      if (shopCancelled) break;
      if (i > 0) {
        shopProgress = {
          running: true,
          shop_id: target.shopId,
          shop_name: '',
          page: 0,
          fetched: 0,
          total: null,
          skipped: 0,
          done: false,
          reason: 'REFRESHING_FASTMOSS',
          batch: batch ? { ...batch, index: i + 1 } : undefined,
        };
        await broadcastState();
      }
      try {
        const result = await collectShopProducts({ shop_url: target.shopUrl, sort });
        if (!batch) continue;
        if (result.reason === 'CANCELLED') break;
        // 经店铺详情校验确认不是跨境店：跳过，不计失败
        if (result.reason.startsWith('NOT_CROSS_BORDER')) {
          batch.skipped = (batch.skipped ?? 0) + 1;
        } else if (SHOP_COLLECT_DONE_REASONS.has(result.reason)) {
          batch.completed += 1;
        } else {
          batch.failed += 1;
          batch.errors.push(`${result.shopName || result.shopId}：${result.reason}`);
          // 验证未完成或页面脚本失联时，后续店铺大概率同样失败，停止队列避免空等
          if (SHOP_COLLECT_ABORT_REASONS.has(result.reason)) break;
        }
      } catch (e) {
        if (!batch) throw e;
        const message = e instanceof Error ? e.message : String(e);
        batch.failed += 1;
        batch.errors.push(`${target.shopId}：${message}`);
        shopProgress = { ...shopProgress, running: false, done: true, reason: `FAILED: ${message}` };
      }
      if (batch) {
        shopProgress = { ...shopProgress, batch: { ...batch, index: i + 1 } };
        await broadcastState();
      }
    }

    if (!batch) return;
    shopProgress = {
      ...shopProgress,
      running: false,
      done: true,
      reason: shopCancelled ? 'CANCELLED' : batch.failed > 0 ? 'BATCH_PARTIAL' : 'COMPLETED',
      batch: { ...batch, index: targets.length, finished: true },
    };
    await broadcastState();
    void dlog('background', '批量店铺抓取结束', {
      total: batch.total,
      completed: batch.completed,
      failed: batch.failed,
    });
  }

  /**
   * 向 FastMoss 页面发送消息；content script 未就绪时刷新页面后重试
   * @param tabId 标签页
   * @param payload 请求体
   */
  async function sendToFastMossTab(
    tabId: number,
    payload: { path: string; params?: Record<string, string | number>; method?: 'GET' | 'POST'; body?: unknown },
  ): Promise<unknown> {
    try {
      return await sendMsg('fastmoss.fetchApi', payload, tabId);
    } catch (e) {
      if (!isMissingReceiver(e)) throw e;
      await browser.tabs.reload(tabId).catch(() => undefined);
      // 页面刷新后按条件等待内容脚本就绪，不在固定次数后放弃
      return retryMissingReceiver(() => sendMsg('fastmoss.fetchApi', payload, tabId));
    }
  }

  /**
   * 读取来源页面筛选。扩展重载后，已打开标签页可能尚未注入 content script；
   * 此处统一刷新、等待并重试，避免面板直连标签页时暴露“Receiving end”错误。
   */
  async function readRankingPageSelection(source: RankingSource): Promise<Partial<RankingQuery>> {
    const tab = source === 'ECHOTIK' ? await findEchoTikTab() : await findRankingTab(source);
    if (!tab?.id) {
      const meta = sourceMeta(source);
      throw Object.assign(new Error(`未找到 ${meta.label} 页面，请先打开 ${meta.boardUrl}`), {
        code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
      });
    }
    const read = () => source === 'ECHOTIK'
      ? sendMsg('echotik.readPageSelection', undefined, tab.id!)
      : sendMsg('fastmoss.readPageSelection', undefined, tab.id!);
    try {
      return await read();
    } catch (e) {
      if (!isMissingReceiver(e)) throw e;
      await browser.tabs.reload(tab.id).catch(() => undefined);
      return retryMissingReceiver(read);
    }
  }

  /**
   * 查找指定来源平台的标签页（元信息来自 modules/ranking/sources.ts）
   * 打分：主域 +10，榜单页 +5，保证优先选到带登录态、且已经加载榜单数据的页面
   * @param source 来源平台
   */
  async function findRankingTab(source: RankingSource): Promise<{ id?: number; url?: string } | null> {
    const meta = sourceMeta(source);
    const tabs = await browser.tabs.query({ url: meta.tabUrlPatterns });
    const candidates = tabs.filter((t) => t.id != null);
    const score = (t: { url?: string }): number => {
      const u = t.url ?? '';
      let s = 0;
      if (u.startsWith(meta.origin)) s += 10;
      // 榜单/商品列表路径（EchoTik: board/products；FastMoss: saleslist/hotlist/newProducts/search）
      if (/\/(board|rank|ranking|products|saleslist|hotlist|newProducts|search)([/?#]|$)/i.test(u)) s += 5;
      return s;
    };
    candidates.sort((a, b) => score(b) - score(a));
    return candidates[0] ?? null;
  }

  /**
   * 1688 首页以图搜图：用 CDP 派发可信事件，走「写入剪贴板 → hover 相机按钮 → 粘贴 → 点搜索」。
   * 1688 只认真实输入事件（content script 的合成事件不被接受），所以整段都在 background 用 chrome.debugger 完成。
   */

  /** 1688 首页地址（图搜入口在首页搜索框右侧的相机按钮） */
  const IMAGE_SEARCH_1688_HOME = 'https://www.1688.com/';

  /** 视口坐标点（CSS 像素） */
  interface CdpPoint {
    x: number;
    y: number;
  }

  interface CdpTarget {
    tabId: number;
  }

  /** 在页面主世界执行表达式并取回 by-value 结果；userGesture 提供瞬时用户激活（剪贴板写入需要） */
  async function cdpEval<T = unknown>(target: CdpTarget, expression: string): Promise<T | undefined> {
    const res = await browser.debugger.sendCommand(target, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    return (res as { result?: { value?: T } }).result?.value;
  }

  /** 把鼠标移动到指定视口坐标（用于 hover 展开面板） */
  async function cdpHover(target: CdpTarget, p: CdpPoint): Promise<void> {
    await browser.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: p.x,
      y: p.y,
      button: 'none',
    });
  }

  /** 点击指定视口坐标（可信鼠标按下/抬起） */
  async function cdpClick(target: CdpTarget, p: CdpPoint): Promise<void> {
    await browser.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: p.x,
      y: p.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await browser.debugger.sendCommand(target, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: p.x,
      y: p.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  }

  /** 派发粘贴快捷键（Mac 用 Cmd+V，其余用 Ctrl+V） */
  async function cdpPaste(target: CdpTarget, isMac: boolean): Promise<void> {
    const key = {
      key: 'v',
      code: 'KeyV',
      windowsVirtualKeyCode: 86,
      nativeVirtualKeyCode: isMac ? 9 : 86,
      modifiers: isMac ? 4 : 2, // 4=Meta(Cmd)，2=Ctrl
    };
    await browser.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      ...key,
    });
    await browser.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      ...key,
    });
  }

  /**
   * 在 1688 首页完成一次以图搜图（CDP 可信事件整段执行）
   * @param tabId 已打开的 1688 首页标签
   * @param contentBase64 图片字节 base64
   * @param mime 图片 mime
   * @returns 诊断信息字符串（便于排查页面改版）
   */
  async function run1688ImageSearch(
    tabId: number,
    contentBase64: string,
    mime: string,
  ): Promise<string> {
    const target: CdpTarget = { tabId };
    const { os } = await browser.runtime.getPlatformInfo();
    const isMac = os === 'mac';

    await browser.debugger.attach(target, '1.3');
    try {
      // 1) 图片写入系统剪贴板（页面主世界，userGesture 提供瞬时激活）
      const clip = await cdpEval<{ ok: boolean; error?: string }>(
        target,
        `(async () => {
          try {
            const b64 = ${JSON.stringify(contentBase64)};
            const mime = ${JSON.stringify(mime)};
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const blob = new Blob([bytes], { type: mime });
            await navigator.clipboard.write([new ClipboardItem({ [mime]: blob })]);
            return { ok: true };
          } catch (e) {
            return { ok: false, error: String(e) };
          }
        })()`,
      );
      if (!clip?.ok) {
        throw new Error(`剪贴板写入失败：${clip?.error ?? '未知原因'}`);
      }

      // 2) 发现搜索框 / 相机按钮（页面可能改版，best-effort）
      const points = await cdpEval<{
        input: CdpPoint | null;
        camera: CdpPoint | null;
      }>(
        target,
        `(() => {
          const vis = (el) => {
            if (!el || !el.isConnected) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 16 || r.height < 12) return false;
            const s = getComputedStyle(el);
            return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0.05;
          };
          const center = (el) => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          };
          const clsOf = (el) => (typeof el.getAttribute === 'function' ? (el.getAttribute('class') || '') : '');

          let input = null;
          let maxArea = 0;
          document.querySelectorAll('input, textarea').forEach((el) => {
            if (!vis(el)) return;
            const r = el.getBoundingClientRect();
            const a = r.width * r.height;
            if (a > maxArea) { maxArea = a; input = el; }
          });

          const kw = /camera|img[-_]?search|image[-_]?search|upload|\\u4ee5\\u56fe|\\u641c\\u56fe|\\u76f8\\u673a|\\u62cd\\u7167/i;
          let camera = null;
          const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], i, span, div'));
          for (const el of nodes) {
            if (!vis(el)) continue;
            const hay = clsOf(el) + ' ' + (el.id || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '');
            if (kw.test(hay)) { camera = el; break; }
          }

          return { input: input ? center(input) : null, camera: camera ? center(camera) : null };
        })()`,
      );

      // 3) hover 相机按钮，展开「以图搜图」面板
      if (points?.camera) {
        await cdpHover(target, points.camera);
        await new Promise((r) => setTimeout(r, 600));
      }

      // 4) 聚焦搜索框（面板展开后输入框仍是粘贴目标），然后粘贴
      if (points?.input) {
        await cdpClick(target, points.input);
        await new Promise((r) => setTimeout(r, 300));
      }
      await cdpPaste(target, isMac);
      await new Promise((r) => setTimeout(r, 800));

      // 5) 点击搜索 / 搜同款按钮（可信点击）
      const searchPoint = await cdpEval<CdpPoint | null>(
        target,
        `(() => {
          const texts = ['搜索', '搜同款', '找相似', '找同款', '确定', '确认', '开始搜索'];
          const vis = (el) => {
            if (!el || !el.isConnected) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 16 || r.height < 12) return false;
            const s = getComputedStyle(el);
            return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0.05;
          };
          const norm = (s) => (s || '').replace(/\\s+/g, '');
          let found = null;
          const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], div, span'));
          for (const el of nodes) {
            if (!vis(el)) continue;
            const t = norm(el.textContent);
            if (!t || t.length > 12) continue;
            if (!texts.some((x) => t === x || t.indexOf(x) === 0)) continue;
            if (Array.from(el.children).some((c) => texts.includes(norm(c.textContent)))) continue;
            found = el;
            break;
          }
          if (!found) return null;
          const r = found.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
      );
      if (searchPoint) {
        await cdpClick(target, searchPoint);
        await new Promise((r) => setTimeout(r, 500));
      }

      return JSON.stringify({
        os,
        input: points?.input ?? null,
        camera: points?.camera ?? null,
        clicked: Boolean(searchPoint),
      });
    } finally {
      await browser.debugger.detach(target).catch(() => undefined);
    }
  }

  // ---------------- 消息路由 ----------------

  /**
   * 路由 runtime.onMessage 消息到对应处理器
   * @param msg 消息信封
   * @param sender 发送者
   */
  async function routeMessage(
    msg: { type?: string; payload?: unknown },
    sender: unknown,
  ): Promise<unknown> {
    const type = msg.type as keyof MessageMap | undefined;
    if (!type) return { ok: false, error: { code: 'BAD_MESSAGE', message: '缺少消息类型' } };
    // 各 handler 由 wrapHandler<'消息类型'> 提供类型化 payload；路由表统一为弱类型签名
    const handlers: Partial<
      Record<keyof MessageMap, (payload: never, sender: unknown) => Promise<unknown>>
    > = {
      ping: wrapHandler<'ping'>(async () => ({ pong: true as const, ts: new Date().toISOString() })),
      'client.getState': wrapHandler<'client.getState'>(async () => buildPublicState()),
      // ---- 认证 Token（插件设置填写，Bearer 认证）----
      'auth.me': wrapHandler<'auth.me'>(async () => {
        const token = await storageGet('auth_token');
        if (!token) throw new ApiError(ERROR_CODES.SERVER_UNAUTHORIZED, '请先完成激活认证');
        const me = await refreshAuthIdentity();
        if (!me) throw new ApiError(ERROR_CODES.SERVER_UNAUTHORIZED, '认证会话无效，请重新激活');
        return me;
      }),
      'auth.setToken': wrapHandler<'auth.setToken'>(async (payload) => {
        const token = (payload?.token ?? '').trim();
        if (!token) throw new Error('认证 Token 不能为空');
        await storageSet('auth_token', token);
        await clearClientBinding();
        await storageSet('auth_session_id', null);
        try {
          // 设备登录：本机成为账号唯一在线设备，其他设备随即被顶下线
          const me = await loginAuthIdentity();
          await storageSet('auth_notice', null);
          await broadcastState();
          return me;
        } catch (e) {
          // 无效 token 不保留，避免界面处于无法自证的授权态
          await storageSet('auth_token', null);
          await storageSet('auth_session_id', null);
          await clearClientBinding();
          await broadcastState();
          throw e;
        }
      }),
      'auth.clear': wrapHandler<'auth.clear'>(async () => {
        // 先在服务端注销设备会话（失败不阻塞本地退出）
        await getApi().authLogout().catch(() => undefined);
        await storageSet('auth_token', null);
        await storageSet('auth_session_id', null);
        await storageSet('auth_notice', null);
        await clearClientBinding();
        await broadcastState();
        return { ok: true as const };
      }),
      'client.testConnection': wrapHandler<'client.testConnection'>(async () => {
        const t0 = Date.now();
        await getApi().me();
        return { connected: true, latency_ms: Date.now() - t0 };
      }),
      'client.updateServerUrl': wrapHandler<'client.updateServerUrl'>(async (payload) => {
        // 兼容旧消息调用，但不允许覆写内置的生产服务地址。
        void payload;
        await storageSet('server_url', FIXED_SERVER_URL);
        return { saved: true as const };
      }),
      'client.setServerEnv': wrapHandler<'client.setServerEnv'>(async (payload) => {
        // 切换环境：prod=正式 / dev=本地开发，切换后 getBaseUrl 即时生效
        const env = payload.env === 'dev' ? 'dev' : 'prod';
        await storageSet('server_env', env);
        return { saved: true as const, base_url: env === 'dev' ? DEV_SERVER_URL : FIXED_SERVER_URL };
      }),
      'plugin.checkUpdate': wrapHandler<'plugin.checkUpdate'>(async () => {
        // 手动检测必须立即请求，并把结论落盘供门禁与界面共用
        const update = await checkForceUpdate(true);
        if (!update) throw new ApiError(ERROR_CODES.SERVER_UNREACHABLE, '无法连接服务端检测更新');
        return update;
      }),
      'runner.start': wrapHandler<'runner.start'>(async (payload) => {
        await assertUpToDate();
        await getApi().batchAction(payload.batchId, 'start', { client_id: await storageGet('client_id') });
        await saveCheckpoint({ ...(await loadCheckpoint()), active_batch_id: payload.batchId, paused: false, runner_stage: 'IDLE' });
        await claimAndStart(payload.batchId);
        return { started: true as const };
      }),
      'runner.pause': wrapHandler<'runner.pause'>(async () => {
        const cp = await loadCheckpoint();
        if (cp.active_batch_id) await getApi().batchAction(cp.active_batch_id, 'pause', {}).catch(() => undefined);
        await saveCheckpoint({ ...cp, paused: true });
        return { paused: true as const };
      }),
      'runner.resume': wrapHandler<'runner.resume'>(async () => {
        await assertUpToDate();
        const cp = await loadCheckpoint();
        if (cp.active_batch_id) await getApi().batchAction(cp.active_batch_id, 'resume', {}).catch(() => undefined);
        await saveCheckpoint({ ...cp, paused: false });
        await reconcile('resume');
        return { resumed: true as const };
      }),
      'runner.cancel': wrapHandler<'runner.cancel'>(async () => {
        const cp = await loadCheckpoint();
        const activeId = cp.active_batch_id;
        if (activeId) await getApi().batchAction(activeId, 'cancel', {}).catch(() => undefined);
        await saveCheckpoint({ ...cp, active_batch_id: null, active_task_id: null, runner_stage: 'IDLE', paused: false });
        currentSm = null;
        if (activeId) await abortBatchQueue(activeId);
        return { cancelled: true as const };
      }),
      'runner.getCheckpoint': wrapHandler<'runner.getCheckpoint'>(async () => loadCheckpoint()),
      'ranking.startCollect': wrapHandler<'ranking.startCollect'>(async (payload) => {
        await assertUpToDate();
        void runRankingCollect(payload.query).catch((e) => {
          rankingProgress = { ...rankingProgress, running: false, done: true, reason: (e as Error).message };
        });
        return { snapshot_local_id: crypto.randomUUID() };
      }),
      'ranking.runPresetBatch': wrapHandler<'ranking.runPresetBatch'>(async (payload) => {
        await assertUpToDate();
        if (presetBatchProgress.running || rankingProgress.running) throw new Error('已有榜单采集正在执行');
        if (!payload.queries.length) throw new Error('请至少选择一个筛选预设');
        presetBatchProgress = { running: true, current: 0, total: payload.queries.length, completed: 0, failed: 0, errors: [] };
        void (async () => {
          for (let i = 0; i < payload.queries.length; i++) {
            presetBatchProgress = { ...presetBatchProgress, current: i + 1 };
            try {
              await runRankingCollect(withYesterdayForDailyPreset(payload.queries[i]!));
              presetBatchProgress = { ...presetBatchProgress, completed: presetBatchProgress.completed + 1 };
            } catch (e) {
              const message = e instanceof Error ? e.message : String(e);
              presetBatchProgress = {
                ...presetBatchProgress,
                failed: presetBatchProgress.failed + 1,
                // 同一原因只保留一次，便于面板直接展示失败原因
                errors: presetBatchProgress.errors.includes(message)
                  ? presetBatchProgress.errors
                  : [...presetBatchProgress.errors, message],
              };
              // 采集异常会导致 rankingProgress 停留在 running，复位后才能重试
              rankingProgress = { ...rankingProgress, running: false, done: true, reason: 'FAILED' };
            }
          }
          presetBatchProgress = { ...presetBatchProgress, running: false };
        })();
        return { started: payload.queries.length };
      }),
      'ranking.presetBatchProgress': wrapHandler<'ranking.presetBatchProgress'>(async () => presetBatchProgress),
      'rankingPreset.list': wrapHandler<'rankingPreset.list'>(async (payload) => getApi().listRankingPresets(payload.source)),
      'rankingPreset.save': wrapHandler<'rankingPreset.save'>(async (payload) => getApi().saveRankingPreset(payload.name, payload.source, payload.query as unknown as Record<string, unknown>)),
      'rankingPreset.delete': wrapHandler<'rankingPreset.delete'>(async (payload) => getApi().deleteRankingPreset(payload.preset_id)),
      'ranking.getProgress': wrapHandler<'ranking.getProgress'>(async () => rankingProgress),
      'ranking.cancelCollect': wrapHandler<'ranking.cancelCollect'>(async () => {
        rankingCancelled = true;
        return { cancelled: true as const };
      }),
      'shop.startCollect': wrapHandler<'shop.startCollect'>(async (payload) => {
        await assertUpToDate();
        // 立即校验入参，避免异步任务里才暴露链接错误
        const targets = normalizeShopTargets([payload.shop_url]);
        if (shopProgress.running) throw new Error('已有店铺抓取正在进行，请等待完成');
        void runShopCollectQueue(targets, payload.sort).catch((e) => {
          const reason = shopProgress.reason?.startsWith('FAILED')
            ? shopProgress.reason
            : `FAILED: ${(e as Error).message}`;
          shopProgress = { ...shopProgress, running: false, done: true, reason };
          void broadcastState();
        });
        return { started: true as const };
      }),
      'shop.startBatchCollect': wrapHandler<'shop.startBatchCollect'>(async (payload) => {
        await assertUpToDate();
        const targets = normalizeShopTargets(payload.shop_urls);
        if (!targets.length) throw new Error('请至少选择一家店铺');
        if (shopProgress.running) throw new Error('已有店铺抓取正在进行，请等待完成');
        void runShopCollectQueue(targets, payload.sort).catch((e) => {
          const reason = shopProgress.reason?.startsWith('FAILED')
            ? shopProgress.reason
            : `FAILED: ${(e as Error).message}`;
          shopProgress = {
            ...shopProgress,
            running: false,
            done: true,
            reason,
            batch: shopProgress.batch ? { ...shopProgress.batch, finished: true } : undefined,
          };
          void broadcastState();
        });
        return { started: true as const, total: targets.length };
      }),
      'shop.getProgress': wrapHandler<'shop.getProgress'>(async () => shopProgress),
      'shop.cancelCollect': wrapHandler<'shop.cancelCollect'>(async () => {
        shopCancelled = true;
        return { cancelled: true as const };
      }),
      'shop.verifyShopInfo': wrapHandler<'shop.verifyShopInfo'>(async (payload) => {
        await assertUpToDate();
        // 支持店铺链接或纯店铺 ID
        const target = parseShopTarget(payload.shop_url);
        if (shopProgress.running) throw new Error('已有店铺抓取正在进行，请等待完成');
        if (rankingProgress.running) throw new Error('榜单采集正在进行，请完成后再补充店铺');
        // 店铺库已核实过该店铺：直接复用，不重复打开标签页/请求/写入
        const library = await storageGet('fastmoss_shop_cache');
        const cached = library[target.shopId];
        if (cached && cached.source !== 'watchlist') {
          return {
            shop_id: cached.shop_id,
            shop_name: cached.shop_name,
            seller_type: cached.seller_type,
            cross_border: isCrossBoardShopType(cached.seller_type),
            existing: true,
          };
        }
        const tabId = await ensureShopTab(target.shopUrl, target.shopId);
        const ready = await awaitFastMossClear(tabId, () => undefined);
        if (!ready) throw new Error('FastMoss 店铺页未就绪，请先在页面完成验证后重试');
        const check = await verifyShopType(tabId, target.shopId);
        if (check.status === 'BLOCKED') {
          throw new Error(
            check.reason === 'PERMISSION_LIMIT'
              ? 'FastMoss 登录状态失效或权限不足，请登录后重试'
              : 'FastMoss 出现人机验证，请完成验证后重试',
          );
        }
        if (!check.entry || check.status === 'UNKNOWN') {
          throw new Error('无法读取店铺类型，请稍后重试');
        }
        return {
          shop_id: check.entry.shop_id,
          shop_name: check.entry.shop_name,
          seller_type: check.entry.seller_type,
          cross_border: check.status === 'CROSS_BORDER',
        };
      }),
      'shopSearch.categories': wrapHandler<'shopSearch.categories'>(async (payload) => {
        await assertUpToDate();
        return loadShopSearchCategories(payload.region);
      }),
      'shopSearch.sync': wrapHandler<'shopSearch.sync'>(async (payload) => {
        await assertUpToDate();
        // 同步会复用 FastMoss 标签页；正在采集店铺时先让采集跑完，避免请求互相干扰
        if (shopProgress.running) throw new Error('店铺采集进行中，请完成后再同步商家');
        return syncShopSearch(payload);
      }),
      'shopSearch.lastResult': wrapHandler<'shopSearch.lastResult'>(async () =>
        storageGet('fastmoss_shop_search_last')),
      'ranking.readPageSelection': wrapHandler<'ranking.readPageSelection'>(async (payload) =>
        readRankingPageSelection(payload.source)),
      'ranking.preview': wrapHandler<'ranking.preview'>(async (payload) => {
        // 预览：只抓首页并归一化，不创建远程快照（规范 §3.3 预览不持久化）
        const source = resolveSource(payload.query);
        const adapter = createRankingAdapter(source, createRankingTransports());
        const pageSelection = await adapter.readCurrentPageSelection(0);
        if (!pageSelection.region) {
          throw Object.assign(
            new Error('未能从当前页面顶部国家/站点选择器读取站点，请先在来源页面选择国家后重试'),
            { code: ERROR_CODES.RANKING_SOURCE_BAD_RESPONSE },
          );
        }
        const query = {
          ...payload.query,
          region: pageSelection.region,
          sellerType: 'cross-border' as const,
        };
        const page = await adapter.fetchRankingPage(query, undefined, 1);
        const startRank = Math.max(1, query.startRank || 1);
        const items = page.records
          .map((raw, i) => {
            try {
              return adapter.normalize(raw, query, startRank + i);
            } catch {
              return null; // 非法条目跳过（规范 §4.3）
            }
          })
          .filter((e): e is NonNullable<typeof e> => e != null);
        return { items, total: page.total, hasMore: page.hasMore };
      }),
      // ---- 数据查询类：薄透传远程 REST（类型与错误由 api client 包装） ----
      'snapshot.list': wrapHandler<'snapshot.list'>(async (payload) => getApi().listSnapshots(payload ?? {})),
      'snapshot.createFromCurrent': wrapHandler<'snapshot.createFromCurrent'>(async (payload) => {
        await assertUpToDate();
        // 按来源平台定位页面 → 读取页面筛选 → 合并覆盖项 → 复用榜单抓取流程
        const source: RankingSource = payload?.source ?? payload?.overrides?.source ?? 'ECHOTIK';
        const tab = await findRankingTab(source);
        if (!tab?.id) {
          const meta = sourceMeta(source);
          throw Object.assign(new Error(`未找到 ${meta.label} 页面，请先打开 ${meta.boardUrl}`), {
            code: ERROR_CODES.RANKING_SOURCE_OFFLINE,
          });
        }
        const selection =
          source === 'FASTMOSS'
            ? await sendMsg('fastmoss.readPageSelection', undefined, tab.id).catch(() => ({}) as Partial<RankingQuery>)
            : await sendMsg('echotik.readPageSelection', undefined, tab.id).catch(() => ({}) as Partial<RankingQuery>);
        if (!selection.region) {
          throw Object.assign(
            new Error('未能从当前页面顶部国家/站点选择器读取站点，请先在来源页面选择国家后重试'),
            { code: ERROR_CODES.RANKING_SOURCE_BAD_RESPONSE },
          );
        }
        const query: RankingQuery = {
          source,
          region: 'MX',
          rankingType: 'daily',
          rankingVariant: 'top-sold',
          startRank: 1,
          limit: 100,
          // 渠道默认分页：EchoTik 20 条/页 × 最多 5 页；FastMoss 10 条/页 × 最多 10 页
          perPage: source === 'FASTMOSS' ? 10 : 20,
          maxPages: source === 'FASTMOSS' ? 10 : 5,
          ...selection,
          ...(payload?.overrides ?? {}),
        } as RankingQuery;
        // 覆盖项不得改写页面顶部当前站点。
        query.region = selection.region;
        void runRankingCollect(query).catch((e) => {
          rankingProgress = { ...rankingProgress, running: false, done: true, reason: (e as Error).message };
        });
        return { started: true as const };
      }),
      'ranking.sources': wrapHandler<'ranking.sources'>(async () => ({
        items: Object.values(RANKING_SOURCE_META).map((m) => ({
          id: m.id,
          label: m.label,
          origin: m.origin,
          boardUrl: m.boardUrl,
          available: m.available,
          unavailableReason: m.unavailableReason,
        })),
      })),
      'echotik.getCategories': wrapHandler<'echotik.getCategories'>(async (payload) => {
        // 缓存策略：命中即用。只在 force=true 时强制刷新。
        // 之前"英文缓存强制刷新"逻辑会导致 EchoTik Tab 关掉时 fetch 失败、前端拿不到分类树。
        const cache = await storageGet('category_cache');
        if (cache && !payload?.force) {
          return { items: cache.items, cached: true, fetched_at: cache.fetched_at };
        }
        try {
          const adapter = createEchoTikAdapter(createEchoTikTransport());
          const items = await adapter.fetchCategories();
          const fetched_at = new Date().toISOString();
          await storageSet('category_cache', { items, fetched_at });
          return { items, cached: false, fetched_at };
        } catch (e) {
          if (cache?.items?.length) {
            return { items: cache.items, cached: true, fetched_at: cache.fetched_at };
          }
          throw e;
        }
      }),
      'ranking.getCategories': wrapHandler<'ranking.getCategories'>(async (payload) => {
        const source = payload.source;
        const cacheKey = source === 'FASTMOSS' ? 'fastmoss_category_cache' : 'category_cache';
        const cache = await storageGet(cacheKey);
        if (cache && !payload.force) {
          return { items: cache.items, cached: true, fetched_at: cache.fetched_at };
        }
        try {
          const adapter = createRankingAdapter(source, createRankingTransports());
          const items = await adapter.fetchCategories();
          const fetched_at = new Date().toISOString();
          await storageSet(cacheKey, { items, fetched_at });
          return { items, cached: false, fetched_at };
        } catch (e) {
          if (cache?.items?.length) return { items: cache.items, cached: true, fetched_at: cache.fetched_at };
          throw e;
        }
      }),
      'product.list': wrapHandler<'product.list'>(async (payload) => getApi().listProducts(payload ?? {})),
      'product.collectSingle': wrapHandler<'product.collectSingle'>(async (payload) =>
        collectSingleProduct(payload.external_product_id, payload.region),
      ),
      'product.collectImage': wrapHandler<'product.collectImage'>(async (payload) => {
        await assertUpToDate();
        const url = payload.source_url?.trim();
        if (!url) throw new Error('缺少图片地址');
        const resp = await fetch(url, { credentials: 'omit', cache: 'no-store' });
        if (!resp.ok) throw new Error(`图片下载失败(${resp.status})`);
        const blob = await resp.blob();
        if (!blob.size) throw new Error('图片内容为空');
        if (blob.size > MAX_IMAGE_UPLOAD_BYTES) {
          throw new Error(`图片超过 ${MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024)}MB，无法上传`);
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return getApi().collectImage({
          source_url: url,
          content_base64: bytesToBase64(bytes),
          product_id: payload.product_id,
          title: payload.title,
          region: payload.region,
          source_platform: payload.source_platform,
        });
      }),
      'product.rankHistory': wrapHandler<'product.rankHistory'>(async (payload) =>
        getApi().productRankHistory(payload.product_id),
      ),
      'fastmoss.imageSearch': wrapHandler<'fastmoss.imageSearch'>(async (payload) => {
        try {
          const url = payload.source_url?.trim();
          if (!url) throw new Error('缺少图片地址');
          const resp = await fetch(url, { credentials: 'omit', cache: 'no-store' });
          if (!resp.ok) throw new Error(`图片下载失败(${resp.status})`);
          const bytes = new Uint8Array(await resp.arrayBuffer());
          const mime = validateImageSearchBytes(bytes);
          const req = {
            content_base64: bytesToBase64(bytes),
            mime,
            filename: imageSearchFileName(mime),
          };
          // 复用已打开的搜索页标签；没有则新开前台标签（后台标签可能被冻结导致脚本不注入）
          const tabs = await browser.tabs.query({ url: ['https://www.fastmoss.com/*'] });
          const searchTab = tabs.find((t) => t.id != null && /\/e-commerce\/search/.test(t.url ?? ''));
          let tabId: number;
          if (searchTab?.id != null) {
            tabId = searchTab.id;
            const detail = await browser.tabs.get(tabId).catch(() => null);
            if (detail?.discarded) await browser.tabs.reload(tabId);
            // 图搜结果态会收起上传面板（「图搜同款」入口消失）；缺少跨境店筛选时
            // 也回到预置筛选的入口页，保证角标搜图结果限定跨境店铺
            const tabUrl = searchTab.url ?? '';
            if (/img_search_img_url=|txt_search_img_words=/.test(tabUrl) || !hasCrossBorderFilter(tabUrl)) {
              await browser.tabs.update(tabId, { url: IMAGE_SEARCH_ENTRY_URL });
            }
            await browser.tabs.update(tabId, { active: true });
            await waitTabLoaded(tabId);
          } else {
            const created = await browser.tabs.create({ url: IMAGE_SEARCH_ENTRY_URL, active: true });
            if (created.id == null) throw new Error('打开 FastMoss 搜索页失败');
            tabId = created.id;
            await waitTabLoaded(tabId, 30_000);
          }
          try {
            await sendMsg('fastmoss.runImageSearch', req, tabId);
          } catch (e) {
            if (!isMissingReceiver(e)) throw e;
            // content script 未就绪（扩展重载/标签休眠）：刷新后重试
            await browser.tabs.reload(tabId);
            await waitTabLoaded(tabId);
            let lastError: unknown = e;
            for (let i = 0; i < 6; i++) {
              try {
                await sendMsg('fastmoss.runImageSearch', req, tabId);
                lastError = null;
                break;
              } catch (err) {
                lastError = err;
                if (!isMissingReceiver(err)) throw err;
                await new Promise((r) => setTimeout(r, 600));
              }
            }
            if (lastError) throw lastError;
          }
          return { tab_id: tabId };
        } catch (e) {
          // 偶发失败现场难复现：落日志供管理台「日志」页排查
          await dlog('fastmoss', '角标图搜失败', {
            source_url: payload.source_url?.slice(0, 200),
            error: e instanceof Error ? e.message : String(e),
          });
          throw e;
        }
      }),
      'miaoshou.searchTitle': wrapHandler<'miaoshou.searchTitle'>(async (payload, sender) => {
        const title = payload.title?.trim();
        if (!title) throw new Error('缺少商品标题');
        // 记录发起方（管理台）所在标签/窗口：失败时把焦点还回去，保证提示可见
        const originTab = (sender as { tab?: { id?: number; windowId?: number } } | undefined)?.tab;
        const restoreOrigin = async (): Promise<void> => {
          if (originTab?.id != null) await browser.tabs.update(originTab.id, { active: true }).catch(() => {});
          if (originTab?.windowId != null) {
            await browser.windows.update(originTab.windowId, { focused: true }).catch(() => {});
          }
        };
        try {
          // 只复用已停留在 TikTok 采集箱页的标签，避免打断其它妙手页面上的操作
          const onCollectBox = (url?: string): boolean => {
            try {
              return new URL(url ?? '').pathname.startsWith('/tiktok/collect_box/items');
            } catch {
              return false;
            }
          };
          const tabs = await browser.tabs.query({ url: ['https://erp.91miaoshou.com/*'] });
          const existing = tabs.find((t) => t.id != null && onCollectBox(t.url));
          let tabId: number;
          if (existing?.id != null) {
            tabId = existing.id;
            const detail = await browser.tabs.get(tabId).catch(() => null);
            if (detail?.discarded) await browser.tabs.reload(tabId);
            // 搜索期间让妙手页保持可见：后台标签的过渡动画/定时器会被节流，容易点不中下拉选项
            await browser.tabs.update(tabId, { active: true });
            if (existing.windowId != null) {
              await browser.windows.update(existing.windowId, { focused: true }).catch(() => {});
            }
            await dlog('miaoshou', '采集箱标签已就绪', { tab_id: tabId, created: false, discarded: detail?.discarded === true });
          } else {
            const created = await browser.tabs.create({ url: MIAOSHOU_COLLECT_BOX_URL, active: true });
            if (created.id == null) throw new Error('打开妙手采集箱失败');
            tabId = created.id;
            await dlog('miaoshou', '采集箱标签已就绪', { tab_id: tabId, created: true });
          }
          await waitTabLoaded(tabId, existing?.id != null ? 15_000 : 30_000);
          const run = () => sendMsg('miaoshou.fillCollectBoxSearch', { title }, tabId);
          let result: Awaited<ReturnType<typeof run>>;
          try {
            result = await run();
          } catch (e) {
            if (!isMissingReceiver(e)) throw e;
            // content script 未就绪（扩展重载/标签休眠）：刷新后重试
            await browser.tabs.reload(tabId);
            await waitTabLoaded(tabId);
            let lastError: unknown = e;
            result = { searched: false };
            for (let i = 0; i < 8; i++) {
              try {
                result = await run();
                lastError = null;
                break;
              } catch (err) {
                lastError = err;
                if (!isMissingReceiver(err)) throw err;
                await new Promise((r) => setTimeout(r, 700));
              }
            }
            if (lastError) throw lastError;
          }
          await dlog('miaoshou', '采集箱按标题搜索', {
            title: title.slice(0, 60),
            tab_id: tabId,
            searched: result.searched,
            reason: result.reason,
          });
          const bringToFront = result.searched || result.reason === 'NOT_LOGGED_IN';
          if (!bringToFront) {
            // 其它失败：焦点还给管理台（选品页右下角会弹出失败原因），
            // 否则用户盯着妙手页什么都看不到，会以为「点击没有动作」
            await restoreOrigin();
          }
          return { tab_id: tabId, searched: result.searched, reason: result.reason };
        } catch (e) {
          await restoreOrigin();
          await dlog('miaoshou', '采集箱按标题搜索失败', {
            title: title.slice(0, 60),
            error: e instanceof Error ? e.message : String(e),
          });
          throw e;
        }
      }),
      'batch.list': wrapHandler<'batch.list'>(async (payload) => getApi().listBatches(payload ?? {})),
      'batch.get': wrapHandler<'batch.get'>(async (payload) => getApi().getBatchDetail(payload.batch_id)),
      'batch.create': wrapHandler<'batch.create'>(async (payload) => {
        const ec = await storageGet('exec_config');
        return getApi().createBatch({
          snapshot_id: payload.snapshot_id,
          product_ids: payload.product_ids,
          exclude_already_successful: payload.exclude_already_successful,
          interval_seconds: payload.interval_seconds ?? { min: ec.interval_min_sec, max: ec.interval_max_sec },
          idempotency_key: payload.idempotency_key,
        });
      }),
      'batch.start': wrapHandler<'batch.start'>(async (payload) => {
        const res = await getApi().batchAction(payload.batch_id, 'start', { client_id: await storageGet('client_id') });
        // start 永远把本机器设为执行者（不管 admin/普通用户）：
        // admin 现在只能操作自己 client_id 下的批次，执行者就是 admin 这台机器
        await saveCheckpoint({ ...(await loadCheckpoint()), active_batch_id: payload.batch_id, paused: false, runner_stage: 'IDLE' });
        await claimAndStart(payload.batch_id);
        return res;
      }),
      'batch.recollectTask': wrapHandler<'batch.recollectTask'>(async (payload) => {
        const cp = await loadCheckpoint();
        if (cp.active_task_id) {
          throw new Error('当前有任务正在执行，请先完成或暂停后再重新抓取');
        }
        const task = await getApi().recollectTask(payload.task_id);
        // recollect 永远在本机器执行（admin 现在只能操作自己 client_id 的批次）
        await saveCheckpoint({ ...(await loadCheckpoint()), active_batch_id: task.batch_id, paused: false, runner_stage: 'IDLE' });
        await claimAndStart(task.batch_id);
        await broadcastState();
        return task;
      }),
      'batch.pause': wrapHandler<'batch.pause'>(async (payload) => {
        const res = await getApi().batchAction(payload.batch_id, 'pause', {});
        const cp = await loadCheckpoint();
        if (cp.active_batch_id === payload.batch_id) await saveCheckpoint({ ...cp, paused: true });
        return res;
      }),
      'batch.resume': wrapHandler<'batch.resume'>(async (payload) => {
        const res = await getApi().batchAction(payload.batch_id, 'resume', {});
        const cp = await loadCheckpoint();
        if (cp.active_batch_id === payload.batch_id) {
          await saveCheckpoint({ ...cp, paused: false });
          await reconcile('batch.resume');
        }
        return res;
      }),
      'batch.cancel': wrapHandler<'batch.cancel'>(async (payload) => {
        const res = await getApi().batchAction(payload.batch_id, 'cancel', {});
        const cp = await loadCheckpoint();
        if (cp.active_batch_id === payload.batch_id) {
          await saveCheckpoint({ ...cp, active_batch_id: null, active_task_id: null, runner_stage: 'IDLE', paused: false });
          currentSm = null;
        }
        await abortBatchQueue(payload.batch_id);
        return res;
      }),
      'batch.retryFailed': wrapHandler<'batch.retryFailed'>(async (payload) =>
        getApi().retryFailedBatch(payload.batch_id, {
          idempotency_key: payload.idempotency_key,
          statuses: payload.statuses,
          force: payload.force,
        }),
      ),
      'batch.tasks': wrapHandler<'batch.tasks'>(async (payload) => {
        const { batch_id, ...params } = payload;
        return getApi().listBatchTasks(batch_id, params);
      }),
      'batch.runQueue': wrapHandler<'batch.runQueue'>(async (payload) => {
        await assertUpToDate();
        const ids = Array.from(new Set(payload.batch_ids.filter(Boolean)));
        if (!ids.length) throw new Error('请先勾选至少一个批次');
        const existing = await loadBatchQueue();
        if (existing?.active) throw new Error('已有批次队列正在执行，请先取消或等待结束');
        const queue: BatchRunQueue = {
          active: true,
          created_at: new Date().toISOString(),
          items: ids.map((id) => ({ batch_id: id, state: 'WAITING' })),
        };
        await saveBatchQueue(queue);
        await advanceBatchQueue('manual');
        await broadcastState();
        return (await loadBatchQueue()) ?? queue;
      }),
      'batch.runQueueStatus': wrapHandler<'batch.runQueueStatus'>(async () => loadBatchQueue()),
      'batch.cancelRunQueue': wrapHandler<'batch.cancelRunQueue'>(async () => {
        const queue = await loadBatchQueue();
        if (!queue?.active) return queue;
        for (const item of queue.items) {
          if (item.state === 'WAITING') {
            item.state = 'CANCELLED';
            item.finished_at = new Date().toISOString();
          }
        }
        queue.active = false;
        await saveBatchQueue(queue);
        await broadcastState();
        return queue;
      }),
      'batch.dismissRunQueue': wrapHandler<'batch.dismissRunQueue'>(async () => {
        await saveBatchQueue(null);
        return { cleared: true as const };
      }),
      'attempt.list': wrapHandler<'attempt.list'>(async (payload) => getApi().listAttempts(payload ?? {})),
      'client.me': wrapHandler<'client.me'>(async () => getApi().me()),
      // ---- 管理员跨账号查询端点（admin.* 全是 GET；写操作复用 batch.* 普通端点，admin 自动放行 owner 校验）----
      'admin.listClients': wrapHandler<'admin.listClients'>(async () => getApi().adminListClients()),
      'admin.listBatches': wrapHandler<'admin.listBatches'>(async (payload) =>
        getApi().adminListBatches(payload ?? {}),
      ),
      'admin.getBatch': wrapHandler<'admin.getBatch'>(async (payload) =>
        getApi().adminGetBatch(payload.batch_id),
      ),
      'admin.batchTasks': wrapHandler<'admin.batchTasks'>(async (payload) => {
        const { batch_id, ...params } = payload;
        return getApi().adminListBatchTasks(batch_id, params);
      }),
      'admin.listProducts': wrapHandler<'admin.listProducts'>(async (payload) =>
        getApi().adminListProducts(payload ?? {}),
      ),
      'admin.listSnapshots': wrapHandler<'admin.listSnapshots'>(async (payload) =>
        getApi().adminListSnapshots(payload ?? {}),
      ),
      'outbox.flush': wrapHandler<'outbox.flush'>(async () => {
        // 手动触发 outbox 补传（复用恢复流程的幂等补传逻辑）
        const before = (await outboxPending()).length;
        await syncOutbox();
        const remaining = (await outboxPending()).length;
        // 提报结果 outbox 同一入口补发，失败不影响采集 outbox 的统计
        await submissionOutbox()
          .flush()
          .catch(() => undefined);
        return { synced: Math.max(0, before - remaining), remaining };
      }),
      'env.check': wrapHandler<'env.check'>(async () => envCheck()),
      'debug.readLogs': wrapHandler<'debug.readLogs'>(async (payload) => ({
        items: await readDebugLogs(payload?.limit ?? 100),
      })),
      'debug.clearLogs': wrapHandler<'debug.clearLogs'>(async () => {
        await clearDebugLogs();
        return { ok: true as const };
      }),
      'widget.openDashboard': wrapHandler<'widget.openDashboard'>(async () => {
        await openManagerPage();
        return { opened: true as const };
      }),
      'tabs.open': wrapHandler<'tabs.open'>(async (payload) => {
        const url = payload.url?.trim();
        if (!url || !/^https?:\/\//i.test(url)) throw new Error('仅支持 http(s) 链接');
        await browser.tabs.create({ url });
        return { opened: true as const };
      }),
      'imageSearch1688.open': wrapHandler<'imageSearch1688.open'>(async (payload) => {
        const url = payload.image_url?.trim();
        if (!url || !/^https?:\/\//i.test(url)) throw new Error('图片地址不支持 1688 搜图');
        const resp = await fetch(url, { credentials: 'omit', cache: 'no-store' });
        if (!resp.ok) throw new Error(`图片下载失败(${resp.status})`);
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (!bytes.length) throw new Error('图片内容为空');
        const mime = sniffImageSearchMime(bytes);
        if (!mime) throw new Error('图片格式不支持，1688 仅接受 JPG、PNG、BMP、WEBP');
        const contentBase64 = bytesToBase64(bytes);

        // 打开首页（前台，后台标签可能被冻结导致脚本/事件不生效）
        const created = await browser.tabs.create({ url: IMAGE_SEARCH_1688_HOME, active: true });
        if (created.id == null) throw new Error('打开 1688 首页失败');
        const tabId = created.id;
        await waitTabLoaded(tabId, 30_000);

        const diag = await run1688ImageSearch(tabId, contentBase64, mime).catch(async (e) => {
          await dlog('background', '1688 以图搜图失败', {
            tabId,
            error: e instanceof Error ? e.message : String(e),
          });
          throw e;
        });
        await dlog('background', '1688 以图搜图', { tabId, diag });
        return { tab_id: tabId };
      }),
      'widget.locateWorkerTab': wrapHandler<'widget.locateWorkerTab'>(async () => {
        const tabId = await storageGet('worker_tab_id');
        if (tabId == null) return { focused: false };
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!tab) return { focused: false };
        await browser.tabs.update(tabId, { active: true });
        if (tab.windowId != null) await browser.windows.update(tab.windowId, { focused: true });
        return { focused: true };
      }),
      // content script 事件
      'cs.contentReady': wrapHandler<'cs.contentReady'>(async (payload, sender) => {
        // 新建/跳转 TikTok Tab 时，content script 可能早于 ensureSingleTikTokTab
        // 写入 checkpoint 完成注入。此处立刻补探测，避免“页面已打开但一直不点击”。
        const cp = await loadCheckpoint();
        const tabId = (sender as { tab?: { id?: number } }).tab?.id;
        await dlog('background', '内容脚本已就绪', {
          site: payload.site,
          tabId,
          stage: cp.runner_stage,
          productId: cp.product?.external_product_id,
        });
        if (
          payload.site === 'tiktok' &&
          tabId != null &&
          cp.runner_stage === 'NAVIGATING' &&
          cp.product &&
          (cp.worker_tab_id == null || cp.worker_tab_id === tabId)
        ) {
          await saveCheckpoint({ ...cp, worker_tab_id: tabId });
          await probeAndAdvance(tabId, cp.product.external_product_id);
        }
        return { ack: true as const };
      }),
      'tiktok.pageReady': wrapHandler<'tiktok.pageReady'>(async (payload) => {
        const cp = await loadCheckpoint();
        await dlog('background', '收到 TikTok 页面就绪事件', {
          reportedProductId: payload.productId,
          expectedProductId: cp.product?.external_product_id,
          stage: cp.runner_stage,
        });
        if (cp.runner_stage === 'NAVIGATING' && cp.product?.external_product_id === payload.productId) {
          // content script 的就绪通知可能先于 probeAndAdvance 返回。
          // 检查点与内存状态机必须同步推进，否则 PAGE_READY 阶段会因
          // currentSm 仍停在 NAVIGATING 而跳过“检测并点击采集此商品”。
          if (currentSm?.status === 'NAVIGATING') {
            transition(currentSm, 'PAGE_READY', 'content-script pageReady');
          }
          await dlog('background', 'TikTok 页面就绪，准备检测妙手按钮', {
            productId: payload.productId,
            tab: cp.worker_tab_id,
          });
          await saveCheckpoint({ ...cp, runner_stage: 'PAGE_READY' });
          await advanceRunner('cs-pageReady');
        } else {
          await dlog('background', '页面就绪事件未推进任务', {
            reason: cp.runner_stage !== 'NAVIGATING' ? '当前阶段不是 NAVIGATING' : '商品 ID 不匹配',
          });
        }
        return { ack: true as const };
      }),
      'tiktok.challenge': wrapHandler<'tiktok.challenge'>(async (payload) => {
        const cp = await loadCheckpoint();
        if (cp.active_task_id) {
          await saveCheckpoint({ ...cp, runner_stage: 'WAITING_VERIFICATION' });
          await notifyUser('TikTok 验证/访问限制', `检测到 ${payload.kind}，请人工完成验证。`);
        }
        return { ack: true as const };
      }),
      'tiktok.challengeResolved': wrapHandler<'tiktok.challengeResolved'>(async () => {
        const cp = await loadCheckpoint();
        if (cp.runner_stage === 'WAITING_VERIFICATION') {
          await saveCheckpoint({ ...cp, runner_stage: 'RECOVERING' });
          await advanceRunner('challenge-resolved');
        }
        return { ack: true as const };
      }),
      'tiktok.regionUnavailable': wrapHandler<'tiktok.regionUnavailable'>(async (payload, sender) => {
        const cp = await loadCheckpoint();
        const s = sender as { tab?: { id?: number } };
        // 只接受当前 worker tab 上报，避免其他 TikTok 标签页误暂停批次
        if (!cp.active_task_id || s.tab?.id !== cp.worker_tab_id) return { ack: true as const };
        if (payload.productId && cp.product?.external_product_id !== payload.productId) return { ack: true as const };
        // 仅导航/页面就绪阶段生效；已提交的不要误判
        if (!['LEASED', 'NAVIGATING', 'PAGE_READY'].includes(cp.runner_stage ?? '')) {
          return { ack: true as const };
        }
        await stopForRegionUnavailable(payload.evidence);
        return { ack: true as const };
      }),
      // ---- 妙手商机提报（管理台页面发起，background 注入妙手页面完成同源请求）----
      'miaoshou.erp': wrapHandler<'miaoshou.erp'>(async (payload) => {
        const role = await storageGet('identity_role');
        if (role !== 'ADMIN') {
          throw Object.assign(new Error('仅管理员可使用商机提报'), { code: 'FORBIDDEN' });
        }
        const opportunityConfig = await storageGet('opportunity_config');
        // 真实提报必须显式开启 live；默认/异常配置一律拦住，避免误提交
        if (payload.op === 'submit' && resolveSubmitMode(opportunityConfig) !== 'live') {
          throw Object.assign(new Error('当前不是 live 模式，已拦截真实提报'), {
            code: 'FORBIDDEN',
          });
        }
        const client = miaoshouWebClient(opportunityConfig.headerPolicy ?? 'none');
        const deps: ErpOpsDeps = {
          client,
          productFetchDeps: {
            fetchImpl: createErpFetch(erpFetchViaTab),
            openApi: await loadMiaoshouOpenApiConfig(),
          },
          claims: new SubmissionClaims(createStorageClaimStore(browser.storage.local)),
          readSyncState: (shopId) => getShopSyncState(shopId),
          replaceProducts: (shopId, items, site) => replaceShopProducts(shopId, items, site),
          productStats: (shopId) => shopProductsStats(shopId),
        };
        return runErpOp(payload.op as ErpOp, payload.params as never, deps);
      }),
      // ---- 妙手开放平台 AppKey 连通性测试（不回落页面桥，便于设置页判断配置是否有效）----
      'miaoshou.testOpenApi': wrapHandler<'miaoshou.testOpenApi'>(async () => {
        const config = await loadMiaoshouOpenApiConfig();
        if (!config.app_key.trim() || !config.app_secret.trim()) {
          throw Object.assign(new Error('请先在设置页填写妙手 AppKey/AppSecret'), {
            code: 'BAD_PARAM',
          });
        }
        const shops = await fetchSupportShops({
          openApi: config,
          timeoutMs: config.timeout_ms,
        });
        return {
          shops: shops.length,
          sample: shops
            .slice(0, 5)
            .map((s) => ({ shopId: s.shopId, shopName: s.shopName, site: s.site })),
        };
      }),
      // ---- 妙手商机提报本地库（仅 background 读写 IndexedDB/chrome.storage）----
      'shopProducts.replace': wrapHandler<'shopProducts.replace'>(async (payload) => {
        const counts = await replaceShopProducts(payload.shopId, payload.items, payload.site);
        void dlog('miaoshou', '店铺商品库已更新', { shopId: payload.shopId, ...counts });
        return counts;
      }),
      'shopProducts.list': wrapHandler<'shopProducts.list'>(async (payload) => ({
        items: await listShopProducts(payload.shopId, payload.includeDeleted),
      })),
      'shopProducts.stats': wrapHandler<'shopProducts.stats'>(async (payload) =>
        shopProductsStats(payload.shopId),
      ),
      'shopProducts.syncState': wrapHandler<'shopProducts.syncState'>(async (payload) =>
        getShopSyncState(payload.shopId),
      ),
      'opportunity.analyze': wrapHandler<'opportunity.analyze'>(async (payload) => {
        const rows = payload?.rows ?? [];
        if (!rows.length) {
          return { clusters: [], opportunityPriority: {}, degraded: false, total: 0 };
        }
        const llm = await storageGet('llm_config');
        const previousVolumes = await loadPreviousVolumes().catch(() => ({}));
        const { clusters, degraded } = await clusterOpportunities(
          rows,
          (texts) => embedTexts(llm, texts),
          { previousVolumes },
        );
        const ranked = rankClusters(clusters);
        // 快照用于下次运行计算 7 日趋势
        await saveOpportunitySnapshots(rows).catch(() => 0);
        await pruneOpportunitySnapshots().catch(() => undefined);
        return {
          clusters: ranked,
          opportunityPriority: rankOpportunities(ranked, rows),
          degraded,
          total: rows.length,
        };
      }),
      'opportunity.matchCandidates': wrapHandler<'opportunity.matchCandidates'>(async (payload) => {
        const llm = await resolveOpportunityChatLlm();
        const candidates = payload.candidates ?? [];
        // 缓存作用域 = 模型 + 提示词版本：切换模型或调整打分规则后旧分自动失效
        const cacheScope = `${llm.model}|${SCORE_PROMPT_VERSION}`;
        // 分数缓存：同一作用域下复用，避免试运行后正式跑重复调用 LLM
        const cached = new Map<string, { score: number; evidence: string; reason: string }>();
        for (const candidate of candidates) {
          const hit = await readScoreCache(
            payload.opportunity.id,
            candidate.id,
            cacheScope,
          ).catch(() => null);
          if (hit) cached.set(candidate.id, hit);
        }
        if (candidates.length && cached.size === candidates.length) {
          const minScore = payload.minScore ?? 60;
          const scores = candidates
            .map((candidate) => {
              const hit = cached.get(candidate.id)!;
              return {
                id: candidate.id,
                title: candidate.title,
                score: hit.score,
                evidence: hit.evidence,
                reason: `${hit.reason} | 缓存`,
                highConfidence: hit.score >= 80,
                tier:
                  hit.score >= 90
                    ? 'SAME_PRODUCT'
                    : hit.score >= minScore
                      ? 'SAME_TYPE'
                      : 'SKIPPED',
              } as const;
            })
            .sort((a, b) => b.score - a.score);
          return { requiredType: '', requiredAttrs: '', scores, degraded: false, ms: 0 };
        }
        const result = await scoreAndPick(payload.opportunity, candidates, llm, {
          minScore: payload.minScore ?? 60,
          pick: payload.pick ?? 5,
        });
        // 只缓存正常 LLM 结果，降级分不缓存（否则词法结果会被冻结）
        if (!result.degraded) {
          for (const item of result.scores) {
            if (item.score <= 0) continue;
            // 高分缓存 7 天；中低分（含被复核压分）只缓存 24h，避免长期冻结
            const ttlMs =
              item.score >= DEFAULT_SUBMIT_MIN_SCORE ? SCORE_TTL_HIGH_MS : SCORE_TTL_LOW_MS;
            await writeScoreCache(
              payload.opportunity.id,
              item.id,
              {
                score: item.score,
                evidence: item.evidence,
                reason: item.reason,
              },
              { scope: cacheScope, ttlMs },
            ).catch(() => undefined);
          }
        }
        return result;
      }),
      'opportunity.llmTest': wrapHandler<'opportunity.llmTest'>(async (payload) => {
        const base = await storageGet('llm_config');
        return testLlm({ ...base, ...(payload?.config ?? {}) });
      }),
      'opportunity.saveSubmissions': wrapHandler<'opportunity.saveSubmissions'>(async (payload) => {
        const records = payload?.records ?? [];
        for (const record of records) await appendSubmissionLedger(record);
        // 台账先落本地 outbox，再异步回传服务端；失败留在队列下次补发
        if (records.length) {
          await submissionOutbox()
            .enqueue(records.map(toOutboxItem))
            .catch(() => undefined);
          void submissionOutbox()
            .flush()
            .catch(() => undefined);
        }
        return { saved: records.length };
      }),
      'opportunity.reconcileSubmissions': wrapHandler<'opportunity.reconcileSubmissions'>(
        async (payload) => {
          const merged = await mergeSubmissionLedger(payload?.records ?? []);
          return { merged };
        },
      ),
      'opportunity.schedule': wrapHandler<'opportunity.schedule'>(async (payload) => {
        const schedule = normalizeOpportunitySchedule(payload?.schedule);
        await storageSet('opportunity_schedule', schedule);
        await syncOpportunityAlarm('message');
        return {
          schedule,
          next_run_at: schedule.enabled ? Date.now() + schedule.intervalMinutes * 60_000 : null,
        };
      }),
      'opportunity.submittedPairs': wrapHandler<'opportunity.submittedPairs'>(async (payload) => {
        const hours = payload?.withinHours ?? 24;
        return { pairs: [...(await recentSubmittedPairs(hours * 3_600_000))] };
      }),
      'opportunity.submittedWords': wrapHandler<'opportunity.submittedWords'>(async (payload) => {
        const hours = payload?.withinHours ?? 48;
        return { words: await skippedOpportunityWords(payload.shopId, hours * 3_600_000) };
      }),
      'opportunity.saveWords': wrapHandler<'opportunity.saveWords'>(async (payload) => {
        await markOpportunityWords(payload?.records ?? []);
        return { saved: payload?.records?.length ?? 0 };
      }),
      'productLocalize.run': wrapHandler<'productLocalize.run'>(async (payload) => {
        const input = payload?.input;
        if (!input || !input.title.trim()) throw new Error('缺少商品标题');
        const base = await storageGet('llm_config');
        // 本地化翻译使用独立配置：协议/地址/Key/模型/温度/超时/提示词均可覆盖
        const localize = await loadLocalizationConfig();
        const isOpenAI = localize.api_mode === 'openai';
        const baseUrl =
          localize.base_url.trim() ||
          (isOpenAI ? DEFAULT_LOCALIZATION_LLM_CONFIG.base_url : base.base_url);
        // 未指定模型时：Ollama 自动挑本机模型，OpenAI 兼容接口用默认模型
        let model = localize.model.trim();
        if (!model && !isOpenAI) {
          model = base.model;
          try {
            const models = await listOllamaModels(baseUrl);
            model = chooseCrossCategoryModel(models, base.model).model;
          } catch {
            // 读取模型列表失败不阻断，继续用配置模型
          }
        }
        if (!model) model = DEFAULT_LOCALIZATION_LLM_CONFIG.model;
        const numPredict = Math.max(256, Math.floor(localize.num_predict || 3200));
        const temperature = Math.min(2, Math.max(0, localize.temperature));
        const timeout = Math.max(5_000, localize.timeout_ms || base.timeout_ms);
        const messages = buildLocalizationMessages(input, {
          systemPrompt: localize.system_prompt,
          userPromptTemplate: localize.user_prompt_template,
        });
        const payloadJson = isOpenAI
          ? await chatJsonOpenAI(
              { base_url: baseUrl, api_key: localize.api_key, model, timeout_ms: timeout },
              messages,
              numPredict,
              { temperature },
            )
          : await chatJson(
              { base_url: baseUrl, model, embed_model: base.embed_model, timeout_ms: timeout },
              messages,
              numPredict,
              { temperature },
            );
        const parsed = parseLocalizationPayload(payloadJson);
        // 词典优先：常规 SKU 值/属性名确定性覆盖，LLM 仅补未命中项
        const dict = applySkuDictionary(input.sku);
        const merged = mergeSkuMappings(dict, parsed.sku);
        // 同值多译时从扁平表移除，仅按维度映射，并给出结构化警告
        const resolved = resolveSkuMappingConflicts(merged);
        // 术语沉淀：累积维度/原值/译文，供后续汇总成词库
        await recordSkuTerms(input.sku, dict.value_mapping, resolved.mappings.value_mapping).catch(() => 0);
        // 翻译历史：记录本次标题对照与 SKU 术语，便于溯源与后续提炼
        await appendLocalizationHistory({
          url: input.url ?? '',
          titleZh: input.title,
          titleEs: parsed.content['es-MX'].title,
          termCount: input.sku.length,
          terms: buildSkuTerms(
            input.sku,
            resolved.mappings.value_mapping,
            resolved.mappings.value_mapping_by_attribute,
          ),
          warnings: [...parsed.warnings, ...resolved.warnings],
        }).catch(() => undefined);
        return {
          content: parsed.content,
          sku: {
            attribute_mapping: resolved.mappings.attribute_mapping,
            value_mapping: resolved.mappings.value_mapping,
            value_mapping_by_attribute: resolved.mappings.value_mapping_by_attribute,
            items: translateSkuItems(
              input.sku,
              resolved.mappings.attribute_mapping,
              resolved.mappings.value_mapping,
              resolved.mappings.value_mapping_by_attribute,
            ),
          },
          warnings: [...parsed.warnings, ...resolved.warnings],
        };
      }),
      'productLocalize.test': wrapHandler<'productLocalize.test'>(async () => {
        const localize = await loadLocalizationConfig();
        const t0 = Date.now();
        try {
          if (localize.api_mode === 'openai') {
            const baseUrl = (
              localize.base_url.trim() || DEFAULT_LOCALIZATION_LLM_CONFIG.base_url
            ).replace(/\/$/, '');
            const headers: Record<string, string> = {};
            if (localize.api_key.trim()) headers.Authorization = `Bearer ${localize.api_key.trim()}`;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15_000);
            const res = await fetch(`${baseUrl}/models`, { headers, signal: controller.signal })
              .finally(() => clearTimeout(timer));
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = (await res.json()) as { data?: { id?: string }[] };
            const names = (data.data ?? []).map((m) => m.id ?? '').filter(Boolean);
            const wanted = localize.model.trim() || 'auto';
            if (names.length && !names.includes(wanted)) {
              return {
                connected: false,
                model: wanted,
                ms: Date.now() - t0,
                error: `模型不存在：${wanted}`,
              };
            }
            return { connected: true, model: wanted, ms: Date.now() - t0 };
          }
          const base = await storageGet('llm_config');
          const baseUrl = localize.base_url.trim() || base.base_url;
          let model = localize.model.trim() || base.model;
          if (!localize.model.trim()) {
            try {
              const models = await listOllamaModels(baseUrl);
              model = chooseCrossCategoryModel(models, base.model).model;
            } catch {
              // 读不到模型列表时用配置模型继续测试
            }
          }
          return await testLlm({ ...base, base_url: baseUrl, model });
        } catch (e) {
          return {
            connected: false,
            model: localize.model.trim(),
            ms: Date.now() - t0,
            error: (e as Error).message || '连接失败',
          };
        }
      }),
      'categoryFit.run': wrapHandler<'categoryFit.run'>(async (payload) => {
        const input = payload?.input;
        if (!input || !input.title.trim()) throw new Error('缺少商品标题');
        // 类目已在允许清单内：直接返回匹配，不消耗模型
        const { matched, currentLeaf } = detectCategoryMismatch(input.currentPath ?? []);
        if (matched) {
          return { matched, currentLeaf, recommendation: null, warnings: [] };
        }
        const base = await storageGet('llm_config');
        let model = base.model;
        try {
          const models = await listOllamaModels(base.base_url);
          model = chooseCrossCategoryModel(models, base.model).model;
        } catch {
          // 读取模型列表失败不阻断，继续用配置模型
        }
        const payloadJson = await chatJson({ ...base, model }, buildCategoryFitMessages(input), 800);
        const parsed = parseCategoryFitPayload(payloadJson);
        return {
          matched,
          currentLeaf,
          recommendation: parsed.recommendation,
          warnings: parsed.warnings,
        };
      }),
      // ---- 商品图 AI 重新生成：提交后异步排队，结果由页面侧确认后再替换 ----
      'imageGen.submit': wrapHandler<'imageGen.submit'>(async (payload) => ({
        task: await submitImageGenTask(payload),
      })),
      'imageGen.list': wrapHandler<'imageGen.list'>(async (payload) => ({
        tasks: await listImageGenTasks(payload?.page_url),
      })),
      'imageGen.result': wrapHandler<'imageGen.result'>(async (payload) => {
        const record = await getImageGenResult(payload?.id ?? '');
        return record ? { mime: record.mime, base64: record.base64 } : null;
      }),
      'imageGen.cancel': wrapHandler<'imageGen.cancel'>(async (payload) => {
        await cancelImageGenTask(payload?.id ?? '');
        return { ok: true as const };
      }),
      'imageGen.remove': wrapHandler<'imageGen.remove'>(async (payload) => {
        await removeImageGenTask(payload?.id ?? '');
        return { ok: true as const };
      }),
      'imageGen.fetchImage': wrapHandler<'imageGen.fetchImage'>(async (payload) => {
        const ref = await fetchImageReference(payload?.url ?? '');
        return { data_url: `data:${ref.mime};base64,${ref.base64}` };
      }),
      'imageGen.config.get': wrapHandler<'imageGen.config.get'>(async () => loadImageGenConfig()),
      'imageGen.config.set': wrapHandler<'imageGen.config.set'>(async (payload) => {
        const config = { ...(await loadImageGenConfig()), ...payload };
        await storageSet('image_gen_config', config);
        return config;
      }),
      'imageGen.test': wrapHandler<'imageGen.test'>(async () =>
        testImageProvider(await loadImageGenConfig()),
      ),
      // background → content script 的消息不会在 background 收到；占位返回错误
      'echotik.checkLogin': notHere(),      'echotik.readPageSelection': notHere(),
      'echotik.fetchApi': notHere(),
      'tiktok.probe': notHere(),
      'tiktok.detectMiaoshou': notHere(),
      'tiktok.submitCollect': notHere(),
      'tiktok.verifyCollect': notHere(),
      'selection.captureDetail': wrapHandler<'selection.captureDetail'>(async (payload) => {
        const p = (payload ?? {}) as { product_id?: string; tab_id?: number };
        return captureFastMossDetailSignal(p.tab_id, p.product_id, true);
      }),
      'selection.queueGenerate': wrapHandler<'selection.queueGenerate'>(async (payload) =>
        getApi().generateSelectionQueue((payload ?? {}) as { queue_date?: string; p0_limit?: number }),
      ),
      'selection.listQueue': wrapHandler<'selection.listQueue'>(async (payload) =>
        getApi().listSelectionQueue(
          (payload ?? {}) as { queue_date?: string; tier?: string; table?: 'rank' | 'shop' },
        ),
      ),
      'selection.listWatchlistShops': wrapHandler<'selection.listWatchlistShops'>(async (payload) => {
        const res = await getApi().listWatchlistShops((payload ?? {}) as { shop_type?: string });
        // 对标店铺同步进店铺库，之后采集命中即可直接复用店铺类型
        await syncWatchlistShopsToLibrary(res.items);
        return res;
      }),
      'selection.addWatchlistShop': wrapHandler<'selection.addWatchlistShop'>(async (payload) => {
        const shop = await getApi().createWatchlistShop(payload as never);
        await syncWatchlistShopsToLibrary([shop]);
        return shop;
      }),
      'selection.deleteWatchlistShop': wrapHandler<'selection.deleteWatchlistShop'>(async (payload) =>
        getApi().deleteWatchlistShop((payload as { shop_id: string }).shop_id),
      ),
      'shop.libraryList': wrapHandler<'shop.libraryList'>(async (payload) =>
        getApi().listShopLibrary(
          (payload ?? {}) as {
            keyword?: string;
            seller_type?: number;
            region?: string;
            limit?: number;
            offset?: number;
          },
        ),
      ),
      'shop.libraryUpsertBatch': wrapHandler<'shop.libraryUpsertBatch'>(async (payload) =>
        getApi().upsertShopLibraryBatch(payload.items),
      ),
      'shop.libraryDelete': wrapHandler<'shop.libraryDelete'>(async (payload) =>
        getApi().deleteShopLibrary(payload.shop_id),
      ),
      'shop.productShopMap': wrapHandler<'shop.productShopMap'>(async (payload) =>
        getApi().listProductShopMap((payload ?? {}) as { region?: string; limit?: number }),
      ),
      'business.push': wrapHandler<'business.push'>(async () => ({
        pushed: await pushBusinessData(),
      })),
      'business.restore': wrapHandler<'business.restore'>(async () => ({
        restored: await restoreBusinessData(),
      })),
      'selection.deepVerifyTasks': wrapHandler<'selection.deepVerifyTasks'>(async (payload) =>
        getApi().listDeepVerifyTasks((payload ?? {}) as { limit?: number; stale_hours?: number }),
      ),
      'selection.runPipeline': wrapHandler<'selection.runPipeline'>(async (payload) =>
        runSelectionPipeline(
          (payload ?? {}) as {
            include_ranking?: boolean;
            verify_limit?: number;
            ranking_limit?: number;
          },
        ),
      ),
      'selection.pipelineProgress': wrapHandler<'selection.pipelineProgress'>(async () => pipelineState),
      'selection.cancelPipeline': wrapHandler<'selection.cancelPipeline'>(async () => {
        pipelineCancelled = true;
        rankingCancelled = true;
        patchPipeline({ message: '正在取消…' });
        return pipelineState;
      }),
      'crossCategory.run': wrapHandler<'crossCategory.run'>(async (payload) =>
        runCrossCategory(payload),
      ),
      'crossCategory.progress': wrapHandler<'crossCategory.progress'>(async () => crossCategoryState),
      'crossCategory.cancel': wrapHandler<'crossCategory.cancel'>(async () => {
        crossCategoryCancelled = true;
        // 正在抓榜时复用榜单取消标记，避免等完当前类目
        if (crossCategoryState.running) rankingCancelled = true;
        patchCrossCategory({ message: '正在取消…' });
        return crossCategoryState;
      }),
      'crossCategory.models': wrapHandler<'crossCategory.models'>(async () => {
        const base = await storageGet('llm_config');
        try {
          const models = await listOllamaModels(base.base_url);
          const choice = chooseCrossCategoryModel(models, base.model);
          return {
            models: choice.models,
            model: choice.model,
            preferred: choice.preferred,
            note: choice.note,
          };
        } catch (e) {
          return {
            models: [] as string[],
            model: base.model,
            preferred: false,
            note: `读取本地模型列表失败：${e instanceof Error ? e.message : String(e)}`,
          };
        }
      }),
      'crossCategory.listPool': wrapHandler<'crossCategory.listPool'>(async (payload) =>
        getApi().listCrossCategoryPool(
          (payload ?? {}) as {
            scene?: string;
            source_category?: string;
            min_score?: number;
            keyword?: string;
            region?: string;
            page?: number;
            per_page?: number;
          },
        ),
      ),
      'crossCategory.listPoolIds': wrapHandler<'crossCategory.listPoolIds'>(async (payload) =>
        getApi().listCrossCategoryPoolIds(
          (payload ?? {}) as {
            scene?: string;
            source_category?: string;
            min_score?: number;
            keyword?: string;
            region?: string;
          },
        ),
      ),
      'crossCategory.deletePoolItem': wrapHandler<'crossCategory.deletePoolItem'>(async (payload) =>
        getApi().deleteCrossCategoryPoolItem(payload.pool_id),
      ),
      'crossCategory.createBatch': wrapHandler<'crossCategory.createBatch'>(async (payload) =>
        createBatchFromPool(payload.product_ids),
      ),
      // ---- 商机中心（妙手接口，扩展侧执行）----
      'market.sync': wrapHandler<'market.sync'>(async (payload) =>
        syncMarketOpportunity((payload ?? {}) as { region?: string; max_pages?: number }),
      ),
      'runtime.state.push': wrapHandler<'runtime.state.push'>(async () => undefined),
    };
    const handler = handlers[type];
    if (!handler) return { ok: false, error: { code: 'UNKNOWN_MESSAGE', message: String(type) } };
    return handler(msg.payload as never, sender);
  }

  /**
   * 占位处理器：该消息类型不由 background 处理
   */
  function notHere<K extends keyof MessageMap>(): ReturnType<typeof wrapHandler<K>> {
    return wrapHandler(async () => {
      throw new Error('该消息不由 background 处理');
    }) as ReturnType<typeof wrapHandler<K>>;
  }

  /**
   * 按存储中的定时配置创建/清理商机试运行 alarm
   * @param reason 触发来源（仅用于排查日志）
   */
  async function syncOpportunityAlarm(reason: string): Promise<void> {
    const schedule = normalizeOpportunitySchedule(
      await storageGet('opportunity_schedule').catch(() => null),
    );
    if (schedule.enabled) {
      await browser.alarms.create(OPPORTUNITY_AUTO_ALARM, {
        periodInMinutes: schedule.intervalMinutes,
      });
      await dlog('opportunity', 'scheduleAlarm', { reason, interval: schedule.intervalMinutes });
    } else {
      await browser.alarms.clear(OPPORTUNITY_AUTO_ALARM).catch(() => false);
    }
  }

  /**
   * 定时 alarm 触发：满足条件时记录触发时间并打开管理台（autorun=1）
   * 真实提报仍需人工确认；页面加载后会强制 dry-run 启动
   */
  async function handleOpportunityAutoRunAlarm(): Promise<void> {
    const [rawSchedule, runState] = await Promise.all([
      storageGet('opportunity_schedule').catch(() => null),
      storageGet('opportunity_run_state').catch(() => null),
    ]);
    const schedule = normalizeOpportunitySchedule(rawSchedule);
    const decision = decideOpportunityAutoRun({ schedule, runState, now: Date.now() });
    if (!decision.trigger) {
      await dlog('opportunity', 'scheduleSkip', { reason: decision.reason });
      return;
    }
    const at = Date.now();
    await storageSet('opportunity_schedule', {
      ...schedule,
      last_triggered_at: at,
      last_result: { at, status: 'started', message: '已打开管理台，等待页面启动试运行' },
    });
    await openManagerPageForAutoRun().catch((e) =>
      dlog('opportunity', 'scheduleOpenFailed', { error: String(e) }),
    );
  }

  /**
   * 打开/刷新管理台并带上 autorun=1（不抢占焦点）
   * 已打开则直接导航刷新，让页面按查询参数自动开跑
   */
  async function openManagerPageForAutoRun(): Promise<void> {
    const url = browser.runtime.getURL('/manager.html');
    const autorunUrl = `${url}?autorun=1&t=${Date.now()}`;
    const tabs = await browser.tabs.query({ url: `${url}*` }).catch(() => []);
    const existing = tabs[0];
    if (existing?.id != null) {
      await browser.tabs.update(existing.id, { url: autorunUrl });
      return;
    }
    await browser.windows.create({ url: autorunUrl, type: 'popup', focused: false });
  }

  /**
   * 打开管理台：独立扩展页面（独立窗口），不叠加在任何网页上
   * 若已存在管理台窗口则聚焦复用，避免重复打开
   */
  async function openManagerPage(): Promise<void> {
    const url = browser.runtime.getURL('/manager.html');
    const tabs = await browser.tabs.query({ url: `${url}*` }).catch(() => []);
    const existing = tabs[0];
    // 以管理台所在窗口（不存在则取最近窗口）定位所在显示器，窗口按可用工作区铺满（宽度 100%）
    const existingWindow =
      existing?.windowId != null
        ? await browser.windows.get(existing.windowId).catch(() => null)
        : null;
    const [anchorWindow, displays] = await Promise.all([
      existingWindow ? Promise.resolve(existingWindow) : browser.windows.getLastFocused().catch(() => null),
      browser.system.display.getInfo().catch(() => []),
    ]);
    const windowCenterX = (anchorWindow?.left ?? 0) + (anchorWindow?.width ?? 0) / 2;
    const windowCenterY = (anchorWindow?.top ?? 0) + (anchorWindow?.height ?? 0) / 2;
    const display = displays.find(({ workArea }) =>
      windowCenterX >= workArea.left
      && windowCenterX < workArea.left + workArea.width
      && windowCenterY >= workArea.top
      && windowCenterY < workArea.top + workArea.height,
    ) ?? displays.find(({ isPrimary }) => isPrimary) ?? displays[0];
    const workArea = display?.workArea;
    const bounds = workArea
      ? { left: workArea.left, top: workArea.top, width: workArea.width, height: workArea.height }
      : {};
    if (existing?.id != null) {
      await browser.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) {
        await browser.windows.update(existing.windowId, { focused: true, ...bounds }).catch(() => undefined);
      }
      return;
    }
    await browser.windows.create({
      url,
      type: 'popup',
      ...bounds,
    });
  }

  // ---------------- 状态广播与通知 ----------------

  /**
   * 页面环境探测（Dashboard 环境卡）：EchoTik 登录态 / TikTok 工作 Tab / 妙手检测 / 服务器连通
   * 全部为 best-effort 探测，单项失败不影响其他项
   */
  async function envCheck(): Promise<MessageMap['env.check']['res']> {
    // EchoTik Tab 与登录态（优先主域，登录 Cookie 不在 www 等子域）
    const echotikTab = await findEchoTikTab().catch(() => null);
    let echotik: MessageMap['env.check']['res']['echotik'] = {
      tab_found: !!echotikTab,
      logged_in: null,
      evidence: echotikTab ? '' : '未找到 EchoTik 页面',
    };
    if (echotikTab?.id != null) {
      const login = await sendMsg('echotik.checkLogin', undefined, echotikTab.id).catch((e) => null);
      echotik = login
        ? { tab_found: true, logged_in: login.loggedIn, evidence: login.evidence }
        : { tab_found: true, logged_in: null, evidence: '页面探测失败（Content Script 未就绪）' };
    }
    // TikTok 工作 Tab
    const workerTabId = await storageGet('worker_tab_id');
    let tiktok: MessageMap['env.check']['res']['tiktok'] = { worker_tab_found: false, tab_id: null };
    if (workerTabId != null) {
      const tab = await browser.tabs.get(workerTabId).catch(() => null);
      tiktok = { worker_tab_found: !!tab, tab_id: tab?.id ?? null };
    }
    // 妙手检测（仅在 TikTok 工作 Tab 存在时探测）
    let miaoshou: MessageMap['env.check']['res']['miaoshou'] = {
      checked: false,
      available: null,
      evidence: tiktok.worker_tab_found ? '' : '无 TikTok 工作 Tab，未检测',
    };
    if (tiktok.tab_id != null) {
      const det = await sendMsg('tiktok.detectMiaoshou', undefined, tiktok.tab_id).catch(() => null);
      if (det) miaoshou = { checked: true, available: det.available, evidence: det.evidence || det.reason || '' };
      else miaoshou = { checked: true, available: null, evidence: '探测消息失败（页面可能未就绪）' };
    }
    // 服务器连通
    let server: MessageMap['env.check']['res']['server'] = { connected: false, latency_ms: null };
    const t0 = Date.now();
    const ok = await getApi().me().then(() => true).catch(() => false);
    server = { connected: ok, latency_ms: ok ? Date.now() - t0 : null };
    return { echotik, tiktok, miaoshou, server };
  }

  /**
   * 构建对外广播的运行时状态
   */
  async function buildPublicState(): Promise<RuntimePublicState> {
    const identity = await loadClientIdentity();
    const authToken = await storageGet('auth_token');
    const roleRaw = await storageGet('identity_role');
    const displayName = await storageGet('identity_display_name');
    const authNotice = await storageGet('auth_notice');
    const updateNotice = await storageGet('update_notice');
    const authorized = !!authToken && !!identity.client_id;
    const role = authorized && roleRaw ? (roleRaw === 'ADMIN' ? 'ADMIN' : 'USER') : null;
    const cp = await loadCheckpoint();
    let connected = false;
    let progress: RuntimePublicState['progress'] = null;
    let activeBatchId = cp.active_batch_id;
    let runnerStage = cp.runner_stage;
    let paused = cp.paused;
    let currentProductTitle = cp.product?.external_product_id ?? null;
    if (authorized && cp.active_batch_id) {
      const batch = await getApi().getBatch(cp.active_batch_id).catch(() => null);
      if (batch) {
        connected = true;
        if (['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED'].includes(batch.status)) {
          // 服务器已终态时不再把残留 checkpoint 渲染成“当前批次”；
          // reconcile 会在下一轮彻底清理存储中的 active_batch_id。
          activeBatchId = null;
          runnerStage = 'IDLE';
          paused = false;
          currentProductTitle = null;
        }
        const s = batch.summary ?? {};
        const done = (s.success ?? 0) + (s.failed ?? 0) + (s.skipped ?? 0) + (s.unknown ?? 0);
        progress = batch.total != null ? { done, total: batch.total } : null;
      }
    } else if (authorized) {
      connected = await getApi().me().then(() => true).catch(() => false);
    }
    return {
      connected,
      registered: authorized,
      authorized,
      role,
      display_name: displayName ?? null,
      auth_notice: authNotice ?? null,
      client_id: identity.client_id,
      active_batch_id: activeBatchId,
      runner_stage: runnerStage,
      paused,
      waiting_verification: runnerStage === 'WAITING_VERIFICATION',
      progress: rankingProgress.running
        ? { done: rankingProgress.fetched, total: rankingProgress.limit }
        : progress,
      current_product_title: currentProductTitle,
      last_error: null,
      update_required: updateNotice ?? null,
    };
  }

  /**
   * 向所有订阅方（sidepanel/popup/widget）广播运行时状态
   */
  async function broadcastState(): Promise<void> {
    const state = await buildPublicState().catch(() => null);
    if (!state) return;
    const msg = { type: 'runtime.state.push', payload: state };
    await browser.runtime.sendMessage(msg).catch(() => undefined);
    const tabs = await browser.tabs.query({}).catch(() => []);
    for (const tab of tabs) {
      if (tab.id != null && /echotik\.live|tiktok\.com/.test(tab.url ?? '')) {
        await browser.tabs.sendMessage(tab.id, msg).catch(() => undefined);
      }
    }
  }

  /**
   * 系统通知（验证等待/批次完成等）
   * @param title 标题
   * @param message 内容
   */
  async function notifyUser(title: string, message: string): Promise<void> {
    const behavior = await storageGet('behavior_config').catch(() => null);
    if (behavior && !behavior.notify_on_exception) return;
    await browser.notifications
      .create({
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title,
        message,
      })
      .catch(() => undefined);
  }
});
