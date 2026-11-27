<script setup lang="ts">
/**
 * 选品页（模块一）：一键全流程 + 对标店铺 + 每日选品队列
 * - 一键全流程：FastMoss 四榜采集 → 批量详情页深度验证 → 生成当日队列
 * - 对标店铺：增删监控店铺，并把店铺商品并入候选池
 * - 每日队列：P0/P1/P2 查看（服务端亦每日定时自动跑）
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { sendMsg } from '@/shared/messaging';
import type {
  MiaoshouCollectBoxFailReason,
  SelectionCandidate,
  SelectionPipelineState,
  SelectionWatchlistShop,
} from '@/shared/types/messages';
import type { ShopCollectProgress, ShopSearchCategory, ShopSearchItem, SnapshotSummary } from '@/shared/types';
import { dlog } from '@/modules/debug/log';
import { store } from '../store';
import { classifyError, formatTime } from '../utils';

/** 当前账号是否管理员：管理员可看到全部客户端采集的店铺快照 */
const isAdmin = computed(() => store.state?.role === 'ADMIN');

/** 队列数据 */
const items = ref<SelectionCandidate[]>([]);
/** 档位筛选 */
const tierFilter = ref('');
/** 队列日期 */
const queueDate = ref<string>('');
/** 加载中 */
const loading = ref(false);
/** 操作进行中 */
const generating = ref(false);
const capturing = ref(false);
/** 主图加载失败的商品，避免浏览器反复请求坏链接。 */
const brokenProductImages = ref<Record<string, true>>({});
/** 当日队列当前正在预览大图的商品。 */
const previewItem = ref<SelectionCandidate | null>(null);
/** 最近复制成功的行内操作（`字段:product_id`），用于短暂显示“已复制”。 */
const copiedRowAction = ref<string | null>(null);
/** 正在发起妙手标题搜索的商品 product_id。 */
const searchingTitleProductId = ref<string | null>(null);
/** 提示 / 错误 */
const notice = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);

/** ---------- 一键全流程 ---------- */

/** 全流程状态 */
const pipeline = ref<SelectionPipelineState>({
  running: false,
  stage: 'IDLE',
  label: '未运行',
  total: 0,
  done: 0,
  failed: 0,
  message: '',
  errors: [],
});
/** 是否先跑榜单采集 */
const includeRanking = ref(true);
/** 本轮深度验证条数 */
const verifyLimit = ref(50);
/** 每个榜单抓取条数 */
const rankingLimit = ref(50);
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** 进度百分比 */
const pipelinePercent = computed(() => {
  if (!pipeline.value.running && pipeline.value.stage === 'IDLE') return 0;
  if (pipeline.value.total <= 0) return pipeline.value.running ? 5 : 100;
  return Math.min(100, Math.round((pipeline.value.done / pipeline.value.total) * 100));
});

/** 阶段中文 */
function stageText(stage: string): string {
  const map: Record<string, string> = {
    IDLE: '未运行',
    RANKING: '榜单采集',
    DETAIL: '深度验证',
    QUEUE: '生成队列',
    DONE: '完成',
    FAILED: '失败',
    CANCELLED: '已取消',
  };
  return map[stage] ?? stage;
}

/** 读取全流程进度 */
async function refreshPipeline(): Promise<void> {
  try {
    pipeline.value = await sendMsg('selection.pipelineProgress', undefined);
  } catch {
    // 轮询失败不打扰用户
  }
}

/** 启动进度轮询 */
function startPolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void (async () => {
      await refreshPipeline();
      if (!pipeline.value.running) {
        stopPolling();
        await loadQueue();
      }
    })();
  }, 1500);
}

/** 停止进度轮询 */
function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 开始一键全流程 */
async function runPipeline(): Promise<void> {
  notice.value = null;
  try {
    pipeline.value = await sendMsg('selection.runPipeline', {
      include_ranking: includeRanking.value,
      verify_limit: verifyLimit.value,
      ranking_limit: rankingLimit.value,
    });
    startPolling();
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/** 取消一键全流程 */
async function cancelPipeline(): Promise<void> {
  try {
    pipeline.value = await sendMsg('selection.cancelPipeline', undefined);
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/** ---------- 对标店铺 ---------- */

/** 监控店铺列表 */
const shops = ref<SelectionWatchlistShop[]>([]);
/** 对标店铺模块是否展开（默认收起） */
const benchmarkExpanded = ref(false);
/** 新增店铺输入 */
const shopInput = ref('');
const shopName = ref('');
const shopRegion = ref('US');
const shopBusy = ref(false);

/** 勾选待采集的店铺（watchlist 行 ID） */
const selectedShopIds = ref<string[]>([]);
/** 批量采集启动中 */
const batchStarting = ref(false);
/** 后台店铺采集进度（含批量汇总） */
const batchProgress = ref<ShopCollectProgress | null>(null);
let batchPollTimer: ReturnType<typeof setInterval> | null = null;

/** 表头全选（只作用于当前列表） */
const allShopsSelected = computed({
  get: () => shops.value.length > 0 && shops.value.every((s) => selectedShopIds.value.includes(s.shop_id)),
  set: (checked: boolean) => {
    selectedShopIds.value = checked ? shops.value.map((s) => s.shop_id) : [];
  },
});

/** 批量串行采集是否仍在进行 */
const batchRunning = computed(() => {
  const batch = batchProgress.value?.batch;
  return !!batch && !batch.finished;
});

/** 批量采集失败原因中文映射（其余原样展示） */
const BATCH_REASON_TEXT: Record<string, string> = {
  WAITING_VERIFICATION: 'FastMoss 验证未完成（已停止后续店铺）',
  CONTENT_SCRIPT_MISSING: 'FastMoss 页面脚本未连接（已停止后续店铺）',
  UPLOAD_PARTIAL: '部分明细上传失败',
};

function batchErrorText(error: string): string {
  return error.replace(
    /WAITING_VERIFICATION|CONTENT_SCRIPT_MISSING|UPLOAD_PARTIAL/g,
    (reason) => BATCH_REASON_TEXT[reason] ?? reason,
  );
}

/** 下拉可快速添加的最近抓取店铺 */
interface RecentShopOption {
  id: string;
  name: string;
  region: string;
}

const recentShopOptions = ref<RecentShopOption[]>([]);
const recentShopPick = ref('');
const recentShopBusy = ref(false);

/** ---------- 类目商家同步 ---------- */

/** 站点一级类目（读取失败时降级为手填类目 ID） */
const syncCategories = ref<ShopSearchCategory[]>([]);
const syncCategoryId = ref('10');
const syncRegion = ref('MX');
const syncPages = ref(3);
const syncBusy = ref(false);
/** 同步结果（只读，不自动加入对标店铺） */
const syncResults = ref<ShopSearchItem[]>([]);
const syncTotal = ref<number | null>(null);
const syncWarnings = ref<string[]>([]);
const syncSelected = ref<string[]>([]);
const syncAddBusy = ref(false);

/** 已加入对标店铺的 FastMoss 店铺 ID */
const addedShopIdSet = computed(() => new Set(shops.value.map((s) => s.fastmoss_shop_id)));

/** 同步结果中仍可加入的店铺 */
const syncSelectable = computed(() =>
  syncResults.value.filter((r) => !addedShopIdSet.value.has(r.shop_id)),
);

const allSyncSelected = computed(
  () =>
    syncSelectable.value.length > 0 &&
    syncSelectable.value.every((r) => syncSelected.value.includes(r.shop_id)),
);

function toggleAllSync(event: Event): void {
  const checked = (event.target as HTMLInputElement).checked;
  syncSelected.value = checked ? syncSelectable.value.map((r) => r.shop_id) : [];
}

/** 读取站点一级类目；失败时保留手填类目 ID 的输入方式 */
async function loadSyncCategories(): Promise<void> {
  try {
    const res = await sendMsg('shopSearch.categories', {
      region: syncRegion.value.trim().toUpperCase() || 'MX',
    });
    syncCategories.value = res.items;
    if (res.items.length && !res.items.some((c) => c.id === syncCategoryId.value)) {
      syncCategoryId.value = res.items.some((c) => c.id === '10') ? '10' : res.items[0]!.id;
    }
  } catch {
    syncCategories.value = [];
  }
}

/** 同步指定类目的商家列表（只读） */
async function syncShops(): Promise<void> {
  syncBusy.value = true;
  notice.value = null;
  try {
    const res = await sendMsg('shopSearch.sync', {
      region: syncRegion.value.trim().toUpperCase() || 'MX',
      seller_type: 2,
      l1_cid: syncCategoryId.value.trim(),
      pages: Number(syncPages.value) || 1,
    });
    syncResults.value = res.items;
    syncTotal.value = res.total;
    syncWarnings.value = res.warnings;
    // 默认勾选未加入对标店铺的商家，方便一键加入
    syncSelected.value = res.items
      .filter((r) => !addedShopIdSet.value.has(r.shop_id))
      .map((r) => r.shop_id);
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    syncBusy.value = false;
  }
}

/** 把勾选的同步结果加入对标店铺，并自动勾选到对标表便于直接批量采集 */
async function addSyncedShops(): Promise<void> {
  const targets = syncResults.value.filter(
    (r) => syncSelected.value.includes(r.shop_id) && !addedShopIdSet.value.has(r.shop_id),
  );
  if (!targets.length) {
    notice.value = { kind: 'err', text: '请先勾选要加入的店铺' };
    return;
  }
  syncAddBusy.value = true;
  notice.value = null;
  const addedIds: string[] = [];
  const errors: string[] = [];
  for (const target of targets) {
    try {
      await sendMsg('selection.addWatchlistShop', {
        fastmoss_shop_id: target.shop_id,
        shop_name: target.shop_name,
        shop_type: 'BENCHMARK',
        region: target.region || syncRegion.value.trim().toUpperCase() || 'MX',
        seller_type: 2,
      });
      addedIds.push(target.shop_id);
    } catch (e) {
      errors.push(`${target.shop_name}：${classifyError(e).text}`);
    }
  }
  syncSelected.value = [];
  await loadShops();
  await loadRecentShops();
  // 新加入的店铺直接勾选，接着可点「采集选中店铺」
  const newRows = shops.value
    .filter((s) => addedIds.includes(s.fastmoss_shop_id))
    .map((s) => s.shop_id);
  selectedShopIds.value = Array.from(new Set([...selectedShopIds.value, ...newRows]));
  notice.value = errors.length
    ? { kind: 'err', text: `已加入 ${addedIds.length} 家，失败 ${errors.length} 家：${errors.join('；')}` }
    : { kind: 'ok', text: `已加入对标店铺 ${addedIds.length} 家，已自动勾选，可直接批量采集。` };
  syncAddBusy.value = false;
}

/** 从店铺链接或纯 ID 中解析 FastMoss 店铺 ID */
function parseShopId(input: string): string {
  const text = input.trim();
  if (!text) return '';
  const urlMatch = text.match(/shop-marketing\/(?:detail\/)?(\d{5,})/);
  if (urlMatch?.[1]) return urlMatch[1];
  const idMatch = text.match(/(\d{5,})/);
  return idMatch?.[1] ?? '';
}

/** 加载监控店铺 */
async function loadShops(): Promise<void> {
  try {
    const res = await sendMsg('selection.listWatchlistShops', { shop_type: 'BENCHMARK' });
    shops.value = res.items ?? [];
    // 店铺被删除后清理残留勾选，避免批量采集带上不存在的行
    const ids = new Set(shops.value.map((s) => s.shop_id));
    selectedShopIds.value = selectedShopIds.value.filter((id) => ids.has(id));
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/**
 * 读取最近抓取的店铺（服务端店铺快照去重，按采集时间倒序取前 10 家）
 * 已加入对标店铺的店铺不再列出，避免重复添加。
 */
async function loadRecentShops(): Promise<void> {
  try {
    const params = {
      ranking_type: 'shop',
      source_platform: 'FASTMOSS',
      page: 1,
      per_page: 50,
    };
    const res = isAdmin.value
      ? await sendMsg('admin.listSnapshots', params)
      : await sendMsg('snapshot.list', params);
    const seen = new Set<string>();
    const options: RecentShopOption[] = [];
    const items = [...res.items].sort((a, b) =>
      (b.capture_started_at ?? '').localeCompare(a.capture_started_at ?? ''),
    );
    for (const snapshot of items as SnapshotSummary[]) {
      const filter = (snapshot.filter_json ?? {}) as Record<string, unknown>;
      const id = String(filter.shop_id ?? '').trim();
      if (!/^\d{5,}$/.test(id) || seen.has(id)) continue;
      seen.add(id);
      const region = String(snapshot.region ?? 'US').trim().toUpperCase();
      options.push({
        id,
        name: String(filter.shop_name ?? '').trim() || `店铺 ${id}`,
        region: /^[A-Z]{2}$/.test(region) ? region : 'US',
      });
      if (options.length >= 10) break;
    }
    recentShopOptions.value = options.filter(
      (o) => !shops.value.some((s) => s.fastmoss_shop_id === o.id),
    );
  } catch {
    recentShopOptions.value = [];
  }
}

/** 把最近抓取的店铺快速加入对标店铺 */
async function addRecentShop(): Promise<void> {
  const hit = recentShopOptions.value.find((o) => o.id === recentShopPick.value);
  if (!hit) return;
  recentShopBusy.value = true;
  notice.value = null;
  try {
    await sendMsg('selection.addWatchlistShop', {
      fastmoss_shop_id: hit.id,
      shop_name: hit.name,
      shop_type: 'BENCHMARK',
      region: hit.region,
      seller_type: 2,
    });
    recentShopPick.value = '';
    await loadShops();
    // 快速添加后直接勾选，方便接着批量采集
    const added = shops.value.find((s) => s.fastmoss_shop_id === hit.id);
    if (added && !selectedShopIds.value.includes(added.shop_id)) {
      selectedShopIds.value = [...selectedShopIds.value, added.shop_id];
    }
    await loadRecentShops();
    notice.value = { kind: 'ok', text: `已加入对标店铺：${hit.name}` };
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    recentShopBusy.value = false;
  }
}

/** 新增对标店铺 */
async function addShop(): Promise<void> {
  const id = parseShopId(shopInput.value);
  if (!id) {
    notice.value = { kind: 'err', text: '请填写有效的 FastMoss 店铺链接或店铺 ID' };
    return;
  }
  shopBusy.value = true;
  notice.value = null;
  try {
    await sendMsg('selection.addWatchlistShop', {
      fastmoss_shop_id: id,
      shop_name: shopName.value.trim() || `店铺 ${id}`,
      shop_type: 'BENCHMARK',
      region: shopRegion.value.trim().toUpperCase() || 'US',
      seller_type: 2,
    });
    shopInput.value = '';
    shopName.value = '';
    await loadShops();
    await loadRecentShops();
    notice.value = { kind: 'ok', text: `已加入对标店铺：${id}` };
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    shopBusy.value = false;
  }
}

/** 删除对标店铺 */
async function removeShop(shop: SelectionWatchlistShop): Promise<void> {
  shopBusy.value = true;
  try {
    await sendMsg('selection.deleteWatchlistShop', { shop_id: shop.shop_id });
    await loadShops();
    await loadRecentShops();
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    shopBusy.value = false;
  }
}

/** 采集对标店铺商品（复用店铺采集流程） */
async function collectShop(shop: SelectionWatchlistShop): Promise<void> {
  try {
    await sendMsg('shop.startCollect', {
      shop_url: `https://www.fastmoss.com/zh/shop-marketing/detail/${shop.fastmoss_shop_id}`,
      sort: 'sold_count',
    });
    notice.value = {
      kind: 'ok',
      text: `已启动「${shop.shop_name}」商品采集，进度见「店铺采集」页。`,
    };
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/** 采集勾选的店铺：后台按勾选顺序串行执行，一家结束自动下一家 */
async function collectSelectedShops(): Promise<void> {
  const targets = shops.value.filter((s) => selectedShopIds.value.includes(s.shop_id));
  if (!targets.length) {
    notice.value = { kind: 'err', text: '请先勾选要采集的店铺' };
    return;
  }
  batchStarting.value = true;
  notice.value = null;
  try {
    const res = await sendMsg('shop.startBatchCollect', {
      shop_urls: targets.map(
        (s) => `https://www.fastmoss.com/zh/shop-marketing/detail/${s.fastmoss_shop_id}`,
      ),
      sort: 'sold_count',
    });
    selectedShopIds.value = [];
    notice.value = {
      kind: 'ok',
      text: `已启动 ${res.total} 家店铺串行采集，一家完成后自动开始下一家。`,
    };
    await refreshBatchProgress();
    startBatchPolling();
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    batchStarting.value = false;
  }
}

/** 读取后台店铺采集进度 */
async function refreshBatchProgress(): Promise<void> {
  try {
    batchProgress.value = await sendMsg('shop.getProgress', undefined);
  } catch {
    // 轮询失败不打扰用户
  }
}

/** 轮询批量进度，结束后提示汇总并刷新店铺列表 */
function startBatchPolling(): void {
  if (batchPollTimer) return;
  batchPollTimer = setInterval(() => {
    void (async () => {
      await refreshBatchProgress();
      if (batchRunning.value) return;
      stopBatchPolling();
      const batch = batchProgress.value?.batch;
      if (!batch) return;
      notice.value = {
        kind: batch.failed > 0 ? 'err' : 'ok',
        text:
          batchProgress.value?.reason === 'CANCELLED'
            ? `批量采集已取消：完成 ${batch.completed} 家，失败 ${batch.failed} 家。`
            : `批量采集结束：成功 ${batch.completed} 家，失败 ${batch.failed} 家。`,
      };
      await loadShops();
    })();
  }, 1_500);
}

function stopBatchPolling(): void {
  if (batchPollTimer) {
    clearInterval(batchPollTimer);
    batchPollTimer = null;
  }
}

/** 取消批量采集：当前页请求结束后停止，已完成数据保留 */
async function cancelBatchCollect(): Promise<void> {
  try {
    await sendMsg('shop.cancelCollect', undefined);
    notice.value = { kind: 'ok', text: '已请求取消批量采集，当前页请求结束后停止。' };
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/** ---------- 队列 ---------- */

/** 档位徽标样式 */
function tierClass(tier?: string | null): string {
  switch (tier) {
    case 'P0':
      return 'badge err';
    case 'P1':
      return 'badge warn';
    case 'P2':
      return 'badge info';
    default:
      return 'badge';
  }
}

/** 档位中文 */
function tierLabel(tier?: string | null): string {
  switch (tier) {
    case 'P0':
      return 'P0 必做';
    case 'P1':
      return 'P1 观察';
    case 'P2':
      return 'P2 监控';
    default:
      return tier ?? '—';
  }
}

/** 来源中文 */
function sourceLabel(source?: string | null): string {
  const map: Record<string, string> = {
    fastmoss_sale_rank: 'FastMoss 热销榜',
    fastmoss_pop_rank: 'FastMoss 飙升榜',
    fastmoss_new_rank: 'FastMoss 新品榜',
    fastmoss_video_rank: 'FastMoss 视频商品榜',
    shop: '对标店铺',
    benchmark_shop: '对标店铺',
    watchlist_shop: '对标店铺',
  };
  return map[source ?? ''] ?? source ?? '—';
}

/** 候选商品总分；缺失或非法值返回 null。 */
function candidateScore(item: SelectionCandidate): number | null {
  const value = item.score?.total;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 总分展示 */
function totalScore(item: SelectionCandidate): string {
  const value = candidateScore(item);
  return value == null ? '—' : value.toFixed(1);
}

/** 读取服务端硬过滤时固化的详情页指标。 */
function hardMetric(item: SelectionCandidate, key: 'seven_day_sales' | 'product_card_share'): number | null {
  const metrics = item.hard_filter?.metrics;
  if (!metrics || typeof metrics !== 'object') return null;
  const value = (metrics as Record<string, unknown>)[key];
  return typeof value === 'number' ? value : null;
}

function sevenDaySales(item: SelectionCandidate): string {
  const value = hardMetric(item, 'seven_day_sales');
  return value == null ? '待刷新' : Math.round(value).toLocaleString();
}

function productCardShare(item: SelectionCandidate): string {
  const value = hardMetric(item, 'product_card_share');
  return value == null ? '待刷新' : `${value.toFixed(2)}%`;
}

/** 兼容 FastMoss 返回的 //cdn... 协议相对主图地址。 */
function productImageUrl(item: SelectionCandidate): string {
  const url = item.product?.image_url?.trim() ?? '';
  return url.startsWith('//') ? `https:${url}` : url;
}

function markProductImageBroken(item: SelectionCandidate): void {
  brokenProductImages.value = {
    ...brokenProductImages.value,
    [item.product_id]: true,
  };
}

/** 打开当日队列商品大图。 */
function openProductImagePreview(item: SelectionCandidate): void {
  if (!productImageUrl(item) || brokenProductImages.value[item.product_id]) return;
  previewItem.value = item;
}

/** 关闭商品大图。 */
function closeProductImagePreview(): void {
  previewItem.value = null;
}

/** 大图本身加载失败时关闭弹窗并记录坏链接。 */
function markPreviewImageBroken(): void {
  if (previewItem.value) markProductImageBroken(previewItem.value);
  closeProductImagePreview();
}

/** 生成当日队列商品的 TikTok Shop PDP 链接。 */
function candidateTikTokUrl(item: SelectionCandidate): string {
  const region = (item.product?.region || 'US').trim().toLowerCase();
  const countryCode = /^[a-z]{2}$/.test(region) ? region : 'us';
  const externalId = item.product?.external_product_id || item.product_id;
  return `https://shop.tiktok.com/${countryCode}/pdp/${encodeURIComponent(externalId)}?source=product_detail`;
}

/** 商品在 TikTok 平台的商品 ID（缺外部 ID 时退回本地商品 ID）。 */
function candidateProductId(item: SelectionCandidate): string {
  return (item.product?.external_product_id || item.product_id || '').trim();
}

/** 商品标题（复制与妙手搜索共用）。 */
function candidateProductTitle(item: SelectionCandidate): string {
  return (item.product?.title ?? '').trim();
}

/** 标题点击（妙手搜标题）的悬停提示：完整标题 + 操作说明 / 不可用原因。 */
function titleSearchHint(item: SelectionCandidate): string {
  const title = candidateProductTitle(item);
  if (!title) return '该商品缺少标题';
  if (searchingTitleProductId.value !== null && searchingTitleProductId.value !== item.product_id) {
    return `${title}\n正在为其它商品搜索妙手，请稍候`;
  }
  return `${title}\n点击：在妙手采集箱按「单标题匹配」搜索`;
}

/** 复制文本，并在对应操作按钮上短暂显示“已复制”。 */
async function copyRowText(item: SelectionCandidate, action: 'link' | 'id' | 'title', text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    const key = `${action}:${item.product_id}`;
    copiedRowAction.value = key;
    window.setTimeout(() => {
      if (copiedRowAction.value === key) copiedRowAction.value = null;
    }, 1500);
  } catch (error) {
    notice.value = { kind: 'err', text: `复制失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 复制商品 TikTok 链接。 */
async function copyCandidateTikTokUrl(item: SelectionCandidate): Promise<void> {
  await copyRowText(item, 'link', candidateTikTokUrl(item));
}

/** 复制 TikTok 平台商品 ID。 */
async function copyCandidateProductId(item: SelectionCandidate): Promise<void> {
  await copyRowText(item, 'id', candidateProductId(item));
}

/** 复制商品标题。 */
async function copyCandidateTitle(item: SelectionCandidate): Promise<void> {
  await copyRowText(item, 'title', candidateProductTitle(item));
}

/** 妙手采集箱搜索失败原因 → 用户可执行的提示。 */
function miaoshouSearchFailText(reason?: MiaoshouCollectBoxFailReason): string {
  switch (reason) {
    case 'NOT_LOGGED_IN':
      return '妙手 ERP 未登录：请在打开的妙手标签页登录后重试。';
    case 'INPUT_NOT_FOUND':
      return '未找到妙手「产品标题」筛选框（页面可能已改版或仍在加载），请稍后重试或手动搜索。';
    case 'TITLE_MODE_NOT_FOUND':
      return '未找到妙手「标题匹配模式」下拉或「单标题匹配」选项，请在妙手采集箱手动选择单标题匹配后重试。';
    case 'TITLE_MODE_NOT_SWITCHED':
      return '妙手标题匹配模式未能切换到「单标题匹配」，请手动切换后重试，避免标题被按多关键词拆分搜索。';
    case 'SEARCH_BUTTON_NOT_FOUND':
      return '已把标题填入妙手，但未找到「搜索」按钮，请在妙手页面手动点击搜索。';
    default:
      return '妙手搜索未完成，请稍后重试。';
  }
}

/** 妙手搜索整条链路的兜底超时（毫秒）：后台卡住时释放按钮，避免后续点击都「没反应」 */
const MIAOSHOU_SEARCH_TIMEOUT_MS = 90_000;

/** 一键在妙手「TikTok 采集箱」按商品标题搜索。 */
async function searchTitleOnMiaoshou(item: SelectionCandidate): Promise<void> {
  const title = candidateProductTitle(item);
  if (!title) {
    notice.value = { kind: 'err', text: '该商品缺少标题，无法在妙手搜索' };
    return;
  }
  if (searchingTitleProductId.value) return;
  searchingTitleProductId.value = item.product_id;
  notice.value = null;
  void dlog('selection', '选品页发起妙手搜标题', { product_id: item.product_id, title: title.slice(0, 60) });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      sendMsg('miaoshou.searchTitle', { title }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('妙手搜索超时（90 秒），请检查妙手标签页后重试')),
          MIAOSHOU_SEARCH_TIMEOUT_MS,
        );
      }),
    ]);
    void dlog('selection', '选品页妙手搜标题返回', {
      product_id: item.product_id,
      tab_id: res.tab_id,
      searched: res.searched,
      reason: res.reason,
    });
    notice.value = res.searched
      ? { kind: 'ok', text: `已在妙手采集箱按「单标题匹配」填入整条标题并点击搜索（标签 ${res.tab_id}）。` }
      : { kind: 'err', text: miaoshouSearchFailText(res.reason) };
  } catch (e) {
    void dlog('selection', '选品页妙手搜标题异常', {
      product_id: item.product_id,
      error: e instanceof Error ? e.message : String(e),
    });
    notice.value = { kind: 'err', text: `妙手搜索失败：${classifyError(e).text}` };
  } finally {
    if (timer) clearTimeout(timer);
    searchingTitleProductId.value = null;
  }
}

/** 在新标签页打开商品 TikTok 链接。 */
async function openCandidateTikTokUrl(item: SelectionCandidate): Promise<void> {
  try {
    await browser.tabs.create({ url: candidateTikTokUrl(item) });
  } catch (error) {
    notice.value = { kind: 'err', text: `打开链接失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 支持 Esc 快速关闭大图预览。 */
function handlePreviewKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && previewItem.value) closeProductImagePreview();
}

/** 加载队列 */
async function loadQueue(): Promise<void> {
  loading.value = true;
  try {
    const res = await sendMsg('selection.listQueue', {
      tier: tierFilter.value || undefined,
    });
    items.value = (res.items ?? [])
      .map((item, index) => ({ item, index }))
      .sort((a, b) => {
        const scoreA = candidateScore(a.item);
        const scoreB = candidateScore(b.item);
        if (scoreA == null && scoreB == null) return a.index - b.index;
        if (scoreA == null) return 1;
        if (scoreB == null) return -1;
        return scoreB - scoreA || a.index - b.index;
      })
      .map(({ item }) => item);
    queueDate.value = res.items[0]?.queue_date ?? '';
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    loading.value = false;
  }
}

/** 手动生成当日队列 */
async function generate(): Promise<void> {
  generating.value = true;
  notice.value = null;
  try {
    const res = await sendMsg('selection.queueGenerate', undefined);
    notice.value = {
      kind: 'ok',
      text: `已生成 ${res.queue_date} 队列：候选 ${res.candidate_count} 条，P0 ${res.p0_count} 条。`,
    };
    await loadQueue();
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    generating.value = false;
  }
}

/** 采集当前 FastMoss 详情页深度验证信号 */
async function capture(): Promise<void> {
  capturing.value = true;
  notice.value = null;
  try {
    const res = await sendMsg('selection.captureDetail', undefined);
    notice.value = {
      kind: res.usable ? 'ok' : 'err',
      text: res.usable
        ? `已采集商品 ${res.external_product_id} 的深度验证信号并上报。`
        : `详情页暂无有效深度验证数据（商品 ${res.external_product_id}），请确认页面已加载完整。`,
    };
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    capturing.value = false;
  }
}

onMounted(async () => {
  window.addEventListener('keydown', handlePreviewKeydown);
  await Promise.all([loadQueue(), loadShops(), refreshPipeline()]);
  await loadRecentShops();
  await loadSyncCategories();
  // 后台可能正在跑批量采集：进入页面时接上进度
  await refreshBatchProgress();
  if (batchRunning.value) startBatchPolling();
  if (pipeline.value.running) startPolling();
});

onUnmounted(() => {
  stopPolling();
  stopBatchPolling();
  window.removeEventListener('keydown', handlePreviewKeydown);
});
</script>

<template>
  <div class="page">
    <!-- 悬浮提示：固定在视口右下角，避免用户滚到队列区域时看不到失败原因 -->
    <div
      v-if="notice"
      class="notice-toast"
      :class="notice.kind === 'err' ? 'err' : 'ok'"
      role="status"
      title="点击关闭"
      @click="notice = null"
    >
      {{ notice.text }}
    </div>
    <div class="card selection-module">
      <h3>一键跑全流程</h3>
      <p class="small muted">
        固定采集墨西哥站 · 跨境商家（中国境内直邮）· 居家日用类目：FastMoss 热销/飙升/新品/视频商品四个榜单
        → 按榜单顺序打开详情页，读取近 7 天销量和商品卡成交占比 → 生成当日队列。
        详情采集复用同一个标签页；FastMoss 出现滑块验证时会自动切到前台并暂停，人工完成后从当前商品继续。
      </p>
      <div class="form-row">
        <label><input type="checkbox" v-model="includeRanking" /> 先跑榜单采集</label>
      </div>
      <div class="form-row">
        <label>榜单条数</label>
        <input type="number" min="10" max="200" step="10" v-model.number="rankingLimit" />
        <label>深度验证条数</label>
        <input type="number" min="1" max="50" v-model.number="verifyLimit" />
      </div>
      <div class="btn-row">
        <button class="primary" :disabled="pipeline.running" @click="runPipeline">
          {{ pipeline.running ? '运行中…' : '开始全流程' }}
        </button>
        <button class="link" :disabled="!pipeline.running" @click="cancelPipeline">取消</button>
      </div>
      <div v-if="pipeline.stage !== 'IDLE'">
        <div style="height: 6px; background: #e5e7eb; border-radius: 3px; overflow: hidden; margin: 10px 0">
          <div
            :style="{
              height: '100%',
              width: pipelinePercent + '%',
              background: pipeline.stage === 'FAILED' ? '#dc2626' : '#2563eb',
              transition: 'width .3s',
            }"
          />
        </div>
        <p class="small" style="margin: 0">
          {{ stageText(pipeline.stage) }} · {{ pipeline.label }}
          <span class="muted" v-if="pipeline.total > 0">
            （{{ pipeline.done }}/{{ pipeline.total }}<template v-if="pipeline.failed">，失败 {{ pipeline.failed }}</template>）
          </span>
        </p>
        <p class="small muted" v-if="pipeline.message" style="margin: 4px 0 0">{{ pipeline.message }}</p>
      </div>
    </div>

    <div class="card selection-module" :class="{ collapsed: !benchmarkExpanded }">
      <div class="module-head">
        <h3>对标店铺</h3>
        <button
          class="link"
          type="button"
          :aria-expanded="benchmarkExpanded"
          @click="benchmarkExpanded = !benchmarkExpanded"
        >
          {{ benchmarkExpanded ? '收起' : '展开' }}
        </button>
      </div>
      <p class="small muted">
        监控店铺的商品会并入候选池（即使由其他账号采集过）。勾选多家店铺可批量采集，一家完成自动开始下一家；也可从「最近抓取」快速加入已采集过的店铺。
      </p>
      <div class="form-row">
        <input v-model="shopInput" placeholder="店铺链接或店铺 ID" style="min-width: 260px" />
        <input v-model="shopName" placeholder="店铺名称（可选）" />
        <input v-model="shopRegion" placeholder="站点，如 US" style="width: 90px" />
        <span class="small" style="width: 110px">跨境店</span>
        <button class="act" :disabled="shopBusy" @click="addShop">添加</button>
      </div>
      <div v-if="recentShopOptions.length" class="form-row">
        <label>最近抓取</label>
        <select v-model="recentShopPick" style="min-width: 240px">
          <option value="">选择最近抓取的店铺…</option>
          <option v-for="o in recentShopOptions" :key="o.id" :value="o.id">
            {{ o.name }} · {{ o.id }} · {{ o.region }}
          </option>
        </select>
        <button class="act" :disabled="!recentShopPick || recentShopBusy" @click="addRecentShop">
          {{ recentShopBusy ? '添加中…' : '快速添加' }}
        </button>
        <span class="muted small">来自近期店铺快照（最多 10 家），已加入的不会重复列出</span>
      </div>

      <div class="shop-sync">
        <div class="form-row">
          <label>类目商家同步</label>
          <select v-if="syncCategories.length" v-model="syncCategoryId" style="min-width: 180px">
            <option v-for="c in syncCategories" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
          <input v-else v-model="syncCategoryId" placeholder="类目 ID，如 10" style="width: 130px" />
          <span class="small">跨境店</span>
          <input
            v-model="syncRegion"
            placeholder="站点，如 MX"
            style="width: 90px"
            @change="loadSyncCategories"
          />
          <label>页数</label>
          <input type="number" min="1" max="10" v-model.number="syncPages" style="width: 70px" />
          <button class="act" :disabled="syncBusy || batchRunning" @click="syncShops">
            {{ syncBusy ? '同步中…' : '同步商家' }}
          </button>
        </div>
        <p class="small muted" style="margin: 0 0 6px">
          {{
            syncCategories.length
              ? '按销量降序读取 FastMoss 商家搜索，只展示结果，不会自动加入对标店铺。'
              : '类目列表未读取到，可直接填写类目 ID（居家日用=10）；读取成功后会变成下拉选择。'
          }}
        </p>

        <div v-if="syncResults.length" class="shop-sync-result">
          <div class="form-row">
            <label>
              同步结果 {{ syncResults.length }} 家
              <template v-if="syncTotal != null"> / 共 {{ syncTotal }}</template>
            </label>
            <button
              class="primary"
              :disabled="!syncSelected.length || syncAddBusy"
              @click="addSyncedShops"
            >
              {{ syncAddBusy ? '加入中…' : `加入选中（${syncSelected.length}）` }}
            </button>
            <button
              class="link"
              :disabled="syncAddBusy"
              @click="syncResults = []; syncSelected = []; syncWarnings = []"
            >
              清空结果
            </button>
          </div>
          <div v-if="syncWarnings.length" class="muted small" style="margin-bottom: 4px">
            {{ syncWarnings.join('；') }}
          </div>
          <table class="list">
            <thead>
              <tr>
                <th class="shop-check-col">
                  <input
                    type="checkbox"
                    :checked="allSyncSelected"
                    :disabled="!syncSelectable.length"
                    aria-label="全选同步结果"
                    @change="toggleAllSync"
                  />
                </th>
                <th>店铺</th>
                <th>店铺 ID</th>
                <th>站点</th>
                <th>店铺类型</th>
                <th>类目</th>
                <th>销量</th>
                <th>在售商品</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in syncResults" :key="r.shop_id">
                <td class="shop-check-col">
                  <input
                    v-model="syncSelected"
                    type="checkbox"
                    :value="r.shop_id"
                    :disabled="addedShopIdSet.has(r.shop_id)"
                    :aria-label="`选择${r.shop_name}`"
                  />
                </td>
                <td>
                  {{ r.shop_name }}
                  <span v-if="addedShopIdSet.has(r.shop_id)" class="badge ok">已加入</span>
                </td>
                <td class="mono">{{ r.shop_id }}</td>
                <td class="small">{{ r.region }}</td>
                <td class="small">{{ r.seller_type === 1 ? '本土店' : '跨境店' }}</td>
                <td class="small">{{ r.category || '—' }}</td>
                <td class="mono">{{ r.sold_count ?? '—' }}</td>
                <td class="mono">{{ r.on_sell_product_count ?? '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <table class="list" v-if="shops.length">
        <thead>
          <tr>
            <th class="shop-check-col">
              <input v-model="allShopsSelected" type="checkbox" aria-label="全选店铺" />
            </th>
            <th>店铺</th>
            <th>店铺 ID</th>
            <th>站点</th>
            <th>类型</th>
            <th>已采商品</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="shop in shops" :key="shop.shop_id">
            <td class="shop-check-col">
              <input v-model="selectedShopIds" type="checkbox" :value="shop.shop_id" :aria-label="`选择${shop.shop_name}`" />
            </td>
            <td>{{ shop.shop_name }}</td>
            <td class="mono">{{ shop.fastmoss_shop_id }}</td>
            <td class="small">{{ shop.region }}</td>
            <td class="small">{{ shop.seller_type === 1 ? '本土店' : '跨境店' }}</td>
            <td class="mono">{{ shop.product_count ?? 0 }}</td>
            <td>
              <button class="link" :disabled="shopBusy || batchRunning" @click="collectShop(shop)">采集商品</button>
              <button class="link" :disabled="shopBusy || batchRunning" @click="removeShop(shop)">删除</button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty">暂无对标店铺，粘贴 FastMoss 店铺链接添加。</div>

      <div v-if="shops.length" class="btn-row shop-batch-row">
        <button
          class="primary"
          :disabled="!selectedShopIds.length || batchStarting || batchRunning"
          @click="collectSelectedShops"
        >
          {{
            batchRunning
              ? '批量采集中…'
              : `采集选中店铺${selectedShopIds.length ? `（${selectedShopIds.length}）` : ''}`
          }}
        </button>
        <button v-if="batchRunning" class="link" @click="cancelBatchCollect">取消批量采集</button>
        <span class="muted small">按勾选顺序逐家采集，一家完成后自动开始下一家（销量降序）。</span>
      </div>

      <div v-if="batchProgress?.batch" class="small shop-batch-progress">
        <span :class="batchRunning ? 'badge run' : batchProgress.batch.failed ? 'badge warn' : 'badge ok'">
          {{ batchRunning ? '批量采集中' : '批量已结束' }}
        </span>
        <span style="margin-left: 8px">
          第
          {{ Math.min(batchProgress.batch.index, batchProgress.batch.total) }}/{{ batchProgress.batch.total }}
          家 · 当前 {{ batchProgress.shop_name || batchProgress.shop_id || '—' }} · 已完成
          {{ batchProgress.batch.completed }}
          <template v-if="batchProgress.batch.failed">· 失败 {{ batchProgress.batch.failed }}</template>
        </span>
        <div v-if="batchProgress.batch.errors.length" class="muted" style="margin-top: 2px">
          失败店铺：{{ batchProgress.batch.errors.map(batchErrorText).join('；') }}
        </div>
      </div>
    </div>

    <div class="card selection-module">
      <h3>
        当日队列
        <span class="muted small" v-if="queueDate">（{{ queueDate }}，共 {{ items.length }} 条）</span>
      </h3>
      <p class="small muted">
        硬过滤新增：近 7 天销量 ≥30、商品卡成交占比 ≥60%；原有销量增速、达人集中度、上架天数及加权打分保持不变。
        最终分档 P0（必做，5-15 条）/ P1（观察）/ P2（监控）。
      </p>
      <div class="form-row">
        <label>档位</label>
        <select v-model="tierFilter" @change="loadQueue">
          <option value="">全部</option>
          <option value="P0">P0 必做</option>
          <option value="P1">P1 观察</option>
          <option value="P2">P2 监控</option>
        </select>
        <button class="primary" :disabled="generating" @click="generate">
          {{ generating ? '生成中…' : '生成当日队列' }}
        </button>
        <button class="act" :disabled="capturing" @click="capture">
          {{ capturing ? '采集中…' : '采集当前详情页信号' }}
        </button>
        <button class="link" :disabled="loading" @click="loadQueue">刷新</button>
      </div>

      <table class="list queue-list" v-if="items.length">
        <thead>
          <tr>
            <th>档位</th>
            <th>商品</th>
            <th>商品 ID</th>
            <th>来源</th>
            <th>近7天销量</th>
            <th>商品卡占比</th>
            <th>总分</th>
            <th>进入时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="it in items" :key="it.candidate_id">
            <td>
              <span :class="tierClass(it.tier)">{{ tierLabel(it.tier) }}</span>
              <span v-if="it.backfilled" class="badge info" title="P0 不足下限时按总分补入，未通过 emerging 门槛">补位</span>
            </td>
            <td class="queue-product-cell">
              <button
                v-if="productImageUrl(it) && !brokenProductImages[it.product_id]"
                class="image-preview-trigger queue-product-image-trigger"
                type="button"
                :aria-label="`预览${it.product?.title || '商品'}大图`"
                @click="openProductImagePreview(it)"
              >
                <img
                  class="queue-product-image"
                  :src="productImageUrl(it)"
                  :alt="it.product?.title || '商品主图'"
                  loading="lazy"
                  decoding="async"
                  @error="markProductImageBroken(it)"
                />
              </button>
              <div v-else class="queue-product-image queue-product-image-placeholder">无图</div>
              <div class="queue-product-info">
                <button
                  class="queue-product-title"
                  type="button"
                  :title="titleSearchHint(it)"
                  :disabled="!candidateProductTitle(it) || searchingTitleProductId !== null"
                  @click="searchTitleOnMiaoshou(it)"
                >
                  {{ it.product?.title ?? '—' }}
                  <span v-if="searchingTitleProductId === it.product_id" class="queue-title-searching">
                    搜索中…
                  </span>
                </button>
                <div class="muted small">
                  <span v-if="it.product?.shop_name">{{ it.product.shop_name }}</span>
                  <span v-if="it.product?.region"> · {{ it.product.region }}</span>
                </div>
              </div>
            </td>
            <td class="candidate-id-cell">
              <span class="mono">{{ it.product?.external_product_id ?? it.product_id }}</span>
              <div class="candidate-id-actions">
                <button class="link" type="button" @click="copyCandidateProductId(it)">
                  {{ copiedRowAction === `id:${it.product_id}` ? '已复制' : '复制ID' }}
                </button>
                <button
                  class="link"
                  type="button"
                  :disabled="!candidateProductTitle(it)"
                  :title="candidateProductTitle(it) ? '' : '该商品缺少标题'"
                  @click="copyCandidateTitle(it)"
                >
                  {{ copiedRowAction === `title:${it.product_id}` ? '已复制' : '复制标题' }}
                </button>
                <button class="link" type="button" @click="copyCandidateTikTokUrl(it)">
                  {{ copiedRowAction === `link:${it.product_id}` ? '已复制' : '复制TK链接' }}
                </button>
                <button class="link" type="button" @click="openCandidateTikTokUrl(it)">打开TK链接</button>
              </div>
            </td>
            <td class="small">{{ sourceLabel(it.source) }}</td>
            <td class="mono">{{ sevenDaySales(it) }}</td>
            <td class="mono">{{ productCardShare(it) }}</td>
            <td class="mono">{{ totalScore(it) }}</td>
            <td class="small">{{ formatTime(it.entered_at) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-else-if="!loading" class="empty">暂无当日队列，点击「开始全流程」或等待定时任务。</div>
    </div>

    <div
      v-if="previewItem"
      class="image-preview-mask"
      role="dialog"
      aria-modal="true"
      aria-label="当日队列商品图片预览"
      @click.self="closeProductImagePreview"
    >
      <div class="image-preview-box">
        <button class="image-preview-close" type="button" aria-label="关闭图片预览" @click="closeProductImagePreview">×</button>
        <img
          :src="productImageUrl(previewItem)"
          :alt="previewItem.product?.title || '商品大图'"
          @error="markPreviewImageBroken"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.selection-module {
  padding: 9px 13px 11px;
  margin-bottom: 8px;
}

/* 右下角悬浮提示：不随页面滚动，保证失败原因可见 */
.notice-toast {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 50;
  max-width: min(420px, calc(100vw - 36px));
  padding: 10px 14px;
  border: 1px solid #bfdbfe;
  border-radius: 8px;
  background: #eff6ff;
  color: #1e3a8a;
  font-size: 12px;
  line-height: 1.45;
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.12);
  cursor: pointer;
}

.notice-toast.err {
  border-color: #fecaca;
  background: #fef2f2;
  color: #991b1b;
}

.selection-module > h3 {
  margin: 0 0 3px;
  line-height: 1.25;
}

.selection-module > .module-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0 0 3px;
}

.selection-module > .module-head h3 {
  margin: 0;
  line-height: 1.25;
}

.selection-module.collapsed > *:not(.module-head) {
  display: none;
}

.selection-module > p.small.muted {
  margin: 0 0 6px;
  font-size: 11px;
  line-height: 1.35;
}

.selection-module > .form-row {
  gap: 7px;
  margin-bottom: 6px;
}

.selection-module > .form-row label {
  line-height: 1.25;
}

.selection-module > .btn-row {
  margin-top: 3px;
}

.selection-module > table.list,
.selection-module > .empty {
  margin-top: 5px;
}

.shop-check-col {
  width: 34px;
  min-width: 34px;
  text-align: center;
}

.shop-batch-row {
  margin-top: 6px;
  align-items: center;
}

.shop-batch-progress {
  margin-top: 4px;
}

.shop-sync {
  margin: 2px 0 7px;
  padding: 6px 9px 3px;
  border: 1px solid #e9eff7;
  border-radius: 8px;
  background: #fafcff;
}

.shop-sync-result {
  margin-top: 4px;
}

.queue-product-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}

.candidate-id-cell > .mono {
  display: block;
  white-space: nowrap;
  font-size: 11px;
}

.candidate-id-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 7px;
  margin-top: 3px;
}

.candidate-id-actions .link {
  padding: 0;
  font-size: 10px;
  white-space: nowrap;
}

.candidate-id-actions .link:disabled {
  color: #9ca3af;
  cursor: not-allowed;
  text-decoration: none;
}

/* 管理台窗口默认宽 1080px，表格可用宽度约 1000px：总列宽需控制在其内，避免默认窗口就出现横向滚动条。 */
.queue-list {
  min-width: 880px;
}

.queue-list th:nth-child(1),
.queue-list td:nth-child(1) {
  width: 64px;
  min-width: 64px;
}

.queue-list th:nth-child(2),
.queue-list td:nth-child(2) {
  width: 256px;
  min-width: 256px;
}

/* 商品 ID 为 19 位数字，11px 等宽字体下需约 128px */
.queue-list th:nth-child(3),
.queue-list td:nth-child(3) {
  width: 144px;
  min-width: 144px;
}

.queue-list th:nth-child(4),
.queue-list td:nth-child(4) {
  width: 108px;
  min-width: 108px;
  word-break: keep-all;
}

.queue-list th:nth-child(5),
.queue-list td:nth-child(5) {
  width: 84px;
  min-width: 84px;
  white-space: nowrap;
  word-break: normal;
}

.queue-list th:nth-child(6),
.queue-list td:nth-child(6) {
  width: 80px;
  min-width: 80px;
  white-space: nowrap;
  word-break: normal;
}

.queue-list th:nth-child(7),
.queue-list td:nth-child(7) {
  width: 52px;
  min-width: 52px;
  white-space: nowrap;
  word-break: normal;
}

.queue-list th:nth-child(8),
.queue-list td:nth-child(8) {
  width: 92px;
  min-width: 92px;
  white-space: nowrap;
  word-break: normal;
}

.queue-product-image {
  width: 56px;
  height: 56px;
  flex: 0 0 56px;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  background: #f8fafc;
  object-fit: cover;
}

.queue-product-image-trigger {
  width: 56px;
  height: 56px;
  flex: 0 0 56px;
  border-radius: 8px;
}

.queue-product-image-trigger:hover .queue-product-image {
  border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(37, 99, 235, .14);
}

.queue-product-image-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #9ca3af;
  font-size: 11px;
}

.queue-product-info {
  min-width: 0;
}

/* 标题本身就是「妙手搜标题」入口：按钮语义，去掉默认按钮外观 */
.queue-product-title {
  display: -webkit-box;
  overflow: hidden;
  max-width: 360px;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  line-height: 1.45;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  cursor: pointer;
}

.queue-product-title:hover:not(:disabled),
.queue-product-title:focus-visible:not(:disabled) {
  color: #2563eb;
  text-decoration: underline;
}

.queue-product-title:disabled {
  cursor: default;
}

.queue-title-searching {
  margin-left: 4px;
  color: #2563eb;
  white-space: nowrap;
}
</style>
