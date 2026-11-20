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
  SelectionCandidate,
  SelectionPipelineState,
  SelectionWatchlistShop,
} from '@/shared/types/messages';
import { classifyError, formatTime } from '../utils';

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
/** 最近完成复制链接的商品，用于短暂显示“已复制”。 */
const copiedProductId = ref<string | null>(null);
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
/** 新增店铺输入 */
const shopInput = ref('');
const shopName = ref('');
const shopRegion = ref('US');
const shopBusy = ref(false);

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
  } catch (e) {
    notice.value = { kind: 'err', text: classifyError(e).text };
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
    });
    shopInput.value = '';
    shopName.value = '';
    await loadShops();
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

/** 复制商品 TikTok 链接。 */
async function copyCandidateTikTokUrl(item: SelectionCandidate): Promise<void> {
  try {
    await navigator.clipboard.writeText(candidateTikTokUrl(item));
    copiedProductId.value = item.product_id;
    window.setTimeout(() => {
      if (copiedProductId.value === item.product_id) copiedProductId.value = null;
    }, 1500);
  } catch (error) {
    notice.value = { kind: 'err', text: `复制链接失败：${error instanceof Error ? error.message : String(error)}` };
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
  if (pipeline.value.running) startPolling();
});

onUnmounted(() => {
  stopPolling();
  window.removeEventListener('keydown', handlePreviewKeydown);
});
</script>

<template>
  <div class="page">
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
      <p
        v-if="notice"
        class="alert-bar"
        :class="notice.kind === 'err' ? 'err' : ''"
        style="margin-bottom: 0"
      >
        {{ notice.text }}
      </p>
    </div>

    <div class="card selection-module">
      <h3>对标店铺</h3>
      <p class="small muted">
        监控店铺的商品会并入候选池（即使由其他账号采集过）。加入后点「采集商品」抓取其全部在售商品。
      </p>
      <div class="form-row">
        <input v-model="shopInput" placeholder="店铺链接或店铺 ID" style="min-width: 260px" />
        <input v-model="shopName" placeholder="店铺名称（可选）" />
        <input v-model="shopRegion" placeholder="站点，如 US" style="width: 90px" />
        <button class="act" :disabled="shopBusy" @click="addShop">添加</button>
      </div>

      <table class="list" v-if="shops.length">
        <thead>
          <tr>
            <th>店铺</th>
            <th>店铺 ID</th>
            <th>站点</th>
            <th>已采商品</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="shop in shops" :key="shop.shop_id">
            <td>{{ shop.shop_name }}</td>
            <td class="mono">{{ shop.fastmoss_shop_id }}</td>
            <td class="small">{{ shop.region }}</td>
            <td class="mono">{{ shop.product_count ?? 0 }}</td>
            <td>
              <button class="link" :disabled="shopBusy" @click="collectShop(shop)">采集商品</button>
              <button class="link" :disabled="shopBusy" @click="removeShop(shop)">删除</button>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty">暂无对标店铺，粘贴 FastMoss 店铺链接添加。</div>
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
                <div class="queue-product-title" :title="it.product?.title ?? ''">
                  {{ it.product?.title ?? '—' }}
                </div>
                <div class="muted small">
                  <span v-if="it.product?.shop_name">{{ it.product.shop_name }}</span>
                  <span v-if="it.product?.region"> · {{ it.product.region }}</span>
                </div>
              </div>
            </td>
            <td class="candidate-id-cell">
              <span class="mono">{{ it.product?.external_product_id ?? it.product_id }}</span>
              <div class="candidate-id-actions">
                <button class="link" type="button" @click="copyCandidateTikTokUrl(it)">
                  {{ copiedProductId === it.product_id ? '已复制' : '复制TK链接' }}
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

.selection-module > h3 {
  margin: 0 0 3px;
  line-height: 1.25;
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
  gap: 7px;
  margin-top: 3px;
  white-space: nowrap;
}

.candidate-id-actions .link {
  padding: 0;
  font-size: 10px;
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

.queue-product-title {
  display: -webkit-box;
  overflow: hidden;
  max-width: 360px;
  line-height: 1.45;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
</style>
