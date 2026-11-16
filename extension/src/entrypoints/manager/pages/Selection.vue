<script setup lang="ts">
/**
 * 选品页（模块一）：一键全流程 + 对标店铺 + 每日选品队列
 * - 一键全流程：FastMoss 四榜采集 → 批量详情页深度验证 → 生成当日队列
 * - 对标店铺：增删监控店铺，并把店铺商品并入候选池
 * - 每日队列：P0/P1/P2 查看（服务端亦每日定时自动跑）
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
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
const verifyLimit = ref(10);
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

/** 总分展示 */
function totalScore(item: SelectionCandidate): string {
  const t = item.score?.total;
  return typeof t === 'number' ? t.toFixed(1) : '—';
}

/** 加载队列 */
async function loadQueue(): Promise<void> {
  loading.value = true;
  try {
    const res = await sendMsg('selection.listQueue', {
      tier: tierFilter.value || undefined,
    });
    items.value = res.items ?? [];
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
  await Promise.all([loadQueue(), loadShops(), refreshPipeline()]);
  if (pipeline.value.running) startPolling();
});

onUnmounted(stopPolling);
</script>

<template>
  <div class="page">
    <div class="card">
      <h3>一键跑全流程</h3>
      <p class="small muted">
        自动跑 FastMoss 热销/飙升/新品/视频商品四个榜单 → 逐个打开候选商品详情页采集深度验证信号 → 生成当日队列。
        运行期间请保持 Chrome 打开；FastMoss 出现滑块验证时需人工完成。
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

    <div class="card">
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

    <div class="card">
      <h3>
        当日队列
        <span class="muted small" v-if="queueDate">（{{ queueDate }}，共 {{ items.length }} 条）</span>
      </h3>
      <p class="small muted">
        经硬过滤与加权打分后分档 P0（必做，5-15 条）/ P1（观察）/ P2（监控）。服务端每日定时自动生成，也可手动触发。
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

      <table class="list" v-if="items.length">
        <thead>
          <tr>
            <th>档位</th>
            <th>商品</th>
            <th>商品 ID</th>
            <th>来源</th>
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
            <td>
              {{ it.product?.title ?? '—' }}
              <span class="muted small" v-if="it.product?.region">{{ it.product.region }}</span>
            </td>
            <td class="mono">{{ it.product?.external_product_id ?? it.product_id }}</td>
            <td class="small">{{ sourceLabel(it.source) }}</td>
            <td class="mono">{{ totalScore(it) }}</td>
            <td class="small">{{ formatTime(it.entered_at) }}</td>
          </tr>
        </tbody>
      </table>
      <div v-else-if="!loading" class="empty">暂无当日队列，点击「开始全流程」或等待定时任务。</div>
    </div>
  </div>
</template>
