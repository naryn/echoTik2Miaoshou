<script setup lang="ts">
/**
 * 跨类目选品页：
 * - 勾选 FastMoss 一级类目 → 逐个抓取近 7 天跨境新品榜
 * - 确定性硬门槛（价格上限/大件关键词）后，用本地 Ollama（优先 27B）单提示词判断轻小件与家居场景
 * - 判定通过的条目写入独立跨类目池，可按场景/来源类目/分数/关键词筛选
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { sendMsg } from '@/shared/messaging';
import type {
  CategoryNode,
  CrossCategoryCategoryState,
  CrossCategoryPoolItem,
  CrossCategoryRunState,
} from '@/shared/types';
import { FAST_MOSS_L1_CATEGORIES } from '@/modules/fastmoss/adapter';
import {
  CROSS_CATEGORY_SCENE_TREE,
  CROSS_CATEGORY_SCENES,
} from '@/modules/llm/cross-category';
import { classifyError, formatTime } from '../utils';

/** 7 个可挂靠场景（与提示词共用同一份定义） */
const SCENES = CROSS_CATEGORY_SCENES;
/** 场景 + 可上架三级类目，供页面展开查看 */
const SCENE_TREE = CROSS_CATEGORY_SCENES.map((scene) => ({
  scene,
  leaves: CROSS_CATEGORY_SCENE_TREE[scene],
}));
const LEAF_TOTAL = SCENE_TREE.reduce((sum, group) => sum + group.leaves.length, 0);

/** 妙手标题搜索超时 */
const MIAOSHOU_SEARCH_TIMEOUT_MS = 90_000;

/** 提示 / 错误 */
const notice = ref<{ kind: 'ok' | 'err'; text: string } | null>(null);

/** ---------- 采集配置 ---------- */

const categories = ref<CategoryNode[]>([]);
const categoriesLoading = ref(false);
const categoryFilter = ref('');
/** 默认勾选常用跨类目来源（15 个）：汽车与摩托车、玩具和爱好、运动与户外、时尚配件、厨房用品、美妆个护、手机与数码、家装建材、电脑办公、箱包、鞋靴、五金工具、家纺布艺、家电、宠物用品 */
const selectedCategoryIds = ref<string[]>([
  '3', '6', '7', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22', '23',
]);
const region = ref('MX');
const limitPerCategory = ref(100);
const priceCap = ref(500);
const minScore = ref(60);
const extraKeywords = ref('');
const categoryExpanded = ref(true);

/** 本地模型 */
const models = ref<string[]>([]);
const selectedModel = ref('');
const modelNote = ref('');
const modelPreferred = ref(false);
const modelsLoading = ref(false);

/** 运行状态 */
const progress = ref<CrossCategoryRunState>({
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
});
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** 类目筛选后的可见列表 */
const visibleCategories = computed(() => {
  const q = categoryFilter.value.trim().toLowerCase();
  if (!q) return categories.value;
  return categories.value.filter(
    (c) => c.label.toLowerCase().includes(q) || String(c.value).includes(q),
  );
});

const allVisibleSelected = computed(
  () =>
    visibleCategories.value.length > 0 &&
    visibleCategories.value.every((c) => selectedCategoryIds.value.includes(String(c.value))),
);

/** 各类目硬门槛剔除合计 */
const gatedSum = computed(() =>
  progress.value.categories.reduce((sum, row) => sum + row.gated, 0),
);

const progressPercent = computed(() => {
  if (progress.value.stage === 'IDLE') return 0;
  if (!progress.value.running) return 100;
  if (progress.value.stage === 'SAVE') return 95;
  const total = progress.value.total;
  if (!total) return 10;
  const finished = progress.value.categories.filter(
    (c) => c.status === 'DONE' || c.status === 'FAILED' || c.status === 'CANCELLED',
  ).length;
  const current = progress.value.categories.find(
    (c) => c.status === 'COLLECT' || c.status === 'JUDGE',
  );
  const fraction = current ? (current.status === 'JUDGE' ? 0.6 : 0.3) : 0;
  return Math.min(99, Math.round(((finished + fraction) / total) * 100));
});

function stageText(stage: CrossCategoryRunState['stage']): string {
  const map: Record<string, string> = {
    IDLE: '未运行',
    COLLECT: '类目采集',
    JUDGE: 'LLM 判断',
    SAVE: '入池',
    DONE: '完成',
    FAILED: '失败',
    CANCELLED: '已取消',
  };
  return map[stage] ?? stage;
}

function categoryStatusText(status: CrossCategoryCategoryState['status']): string {
  const map: Record<CrossCategoryCategoryState['status'], string> = {
    PENDING: '待处理',
    COLLECT: '抓取中',
    JUDGE: 'LLM 筛选中',
    DONE: '已完成',
    FAILED: '失败',
    CANCELLED: '已取消',
  };
  return map[status] ?? status;
}

/** 单个类目的一行指标：抓取 / 过滤 / 送判 / 通过 */
function categoryCounts(row: CrossCategoryCategoryState): string {
  if (row.status === 'PENDING') return '等待执行';
  const parts = [`抓取 ${row.collected}`];
  if (row.status === 'JUDGE') {
    parts.push('LLM 筛选中');
  } else if (
    row.status === 'DONE' ||
    row.status === 'FAILED' ||
    row.status === 'CANCELLED'
  ) {
    parts.push(`过滤 ${row.gated}`, `送判 ${row.judged}`, `通过 ${row.approved}`);
    if (row.dropped) parts.push(`丢弃 ${row.dropped}`);
  }
  return parts.join(' · ');
}

/** 切换单个/全部可见类目 */
function toggleCategory(id: string, checked: boolean): void {
  const set = new Set(selectedCategoryIds.value);
  if (checked) set.add(id);
  else set.delete(id);
  selectedCategoryIds.value = [...set];
}

function toggleAllVisible(): void {
  const visible = visibleCategories.value.map((c) => String(c.value));
  const set = new Set(selectedCategoryIds.value);
  if (allVisibleSelected.value) visible.forEach((id) => set.delete(id));
  else visible.forEach((id) => set.add(id));
  selectedCategoryIds.value = [...set];
}

/** 加载 FastMoss 一级类目：优先页面读取，失败时用内置已验证列表 */
async function loadCategories(force = false): Promise<void> {
  categoriesLoading.value = true;
  try {
    const res = await sendMsg('ranking.getCategories', { source: 'FASTMOSS', force });
    categories.value = res.items.length ? res.items : FAST_MOSS_L1_CATEGORIES;
  } catch {
    categories.value = FAST_MOSS_L1_CATEGORIES;
  } finally {
    categoriesLoading.value = false;
  }
}

/** 读取本地 Ollama 模型，自动标出 27B */
async function loadModels(): Promise<void> {
  modelsLoading.value = true;
  try {
    const res = await sendMsg('crossCategory.models', undefined);
    models.value = res.models;
    selectedModel.value = res.model;
    modelNote.value = res.note;
    modelPreferred.value = res.preferred;
  } catch (e) {
    modelNote.value = `读取模型失败：${classifyError(e).text}`;
  } finally {
    modelsLoading.value = false;
  }
}

/** 读取运行进度 */
async function refreshProgress(): Promise<void> {
  try {
    progress.value = await sendMsg('crossCategory.progress', undefined);
  } catch {
    // 轮询失败不打扰用户
  }
}

function startPolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void (async () => {
      const before = progress.value.running;
      await refreshProgress();
      if (before && !progress.value.running) {
        stopPolling();
        await loadPool(1);
        notice.value = {
          kind: progress.value.stage === 'FAILED' ? 'err' : 'ok',
          text: progress.value.message,
        };
      }
    })();
  }, 1_500);
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 启动跨类目选品 */
async function startRun(): Promise<void> {
  notice.value = null;
  if (!selectedCategoryIds.value.length) {
    notice.value = { kind: 'err', text: '请至少勾选一个类目' };
    return;
  }
  const chosen = categories.value.filter((c) => selectedCategoryIds.value.includes(String(c.value)));
  try {
    progress.value = await sendMsg('crossCategory.run', {
      categories: chosen.map((c) => ({ id: String(c.value), name: c.label })),
      region: region.value,
      limit_per_category: Number(limitPerCategory.value) || 100,
      price_cap: Number(priceCap.value) || 0,
      min_score: Number(minScore.value) || 60,
      model: selectedModel.value || undefined,
      extra_block_keywords: extraKeywords.value
        .split(/[,，\n]/)
        .map((k) => k.trim())
        .filter(Boolean),
    });
    startPolling();
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/** 取消本次选品 */
async function cancelRun(): Promise<void> {
  try {
    progress.value = await sendMsg('crossCategory.cancel', undefined);
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  }
}

/** ---------- 跨类目池 ---------- */

const poolItems = ref<CrossCategoryPoolItem[]>([]);
const poolTotal = ref(0);
const poolPage = ref(1);
/** 每页显示条数：可自定义（10~1000），本地持久化 */
const POOL_PER_PAGE_KEY = 'xcat_pool_per_page';
const POOL_PER_PAGE_MIN = 10;
const POOL_PER_PAGE_MAX = 1000;
function readPoolPerPage(): number {
  const saved = Number(localStorage.getItem(POOL_PER_PAGE_KEY));
  if (!Number.isFinite(saved) || saved <= 0) return 50;
  return Math.min(POOL_PER_PAGE_MAX, Math.max(POOL_PER_PAGE_MIN, Math.round(saved)));
}
const poolPerPage = ref(readPoolPerPage());
const poolLoading = ref(false);
const sceneFilter = ref('');
const sourceCategoryFilter = ref('');
const minScoreFilter = ref(0);
const keywordFilter = ref('');
const brokenProductImages = ref<Record<string, true>>({});
const previewItem = ref<CrossCategoryPoolItem | null>(null);
const copiedKey = ref<string | null>(null);
const searchingTitleProductId = ref<string | null>(null);
const deletingPoolId = ref<string | null>(null);
/** 勾选的服务端商品 ID（用于批量创建 ERP 抓取任务，加载新一页/筛选时清空） */
const selectedProductIds = ref<string[]>([]);
const batchCreating = ref(false);
/** 正在拉取全部筛选结果 ID（「勾选全部」） */
const selectingAll = ref(false);

const poolPages = computed(() => Math.max(1, Math.ceil(poolTotal.value / poolPerPage.value)));
const allPageSelected = computed(
  () =>
    poolItems.value.length > 0 &&
    poolItems.value.every((it) => selectedProductIds.value.includes(it.product_id)),
);
/** 是否已选中当前筛选结果的全部商品（跨分页） */
const allPoolSelected = computed(
  () =>
    poolTotal.value > 0 &&
    selectedProductIds.value.length >= poolTotal.value,
);

/** 全选/取消全选当前页 */
function togglePageSelection(): void {
  if (allPageSelected.value) {
    selectedProductIds.value = [];
  } else {
    selectedProductIds.value = poolItems.value.map((it) => it.product_id);
  }
}

/** 勾选全部筛选结果（跨分页，不受每页 50 条限制） */
async function selectAllPool(): Promise<void> {
  if (selectingAll.value) return;
  if (allPoolSelected.value) {
    selectedProductIds.value = [];
    return;
  }
  selectingAll.value = true;
  notice.value = null;
  try {
    const res = await sendMsg('crossCategory.listPoolIds', {
      scene: sceneFilter.value || undefined,
      source_category: sourceCategoryFilter.value.trim() || undefined,
      min_score: Number(minScoreFilter.value) || undefined,
      keyword: keywordFilter.value.trim() || undefined,
    });
    selectedProductIds.value = [...new Set(res.product_ids)];
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    selectingAll.value = false;
  }
}

/** 勾选池内商品批量创建 ERP 抓取任务（服务端同一商品自动去重） */
async function createErpBatch(): Promise<void> {
  if (!selectedProductIds.value.length || batchCreating.value) return;
  batchCreating.value = true;
  notice.value = null;
  try {
    const res = await sendMsg('crossCategory.createBatch', {
      product_ids: [...selectedProductIds.value],
    });
    const closed = res.closed_batch_ids?.length
      ? `；已结束残留批次 ${res.closed_batch_ids.map((id) => id.slice(0, 8)).join('、')}`
      : '';
    notice.value = {
      kind: 'ok',
      text: `已创建并启动 ERP 抓取任务 ${res.batch_id.slice(0, 8)}（${res.total} 件${closed}）。可在「任务」页查看进度。`,
    };
    selectedProductIds.value = [];
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    batchCreating.value = false;
  }
}

/** 加载池数据；keepSelection=true 表示仅换页，保留已勾选（支持跨分页全选） */
async function loadPool(page = poolPage.value, keepSelection = false): Promise<void> {
  poolLoading.value = true;
  // 改筛选后旧勾选可能不可见，清空避免误提交；仅换页时保留勾选
  if (!keepSelection) selectedProductIds.value = [];
  try {
    const res = await sendMsg('crossCategory.listPool', {
      scene: sceneFilter.value || undefined,
      source_category: sourceCategoryFilter.value.trim() || undefined,
      min_score: Number(minScoreFilter.value) || undefined,
      keyword: keywordFilter.value.trim() || undefined,
      page,
      per_page: poolPerPage.value,
    });
    poolItems.value = res.items;
    poolTotal.value = res.total;
    poolPage.value = res.page;
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    poolLoading.value = false;
  }
}

function resetPoolFilters(): void {
  sceneFilter.value = '';
  sourceCategoryFilter.value = '';
  minScoreFilter.value = 0;
  keywordFilter.value = '';
  void loadPool(1);
}

/** 应用自定义每页条数：钳制到合法区间并持久化，回到第一页 */
function applyPerPage(): void {
  const value = Number(poolPerPage.value);
  const safe = Number.isFinite(value) && value > 0 ? Math.round(value) : 50;
  poolPerPage.value = Math.min(POOL_PER_PAGE_MAX, Math.max(POOL_PER_PAGE_MIN, safe));
  localStorage.setItem(POOL_PER_PAGE_KEY, String(poolPerPage.value));
  void loadPool(1);
}

/** 分数徽标 */
function scoreClass(score: number): string {
  if (score >= 85) return 'badge ok';
  if (score >= 70) return 'badge run';
  return 'badge info';
}

/** 店铺类型文案（FastMoss 口径：0 未知 / 1 全托管 / 2 本土 / 3 跨境） */
function shopTypeLabel(sellerType: number | undefined): string {
  switch (sellerType) {
    case 3:
      return '跨境店';
    case 2:
      return '本土店';
    case 1:
      return '全托管';
    default:
      return '未知店铺';
  }
}

/** 店铺类型徽标样式：跨境店高亮，其余标记未知（正常不应出现在池中） */
function shopTypeBadgeClass(sellerType: number | undefined): string {
  return sellerType === 3 ? 'shop-type-badge cross-border' : 'shop-type-badge unknown';
}

/** 商品主图地址（兼容协议相对地址） */
function productImageUrl(item: CrossCategoryPoolItem): string {
  const url = item.product?.image_url?.trim() ?? '';
  return url.startsWith('//') ? `https:${url}` : url;
}

function markProductImageBroken(item: CrossCategoryPoolItem): void {
  brokenProductImages.value = { ...brokenProductImages.value, [item.product_id]: true };
}

function openPreview(item: CrossCategoryPoolItem): void {
  if (!productImageUrl(item) || brokenProductImages.value[item.product_id]) return;
  previewItem.value = item;
}

function closePreview(): void {
  previewItem.value = null;
}

function markPreviewBroken(): void {
  if (previewItem.value) markProductImageBroken(previewItem.value);
  closePreview();
}

function productTitle(item: CrossCategoryPoolItem): string {
  return (item.product?.title ?? '').trim();
}

function externalProductId(item: CrossCategoryPoolItem): string {
  return (item.product?.external_product_id || item.product_id || '').trim();
}

function tikTokUrl(item: CrossCategoryPoolItem): string {
  const code = (item.product?.region || 'MX').trim().toLowerCase();
  const country = /^[a-z]{2}$/.test(code) ? code : 'mx';
  return `https://shop.tiktok.com/${country}/pdp/${encodeURIComponent(externalProductId(item))}?source=product_detail`;
}

/** 复制并短暂显示“已复制” */
async function copyText(text: string, key: string): Promise<void> {
  if (!text) {
    notice.value = { kind: 'err', text: '内容为空，无法复制' };
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    copiedKey.value = key;
    window.setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
    }, 1_500);
  } catch (e) {
    notice.value = {
      kind: 'err',
      text: `复制失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

async function openTikTok(item: CrossCategoryPoolItem): Promise<void> {
  await browser.tabs.create({ url: tikTokUrl(item) }).catch(() => undefined);
}

/** 标题点击：在妙手采集箱按单标题搜索 */
async function searchTitleOnMiaoshou(item: CrossCategoryPoolItem): Promise<void> {
  const title = productTitle(item);
  if (!title) {
    notice.value = { kind: 'err', text: '该商品缺少标题，无法在妙手搜索' };
    return;
  }
  if (searchingTitleProductId.value) return;
  searchingTitleProductId.value = item.product_id;
  notice.value = null;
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
    notice.value = res.searched
      ? { kind: 'ok', text: '已在妙手采集箱按标题搜索' }
      : { kind: 'err', text: `妙手搜索未完成：${res.reason ?? '未知原因'}` };
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    if (timer) clearTimeout(timer);
    searchingTitleProductId.value = null;
  }
}

/** 移出池（仅影响当前账号） */
async function removeFromPool(item: CrossCategoryPoolItem): Promise<void> {
  if (!window.confirm(`确认把「${productTitle(item) || externalProductId(item)}」移出跨类目池？`)) {
    return;
  }
  deletingPoolId.value = item.pool_id;
  try {
    await sendMsg('crossCategory.deletePoolItem', { pool_id: item.pool_id });
    notice.value = { kind: 'ok', text: '已移出跨类目池' };
    await loadPool(poolItems.value.length === 1 && poolPage.value > 1 ? poolPage.value - 1 : poolPage.value);
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
  } finally {
    deletingPoolId.value = null;
  }
}

/** 回到顶部按钮：纵向滚动超过阈值后出现 */
const showBackTop = ref(false);

function onWindowScroll(): void {
  showBackTop.value = window.scrollY > 400;
}

function backToTop(): void {
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

onMounted(async () => {
  window.addEventListener('scroll', onWindowScroll, { passive: true });
  onWindowScroll();
  await Promise.all([loadCategories(), loadModels(), loadPool(1)]);
  await refreshProgress();
  if (progress.value.running) startPolling();
});

onUnmounted(() => {
  window.removeEventListener('scroll', onWindowScroll);
  stopPolling();
});
</script>

<template>
  <div class="page">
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

    <div class="card xcat-module">
      <h3>跨类目选品</h3>
      <p class="small muted">
        从 FastMoss 各类目近 7 天跨境新品榜里，筛出可挂靠
        「家居收纳 / 浴室用品 / 装饰 / 家庭护理用品 / 洗衣工具 / 节庆及派对用品 / 家居日用」
        的轻小件。先按价格上限与大件关键词硬过滤，再由本地 LLM 单提示词判断；不要求商品原类目属于这些场景。
      </p>

      <details class="scene-tree">
        <summary class="small muted">
          可上架场景与三级类目（{{ SCENE_TREE.length }} 个场景 / {{ LEAF_TOTAL }} 个三级类目）
        </summary>
        <div class="scene-tree-grid">
          <div v-for="group in SCENE_TREE" :key="group.scene" class="scene-tree-group">
            <div class="scene-tree-title">
              {{ group.scene }} <span class="muted">{{ group.leaves.length }}</span>
            </div>
            <p class="small muted">{{ group.leaves.join('、') }}</p>
          </div>
        </div>
      </details>

      <div class="module-head">
        <label class="small">来源类目（{{ selectedCategoryIds.length }} 个已选）</label>
        <div class="head-actions">
          <input
            v-model="categoryFilter"
            class="small-input"
            placeholder="筛选类目名/ID"
            aria-label="筛选类目"
          />
          <button class="link" type="button" @click="categoryExpanded = !categoryExpanded">
            {{ categoryExpanded ? '收起' : '展开' }}
          </button>
        </div>
      </div>
      <div v-if="categoryExpanded" class="cat-grid-wrap">
        <div class="form-row cat-tools">
          <label class="cat-all">
            <input
              type="checkbox"
              :checked="allVisibleSelected"
              :disabled="!visibleCategories.length"
              @change="toggleAllVisible"
            />
            全选当前列表
          </label>
          <button class="link" type="button" @click="selectedCategoryIds = []">清空勾选</button>
          <button class="link" type="button" :disabled="categoriesLoading" @click="loadCategories(true)">
            {{ categoriesLoading ? '读取中…' : '刷新类目' }}
          </button>
        </div>
        <div class="cat-grid">
          <label v-for="c in visibleCategories" :key="c.value" class="cat-check">
            <input
              type="checkbox"
              :checked="selectedCategoryIds.includes(String(c.value))"
              @change="toggleCategory(String(c.value), ($event.target as HTMLInputElement).checked)"
            />
            <span>{{ c.label }}</span>
            <span class="muted mono cat-id">{{ c.value }}</span>
          </label>
        </div>
      </div>

      <div class="form-row params-row">
        <label>站点</label>
        <input v-model="region" style="width: 70px" />
        <label>每类目条数</label>
        <input type="number" min="10" max="100" step="10" v-model.number="limitPerCategory" style="width: 80px" />
        <label>价格上限</label>
        <input type="number" min="0" step="50" v-model.number="priceCap" style="width: 90px" />
        <span class="muted small">MXN，0 = 不限</span>
        <label>入池分数</label>
        <input type="number" min="0" max="100" step="5" v-model.number="minScore" style="width: 70px" />
      </div>
      <div class="form-row">
        <label>额外屏蔽词</label>
        <input
          v-model="extraKeywords"
          placeholder="大件关键词，逗号分隔（内置 mueble/colchón/refrigerador 等）"
          style="flex: 1"
        />
      </div>
      <div class="form-row">
        <label>本地模型</label>
        <select v-if="models.length" v-model="selectedModel" style="min-width: 220px">
          <option v-for="m in models" :key="m" :value="m">
            {{ m }}{{ modelPreferred && m === selectedModel ? '（自动 27B）' : '' }}
          </option>
        </select>
        <input v-else v-model="selectedModel" placeholder="如 qwen3:27b" style="min-width: 220px" />
        <button class="link" type="button" :disabled="modelsLoading" @click="loadModels">
          {{ modelsLoading ? '读取中…' : '刷新模型' }}
        </button>
        <span class="muted small">{{ modelNote }}</span>
      </div>

      <div class="btn-row">
        <button class="primary" :disabled="progress.running" @click="startRun">
          {{ progress.running ? '运行中…' : '开始跨类目选品' }}
        </button>
        <button class="link" :disabled="!progress.running" @click="cancelRun">取消</button>
      </div>

      <div v-if="progress.stage !== 'IDLE'" class="progress-block">
        <div class="progress-track">
          <div
            class="progress-fill"
            :class="{ err: progress.stage === 'FAILED' }"
            :style="{ width: progressPercent + '%' }"
          />
        </div>
        <p class="small" style="margin: 0">
          {{ stageText(progress.stage) }} · {{ progress.label }}
          <span class="muted" v-if="progress.stage === 'COLLECT' && progress.total > 0">
            （类目 {{ progress.done }}/{{ progress.total }}）
          </span>
          <span class="muted">
            · 采集 {{ progress.collected }} · 过滤 {{ gatedSum }} · 判断 {{ progress.judged }} ·
            入池 {{ progress.approved }}
            <template v-if="progress.failed"> · 失败 {{ progress.failed }}</template>
          </span>
        </p>
        <p class="small muted" v-if="progress.message" style="margin: 4px 0 0">{{ progress.message }}</p>
        <div v-if="progress.categories.length" class="xcat-cat-progress">
          <div v-for="c in progress.categories" :key="c.id" class="xcat-cat-row">
            <div class="xcat-cat-main">
              <span class="xcat-cat-name">{{ c.name }}</span>
              <span class="muted mono xcat-cat-id">{{ c.id }}</span>
              <span class="xcat-cat-state" :class="`st-${c.status.toLowerCase()}`">
                {{ categoryStatusText(c.status) }}
              </span>
            </div>
            <div class="xcat-cat-line">
              <span>{{ categoryCounts(c) }}</span>
              <span v-if="c.message" class="muted"> · {{ c.message }}</span>
            </div>
          </div>
        </div>
        <p v-for="(err, i) in progress.errors.slice(0, 3)" :key="i" class="small err-text" style="margin: 2px 0 0">
          {{ err }}
        </p>
        <p v-if="progress.errors.length > 3" class="small muted" style="margin: 2px 0 0">
          另有 {{ progress.errors.length - 3 }} 条错误未显示
        </p>
      </div>
    </div>

    <div class="card xcat-module">
      <h3>
        跨类目池
        <span class="muted small">（共 {{ poolTotal }} 条 · 仅展示跨境卖家店）</span>
      </h3>
      <div class="form-row pool-filters">
        <label>场景</label>
        <select v-model="sceneFilter">
          <option value="">全部</option>
          <option v-for="s in SCENES" :key="s" :value="s">{{ s }}</option>
        </select>
        <label>来源类目</label>
        <input
          v-model="sourceCategoryFilter"
          list="xcat-category-options"
          placeholder="类目名或 ID"
          style="width: 150px"
        />
        <datalist id="xcat-category-options">
          <option v-for="c in categories" :key="c.value" :value="c.label" />
        </datalist>
        <label>最低分</label>
        <input type="number" min="0" max="100" step="5" v-model.number="minScoreFilter" style="width: 70px" />
        <label>关键词</label>
        <input
          v-model="keywordFilter"
          placeholder="标题 / 商品 ID"
          style="width: 150px"
          @keyup.enter="loadPool(1)"
        />
        <button class="primary" :disabled="poolLoading" @click="loadPool(1)">
          {{ poolLoading ? '加载中…' : '查询' }}
        </button>
        <button class="link" :disabled="poolLoading" @click="resetPoolFilters">重置</button>
      </div>

      <div class="form-row pool-actions">
        <button
          class="primary"
          :disabled="!selectedProductIds.length || batchCreating"
          @click="createErpBatch"
        >
          {{ batchCreating ? '正在创建…' : `创建 ERP 抓取任务（${selectedProductIds.length}）` }}
        </button>
        <button
          class="link"
          :disabled="selectingAll || !poolTotal || batchCreating"
          :title="`一次性勾选当前筛选结果的全部 ${poolTotal} 件商品（跨分页）`"
          @click="selectAllPool"
        >
          {{ selectingAll ? '正在勾选…' : allPoolSelected ? `取消全选（${poolTotal} 件）` : `全选全部结果（${poolTotal} 件）` }}
        </button>
        <button
          class="link"
          :disabled="!selectedProductIds.length || batchCreating"
          @click="selectedProductIds = []"
        >
          清空勾选
        </button>
        <span class="muted small">
          已选 {{ selectedProductIds.length }} / 全部 {{ poolTotal }} 件（本页 {{ poolItems.length }} 件）；同一商品自动去重，整批只创建一个任务。
        </span>
      </div>

      <table v-if="poolItems.length" class="list pool-list">
        <thead>
          <tr>
            <th class="check-col">
              <input
                type="checkbox"
                :checked="allPageSelected"
                :disabled="!poolItems.length"
                aria-label="全选本页池商品"
                @change="togglePageSelection"
              />
            </th>
            <th>分数</th>
            <th>商品</th>
            <th>商品 ID</th>
            <th>场景</th>
            <th>来源类目</th>
            <th>原类目</th>
            <th>价格 / 销量</th>
            <th>判定理由</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="it in poolItems" :key="it.pool_id">
            <td class="check-col">
              <input
                v-model="selectedProductIds"
                type="checkbox"
                :value="it.product_id"
                :aria-label="`选择商品 ${externalProductId(it)}`"
              />
            </td>
            <td>
              <span :class="scoreClass(it.score)">{{ it.score }}</span>
              <div class="muted small">R{{ it.rank_position ?? '—' }}</div>
            </td>
            <td>
              <div class="pool-product-cell">
                <button
                  v-if="productImageUrl(it) && !brokenProductImages[it.product_id]"
                  class="image-preview-trigger pool-product-image-trigger"
                  type="button"
                  :aria-label="`预览${productTitle(it) || '商品'}大图`"
                  @click="openPreview(it)"
                >
                  <img
                    class="pool-product-image"
                    :src="productImageUrl(it)"
                    :alt="productTitle(it) || '商品主图'"
                    loading="lazy"
                    decoding="async"
                    @error="markProductImageBroken(it)"
                  />
                </button>
                <div v-else class="pool-product-image pool-product-image-placeholder">无图</div>
                <div class="pool-product-info">
                  <button
                    class="pool-product-title"
                    type="button"
                    :title="productTitle(it) ? `${productTitle(it)}\n点击：在妙手采集箱按单标题搜索` : '该商品缺少标题'"
                    :disabled="!productTitle(it) || searchingTitleProductId !== null"
                    @click="searchTitleOnMiaoshou(it)"
                  >
                    {{ productTitle(it) || '—' }}
                    <span v-if="searchingTitleProductId === it.product_id" class="queue-title-searching">
                      搜索中…
                    </span>
                  </button>
                  <div class="small pool-shop-line">
                    <span
                      :class="shopTypeBadgeClass(it.product?.seller_type)"
                      :title="`店铺类型：${shopTypeLabel(it.product?.seller_type)}（seller_type=${it.product?.seller_type ?? 0}）`"
                    >{{ shopTypeLabel(it.product?.seller_type) }}</span>
                    <span v-if="it.product?.shop_name" class="pool-shop-name">{{ it.product.shop_name }}</span>
                    <span v-if="it.product?.region" class="muted"> · {{ it.product.region }}</span>
                  </div>
                </div>
              </div>
            </td>
            <td class="candidate-id-cell">
              <span class="mono">{{ externalProductId(it) }}</span>
              <div class="candidate-id-actions">
                <button
                  class="link"
                  type="button"
                  @click="copyText(externalProductId(it), `id:${it.pool_id}`)"
                >
                  {{ copiedKey === `id:${it.pool_id}` ? '已复制' : '复制ID' }}
                </button>
                <button
                  class="link"
                  type="button"
                  :disabled="!productTitle(it)"
                  @click="copyText(productTitle(it), `title:${it.pool_id}`)"
                >
                  {{ copiedKey === `title:${it.pool_id}` ? '已复制' : '复制标题' }}
                </button>
                <button
                  class="link"
                  type="button"
                  @click="copyText(tikTokUrl(it), `link:${it.pool_id}`)"
                >
                  {{ copiedKey === `link:${it.pool_id}` ? '已复制' : '复制TK链接' }}
                </button>
                <button class="link" type="button" @click="openTikTok(it)">打开TK</button>
              </div>
            </td>
            <td>
              <div class="scene-cell">
                <span v-for="s in it.scenes" :key="s" class="badge info scene-badge">{{ s }}</span>
              </div>
            </td>
            <td>
              <div
                class="small source-cell"
                :title="it.source_category_name || it.source_category_id || '—'"
              >
                {{ it.source_category_name || it.source_category_id || '—' }}
              </div>
            </td>
            <td>
              <div class="small category-cell" :title="it.product_category">
                {{ it.product_category || '—' }}
              </div>
            </td>
            <td class="mono price-cell">
              {{ it.price == null ? '—' : `$${it.price.toFixed(0)}` }}
              <div class="muted small">{{ it.sales == null ? '—' : it.sales.toLocaleString() }}</div>
            </td>
            <td>
              <div class="small reason-cell" :title="it.reason">{{ it.reason || '—' }}</div>
            </td>
            <td>
              <button
                class="link danger"
                type="button"
                :disabled="deletingPoolId === it.pool_id"
                @click="removeFromPool(it)"
              >
                {{ deletingPoolId === it.pool_id ? '移除中…' : '移除' }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else-if="!poolLoading" class="empty">
        池中暂无商品。勾选类目后点击「开始跨类目选品」，判定通过的轻小件会自动入池。
      </div>

      <div v-if="poolTotal > 0" class="pager">
        <button class="link" :disabled="poolLoading || poolPage <= 1" @click="loadPool(poolPage - 1, true)">
          上一页
        </button>
        <span>第 {{ poolPage }} / {{ poolPages }} 页 · 共 {{ poolTotal }} 条</span>
        <button
          class="link"
          :disabled="poolLoading || poolPage >= poolPages"
          @click="loadPool(poolPage + 1, true)"
        >
          下一页
        </button>
        <label class="small per-page-label">
          每页
          <input
            v-model.number="poolPerPage"
            type="number"
            :min="POOL_PER_PAGE_MIN"
            :max="POOL_PER_PAGE_MAX"
            step="10"
            style="width: 78px"
            aria-label="每页显示条数"
            @change="applyPerPage"
            @keyup.enter="applyPerPage"
          />
          条
        </label>
      </div>
    </div>

    <button
      v-if="showBackTop"
      class="back-top"
      type="button"
      title="回到顶部"
      aria-label="回到顶部"
      @click="backToTop"
    >
      <svg
        viewBox="0 0 24 24"
        width="18"
        height="18"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M12 19V5M5 12l7-7 7 7" />
      </svg>
    </button>

    <div
      v-if="previewItem"
      class="image-preview-mask"
      role="dialog"
      aria-modal="true"
      aria-label="跨类目池商品图片预览"
      @click.self="closePreview"
    >
      <div class="image-preview-box">
        <button class="image-preview-close" type="button" aria-label="关闭图片预览" @click="closePreview">×</button>
        <img
          :src="productImageUrl(previewItem)"
          :alt="productTitle(previewItem) || '商品大图'"
          @error="markPreviewBroken"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.xcat-module {
  padding: 9px 13px 11px;
  margin-bottom: 8px;
}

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

/* 回到顶部：固定在右下角，底部留出提示条的空间，层级低于提示条与大图预览 */
.back-top {
  position: fixed;
  right: 22px;
  bottom: 74px;
  z-index: 45;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  padding: 0;
  border: 1px solid #d7dee8;
  border-radius: 50%;
  background: #fff;
  color: #334155;
  cursor: pointer;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.16);
}

.back-top:hover {
  border-color: #2563eb;
  background: #eff6ff;
  color: #2563eb;
}

.xcat-module > h3 {
  margin: 0 0 3px;
  line-height: 1.25;
}

.xcat-module > p.small.muted {
  margin: 0 0 6px;
  font-size: 11px;
  line-height: 1.35;
}

.scene-tree {
  margin: 0 0 6px;
}

.scene-tree > summary {
  font-size: 11px;
  cursor: pointer;
  user-select: none;
}

.scene-tree-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 8px 18px;
  margin-top: 6px;
  padding: 8px 10px;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  background: #f8fafc;
}

.scene-tree-title {
  font-size: 12px;
  font-weight: 600;
  color: #1e293b;
}

.scene-tree-group p {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.5;
}

.module-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 4px 0 4px;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.small-input {
  width: 140px;
  padding: 4px 7px;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 12px;
}

.cat-grid-wrap {
  margin-bottom: 6px;
  padding: 6px 9px;
  border: 1px solid #e9eff7;
  border-radius: 8px;
  background: #fafcff;
}

.cat-tools {
  gap: 10px;
  margin-bottom: 5px;
}

.cat-tools label.cat-all {
  width: auto;
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #4b5563;
}

.cat-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 3px 10px;
  max-height: 150px;
  overflow-y: auto;
}

.cat-check {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: #374151;
  min-width: 0;
  cursor: pointer;
}

.cat-check span:first-of-type {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cat-id {
  font-size: 10px;
  flex-shrink: 0;
}

.params-row {
  flex-wrap: wrap;
  gap: 6px 8px;
}

.params-row label {
  width: auto;
}

.progress-block {
  margin-top: 6px;
}

.progress-track {
  height: 6px;
  background: #e5e7eb;
  border-radius: 3px;
  overflow: hidden;
  margin: 8px 0;
}

.progress-fill {
  height: 100%;
  background: #2563eb;
  transition: width 0.3s;
}

.progress-fill.err {
  background: #dc2626;
}

.err-text {
  color: #b91c1c;
}

.xcat-cat-progress {
  margin-top: 8px;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  overflow: hidden;
  background: #fff;
}

.xcat-cat-row {
  padding: 5px 10px;
  border-top: 1px solid #eef2f7;
  line-height: 1.4;
}

.xcat-cat-row:first-child {
  border-top: 0;
}

.xcat-cat-main {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.xcat-cat-name {
  font-weight: 600;
  color: #1e293b;
}

.xcat-cat-id {
  font-size: 10px;
}

.xcat-cat-state {
  padding: 1px 6px;
  border-radius: 999px;
  background: #f1f5f9;
  color: #64748b;
  font-size: 10px;
}

.xcat-cat-state.st-collect {
  background: #eff6ff;
  color: #1d4ed8;
}

.xcat-cat-state.st-judge {
  background: #fffbeb;
  color: #b45309;
}

.xcat-cat-state.st-done {
  background: #ecfdf5;
  color: #047857;
}

.xcat-cat-state.st-failed {
  background: #fef2f2;
  color: #b91c1c;
}

.xcat-cat-state.st-cancelled {
  background: #f8fafc;
  color: #94a3b8;
}

.xcat-cat-line {
  margin-top: 1px;
  font-size: 11px;
  color: #475569;
}

.pool-filters {
  flex-wrap: wrap;
  gap: 6px 8px;
  margin-bottom: 6px;
}

.pool-filters label {
  width: auto;
}

.pool-list {
  min-width: 1290px;
  table-layout: fixed;
}

/* 池表按内容宽度固定列，避免全局 word-break: break-all 把英文/类目名从中间拆行 */
.pool-list th,
.pool-list td {
  word-break: normal;
  overflow-wrap: break-word;
}

.pool-actions {
  align-items: center;
  gap: 8px;
  margin: 2px 0 6px;
}

.per-page-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.pool-list .check-col {
  width: 30px;
  min-width: 30px;
  text-align: center;
}

.pool-list th:nth-child(2),
.pool-list td:nth-child(2) {
  width: 58px;
  min-width: 58px;
}

.pool-list th:nth-child(3),
.pool-list td:nth-child(3) {
  width: 262px;
  min-width: 262px;
}

.pool-list th:nth-child(4),
.pool-list td:nth-child(4) {
  width: 150px;
  min-width: 150px;
}

.pool-list th:nth-child(5),
.pool-list td:nth-child(5) {
  width: 150px;
  min-width: 150px;
}

.pool-list th:nth-child(6),
.pool-list td:nth-child(6) {
  width: 118px;
  min-width: 118px;
}

.pool-list th:nth-child(7),
.pool-list td:nth-child(7) {
  width: 145px;
  min-width: 145px;
}

.pool-list th:nth-child(8),
.pool-list td:nth-child(8) {
  width: 92px;
  min-width: 92px;
}

.pool-list th:nth-child(10),
.pool-list td:nth-child(10) {
  width: 64px;
  min-width: 64px;
}

.pool-product-cell {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pool-product-image-trigger {
  flex-shrink: 0;
}

.pool-product-image {
  width: 42px;
  height: 42px;
  border-radius: 5px;
  object-fit: cover;
  background: #f3f4f6;
}

.pool-product-image-placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  color: #9ca3af;
  font-size: 10px;
  flex-shrink: 0;
}

.pool-product-info {
  min-width: 0;
}

/* 店铺类型行：跨境店徽标显著展示，确保用户一眼确认是跨境卖家店 */
.pool-shop-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 3px;
  line-height: 1.4;
}

.pool-shop-name {
  color: #475569;
}

.shop-type-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.2px;
  white-space: nowrap;
  border: 1px solid transparent;
}

.shop-type-badge.cross-border {
  background: #ecfdf5;
  border-color: #a7f3d0;
  color: #047857;
}

.shop-type-badge.unknown {
  background: #fef3c7;
  border-color: #fcd34d;
  color: #b45309;
}

.pool-product-title {
  display: block;
  padding: 0;
  border: 0;
  background: none;
  color: #1d4ed8;
  font-size: 12px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.pool-product-title:hover {
  text-decoration: underline;
}

.pool-product-title:disabled {
  color: #6b7280;
  cursor: default;
  text-decoration: none;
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

.scene-cell {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
}

.scene-badge {
  font-size: 10px;
  padding: 1px 4px;
}

.source-cell {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.category-cell {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.price-cell {
  white-space: nowrap;
}

.reason-cell {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.link.danger {
  color: #b91c1c;
}

@media (max-width: 900px) {
  .cat-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
</style>