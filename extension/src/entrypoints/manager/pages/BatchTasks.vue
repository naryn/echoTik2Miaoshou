<script setup lang="ts">
/**
 * 批次任务页 BatchTasks（规范 §3.5）：批次列表 + 批次详情两层。
 * - 列表：批次号/来源快照/创建时间/总数/进度/成功/跳过/失败/不确定/客户端/状态/起止时间，日期+状态筛选
 * - 勾选多个批次依次执行：后台队列逐个启动，一个完成后自动开始下一个（关闭管理台仍继续）
 * - 详情：状态卡、开始/暂停/继续/停止/失败重试（按 §8.2 状态机启用禁用）、进度条、任务子表、
 *   结果过滤、单任务侧滑抽屉、采集尝试时间线
 * - 运行前检查（登录态/TikTok Tab/妙手/远程），不通过时显示具体错误与"重新检测"
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { sendMsg } from '@/shared/messaging';
import type { AttemptItem, BatchItem, BatchQueueItem, BatchRunQueue, CategoryNode, ClientMe, Paginated, TaskItem } from '@/shared/types';
import { BATCH_STATUSES } from '@/shared/types';
import { REGION_OPTIONS } from '@/shared/constants/regions';
import type { MessageMap } from '@/shared/types/messages';
import { refreshState, store } from '../store';
import { classifyError, formatTime, statusBadgeClass, statusText, taskStatusText, uuid } from '../utils';

/** 批次状态文案选项 */
const BATCH_STATUS_OPTIONS = BATCH_STATUSES.map((s) => ({ value: s, label: statusText(s) }));

const router = useRouter();

/**
 * 查看该批次的商品：跳到商品列表并带上批次过滤条件（含站点/榜单，便于识别）
 * @param b 批次
 */
function viewBatchProducts(b: BatchItem): void {
  const query: Record<string, string> = { batch_id: b.batch_id };
  if (b.snapshot?.snapshot_id) query.snapshot_id = b.snapshot.snapshot_id;
  if (b.snapshot?.region) query.region = b.snapshot.region;
  if (b.snapshot?.ranking_variant) query.variant = b.snapshot.ranking_variant;
  const source = b.source_platform ?? b.snapshot?.source_platform;
  if (source) query.source_platform = source;
  router.push({ path: '/products', query });
}

/** 来源平台选项（来自 background 注册表，便于后续扩展） */
const sources = ref<{ id: string; label: string }[]>([]);

/**
 * 来源平台展示名（缺省视为 EchoTik）
 * @param p 平台标识
 */
function sourceLabel(p?: string | null): string {
  const id = p ?? 'ECHOTIK';
  return sources.value.find((s) => s.id === id)?.label ?? id;
}

// ---------------- 批次列表 ----------------

/** 是否管理员角色（auth_users.role=ADMIN 时跨账号读取全量数据并可控制任意批次） */
const isAdmin = computed(() => store.state?.role === 'ADMIN');
/** 管理员：全量客户端（用于归属筛选与展示） */
const adminClients = ref<ClientMe[]>([]);
/** 管理员：客户端筛选 */
const adminClientFilter = ref('');

/** 列表筛选 */
const listFilter = ref({ status: '', date_from: '', date_to: '', region: '' });
const batches = ref<Paginated<BatchItem> | null>(null);
const listLoading = ref(false);
const listPage = ref(1);
const errorText = ref<string | null>(null);
const feedback = ref<string | null>(null);

/** 当前选中批次（详情层） */
const detail = ref<BatchItem | null>(null);
/** 任务子表 */
const tasks = ref<Paginated<TaskItem> | null>(null);
const taskPage = ref(1);
const taskStatus = ref('');
/** 任务抽屉 */
const taskDrawer = ref<TaskItem | null>(null);
/** 采集尝试时间线（批次详情） */
const attempts = ref<AttemptItem[]>([]);
/** 运行前检查结果 */
const precheck = ref<MessageMap['env.check']['res'] | null>(null);
const precheckErrors = ref<string[]>([]);
const acting = ref(false);
let activeBatchRefreshTimer: ReturnType<typeof setInterval> | null = null;

const ACTIVE_BATCH_STATUSES = new Set(['RUNNING', 'PAUSED', 'WAITING_VERIFICATION', 'RECOVERING']);

/**
 * 服务端按 TASK_STATUS 返回 summary.by_status（大写）；早期接口也可能返回
 * success/failed 等扁平字段。统一读取两种结构，避免任务状态计数显示为 0。
 */
function batchSummaryCount(b: BatchItem, outcome: 'success' | 'failed' | 'skipped' | 'unknown'): number {
  const summary = b.summary;
  if (!summary) return 0;
  return summary[outcome] ?? summary.by_status?.[outcome.toUpperCase()] ?? 0;
}

/** 批次进度（已处理/总数） */
function batchProgress(b: BatchItem): { done: number; total: number } {
  const s = b.summary ?? {};
  const done = batchSummaryCount(b, 'success') + batchSummaryCount(b, 'failed')
    + batchSummaryCount(b, 'skipped') + batchSummaryCount(b, 'unknown');
  return { done, total: s.total ?? done };
}

/** 列表中本页站点筛选（服务端不支持批次按站点过滤） */
const visibleBatches = computed(() => {
  const items = batches.value?.items ?? [];
  if (!listFilter.value.region) return items;
  return items.filter((b) => (b.config_json?.region as string) === listFilter.value.region);
});

// ---------------- 批次串行队列（勾选多个批次依次执行） ----------------

/** 可加入队列的批次状态（与列表“开始”按钮口径一致） */
const QUEUE_STARTABLE_STATUSES = new Set(['DRAFT', 'READY', 'PAUSED', 'CANCELLED']);
/** 队列项状态文案 */
const QUEUE_STATE_LABELS: Record<string, string> = {
  WAITING: '等待中',
  RUNNING: '执行中',
  DONE: '已完成',
  SKIPPED: '已跳过',
  FAILED: '失败',
  CANCELLED: '已取消',
};

/** 勾选的批次 ID（按列表顺序执行） */
const queueSelectedIds = ref<string[]>([]);
/** 后台持久化的批次队列（页面关闭后仍会继续执行） */
const queue = ref<BatchRunQueue | null>(null);
const queueBusy = ref(false);
const queueFeedback = ref<string | null>(null);

/** 是否可加入队列：本人且有可开始的状态 */
function canQueueBatch(b: BatchItem): boolean {
  return isMyBatch(b) && QUEUE_STARTABLE_STATUSES.has(b.status);
}

/** 当前页可勾选的批次 */
const queueableBatches = computed(() => visibleBatches.value.filter(canQueueBatch));
/** 当前页可勾选批次是否全部选中 */
const allQueueSelected = computed(() => queueableBatches.value.length > 0
  && queueableBatches.value.every((b) => queueSelectedIds.value.includes(b.batch_id)));
/** 队列是否仍在自动推进 */
const queueRunning = computed(() => !!queue.value?.active);
/** 队列中是否有正在执行的批次（取消队列后当前批次仍会继续） */
const queueHasRunning = computed(() => !!queue.value?.items.some((i) => i.state === 'RUNNING'));

/** 全选/取消全选当前页可执行批次 */
function toggleAllQueue(): void {
  queueSelectedIds.value = allQueueSelected.value ? [] : queueableBatches.value.map((b) => b.batch_id);
}

/** 队列项状态徽标样式 */
function queueBadgeClass(state: string): string {
  if (state === 'RUNNING') return 'badge info';
  if (state === 'DONE') return 'badge ok';
  if (state === 'FAILED') return 'badge err';
  if (state === 'SKIPPED' || state === 'CANCELLED') return 'badge warn';
  return 'badge';
}

/** 队列项补充说明：失败原因 / 批次结果 / 开始时间 */
function queueItemNote(item: BatchQueueItem): string {
  if (item.error) return item.error;
  if (item.batch_status) return statusText(item.batch_status);
  if (item.started_at) return `开始于 ${formatTime(item.started_at)}`;
  return '—';
}

/** 读取后台队列状态 */
async function loadQueue(): Promise<void> {
  try {
    queue.value = await sendMsg('batch.runQueueStatus', undefined);
  } catch {
    // 轮询失败保留上一次展示
  }
}

/**
 * 启动队列：按当前页勾选顺序创建队列，后台一个完成自动开始下一个
 */
async function startQueue(): Promise<void> {
  if (queueBusy.value) return;
  errorText.value = null;
  feedback.value = null;
  queueFeedback.value = null;
  const ids = visibleBatches.value
    .filter((b) => queueSelectedIds.value.includes(b.batch_id) && canQueueBatch(b))
    .map((b) => b.batch_id);
  if (!ids.length) {
    errorText.value = '请先勾选要依次执行的批次';
    return;
  }
  if (queueRunning.value) {
    errorText.value = '已有批次队列正在执行，请先取消或等待结束';
    return;
  }
  // 同一客户端同时只能跑一个批次：有活跃批次时先提示停止，避免整队依次被服务端拒绝
  const activeBatchId = store.state?.active_batch_id;
  if (activeBatchId) {
    errorText.value = `⚠ 请先停止当前批次（${activeBatchId.slice(0, 8)}）再启动队列`;
    conflictBatchId.value = activeBatchId;
    return;
  }
  const ok = await runPrecheck();
  if (!ok) {
    errorText.value = `运行前检查未通过：${precheckErrors.value.join('；')}`;
    return;
  }
  queueBusy.value = true;
  try {
    queue.value = await sendMsg('batch.runQueue', { batch_ids: ids });
    queueSelectedIds.value = [];
    const running = queue.value.items.find((i) => i.state === 'RUNNING');
    queueFeedback.value = running
      ? `已开始依次执行 ${queue.value.items.length} 个批次，当前执行 ${running.batch_id.slice(0, 8)}。`
      : `已创建队列（${queue.value.items.length} 个批次），等待开始。`;
    await loadBatches();
    await refreshState().catch(() => undefined);
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    queueBusy.value = false;
  }
}

/** 取消队列中尚未开始的批次（当前批次继续执行） */
async function cancelQueue(): Promise<void> {
  if (queueBusy.value) return;
  queueBusy.value = true;
  try {
    queue.value = await sendMsg('batch.cancelRunQueue', undefined);
    queueFeedback.value = '已取消队列中尚未开始的批次，当前批次继续执行。';
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    queueBusy.value = false;
  }
}

/** 清除已结束队列的展示记录 */
async function dismissQueue(): Promise<void> {
  await sendMsg('batch.dismissRunQueue', undefined).catch(() => undefined);
  queue.value = null;
  queueFeedback.value = null;
}

// 列表刷新后同步清理已不可勾选的批次 ID，避免开始队列时带上状态已变化的批次
watch(visibleBatches, (items) => {
  const selectable = new Set(items.filter(canQueueBatch).map((b) => b.batch_id));
  queueSelectedIds.value = queueSelectedIds.value.filter((id) => selectable.has(id));
});

// 队列由执行中变为结束时，给出汇总反馈
watch(
  () => queue.value?.active,
  (active, prev) => {
    if (prev !== true || active !== false || !queue.value) return;
    const count = (state: string): number => queue.value!.items.filter((i) => i.state === state).length;
    queueFeedback.value = `队列执行结束：完成 ${count('DONE')} 个，跳过 ${count('SKIPPED')} 个，失败 ${count('FAILED')} 个，取消 ${count('CANCELLED')} 个。`;
  },
);

/**
 * 客户端展示名（管理员跨客户端视图使用，缺失时回退到 client_id 前 8 位）
 * @param id 客户端 ID
 */
function clientLabel(id?: string | null): string {
  if (!id) return '—';
  const hit = adminClients.value.find((c) => c.client_id === id);
  return hit?.display_name || id.slice(0, 8);
}

/**
 * 加载管理员可见的全量客户端列表（仅管理员模式）
 */
async function loadAdminClients(): Promise<void> {
  if (!isAdmin.value) return;
  try {
    const r = await sendMsg('admin.listClients', undefined);
    adminClients.value = r.items;
  } catch {
    adminClients.value = [];
  }
}

/**
 * 加载批次列表
 * 普通模式：仅本客户端批次；管理员模式：远端全量批次（可按客户端筛选）
 */
async function loadBatches(): Promise<void> {
  listLoading.value = true;
  errorText.value = null;
  try {
    const payload = {
      status: listFilter.value.status || undefined,
      date_from: listFilter.value.date_from
        ? new Date(`${listFilter.value.date_from}T00:00:00.000Z`).toISOString()
        : undefined,
      date_to: listFilter.value.date_to
        ? new Date(`${listFilter.value.date_to}T23:59:59.999Z`).toISOString()
        : undefined,
      page: listPage.value,
      per_page: 20,
    };
    batches.value = isAdmin.value
      ? await sendMsg('admin.listBatches', {
          ...payload,
          client_id: adminClientFilter.value || undefined,
        })
      : await sendMsg('batch.list', payload);
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    listLoading.value = false;
  }
}

/**
 * 活动批次才轮询。列表原先只在首次进入时加载，任务完成后仍展示初始的
 * “运行中 0/1”快照；此处直接读取服务端最新批次状态与统计。
 */
async function refreshActiveBatches(): Promise<void> {
  const hasActiveListItem = (batches.value?.items ?? []).some((batch) => ACTIVE_BATCH_STATUSES.has(batch.status));
  const hasActiveDetail = !!detail.value && ACTIVE_BATCH_STATUSES.has(detail.value.status);
  if (!hasActiveListItem && !hasActiveDetail) return;
  if (detail.value) {
    try {
      detail.value = isAdmin.value
        ? await sendMsg('admin.getBatch', { batch_id: detail.value.batch_id })
        : await sendMsg('batch.get', { batch_id: detail.value.batch_id });
      await Promise.all([loadTasks(), loadAttempts()]);
    } catch {
      // 下一轮继续尝试；不以短暂网络错误覆盖用户当前视图。
    }
  }
  await loadBatches();
  await refreshState().catch(() => undefined);
}

/**
 * 打开批次详情
 * @param b 批次
 */
async function openDetail(b: BatchItem): Promise<void> {
  detail.value = null;
  taskPage.value = 1;
  taskStatus.value = '';
  try {
    detail.value = isAdmin.value
      ? await sendMsg('admin.getBatch', { batch_id: b.batch_id })
      : await sendMsg('batch.get', { batch_id: b.batch_id });
    await Promise.all([loadTasks(), loadAttempts()]);
  } catch (e) {
    errorText.value = classifyError(e).text;
  }
}

/**
 * 返回列表层并刷新
 */
async function backToList(): Promise<void> {
  detail.value = null;
  taskDrawer.value = null;
  await loadBatches();
}

/**
 * 加载任务子表
 * 管理员模式下走管理端接口（可读取任意客户端批次）
 */
async function loadTasks(): Promise<void> {
  if (!detail.value) return;
  try {
    const params = {
      batch_id: detail.value.batch_id,
      status: taskStatus.value || undefined,
      page: taskPage.value,
      per_page: 20,
    };
    tasks.value = isAdmin.value
      ? await sendMsg('admin.batchTasks', params)
      : await sendMsg('batch.tasks', params);
  } catch (e) {
    errorText.value = classifyError(e).text;
  }
}

/**
 * 加载批次采集尝试（作为错误与恢复事件时间线）
 */
async function loadAttempts(): Promise<void> {
  if (!detail.value) return;
  try {
    const r = await sendMsg('attempt.list', { batch_id: detail.value.batch_id, per_page: 50 });
    attempts.value = r.items;
  } catch {
    attempts.value = [];
  }
}

/**
 * 运行前检查：EchoTik 登录 / TikTok Tab / 妙手 / 远程连通
 * @returns 是否全部通过
 */
async function runPrecheck(): Promise<boolean> {
  precheckErrors.value = [];
  try {
    precheck.value = await sendMsg('env.check', undefined);
  } catch (e) {
    precheckErrors.value = [classifyError(e).text];
    return false;
  }
  const e = precheck.value;
  if (!e.server.connected) precheckErrors.value.push('远程服务器不可达');
  // 批次采集只依赖妙手 ERP 插件（EchoTik/FastMoss 榜单是快照来源，跑批不需要再开它们）
  if (e.miaoshou.checked && e.miaoshou.available === false) precheckErrors.value.push('妙手 ERP 插件未登录或不可用');
  return precheckErrors.value.length === 0;
}

/**
 * 判断批次是否归属于当前登录身份（admin 或普通用户自己的 client_id）。
 * 管理员能看全量，但只能操作自己 client_id 下的批次；别人的批次只能查看，操作按钮全灰。
 * 普通用户：天然只有自己 client_id 的批次，永远返回 true。
 *
 * @param b 目标批次
 */
function isMyBatch(b?: BatchItem | null): boolean {
  if (!b) return false;
  const selfId = store.state?.client_id;
  if (!selfId) return false;
  return b.client_id === selfId;
}

/** 当前互斥冲突缓存（start/resume 被拦截时记录下来，便于 UI 一键停止冲突批次） */
const conflictBatchId = ref<string | null>(null);

/**
 * 判断某批次是否可以 start/resume（仅在属于自己时才检查冲突，别人的批次不能操作）。
 * 互斥作用域固定为当前登录身份自己的 client_id。
 * @param b 目标批次
 * @returns null 表示可以 start；否则返回冲突批次
 */
function activeConflictFor(b: BatchItem): BatchItem | null {
  if (!isMyBatch(b)) return null; // 别人的批次不能操作，不参与互斥判断
  const selfId = store.state?.client_id;
  if (!selfId) return null;
  // ① 本客户端 runner checkpoint 里已绑别的活跃批次
  const state = store.state;
  if (state?.active_batch_id && state.active_batch_id !== b.batch_id && state.client_id === selfId) {
    const hit = (batches.value?.items ?? []).find((x) => x.batch_id === state.active_batch_id);
    if (hit) return hit;
    return { ...b, batch_id: state.active_batch_id, status: 'RUNNING', client_id: selfId } as BatchItem;
  }
  // ② 批次列表里自己 client_id 下有别的活跃状态
  return (batches.value?.items ?? []).find(
    (x) => x.batch_id !== b.batch_id
      && ACTIVE_BATCH_STATUSES.has(x.status)
      && x.client_id === selfId,
  ) ?? null;
}

/**
 * 一键停止冲突批次（用户被拦截后最常见的后续动作）
 */
async function stopConflictAndRetryStart(): Promise<void> {
  if (!conflictBatchId.value) return;
  const target = (batches.value?.items ?? []).find((x) => x.batch_id === conflictBatchId.value);
  if (!target) return;
  acting.value = true;
  errorText.value = null;
  try {
    await sendMsg('batch.cancel', { batch_id: target.batch_id });
    conflictBatchId.value = null;
    await loadBatches();
    await refreshState().catch(() => undefined);
    feedback.value = `冲突批次已停止（${target.batch_id.slice(0, 8)}），现在可以开始了。`;
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    acting.value = false;
  }
}

/**
 * 批次动作（开始/暂停/继续/停止/失败重试）。
 * 管理员权限：能看所有人的批次，能操作的仅限自己 client_id 下的；
 *   别人的批次按钮灰 + tooltip，调进来也直接拦。
 * 普通用户：天然只看到自己的。
 *
 * 互斥规则（仅自己 client_id 范围内生效）：
 *   同 client_id 同时只能一个活跃批次。互斥依据是 store.state.active_batch_id
 *   （本地 runner checkpoint）和 batches 列表里同 client_id 的 RUNNING/PAUSED 等。
 *   服务端状态机永远兜底（409 BATCH_ALREADY_ACTIVE）。
 *
 * @param target 目标批次；传 undefined 时取 detail.value（详情层模式）
 * @param action 动作
 */
async function batchActionFor(target: BatchItem | undefined, action: 'start' | 'pause' | 'resume' | 'cancel' | 'retryFailed'): Promise<void> {
  const batch = target ?? detail.value;
  if (!batch || acting.value) return;
  errorText.value = null;
  feedback.value = null;

  // 权限：只能操作自己 client_id 下的批次
  if (!isMyBatch(batch)) {
    const ownerName = isAdmin.value ? clientLabel(batch.client_id) : '';
    errorText.value = `⚠ 这是「${ownerName}」的批次，您没有操作权限。管理员仅可查看全量数据，只能操作自己创建/归属的批次。`;
    return;
  }

  // 跨批次互斥：start/resume 必须等自己 client_id 没有活跃批次
  if (action === 'start' || action === 'resume') {
    const conflict = activeConflictFor(batch);
    if (conflict) {
      conflictBatchId.value = conflict.batch_id;
      errorText.value = `⚠ 请先停止其他任务再继续。已有活跃批次：${conflict.batch_id.slice(0, 8)}（${statusText(conflict.status)}）`;
      return;
    }
    // 开始/继续前做运行前检查（本客户端环境）
    const okRun = await runPrecheck();
    if (!okRun) return;
  }

  acting.value = true;
  try {
    const id = batch.batch_id;
    let updated: BatchItem;
    if (action === 'start') updated = await sendMsg('batch.start', { batch_id: id });
    else if (action === 'pause') updated = await sendMsg('batch.pause', { batch_id: id });
    else if (action === 'resume') updated = await sendMsg('batch.resume', { batch_id: id });
    else if (action === 'cancel') updated = await sendMsg('batch.cancel', { batch_id: id });
    else {
      updated = await sendMsg('batch.retryFailed', { batch_id: id, idempotency_key: uuid() });
      feedback.value = `补采批次已创建：${updated.batch_id.slice(0, 8)}（仅含失败任务，关联原批次）。`;
      if (!target) detail.value = updated;
      await loadBatches();
      await refreshState().catch(() => undefined);
      return;
    }
    if (!target) {
      detail.value = updated;
      await loadTasks();
    }
    await loadBatches();
    await refreshState().catch(() => undefined);
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    acting.value = false;
  }
}

/** 详情层专用包装，列表行直接调 batchActionFor(b, action) */
function batchAction(action: 'start' | 'pause' | 'resume' | 'cancel' | 'retryFailed'): Promise<void> {
  return batchActionFor(undefined, action);
}

/**
 * 单条重新抓取：服务端重置为待抓取并跳过去重，本客户端随后领取并打开详情页
 * @param t 目标任务
 */
async function recollectTask(t: TaskItem): Promise<void> {
  if (acting.value) return;
  // 权限：只能重新抓取自己 client_id 下的任务
  const batch = (batches.value?.items ?? []).find((b) => b.batch_id === t.batch_id)
    ?? (detail.value?.batch_id === t.batch_id ? detail.value : null);
  if (batch && !isMyBatch(batch)) {
    const ownerName = isAdmin.value ? clientLabel(batch.client_id) : '';
    errorText.value = `⚠ 这是「${ownerName}」的任务，您没有重新抓取的权限。`;
    return;
  }
  errorText.value = null;
  feedback.value = null;
  acting.value = true;
  try {
    await sendMsg('batch.recollectTask', { task_id: t.task_id });
    feedback.value = '已重置为待抓取，正在领取并打开 TikTok 详情页…';
    await refreshState();
    await loadTasks();
    if (detail.value?.batch_id === t.batch_id) {
      detail.value = await sendMsg('batch.get', { batch_id: t.batch_id });
    }
    taskDrawer.value = null;
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    acting.value = false;
  }
}

/** 榜单变体/榜单类型中文名 */
const VARIANT_LABELS: Record<string, string> = { 'top-sold': '热销榜', 'hot-sell': '热推榜', 'news-burst': '新品榜', products: '商品库' };
const TYPE_LABELS: Record<string, string> = { daily: '日榜', weekly: '周榜', monthly: '月榜' };

/** EchoTik 分类树缓存（用于 category_id → 分类名解析） */
const categories = ref<CategoryNode[]>([]);
/** FastMoss 一级分类独立缓存 */
const fastMossCategories = ref<CategoryNode[]>([]);

/**
 * 将任意层级分类 ID 映射为其所属一级分类名称；未命中时回落为原始 ID 字符串。
 * @param categoryId 分类 ID（EchoTik 原始值或 FastMoss value）
 * @param source 来源平台，用于选择对应分类树
 */
function topCategoryLabel(categoryId?: string | null, source?: string | null): string {
  if (!categoryId) return '全部分类';
  const tree = source === 'FASTMOSS' ? fastMossCategories.value : categories.value;
  for (const top of tree) {
    if (top.value === categoryId) return top.label;
    const stack = [...(top.children ?? [])];
    while (stack.length) {
      const node = stack.pop()!;
      if (node.value === categoryId) return top.label;
      stack.push(...(node.children ?? []));
    }
  }
  return categoryId;
}

/**
 * 来源榜单条件展示：站点、榜单、类型、类目、榜单日期、快照条数
 * 快照缺失（按商品 ID 手工建批）时返回 null
 */
const snapshotInfo = computed(() => {
  const s = detail.value?.snapshot;
  if (!s) return null;
  const fmt = (v?: string | null): string => {
    if (!v) return '—';
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : v;
  };
  const period = s.period_start
    ? `${fmt(s.period_start)}${s.period_end ? ` ~ ${fmt(s.period_end)}` : ''}`
    : '—';
  return {
    source: sourceLabel(detail.value?.source_platform ?? s.source_platform),
    region: (s.region ?? '—').toUpperCase(),
    variant: VARIANT_LABELS[s.ranking_variant ?? ''] ?? s.ranking_variant ?? '—',
    type: TYPE_LABELS[s.ranking_type ?? ''] ?? s.ranking_type ?? '—',
    category: s.category_name ?? topCategoryLabel(s.category_id, detail.value?.source_platform ?? s.source_platform),
    period,
    total: s.total_entries ?? 0,
  };
});

const canStart = computed(() => !!detail.value
  && isMyBatch(detail.value)
  && ['DRAFT', 'READY', 'PAUSED', 'CANCELLED'].includes(detail.value.status)
  && !activeConflictFor(detail.value));
const canPause = computed(() => !!detail.value && isMyBatch(detail.value) && detail.value.status === 'RUNNING');
const canResume = computed(() => !!detail.value && isMyBatch(detail.value) && detail.value?.status === 'PAUSED'
  && !activeConflictFor(detail.value));
const canCancel = computed(() => !!detail.value && isMyBatch(detail.value)
  && !['COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED'].includes(detail.value.status));
const canRetryFailed = computed(() => !!detail.value && isMyBatch(detail.value)
  && (detail.value?.summary?.failed ?? 0) > 0);

/** 任务状态筛选选项 */
const TASK_FILTER_OPTIONS = [
  '', 'PENDING', 'LEASED', 'NAVIGATING', 'PAGE_READY', 'SUBMITTING', 'SUBMITTED',
  'SUCCESS', 'SKIPPED', 'FAILED', 'UNKNOWN', 'WAITING_VERIFICATION',
];

onMounted(async () => {
  await sendMsg('ranking.sources', undefined)
    .then((r) => {
      sources.value = r.items.map((s) => ({ id: s.id, label: s.label }));
    })
    .catch(() => undefined);
  // 加载分类树：快照里 category_id 是原始 ID，需要树缓存把它翻译成一级分类名
  await Promise.all([
    sendMsg('echotik.getCategories', undefined).then((r) => { categories.value = r.items; }).catch(() => undefined),
    sendMsg('ranking.getCategories', { source: 'FASTMOSS' }).then((r) => { fastMossCategories.value = r.items; }).catch(() => undefined),
  ]);
  await loadAdminClients();
  await loadBatches();
  await loadQueue();
  activeBatchRefreshTimer = setInterval(() => {
    void refreshActiveBatches();
    void loadQueue();
  }, 3_000);
});

onUnmounted(() => {
  if (activeBatchRefreshTimer) clearInterval(activeBatchRefreshTimer);
});

// 隐藏设置切换管理员模式后，重置到列表层并按新数据源重新加载
watch(isAdmin, async () => {
  detail.value = null;
  taskDrawer.value = null;
  attempts.value = [];
  listPage.value = 1;
  adminClientFilter.value = '';
  await loadAdminClients();
  await loadBatches();
});
</script>

<template>
  <div>
    <div v-if="errorText" class="alert-bar err" style="display:flex;align-items:center;gap:12px">
      <span>{{ errorText }}</span>
      <button v-if="conflictBatchId" class="act danger" :disabled="acting" @click="stopConflictAndRetryStart()">立即停止冲突批次</button>
    </div>
    <div v-if="feedback" class="alert-bar" style="background:#f0fdf4;border-color:#bbf7d0;color:#166534">{{ feedback }}</div>

    <!-- ============ 批次列表层 ============ -->
    <template v-if="!detail">
      <div class="card">
        <div class="form-row">
          <label>状态</label>
          <select v-model="listFilter.status" @change="((listPage = 1), loadBatches())">
            <option value="">全部</option>
            <option v-for="o in BATCH_STATUS_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
          </select>
        </div>
        <div class="form-row">
          <label>创建日期</label>
          <input v-model="listFilter.date_from" type="date" @change="((listPage = 1), loadBatches())" />
          <input v-model="listFilter.date_to" type="date" @change="((listPage = 1), loadBatches())" />
        </div>
        <div v-if="isAdmin" class="form-row">
          <label>客户端</label>
          <select v-model="adminClientFilter" @change="((listPage = 1), loadBatches())">
            <option value="">全部客户端</option>
            <option v-for="c in adminClients" :key="c.client_id" :value="c.client_id">
              {{ c.display_name || c.client_id.slice(0, 8) }}
            </option>
          </select>
        </div>
        <div class="form-row">
          <label>站点</label>
          <select v-model="listFilter.region">
            <option value="">全部</option>
            <option v-for="r in REGION_OPTIONS" :key="r.value" :value="r.value">{{ r.label }}（{{ r.value }}）</option>
          </select>
          <span class="muted small">（仅本页内筛选）</span>
        </div>
      </div>

      <!-- 勾选多个批次依次执行（后台队列，一个完成后自动开始下一个） -->
      <div v-if="queueableBatches.length" class="card">
        <div class="form-row" style="align-items:center">
          <label>依次执行</label>
          <span class="muted small">已勾选 {{ queueSelectedIds.length }} 个批次；按列表顺序逐个执行，一个完成后自动开始下一个。</span>
        </div>
        <div class="btn-row" style="margin-top: 0">
          <button class="primary" :disabled="!queueSelectedIds.length || queueBusy || queueRunning" @click="startQueue">
            {{ queueBusy ? '启动中…' : `依次执行已勾选（${queueSelectedIds.length}）` }}
          </button>
          <button class="act" :disabled="!queueSelectedIds.length || queueBusy" @click="queueSelectedIds = []">清空勾选</button>
          <span v-if="queueRunning" class="muted small">队列执行中，结束后才能启动新队列。</span>
        </div>
      </div>

      <!-- 队列进度：当前正在执行哪个批次、哪些已完成/跳过 -->
      <div v-if="queue && queue.items.length" class="card">
        <h3>
          批次队列
          <span v-if="queue.active" class="badge info">执行中</span>
          <span v-else-if="queueHasRunning" class="badge info">当前批次继续中（队列已取消）</span>
          <span v-else class="badge">已结束</span>
        </h3>
        <table class="list">
          <thead><tr><th>#</th><th>批次</th><th>状态</th><th>说明</th></tr></thead>
          <tbody>
            <tr v-for="(item, idx) in queue.items" :key="item.batch_id">
              <td class="small">{{ idx + 1 }}</td>
              <td class="mono small">{{ item.batch_id.slice(0, 8) }}</td>
              <td><span :class="queueBadgeClass(item.state)">{{ QUEUE_STATE_LABELS[item.state] ?? item.state }}</span></td>
              <td class="small muted">{{ queueItemNote(item) }}</td>
            </tr>
          </tbody>
        </table>
        <div class="btn-row">
          <button v-if="queue.active" class="act danger" :disabled="queueBusy" @click="cancelQueue">取消队列（当前批次继续）</button>
          <button v-else class="act" :disabled="queueBusy" @click="dismissQueue">关闭队列记录</button>
        </div>
        <p v-if="queueFeedback" class="small muted" style="margin-bottom: 0">{{ queueFeedback }}</p>
      </div>

      <div v-if="listLoading" class="muted small">加载中…</div>
      <div v-else-if="!visibleBatches.length" class="empty">
        暂无批次。可在「榜单采集」从历史快照创建 ERP 批次，或在「商品列表」勾选商品创建。
      </div>
      <div v-else class="card" style="padding: 8px">
        <table class="list">
          <thead>
            <tr>
              <th class="snapshot-check"><input type="checkbox" :checked="allQueueSelected" :disabled="!queueableBatches.length" aria-label="全选可执行批次" @change="toggleAllQueue" /></th>
              <th>批次号</th><th v-if="isAdmin">客户端</th><th>创建时间</th><th>进度</th><th>结果</th><th>状态</th><th>起止</th><th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in visibleBatches" :key="b.batch_id" :class="{ 'row-other': !isMyBatch(b) }">
              <td class="snapshot-check">
                <input
                  v-if="canQueueBatch(b)"
                  v-model="queueSelectedIds"
                  type="checkbox"
                  :value="b.batch_id"
                  :aria-label="`选择批次 ${b.batch_id}`"
                />
              </td>
              <td>
                <div class="mono">{{ b.batch_id.slice(0, 8) }}</div>
                <div class="small"><span class="badge info">{{ sourceLabel(b.source_platform ?? b.snapshot?.source_platform) }}</span></div>
                <div class="muted small mono" v-if="b.source_snapshot_id">快照 {{ b.source_snapshot_id.slice(0, 8) }}</div>
                <div class="muted small mono" v-if="b.parent_batch_id">补采自 {{ b.parent_batch_id.slice(0, 8) }}</div>
              </td>
              <td v-if="isAdmin" class="small">
                {{ clientLabel(b.client_id) }}
                <div class="muted mono">{{ b.client_id?.slice(0, 8) ?? '—' }}</div>
                <span v-if="isMyBatch(b)" class="badge ok">我的</span>
                <span v-else class="badge info">他人</span>
              </td>
              <td class="small">{{ formatTime(b.created_at) }}</td>
              <td class="small">{{ batchProgress(b).done }}/{{ batchProgress(b).total || '—' }}</td>
              <td class="small">
                成 {{ batchSummaryCount(b, 'success') }} 跳 {{ batchSummaryCount(b, 'skipped') }}<br />
                败 {{ batchSummaryCount(b, 'failed') }} 未 {{ batchSummaryCount(b, 'unknown') }}
              </td>
              <td><span :class="statusBadgeClass(b.status)">{{ statusText(b.status) }}</span></td>
              <td class="small muted">{{ formatTime(b.started_at) }}<br />{{ formatTime(b.finished_at) }}</td>
              <td>
                <button class="link" @click="openDetail(b)">详情</button>
                <button class="link" @click="viewBatchProducts(b)">商品</button>
                <template v-if="isMyBatch(b)">
                  <template v-if="['DRAFT', 'READY', 'PAUSED', 'CANCELLED'].includes(b.status)">
                    <button class="link" :disabled="acting || !!activeConflictFor(b)"
                      :title="activeConflictFor(b) ? '请先停止其他活跃批次' : ''"
                      @click="batchActionFor(b, 'start')">开始</button>
                  </template>
                  <template v-if="b.status === 'RUNNING'">
                    <button class="link" :disabled="acting" @click="batchActionFor(b, 'pause')">暂停</button>
                    <button class="link" :disabled="acting" @click="batchActionFor(b, 'cancel')">停止</button>
                  </template>
                  <template v-if="b.status === 'PAUSED'">
                    <button class="link" :disabled="acting || !!activeConflictFor(b)"
                      :title="activeConflictFor(b) ? '请先停止其他活跃批次' : ''"
                      @click="batchActionFor(b, 'resume')">继续</button>
                    <button class="link" :disabled="acting" @click="batchActionFor(b, 'cancel')">停止</button>
                  </template>
                  <template v-if="(b.summary?.failed ?? 0) > 0 && ['COMPLETED', 'COMPLETED_WITH_ERRORS'].includes(b.status)">
                    <button class="link" :disabled="acting" @click="batchActionFor(b, 'retryFailed')">补采</button>
                  </template>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
        <div class="pager" v-if="batches">
          <button class="act" :disabled="listPage <= 1" @click="((listPage--), loadBatches())">上一页</button>
          <span>第 {{ batches.page }} 页 / 共 {{ batches.total }} 批</span>
          <button class="act" :disabled="listPage * 20 >= batches.total" @click="((listPage++), loadBatches())">下一页</button>
        </div>
      </div>
    </template>

    <!-- ============ 批次详情层 ============ -->
    <template v-else>
      <div class="card">
        <div class="btn-row" style="margin-top: 0; margin-bottom: 8px">
          <button class="act" @click="backToList">← 返回列表</button>
        </div>
        <h3>
          批次 <span class="mono">{{ detail.batch_id.slice(0, 8) }}</span>
          <span class="badge info">{{ sourceLabel(detail.source_platform ?? detail.snapshot?.source_platform) }}</span>
          <span :class="statusBadgeClass(detail.status)">{{ statusText(detail.status) }}</span>
          <span v-if="store.state?.active_batch_id === detail.batch_id" class="badge info">本客户端执行中</span>
          <span v-if="isAdmin" class="badge info">
            管理员 · {{ clientLabel(detail.client_id) }}
            <span v-if="isMyBatch(detail)" class="badge ok" style="margin-left:4px">我的</span>
            <span v-else class="badge warn" style="margin-left:4px">他人（只读）</span>
          </span>
        </h3>
        <div class="small muted">
          创建 {{ formatTime(detail.created_at) }} · 开始 {{ formatTime(detail.started_at) }} · 结束 {{ formatTime(detail.finished_at) }}
          <template v-if="detail.source_snapshot_id"> · 来源快照 <span class="mono">{{ detail.source_snapshot_id.slice(0, 8) }}</span></template>
          <template v-if="detail.parent_batch_id"> · 补采自 <span class="mono">{{ detail.parent_batch_id.slice(0, 8) }}</span></template>
        </div>
        <!-- 来源榜单信息：站点/榜单/类型/类目/日期/条数 -->
        <div v-if="snapshotInfo" class="small" style="margin-top: 4px">
          来源 {{ snapshotInfo.source }} · 榜单 {{ snapshotInfo.region }} · {{ snapshotInfo.variant }} · {{ snapshotInfo.type }} ·
          类目 {{ snapshotInfo.category }} · 日期 {{ snapshotInfo.period }} · 快照 {{ snapshotInfo.total }} 条
        </div>
        <div class="progress" style="margin: 8px 0">
          <div :style="{ width: (batchProgress(detail).total ? Math.round((batchProgress(detail).done / batchProgress(detail).total) * 100) : 0) + '%' }"></div>
        </div>
        <div class="small">
          进度 {{ batchProgress(detail).done }}/{{ batchProgress(detail).total || '—' }} ·
          成功 {{ batchSummaryCount(detail, 'success') }} · 跳过 {{ batchSummaryCount(detail, 'skipped') }} ·
          失败 {{ batchSummaryCount(detail, 'failed') }} · 不确定 {{ batchSummaryCount(detail, 'unknown') }}
        </div>
        <div class="btn-row" style="flex-wrap: wrap">
          <button class="primary" :disabled="!canStart || acting" @click="batchAction('start')">{{ detail.status === 'CANCELLED' ? '重新开始' : '开始' }}</button>
          <button class="act" :disabled="!canPause || acting" @click="batchAction('pause')">暂停</button>
          <button class="act" :disabled="!canResume || acting" @click="batchAction('resume')">继续</button>
          <button class="act danger" :disabled="!canCancel || acting" @click="batchAction('cancel')">停止</button>
          <button class="act" :disabled="!canRetryFailed || acting" @click="batchAction('retryFailed')">失败重试</button>
          <button class="act" @click="viewBatchProducts(detail)">查看商品</button>
        </div>
        <div v-if="isAdmin" class="small muted" style="margin-top: 6px">
          跨客户端控制：开始/暂停/停止/失败重试均会作用于该批次归属的客户端。
        </div>
        <!-- 运行前检查结果：不通过时显示具体错误与重新检测 -->
        <div v-if="precheckErrors.length" class="alert-bar err" style="margin-top: 8px">
          运行前检查未通过：
          <ul style="margin: 4px 0; padding-left: 18px">
            <li v-for="e in precheckErrors" :key="e">{{ e }}</li>
          </ul>
          <button class="act" @click="runPrecheck">重新检测</button>
        </div>
      </div>

      <!-- 任务子表 -->
      <div class="card" style="padding: 8px">
        <div class="form-row">
          <label>结果过滤</label>
          <select v-model="taskStatus" @change="((taskPage = 1), loadTasks())">
            <option v-for="s in TASK_FILTER_OPTIONS" :key="s" :value="s">{{ s ? statusText(s) : '全部' }}</option>
          </select>
        </div>
        <div v-if="!tasks || !tasks.items.length" class="empty">无任务记录。</div>
        <template v-else>
          <table class="list">
            <thead><tr><th>任务</th><th>商品</th><th>状态</th><th>错误码</th><th>更新</th><th></th></tr></thead>
            <tbody>
              <tr v-for="t in tasks.items" :key="t.task_id">
                <td class="mono">{{ t.task_id.slice(0, 8) }}</td>
                <td class="small">
                  {{ t.product?.title ?? '—' }}
                  <div class="muted mono">{{ t.product?.external_product_id ?? t.product_id }}</div>
                </td>
                <td><span :class="statusBadgeClass(t.status)">{{ taskStatusText(t) }}</span></td>
                <td class="small mono">{{ t.last_error_code ?? '—' }}</td>
                <td class="small">{{ formatTime(t.updated_at) }}</td>
                <td>
                  <button class="link" @click="taskDrawer = t">详情</button>
                  <button
                    v-if="['SKIPPED', 'FAILED'].includes(t.status)"
                    class="link"
                    :disabled="acting"
                    @click="recollectTask(t)"
                  >重新抓取</button>
                </td>
              </tr>
            </tbody>
          </table>
          <div class="pager">
            <button class="act" :disabled="taskPage <= 1" @click="((taskPage--), loadTasks())">上一页</button>
            <span>第 {{ tasks.page }} 页 / 共 {{ tasks.total }} 任务</span>
            <button class="act" :disabled="taskPage * 20 >= tasks.total" @click="((taskPage++), loadTasks())">下一页</button>
          </div>
        </template>
      </div>

      <!-- 采集尝试时间线（错误与恢复事件） -->
      <div class="card">
        <h3>采集尝试时间线（最近 {{ attempts.length }} 条）</h3>
        <div v-if="!attempts.length" class="empty">暂无采集尝试记录。</div>
        <table v-else class="list">
          <thead><tr><th>时间</th><th>任务</th><th>阶段</th><th>结果</th><th>错误码</th></tr></thead>
          <tbody>
            <tr v-for="a in attempts" :key="a.attempt_id">
              <td class="small">{{ formatTime(a.started_at) }}</td>
              <td class="mono small">{{ a.task_id.slice(0, 8) }}</td>
              <td class="small">{{ a.stage ?? '—' }}</td>
              <td><span :class="statusBadgeClass(a.result)">{{ statusText(a.result) }}</span></td>
              <td class="small mono">{{ a.error_code ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>

    <!-- 单任务侧滑抽屉 -->
    <template v-if="taskDrawer">
      <div class="drawer-mask" @click="taskDrawer = null"></div>
      <div class="drawer">
        <h3>任务详情</h3>
        <div class="kv"><b>任务 ID</b><span class="mono">{{ taskDrawer.task_id }}</span></div>
        <div class="kv"><b>批次</b><span class="mono">{{ taskDrawer.batch_id.slice(0, 8) }}</span></div>
        <div class="kv"><b>状态</b><span :class="statusBadgeClass(taskDrawer.status)">{{ taskStatusText(taskDrawer) }}</span></div>
        <div class="kv"><b>尝试次数</b><span>{{ taskDrawer.attempt_count ?? '—' }}</span></div>
        <div class="kv"><b>错误码</b><span class="mono">{{ taskDrawer.last_error_code ?? '—' }}</span></div>
        <div class="kv"><b>租约到期</b><span>{{ formatTime(taskDrawer.lease_expires_at) }}</span></div>
        <div class="kv"><b>商品</b><span>{{ taskDrawer.product?.title ?? '—' }}</span></div>
        <div class="kv"><b>TikTok ID</b><span class="mono">{{ taskDrawer.product?.external_product_id ?? taskDrawer.product_id }}</span></div>
        <div class="kv"><b>站点</b><span>{{ taskDrawer.product?.region ?? '—' }}</span></div>
        <div class="kv"><b>创建/更新</b><span>{{ formatTime(taskDrawer.created_at) }} / {{ formatTime(taskDrawer.updated_at) }}</span></div>
        <div class="btn-row" style="margin-top: 10px">
          <button
            v-if="['SKIPPED', 'FAILED'].includes(taskDrawer.status)"
            class="primary"
            :disabled="acting"
            @click="recollectTask(taskDrawer)"
          >重新抓取</button>
          <button class="act" @click="taskDrawer = null">关闭</button>
        </div>
      </div>
    </template>
  </div>
</template>
