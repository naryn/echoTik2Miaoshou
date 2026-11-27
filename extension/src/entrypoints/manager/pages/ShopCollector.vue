<script setup lang="ts">
/**
 * 店铺抓取页：FastMoss 店铺商品全量抓取
 * - 输入店铺链接（shop-marketing/detail/{id}），按销售额/销量/上架时间排序
 * - 每次抓取创建独立快照，历史快照可查看商品、重新抓取、创建 ERP 批次
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { sendMsg } from '@/shared/messaging';
import type {
  ClientMe,
  ShopCollectProgress,
  ShopSearchItem,
  ShopSearchLastSync,
  ShopSortKey,
  SnapshotSummary,
} from '@/shared/types';
import {
  parseShopTarget,
  SHOP_SORT_OPTIONS,
} from '@/modules/fastmoss/shop';
import { store } from '../store';
import { classifyError, formatTime, statusBadgeClass, statusText, uuid } from '../utils';

const router = useRouter();

const shopUrl = ref('');
const sort = ref<ShopSortKey>('sale_amount');
const starting = ref(false);
const errorText = ref<string | null>(null);
const feedback = ref<string | null>(null);
const progress = ref<ShopCollectProgress | null>(null);

const parsed = computed(() => {
  try {
    return parseShopTarget(shopUrl.value);
  } catch {
    return null;
  }
});

// ---------------- 最近抓取的店铺 ----------------

/** 最近抓取的店铺（最多保留 10 个） */
interface RecentShop {
  id: string;
  name: string;
  url: string;
}

const RECENT_SHOPS_KEY = 'echotik.recent-shops.v1';
const RECENT_SHOPS_LIMIT = 10;
const recentShops = ref<RecentShop[]>([]);
const showRecent = ref(false);

function persistRecentShops() {
  try {
    localStorage.setItem(RECENT_SHOPS_KEY, JSON.stringify(recentShops.value));
  } catch {
    // 本地存储不可用时忽略，不影响抓取
  }
}

function loadRecentShops() {
  try {
    const raw = localStorage.getItem(RECENT_SHOPS_KEY);
    if (!raw) return;
    const list = JSON.parse(raw) as RecentShop[];
    if (!Array.isArray(list)) return;
    recentShops.value = list
      .filter((s) => s && typeof s.id === 'string' && typeof s.url === 'string')
      .slice(0, RECENT_SHOPS_LIMIT);
  } catch {
    recentShops.value = [];
  }
}

/**
 * 把店铺置顶到最近列表
 * @param id 店铺 ID
 * @param url 店铺链接
 * @param name 店铺名（未知时保留已有名称）
 */
function rememberShop(id: string, url: string, name?: string) {
  if (!id || !url) return;
  const existed = recentShops.value.find((s) => s.id === id);
  const nextName = name?.trim() || existed?.name || '';
  recentShops.value = [
    { id, name: nextName, url },
    ...recentShops.value.filter((s) => s.id !== id),
  ].slice(0, RECENT_SHOPS_LIMIT);
  persistRecentShops();
}

/** 用快照补全最近店铺的名称与链接（不改变已有顺序） */
function mergeSnapshotShops(items: SnapshotSummary[]) {
  let changed = false;
  for (const s of items) {
    const info = snapshotShop(s);
    if (!info.id || info.id === '—') continue;
    const hit = recentShops.value.find((r) => r.id === info.id);
    if (!hit) {
      if (recentShops.value.length >= RECENT_SHOPS_LIMIT) continue;
      recentShops.value.push({
        id: info.id,
        name: info.name === info.id ? '' : info.name,
        url: info.url,
      });
      changed = true;
    } else if (!hit.name && info.name !== info.id) {
      hit.name = info.name;
      changed = true;
    }
  }
  if (changed) persistRecentShops();
}

/** 选择最近店铺：填回输入框，便于直接点击开始抓取 */
function pickRecentShop(shop: RecentShop) {
  shopUrl.value = shop.url;
  showRecent.value = false;
}

// ---------------- 同步店铺列表（最近一次类目商家同步结果） ----------------

const syncPanelOpen = ref(false);
const syncLoading = ref(false);
/** 最近一次类目商家同步结果；只读，来源为后台持久化 */
const lastSync = ref<ShopSearchLastSync | null>(null);
/** 同步列表中勾选的店铺 ID */
const syncSelectedIds = ref<string[]>([]);
/** 已加入本次批量采集的店铺 */
const pickedShops = ref<ShopSearchItem[]>([]);
const batchStarting = ref(false);
/** 头像加载失败的 URL，改用首字占位 */
const brokenAvatars = ref<string[]>([]);

function markAvatarBroken(url: string): void {
  if (url && !brokenAvatars.value.includes(url)) {
    brokenAvatars.value = [...brokenAvatars.value, url];
  }
}

const allSyncSelected = computed(
  () =>
    (lastSync.value?.items.length ?? 0) > 0 &&
    lastSync.value!.items.every((s) => syncSelectedIds.value.includes(s.shop_id)),
);

const syncFilterText = computed(() => {
  const last = lastSync.value;
  if (!last) return '';
  const { filters } = last;
  const seller = filters.seller_type === 2 ? '跨境店' : '本土店';
  const category = filters.category_name
    ? `${filters.category_name}(${filters.l1_cid})`
    : `类目 ${filters.l1_cid}`;
  return `${filters.region} · ${seller} · ${category} · ${filters.pages} 页 · 同步于 ${formatTime(last.fetched_at)}`;
});

async function openSyncPicker(): Promise<void> {
  showRecent.value = false;
  syncPanelOpen.value = true;
  syncLoading.value = true;
  try {
    const res = await sendMsg('shopSearch.lastResult', undefined);
    lastSync.value = res;
    const ids = new Set(res?.items.map((s) => s.shop_id) ?? []);
    syncSelectedIds.value = syncSelectedIds.value.filter((id) => ids.has(id));
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    syncLoading.value = false;
  }
}

function toggleAllSync(event: Event): void {
  const checked = (event.target as HTMLInputElement).checked;
  syncSelectedIds.value = checked
    ? (lastSync.value?.items.map((s) => s.shop_id) ?? [])
    : [];
}

/** 把勾选的同步店铺并入本次采集列表（按店铺 ID 去重） */
function applySyncSelection(): void {
  const chosen = (lastSync.value?.items ?? []).filter((s) =>
    syncSelectedIds.value.includes(s.shop_id),
  );
  if (!chosen.length) {
    errorText.value = '请先勾选要加入采集的店铺';
    return;
  }
  const existing = new Set(pickedShops.value.map((s) => s.shop_id));
  pickedShops.value = [...pickedShops.value, ...chosen.filter((s) => !existing.has(s.shop_id))];
  syncSelectedIds.value = [];
  syncPanelOpen.value = false;
  errorText.value = null;
}

function removePickedShop(shopId: string): void {
  pickedShops.value = pickedShops.value.filter((s) => s.shop_id !== shopId);
}

function goSelection(): void {
  void router.push('/selection');
}

/** 采集已选店铺：交给后台串行队列，一家完成后自动开始下一家 */
async function startBatchFromPicked(): Promise<void> {
  errorText.value = null;
  feedback.value = null;
  if (!pickedShops.value.length) {
    errorText.value = '请先从同步列表选择店铺';
    return;
  }
  batchStarting.value = true;
  try {
    const res = await sendMsg('shop.startBatchCollect', {
      shop_urls: pickedShops.value.map(
        (s) => `https://www.fastmoss.com/zh/shop-marketing/detail/${s.shop_id}`,
      ),
      sort: sort.value,
    });
    pickedShops.value = [];
    feedback.value = `已启动 ${res.total} 家店铺串行采集，一家完成后自动开始下一家。`;
    progress.value = {
      running: true,
      shop_id: '',
      shop_name: '',
      page: 0,
      fetched: 0,
      total: null,
      skipped: 0,
      done: false,
      reason: 'REFRESHING_FASTMOSS',
    };
    startPolling();
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    batchStarting.value = false;
  }
}

const isAdmin = computed(() => store.state?.role === 'ADMIN');
/** 管理员：全量客户端（用于展示快照归属） */
const adminClients = ref<ClientMe[]>([]);

/**
 * 快照归属展示名（管理员跨账号视图使用，缺失时回退到 client_id 前 8 位）
 * @param id 客户端 ID
 */
function clientLabel(id?: string | null): string {
  if (!id) return '—';
  const hit = adminClients.value.find((c) => c.client_id === id);
  return hit?.display_name || id.slice(0, 8);
}

async function loadAdminClients() {
  if (!isAdmin.value) return;
  try {
    const res = await sendMsg('admin.listClients', undefined);
    adminClients.value = res.items;
  } catch {
    adminClients.value = [];
  }
}

const REASON_TEXT: Record<string, string> = {
  REFRESHING_FASTMOSS: '正在打开店铺页并检查验证状态…',
  WAITING_VERIFICATION: 'FastMoss 出现人机验证，请在店铺页完成滑块/验证（5 分钟内自动继续）',
  CONTENT_SCRIPT_MISSING: '无法连接 FastMoss 页面脚本，已尝试自动刷新；请确认店铺页正常打开后重试',
  CANCELLED: '已取消，已抓取部分已保存为部分完成快照',
  UPLOAD_PARTIAL: '部分明细上传失败，已保存部分数据',
  NO_MORE_PAGES: '已到最后一页',
  NO_MORE_DATA: '接口未返回商品',
  COMPLETED: '抓取完成',
  NOT_CROSS_BORDER: '该店铺不是跨境店，已跳过并记录到「店铺库」',
  SHOP_TYPE_UNKNOWN: '无法确认店铺类型，已跳过（未采集商品）',
  PERMISSION_LIMIT: 'FastMoss 登录状态失效或权限不足，请登录后重试',
  BATCH_PARTIAL: '批量抓取结束，部分店铺失败（失败原因见上方明细）',
};

function reasonText(reason?: string): string {
  if (!reason) return '';
  if (reason.startsWith('FAILED')) return reason.replace(/^FAILED:\s*/, '失败：');
  if (reason.startsWith('NOT_CROSS_BORDER')) {
    const label = reason.split(':')[1];
    return `该店铺不是跨境店${label ? `（${label}）` : ''}，已跳过并记录到「店铺库」`;
  }
  return REASON_TEXT[reason] ?? reason;
}

// ---------------- 进度轮询 ----------------

let pollTimer: ReturnType<typeof setInterval> | null = null;

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollOnce() {
  try {
    const next = await sendMsg('shop.getProgress', undefined);
    const wasRunning = progress.value?.running;
    progress.value = next;
    if (next.shop_id && next.shop_name) {
      const hit = recentShops.value.find((s) => s.id === next.shop_id);
      if (hit?.name !== next.shop_name) {
        rememberShop(
          next.shop_id,
          hit?.url ?? `https://www.fastmoss.com/zh/shop-marketing/detail/${next.shop_id}`,
          next.shop_name,
        );
      }
    }
    if (!next.running) {
      stopPolling();
      if (wasRunning && next.done) {
        if (next.batch) {
          const batch = next.batch;
          const skipped = batch.skipped ?? 0;
          const tail = skipped > 0 ? `，跳过 ${skipped} 家非跨境店` : '';
          feedback.value =
            next.reason === 'CANCELLED'
              ? `批量采集已取消：成功 ${batch.completed} 家，失败 ${batch.failed} 家${tail}`
              : `批量采集结束：成功 ${batch.completed} 家，失败 ${batch.failed} 家${tail}`;
        } else if (next.reason === 'COMPLETED') {
          const skipped = next.skipped ?? 0;
          feedback.value = `抓取完成，共入库 ${next.fetched} 个商品${skipped > 0 ? `，跳过下架 ${skipped} 条` : ''}`;
        } else if (next.reason && next.reason !== 'CANCELLED') {
          feedback.value = `抓取结束：${reasonText(next.reason)}`;
        }
        await loadSnapshots(1);
      }
    }
  } catch {
    stopPolling();
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(pollOnce, 1_000);
}

// ---------------- 触发抓取 ----------------

async function startCollect() {
  errorText.value = null;
  feedback.value = null;
  const target = parsed.value;
  if (!target) {
    errorText.value = '请粘贴正确的 FastMoss 店铺链接（shop-marketing/detail/{店铺ID}）';
    return;
  }
  starting.value = true;
  try {
    await sendMsg('shop.startCollect', { shop_url: target.shopUrl, sort: sort.value });
    rememberShop(
      target.shopId,
      target.shopUrl,
      recentShops.value.find((s) => s.id === target.shopId)?.name,
    );
    progress.value = {
      running: true,
      shop_id: target.shopId,
      shop_name: '',
      page: 0,
      fetched: 0,
      total: null,
      skipped: 0,
      done: false,
      reason: 'REFRESHING_FASTMOSS',
    };
    startPolling();
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    starting.value = false;
  }
}

async function cancelCollect() {
  try {
    await sendMsg('shop.cancelCollect', undefined);
    feedback.value = '已请求取消，等待当前页请求结束…';
  } catch (e) {
    errorText.value = classifyError(e).text;
  }
}

// ---------------- 历史快照 ----------------

/** 店铺快照每页条数 */
const SNAPSHOT_PER_PAGE = 20;

const snapshots = ref<SnapshotSummary[]>([]);
const snapshotTotal = ref(0);
const snapshotPage = ref(1);
const snapLoading = ref(false);

/** 快照总页数 */
const snapshotPages = computed(() => Math.max(1, Math.ceil(snapshotTotal.value / SNAPSHOT_PER_PAGE)));

function snapshotShop(s: SnapshotSummary): { id: string; name: string; url: string; sortLabel: string } {
  const filter = (s.filter_json ?? {}) as Record<string, unknown>;
  const shopId = String(filter.shop_id ?? '—');
  const shopName = String(filter.shop_name ?? '') || shopId;
  const shopUrlValue = String(filter.shop_url ?? '') || `https://www.fastmoss.com/zh/shop-marketing/detail/${shopId}`;
  const sortLabel = String(filter.sort_label ?? filter.sort ?? '—');
  return { id: shopId, name: shopName, url: shopUrlValue, sortLabel };
}

async function loadSnapshots(page = snapshotPage.value) {
  snapshotPage.value = page;
  snapLoading.value = true;
  try {
    const params = {
      ranking_type: 'shop',
      source_platform: 'FASTMOSS',
      page,
      per_page: SNAPSHOT_PER_PAGE,
    };
    const res = isAdmin.value
      ? await sendMsg('admin.listSnapshots', params)
      : await sendMsg('snapshot.list', params);
    snapshots.value = res.items;
    snapshotTotal.value = res.total;
    mergeSnapshotShops(res.items);
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    snapLoading.value = false;
  }
}

async function recollect(s: SnapshotSummary) {
  const info = snapshotShop(s);
  shopUrl.value = info.url;
  const filter = (s.filter_json ?? {}) as Record<string, unknown>;
  const nextSort = filter.sort;
  if (nextSort === 'sale_amount' || nextSort === 'sold_count' || nextSort === 'listed_at') {
    sort.value = nextSort;
  }
  await startCollect();
}

function openSnapshotInProductList(s: SnapshotSummary) {
  void router.push({
    path: '/products',
    query: {
      snapshot_id: s.snapshot_id,
      source_platform: s.source_platform,
      variant: s.ranking_variant ?? undefined,
    },
  });
}

async function createBatchFromSnapshot(s: SnapshotSummary) {
  errorText.value = null;
  feedback.value = null;
  try {
    const batch = await sendMsg('batch.create', {
      snapshot_id: s.snapshot_id,
      exclude_already_successful: true,
      interval_seconds: { min: 25, max: 60 },
      idempotency_key: uuid(),
    });
    feedback.value = `已创建 ERP 批次 ${batch.batch_id.slice(0, 8)}，可在批次页启动`;
  } catch (e) {
    errorText.value = classifyError(e).text;
  }
}

// ---------------- 快照商品列表 ----------------

// 「查看商品列表」统一跳转到商品列表页，避免在店铺页内展示上百条商品。

// 角色切换（例如设置页更换认证 Token）后重新按当前角色加载：
// 普通账号始终走 snapshot.list / product.list，仅能看到自己客户端的快照。
watch(isAdmin, async () => {
  adminClients.value = [];
  await loadAdminClients();
  await loadSnapshots(1);
});

onMounted(async () => {
  loadRecentShops();
  await loadAdminClients();
  await loadSnapshots();
  try {
    const current = await sendMsg('shop.getProgress', undefined);
    progress.value = current;
    if (current.shop_id && current.shop_name) {
      const hit = recentShops.value.find((s) => s.id === current.shop_id);
      if (hit?.name !== current.shop_name) {
        rememberShop(
          current.shop_id,
          hit?.url ?? `https://www.fastmoss.com/zh/shop-marketing/detail/${current.shop_id}`,
          current.shop_name,
        );
      }
    }
    if (current.running) startPolling();
  } catch {
    // 忽略首屏进度读取失败
  }
});

onUnmounted(stopPolling);
</script>

<template>
  <div>
    <div v-if="errorText" class="alert-bar err">{{ errorText }}</div>
    <div v-if="feedback" class="alert-bar">{{ feedback }}</div>

    <div class="card">
      <h3>FastMoss 店铺商品</h3>
      <div class="form-row">
        <label>店铺链接</label>
        <div class="shop-picker">
          <input
            v-model="shopUrl"
            class="shop-url-input"
            placeholder="https://www.fastmoss.com/zh/shop-marketing/detail/8648709367591569325"
            @focus="syncPanelOpen = false; showRecent = true"
            @blur="showRecent = false"
          />
          <div v-if="showRecent && recentShops.length" class="shop-recent">
            <div class="shop-recent-title">最近抓取的店铺</div>
            <button
              v-for="s in recentShops"
              :key="s.id"
              type="button"
              class="shop-recent-item"
              @mousedown.prevent="pickRecentShop(s)"
            >
              <span class="shop-recent-name">{{ s.name || '未命名店铺' }}</span>
              <span class="shop-recent-id">{{ s.id }}</span>
            </button>
          </div>
          <div v-if="syncPanelOpen" class="shop-sync-panel">
            <div class="shop-sync-head">
              <span class="shop-sync-title">同步的店铺</span>
              <span class="muted small">{{ syncFilterText }}</span>
              <button class="link" type="button" @click="syncPanelOpen = false">收起</button>
            </div>
            <div v-if="syncLoading" class="muted small" style="padding: 10px">读取中…</div>
            <div v-else-if="!lastSync || !lastSync.items.length" class="shop-sync-empty">
              还没有同步结果。请先到「选品 → 对标店铺 → 类目商家同步」同步商家。
              <div style="margin-top: 8px">
                <button class="act" type="button" @click="goSelection">打开选品页</button>
              </div>
            </div>
            <template v-else>
              <div class="shop-sync-tools">
                <label class="small">
                  <input type="checkbox" :checked="allSyncSelected" @change="toggleAllSync" />
                  全选
                </label>
                <span class="muted small">共 {{ lastSync.items.length }} 家</span>
              </div>
              <div class="shop-sync-list">
                <label v-for="s in lastSync.items" :key="s.shop_id" class="shop-sync-row">
                  <input v-model="syncSelectedIds" type="checkbox" :value="s.shop_id" />
                  <img
                    v-if="s.avatar && !brokenAvatars.includes(s.avatar)"
                    class="shop-sync-avatar"
                    :src="s.avatar"
                    alt=""
                    loading="lazy"
                    referrerpolicy="no-referrer"
                    @error="markAvatarBroken(s.avatar)"
                  />
                  <span v-else class="shop-sync-avatar fallback">
                    {{ (s.shop_name || '店').slice(0, 1) }}
                  </span>
                  <span class="shop-sync-main">
                    <span class="shop-sync-name" :title="s.shop_name || '未命名店铺'">
                      {{ s.shop_name || '未命名店铺' }}
                    </span>
                    <span class="shop-sync-sub">
                      {{ s.region }} · {{ s.seller_type === 1 ? '本土店' : '跨境店' }} ·
                      在售 {{ s.on_sell_product_count ?? '—' }} ·
                      {{ s.category || '无类目' }} · <span class="mono">{{ s.shop_id }}</span>
                    </span>
                  </span>
                </label>
              </div>
              <div class="shop-sync-foot">
                <span class="muted small">已选 {{ syncSelectedIds.length }} 家</span>
                <button
                  class="primary"
                  type="button"
                  :disabled="!syncSelectedIds.length"
                  @click="applySyncSelection"
                >
                  加入采集列表
                </button>
              </div>
            </template>
          </div>
        </div>
        <button
          class="act"
          type="button"
          :disabled="progress?.running || batchStarting"
          @click="openSyncPicker"
        >
          从同步列表选择
        </button>
      </div>
      <div v-if="pickedShops.length" class="form-row">
        <label>已选店铺</label>
        <div class="picked-list">
          <span v-for="s in pickedShops" :key="s.shop_id" class="picked-chip">
            <span>{{ s.shop_name || s.shop_id }}</span>
            <button
              type="button"
              class="chip-x"
              :aria-label="`移除${s.shop_name || s.shop_id}`"
              @click="removePickedShop(s.shop_id)"
            >
              ×
            </button>
          </span>
        </div>
      </div>
      <div class="form-row">
        <label>排序方式</label>
        <label v-for="option in SHOP_SORT_OPTIONS" :key="option.value" style="width: auto">
          <input v-model="sort" type="radio" :value="option.value" style="margin-right: 4px" />
          {{ option.label }}降序
        </label>
      </div>
      <div class="form-row">
        <label>解析结果</label>
        <span class="readonly-field" style="flex: 1">
          {{ parsed ? `店铺 ID：${parsed.shopId}` : '等待输入有效链接' }}
        </span>
      </div>
      <div class="btn-row">
        <button
          v-if="pickedShops.length"
          class="primary"
          :disabled="batchStarting || progress?.running"
          @click="startBatchFromPicked"
        >
          {{ batchStarting ? '启动中…' : `采集选中店铺（${pickedShops.length} 家）` }}
        </button>
        <button class="primary" :disabled="starting || progress?.running" @click="startCollect">
          {{ progress?.running ? '抓取中…' : '开始抓取' }}
        </button>
        <button v-if="progress?.running" class="act" @click="cancelCollect">取消</button>
        <button class="act" :disabled="snapLoading" @click="loadSnapshots">
          {{ snapLoading ? '加载中…' : '刷新列表' }}
        </button>
        <span class="muted small">每次点击都会创建一个新快照；默认抓取“上架中”商品的全部页面。</span>
      </div>

      <div v-if="progress && (progress.running || progress.done)" class="small" style="margin-top: 10px">
        <div>
          <span :class="progress.running ? 'badge run' : progress.reason === 'COMPLETED' ? 'badge ok' : 'badge warn'">
            {{ progress.running ? '运行中' : progress.reason === 'COMPLETED' ? '已完成' : '已结束' }}
          </span>
          <span style="margin-left: 8px">{{ reasonText(progress.reason) }}</span>
        </div>
        <div class="muted" style="margin-top: 4px">
          店铺 {{ progress.shop_name || progress.shop_id || '—' }} · 第 {{ progress.page }} 页 · 已入库
          {{ progress.fetched }}<template v-if="progress.total != null"> / {{ progress.total }}</template> 个 ·
          跳过下架 {{ progress.skipped ?? 0 }} 条
        </div>
        <div v-if="progress.batch" class="batch-progress">
          <div>
            批量进度：第 {{ progress.batch.index }} / {{ progress.batch.total }} 家 · 成功
            {{ progress.batch.completed }} · 跳过 {{ progress.batch.skipped ?? 0 }} · 失败 {{ progress.batch.failed }}
            <span v-if="progress.batch.finished" class="badge ok">已结束</span>
          </div>
          <div v-for="err in progress.batch.errors.slice(0, 3)" :key="err" class="batch-error">
            {{ err }}
          </div>
          <div v-if="progress.batch.errors.length > 3" class="muted">
            …还有 {{ progress.batch.errors.length - 3 }} 条失败记录
          </div>
        </div>
      </div>
    </div>

    <div v-if="snapLoading" class="muted small">加载中…</div>
    <div v-else-if="!snapshots.length" class="empty">
      暂无店铺快照。粘贴店铺链接并点击“开始抓取”后会自动出现在这里。
    </div>
    <div v-else class="card" style="padding: 8px">
      <table class="list">
        <thead>
          <tr>
            <th>快照</th>
            <th v-if="isAdmin">归属</th>
            <th>店铺</th>
            <th>站点</th>
            <th>排序</th>
            <th>商品数</th>
            <th>采集时间</th>
            <th>状态</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in snapshots" :key="s.snapshot_id">
            <td class="mono">{{ s.snapshot_id.slice(0, 8) }}</td>
            <td v-if="isAdmin" class="small">
              {{ clientLabel(s.client_id) }}
              <div class="muted mono">{{ s.client_id?.slice(0, 8) ?? '—' }}</div>
            </td>
            <td class="small">
              <a :href="snapshotShop(s).url" target="_blank" rel="noreferrer">{{ snapshotShop(s).name }}</a>
              <div class="muted mono">{{ snapshotShop(s).id }}</div>
            </td>
            <td>{{ s.region ?? '—' }}</td>
            <td class="small">{{ snapshotShop(s).sortLabel }}</td>
            <td>{{ s.total_entries ?? '—' }}</td>
            <td class="small">{{ formatTime(s.capture_started_at) }}</td>
            <td><span :class="statusBadgeClass(s.status)">{{ statusText(s.status) }}</span></td>
            <td class="small">
              <button class="link" @click="openSnapshotInProductList(s)">查看商品列表</button>
              <button class="link" @click="recollect(s)">重新抓取</button>
              <button class="link" @click="createBatchFromSnapshot(s)">创建 ERP 批次</button>
            </td>
          </tr>
        </tbody>
      </table>
      <div class="pager">
        <button class="act" :disabled="snapshotPage <= 1 || snapLoading" @click="loadSnapshots(snapshotPage - 1)">
          上一页
        </button>
        <span>第 {{ snapshotPage }} / {{ snapshotPages }} 页 · 共 {{ snapshotTotal }} 个快照</span>
        <button class="act" :disabled="snapshotPage >= snapshotPages || snapLoading" @click="loadSnapshots(snapshotPage + 1)">
          下一页
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.shop-picker {
  position: relative;
  flex: 1;
  min-width: 0;
}

.shop-picker .shop-url-input {
  width: 100%;
  box-sizing: border-box;
}

.shop-url-input::placeholder {
  color: #c7cbd1;
  opacity: 0.55;
}

.shop-recent {
  position: absolute;
  z-index: 30;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  max-height: 280px;
  overflow: auto;
  padding: 4px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  box-shadow: 0 10px 24px rgba(15, 23, 42, 0.14);
}

.shop-recent-title {
  padding: 5px 9px;
  font-size: 11px;
  color: #9ca3af;
}

.shop-recent-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 7px 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #1f2937;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.shop-recent-item:hover {
  background: #f3f4f6;
}

.shop-recent-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shop-recent-id {
  flex: none;
  color: #9ca3af;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
}

.shop-sync-panel {
  position: absolute;
  z-index: 31;
  top: calc(100% + 4px);
  left: 0;
  /* 弹层不受输入框宽度限制，避免长店名被挤压截断 */
  width: min(600px, calc(100vw - 48px));
  display: flex;
  flex-direction: column;
  max-height: 420px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  box-shadow: 0 10px 24px rgba(15, 23, 42, 0.14);
}

.shop-sync-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid #f1f5f9;
}

/* 面板位于 .form-row 内，需覆盖全局 label/input 表单样式（label 被固定 84px 会挤掉店名） */
.shop-sync-panel label {
  width: auto;
  font-size: 12px;
  color: inherit;
}

.shop-sync-panel input[type='checkbox'] {
  flex: none;
  width: 14px;
  height: 14px;
  min-width: 0;
  padding: 0;
  margin: 0;
  accent-color: #2563eb;
}

.shop-sync-title {
  flex: none;
  font-size: 12px;
  font-weight: 600;
  color: #1f2937;
}

.shop-sync-head .muted {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.shop-sync-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  border-bottom: 1px solid #f1f5f9;
}

.shop-sync-list {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 4px;
}

.shop-sync-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}

.shop-sync-row:hover {
  background: #f8fafc;
}

.shop-sync-row input[type='checkbox'] {
  flex: none;
}

.shop-sync-avatar {
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  object-fit: cover;
  background: #f1f5f9;
}

.shop-sync-avatar.fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid #e2e8f0;
  color: #64748b;
  font-size: 12px;
}

.shop-sync-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.shop-sync-name {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #1f2937;
  font-size: 13px;
  line-height: 18px;
}

.shop-sync-sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #6b7280;
  font-size: 11px;
}

.shop-sync-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-top: 1px solid #f1f5f9;
}

.shop-sync-empty {
  padding: 10px;
  color: #6b7280;
  font-size: 12px;
  line-height: 1.6;
}

.picked-list {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.picked-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 260px;
  padding: 3px 8px;
  border: 1px solid #e2e8f0;
  border-radius: 999px;
  background: #f8fafc;
  color: #1f2937;
  font-size: 12px;
}

.picked-chip > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-x {
  flex: none;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: #94a3b8;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}

.chip-x:hover {
  color: #64748b;
}

.batch-progress {
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px dashed #e5e7eb;
  color: #4b5563;
}

.batch-error {
  margin-top: 2px;
  color: #b45309;
}
</style>
