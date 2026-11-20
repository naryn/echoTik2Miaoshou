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
  storageGet,
  storageGetMany,
  storageSet,
  type OutboxEvent,
} from '@/modules/storage';
import { createApiClient, ApiError, type ApiClient } from '@/modules/api/client';
import { createEchoTikAdapter, type EchoTikTransport } from '@/modules/echotik/adapter';
import { createFastMossAdapter, type FastMossTransport, type CapturedApiCall } from '@/modules/fastmoss/adapter';
import {
  buildShopGoodsPath,
  extractShopGoodsPage,
  isOnSale,
  normalizeShopItem,
  parseShopTarget,
  SHOP_SORT_OPTIONS,
} from '@/modules/fastmoss/shop';
import {
  extractRegion,
  hasUsableDetailSignal,
  normalizeDetailSignals,
  parseDetailTarget,
  type CapturedDetail,
} from '@/modules/fastmoss/detail';
import {
  IMAGE_SEARCH_ENTRY_URL,
  hasCrossBorderFilter,
  imageSearchFileName,
  validateImageSearchBytes,
} from '@/modules/fastmoss/image-search';
import { createRankingAdapter, resolveSource, type RankingTransports } from '@/modules/ranking/registry';
import { RANKING_SOURCE_META, sourceMeta } from '@/modules/ranking/sources';
import { ensureSingleTikTokTab, clearWorkerTabIfMatches, resolveDetailUrl } from '@/modules/tiktok/tab-manager';
import { dlog, clearDebugLogs, readDebugLogs } from '@/modules/debug/log';
import {
  createTaskStateMachine,
  isTerminal,
  recoveryTargetStage,
  transition,
  type TaskStateMachine,
} from '@/modules/runner/state-machine';
import { sendMsg, wrapHandler } from '@/shared/messaging';
import type { MessageMap, SelectionPipelineState } from '@/shared/types/messages';
import {
  ERROR_CODES,
  type AuthMe,
  type CategoryNode,
  type ProductItem,
  type ProductRankingEntry,
  type RankingQuery,
  type RankingSource,
  type RunnerCheckpoint,
  type RuntimePublicState,
  type ShopCollectProgress,
  type ShopSortKey,
  type TaskStatus,
} from '@/shared/types';

const EXT_VERSION = '0.2.0';
const ALARM_TICK = 'echotik-tick';
/** 强制更新检查间隔（自动检查，用户手动检测不受此限制） */
const UPDATE_CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** 图片收集单张上限（与服务端 MAX_IMAGE_BYTES 保持一致） */
const MAX_IMAGE_UPLOAD_BYTES = 8 * 1024 * 1024;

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

export default defineBackground(() => {
  // 详情页自动采集去重：productId -> 上次采集时间戳（SW 重启即清空，可接受）
  const detailCapturedRecently = new Map<string, number>();

  // ---------------- 顶层同步注册所有监听器（MV3 硬性要求） ----------------
  browser.runtime.onInstalled.addListener(() => {
    void handleInstalled();
  });
  browser.runtime.onStartup.addListener(() => {
    void reconcile('onStartup');
  });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_TICK) void handleTick();
    if (alarm.name === 'runner-next') void handleRunnerNextAlarm();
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

    const task = await getApi().claimTask(batchId, identity.client_id, crypto.randomUUID());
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
    await reconcile('alarm');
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

  // ---------------- 榜单抓取 ----------------

  let rankingProgress = { running: false, fetched: 0, limit: 0, page: 0, done: false, reason: '' };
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
   */
  async function runRankingCollect(query: RankingQuery): Promise<void> {
    rankingCancelled = false;
    rankingProgress = { running: true, fetched: 0, limit: query.limit, page: 0, done: false, reason: '' };
    const source = resolveSource(query);
    const adapter = createRankingAdapter(source, createRankingTransports());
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

    // FastMoss 容易在密集接口调用前触发滑块。每次采集先刷新榜单页并等待
    // 人工验证完成，再创建快照、请求 API，避免产生 0 条 FAILED 快照。
    if (source === 'FASTMOSS') {
      const ready = await refreshFastMossAndAwaitVerification();
      if (!ready) return;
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
    rankingProgress = { ...rankingProgress, running: false, done: true, reason: uploadFailed ? 'UPLOAD_PARTIAL' : reason, fetched: entries.length };
    await broadcastState();
    void total;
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
   * 单件商品直接采集：解析服务端商品 → 创建单商品批次（强制重抓）→ 启动并领取首件
   * 用于在「商品列表」页快速验证 TikTok 详情页 + 妙手 ERP 采集链路
   * @param externalProductId TikTok 商品 ID
   * @param region 站点（配合外部 ID 精确定位服务端商品）
   */
  async function collectSingleProduct(
    externalProductId: string,
    region: string,
  ): Promise<{ batch_id: string; closed_batch_ids?: string[] }> {
    const cp = await loadCheckpoint();
    if (cp.active_task_id) {
      throw new Error('当前有任务正在执行，请先完成或暂停后再采集');
    }
    const api = getApi();
    // 单客户端只允许一个活跃批次：上次异常退出（SW 重启/页面停滞）会留下僵尸 RUNNING 批次，
    // 直接阻塞新批次创建，这里先结束它再继续，并把被结束的批次回传给界面；
    // PAUSED 属于用户主动暂停，不自动结束，改为明确提示
    const closed: string[] = [];
    const running = await api.listBatches({ status: 'RUNNING', per_page: 100 });
    for (const b of running.items) {
      await api.batchAction(b.batch_id, 'cancel', { client_id: await storageGet('client_id') });
      closed.push(b.batch_id);
    }
    const paused = await api.listBatches({ status: 'PAUSED', per_page: 100 });
    if (paused.items.length > 0) {
      throw new Error(
        `存在已暂停的批次 ${paused.items[0]!.batch_id}，请先在「任务」页停止后再采集`,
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
  ): Promise<{ external_product_id: string; usable: boolean }> {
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
  async function ensureFastMossRankTab(): Promise<number> {
    const boardUrl = new URL('https://www.fastmoss.com/zh/e-commerce/newProducts');
    boardUrl.searchParams.set('region', 'MX');
    boardUrl.searchParams.set('page', '1');
    boardUrl.searchParams.set('l1_cid', '10');
    boardUrl.searchParams.set('is_cross_border', '1');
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
      await awaitDetailVerification(tabId, externalProductId);
      await new Promise((r) => setTimeout(r, 1_500));
    }
    return false;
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
    const verifyLimit = Math.min(Math.max(payload.verify_limit ?? 10, 1), 50);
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
      try {
        if (payload.include_ranking !== false) {
          const variants = ['top-sold', 'hot-sell', 'news-burst', 'video-rank'];
          patchPipeline({
            stage: 'RANKING',
            total: variants.length,
            done: 0,
            message: '正在准备 FastMoss 榜单页',
          });
          await ensureFastMossRankTab();
          for (let i = 0; i < variants.length; i++) {
            if (pipelineCancelled) throw new Error('CANCELLED');
            patchPipeline({
              label: `榜单采集（${i + 1}/${variants.length}）`,
              message: variants[i]!,
            });
            const variant = variants[i]!;
            const baseQuery: RankingQuery = {
                source: 'FASTMOSS',
                region: 'MX',
                categoryId: '10',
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
            patchPipeline({ done: i + 1 });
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
        const tasks = (await getApi().listDeepVerifyTasks({ limit: verifyLimit })).items ?? [];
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
        patchPipeline({ stage: 'QUEUE', label: '生成队列', message: '正在打分分档' });
        const generated = await getApi().generateSelectionQueue({});
        patchPipeline({
          running: false,
          stage: 'DONE',
          label: '完成',
          message: `候选 ${generated.candidate_count} 条，P0 ${generated.p0_count} 条`,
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
    await browser.tabs.reload(tab.id);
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

  /**
   * 执行店铺商品抓取：打开店铺页 → 分页调用 /api/shop/v3/goods → 保存为快照
   * 每次点击都会创建新快照，不覆盖历史；无商品时不创建空快照。
   * @param input 店铺链接与排序维度
   */
  async function runShopCollect(input: { shop_url: string; sort: ShopSortKey }): Promise<void> {
    if (shopProgress.running) throw new Error('已有店铺抓取正在进行，请等待完成');
    if (rankingProgress.running) throw new Error('榜单采集正在进行，请完成后再抓取店铺');
    const target = parseShopTarget(input.shop_url);
    const sortLabel = SHOP_SORT_OPTIONS.find((o) => o.value === input.sort)?.label ?? input.sort;
    const pageSize = 10;
    shopCancelled = false;
    shopProgress = {
      running: true,
      shop_id: target.shopId,
      shop_name: '',
      page: 0,
      fetched: 0,
      total: null,
      done: false,
      reason: 'REFRESHING_FASTMOSS',
    };
    await broadcastState();

    let snapshotId: string | undefined;
    let uploaded = 0;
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
        return;
      }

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
        if (!snapshotId) {
          const sample = onSaleItems[0] ?? items[0]!;
          region = String(sample.region ?? 'MX');
          const shopInfo =
            sample.shop_info && typeof sample.shop_info === 'object'
              ? (sample.shop_info as Record<string, unknown>)
              : null;
          const shopName = String(sample.shop_name ?? shopInfo?.name ?? '');
          const snapshot = await getApi().createShopSnapshot({
            region,
            filter_json: {
              shop_id: target.shopId,
              shop_name: shopName,
              shop_url: target.shopUrl,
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
        shopProgress = { ...shopProgress, page, fetched: uploaded, total };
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
      shopProgress = {
        ...shopProgress,
        running: false,
        done: true,
        reason: reason === 'UNKNOWN' ? 'NO_MORE_DATA' : reason,
      };
      await broadcastState();
      return;
    }
    const finalStatus = reason === 'CANCELLED' || reason === 'UPLOAD_PARTIAL'
      ? 'PARTIAL'
      : uploaded > 0
        ? 'COMPLETED'
        : 'FAILED';
    await getApi().finishSnapshot(snapshotId, finalStatus, uploaded).catch(() => undefined);
    shopProgress = {
      ...shopProgress,
      running: false,
      done: true,
      fetched: uploaded,
      reason: uploadFailed ? 'UPLOAD_PARTIAL' : reason,
      snapshot_id: snapshotId,
    };
    await broadcastState();
    void dlog('background', '店铺抓取完成', {
      shopId: target.shopId,
      snapshotId,
      uploaded,
      reason,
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
      await browser.tabs.reload(tabId);
      await waitTabLoaded(tabId);
      let lastError: unknown = e;
      for (let i = 0; i < 6; i++) {
        try {
          return await sendMsg('fastmoss.fetchApi', payload, tabId);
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
      await browser.tabs.reload(tab.id);
      await waitTabLoaded(tab.id);
      let lastError: unknown = e;
      for (let i = 0; i < 6; i++) {
        try {
          return await read();
        } catch (err) {
          lastError = err;
          if (!isMissingReceiver(err)) throw err;
          await new Promise((resolve) => setTimeout(resolve, 600));
        }
      }
      throw lastError;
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
        if (cp.active_batch_id) await getApi().batchAction(cp.active_batch_id, 'cancel', {}).catch(() => undefined);
        await saveCheckpoint({ ...cp, active_batch_id: null, active_task_id: null, runner_stage: 'IDLE', paused: false });
        currentSm = null;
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
        parseShopTarget(payload.shop_url);
        void runShopCollect(payload).catch((e) => {
          const reason = shopProgress.reason?.startsWith('FAILED')
            ? shopProgress.reason
            : `FAILED: ${(e as Error).message}`;
          shopProgress = { ...shopProgress, running: false, done: true, reason };
          void broadcastState();
        });
        return { started: true as const };
      }),
      'shop.getProgress': wrapHandler<'shop.getProgress'>(async () => shopProgress),
      'shop.cancelCollect': wrapHandler<'shop.cancelCollect'>(async () => {
        shopCancelled = true;
        return { cancelled: true as const };
      }),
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
        const query = { ...payload.query, region: pageSelection.region };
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
      // background → content script 的消息不会在 background 收到；占位返回错误
      'echotik.checkLogin': notHere(),
      'echotik.readPageSelection': notHere(),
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
        getApi().listSelectionQueue((payload ?? {}) as { queue_date?: string; tier?: string }),
      ),
      'selection.listWatchlistShops': wrapHandler<'selection.listWatchlistShops'>(async (payload) =>
        getApi().listWatchlistShops((payload ?? {}) as { shop_type?: string }),
      ),
      'selection.addWatchlistShop': wrapHandler<'selection.addWatchlistShop'>(async (payload) =>
        getApi().createWatchlistShop(payload as never),
      ),
      'selection.deleteWatchlistShop': wrapHandler<'selection.deleteWatchlistShop'>(async (payload) =>
        getApi().deleteWatchlistShop((payload as { shop_id: string }).shop_id),
      ),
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
   * 打开管理台：独立扩展页面（独立窗口），不叠加在任何网页上
   * 若已存在管理台窗口则聚焦复用，避免重复打开
   */
  async function openManagerPage(): Promise<void> {
    const url = browser.runtime.getURL('/manager.html');
    const tabs = await browser.tabs.query({ url: `${url}*` }).catch(() => []);
    const existing = tabs[0];
    if (existing?.id != null) {
      await browser.tabs.update(existing.id, { active: true });
      if (existing.windowId != null) {
        await browser.windows.update(existing.windowId, { focused: true });
      }
      return;
    }
    // 管理台初始高度占满当前显示器的可用工作区（自动避开系统菜单栏、Dock/任务栏）。
    // 宽度仍保持桌面工作区尺寸并居中，避免表格被过度拉宽。
    const [lastWindow, displays] = await Promise.all([
      browser.windows.getLastFocused().catch(() => null),
      browser.system.display.getInfo().catch(() => []),
    ]);
    const windowCenterX = (lastWindow?.left ?? 0) + (lastWindow?.width ?? 0) / 2;
    const windowCenterY = (lastWindow?.top ?? 0) + (lastWindow?.height ?? 0) / 2;
    const display = displays.find(({ workArea }) =>
      windowCenterX >= workArea.left
      && windowCenterX < workArea.left + workArea.width
      && windowCenterY >= workArea.top
      && windowCenterY < workArea.top + workArea.height,
    ) ?? displays.find(({ isPrimary }) => isPrimary) ?? displays[0];
    const workArea = display?.workArea;
    const width = Math.min(1080, workArea?.width ?? 1080);
    await browser.windows.create({
      url,
      type: 'popup',
      width,
      height: workArea?.height ?? 860,
      left: workArea ? workArea.left + Math.max(0, Math.round((workArea.width - width) / 2)) : undefined,
      top: workArea?.top,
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
