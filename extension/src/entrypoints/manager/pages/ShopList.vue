<script setup lang="ts">
/**
 * 店铺库：展示并持续补充已记录的 FastMoss 店铺及其类型。
 *
 * 数据来源为扩展本地缓存 `fastmoss_shop_cache`：
 * - 店铺抓取时按店铺详情接口（is_cross_board）校验后写入
 * - 相似商品补采时按商品详情页关联店铺解析后写入
 * - 也可在页面手动粘贴店铺链接/ID 校验后补充
 * 类型以店铺详情为准，不依赖榜单/商家同步列表的筛选条件。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import { storageGet, storageSet } from '@/modules/storage';
import { sendMsg } from '@/shared/messaging';
import { buildShopDetailUrl, shopTypeLabel } from '@/modules/fastmoss/shop-type';
import type { FastMossShopCacheEntry } from '@/shared/types';
import { classifyError, formatTime } from '../utils';

/** 店铺类型筛选值：all / 3=跨境 / 2=本土 / 1=全托管 / 0=未知 */
type TypeFilter = 'all' | '3' | '2' | '1' | '0';

const entries = ref<FastMossShopCacheEntry[]>([]);
const loading = ref(false);
const errorText = ref<string | null>(null);
const keyword = ref('');
const typeFilter = ref<TypeFilter>('all');
/** 手动补充店铺输入（支持链接或纯 ID） */
const addInput = ref('');
const adding = ref(false);
const addFeedback = ref<string | null>(null);

/** 按最近校验时间倒序 */
const sortedEntries = computed(() =>
  [...entries.value].sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? ''))),
);

/** 搜索 + 类型筛选 */
const filteredEntries = computed(() => {
  const text = keyword.value.trim().toLowerCase();
  return sortedEntries.value.filter((entry) => {
    if (typeFilter.value === '0') {
      if (entry.seller_type === 1 || entry.seller_type === 2 || entry.seller_type === 3) return false;
    } else if (typeFilter.value !== 'all' && String(entry.seller_type) !== typeFilter.value) {
      return false;
    }
    if (!text) return true;
    return `${entry.shop_name ?? ''} ${entry.shop_id}`.toLowerCase().includes(text);
  });
});

/** 各类型数量统计 */
const stats = computed(() => {
  let cross = 0;
  let local = 0;
  let managed = 0;
  let unknown = 0;
  for (const entry of entries.value) {
    if (entry.seller_type === 3) cross += 1;
    else if (entry.seller_type === 2) local += 1;
    else if (entry.seller_type === 1) managed += 1;
    else unknown += 1;
  }
  return { total: entries.value.length, cross, local, managed, unknown };
});

/** 是否正在把服务端数据回填本地缓存（避免触发 onChanged 造成循环刷新） */
let applyingRemote = false;

/** 读取本地店铺缓存 */
async function readLocalEntries(): Promise<FastMossShopCacheEntry[]> {
  const cache = await storageGet('fastmoss_shop_cache');
  return Object.values(cache ?? {});
}

/** 用最新店铺列表覆盖本地缓存 */
async function replaceLocalCache(items: FastMossShopCacheEntry[]): Promise<void> {
  const map: Record<string, FastMossShopCacheEntry> = {};
  for (const item of items) {
    map[item.shop_id] = {
      shop_id: item.shop_id,
      shop_name: item.shop_name,
      shop_avatar: item.shop_avatar,
      region: item.region,
      seller_type: item.seller_type,
      updated_at: item.updated_at,
      source: item.source,
    };
  }
  applyingRemote = true;
  try {
    await storageSet('fastmoss_shop_cache', map);
  } finally {
    // storage.onChanged 为异步事件，稍后再允许刷新
    setTimeout(() => {
      applyingRemote = false;
    }, 50);
  }
}

/**
 * 读取店铺库：服务端为准，失败时降级本地缓存。
 * 拉取服务端成功后，把「本地有、服务端没有」的店铺批量补传（历史数据迁移，幂等）。
 */
async function load(): Promise<void> {
  loading.value = true;
  errorText.value = null;
  try {
    const local = await readLocalEntries();
    let remote: FastMossShopCacheEntry[] | null = null;
    try {
      const res = await sendMsg('shop.libraryList', { limit: 5000 });
      remote = res.items;
    } catch {
      remote = null;
    }
    if (remote) {
      const remoteIds = new Set(remote.map((item) => item.shop_id));
      const missing = local.filter((item) => !remoteIds.has(item.shop_id));
      if (missing.length) {
        try {
          await sendMsg('shop.libraryUpsertBatch', { items: missing });
        } catch {
          // 补传失败不影响展示
        }
      }
      entries.value = [...remote, ...missing];
      await replaceLocalCache(entries.value);
    } else {
      entries.value = local;
    }
  } catch (e) {
    errorText.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

/** 类型徽标样式 */
function typeBadgeClass(type?: number): string {
  if (type === 3) return 'badge ok';
  if (type === 2) return 'badge warn';
  if (type === 1) return 'badge info';
  return 'badge';
}

/**
 * 手动补充店铺：打开 FastMoss 店铺页并按店铺详情校验类型后写入店铺库。
 * 非跨境店也会记录（类型为本土/全托管），便于审计。
 */
async function addShop(): Promise<void> {
  errorText.value = null;
  addFeedback.value = null;
  const text = addInput.value.trim();
  if (!text) {
    errorText.value = '请输入 FastMoss 店铺链接或店铺 ID';
    return;
  }
  adding.value = true;
  try {
    const res = await sendMsg('shop.verifyShopInfo', { shop_url: text });
    addFeedback.value = res.existing
      ? `店铺库已存在该店铺：${res.shop_name || res.shop_id}（${shopTypeLabel(res.seller_type)}），未重复写入`
      : `已加入店铺库：${res.shop_name || res.shop_id}（${shopTypeLabel(res.seller_type)}${
          res.cross_border ? '' : '，非跨境店'
        }）`;
    addInput.value = '';
    await load();
  } catch (e) {
    errorText.value = classifyError(e).text;
  } finally {
    adding.value = false;
  }
}

/** 头像加载失败后隐藏，改用首字占位 */
const brokenAvatars = ref<string[]>([]);

function markAvatarBroken(url?: string): void {
  if (url && !brokenAvatars.value.includes(url)) {
    brokenAvatars.value = [...brokenAvatars.value, url];
  }
}

/** 监听缓存变化，其他页面校验店铺后自动刷新 */
function onStorageChanged(changes: Record<string, unknown>, area: string): void {
  if (applyingRemote) return;
  if (area === 'local' && 'fastmoss_shop_cache' in changes) void load();
}

onMounted(() => {
  void load();
  browser.storage.onChanged.addListener(onStorageChanged);
});

onUnmounted(() => {
  browser.storage.onChanged.removeListener(onStorageChanged);
});
</script>

<template>
  <div>
    <div v-if="errorText" class="alert-bar err">{{ errorText }}</div>
    <div v-if="addFeedback" class="alert-bar">{{ addFeedback }}</div>

    <div class="card">
      <h3>店铺库</h3>
      <p class="small muted" style="margin: 0 0 10px">
        店铺库会随店铺抓取、相似商品补采自动补充，「对标店铺」列表也会自动同步进来，也可随时手动添加。
        数据持久化在服务端，清空本地缓存后重新打开本页即可从服务端恢复。
        类型以 FastMoss 店铺详情接口的 is_cross_board 为准（1=全托管，2=本土，3=跨境），不依赖榜单/商家列表的筛选条件；
        从对标店铺同步来的条目会标注「待核实」，采集命中后自动核实更新。
      </p>
      <div class="shop-add">
        <input
          v-model="addInput"
          type="text"
          placeholder="粘贴 FastMoss 店铺链接或店铺 ID"
          :disabled="adding"
          @keyup.enter="addShop"
        />
        <button class="primary" type="button" :disabled="adding" @click="addShop">
          {{ adding ? '校验中…' : '校验并加入店铺库' }}
        </button>
      </div>
      <div class="shop-stats">
        <span>共 <b>{{ stats.total }}</b> 家</span>
        <span class="badge ok">跨境 {{ stats.cross }}</span>
        <span class="badge warn">本土 {{ stats.local }}</span>
        <span class="badge info">全托管 {{ stats.managed }}</span>
        <span class="badge">未知 {{ stats.unknown }}</span>
      </div>
      <div class="shop-filters">
        <input v-model="keyword" type="search" placeholder="搜索店铺名称 / 店铺 ID" />
        <select v-model="typeFilter">
          <option value="all">全部类型</option>
          <option value="3">跨境店</option>
          <option value="2">本土店</option>
          <option value="1">全托管店</option>
          <option value="0">类型未知</option>
        </select>
        <button class="act" :disabled="loading" type="button" @click="load">
          {{ loading ? '刷新中…' : '刷新' }}
        </button>
      </div>
    </div>

    <div v-if="loading" class="muted small">加载中…</div>
    <div v-else-if="!filteredEntries.length" class="empty">
      {{ entries.length ? '没有符合筛选条件的店铺。' : '店铺库还是空的。完成一次店铺抓取，或在上方粘贴店铺链接补充。' }}
    </div>
    <div v-else class="card" style="padding: 8px">
      <table class="list">
        <thead>
          <tr>
            <th>店铺</th>
            <th>类型</th>
            <th>站点</th>
            <th>最近校验</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="entry in filteredEntries" :key="entry.shop_id">
            <td>
              <div class="shop-cell">
                <img
                  v-if="entry.shop_avatar && !brokenAvatars.includes(entry.shop_avatar)"
                  class="shop-avatar"
                  :src="entry.shop_avatar"
                  alt=""
                  loading="lazy"
                  referrerpolicy="no-referrer"
                  @error="markAvatarBroken(entry.shop_avatar)"
                />
                <span v-else class="shop-avatar fallback">
                  {{ (entry.shop_name || '店').slice(0, 1) }}
                </span>
                <span class="shop-main">
                  <span class="shop-name">{{ entry.shop_name || '未命名店铺' }}</span>
                  <span class="mono muted">{{ entry.shop_id }}</span>
                </span>
              </div>
            </td>
            <td>
              <span :class="typeBadgeClass(entry.seller_type)">{{ shopTypeLabel(entry.seller_type) }}</span>
              <span
                v-if="entry.source === 'watchlist'"
                class="badge"
                title="类型来自对标店铺列表，尚未经 FastMoss 店铺详情核实；采集命中后会自动核实并更新"
                style="margin-left: 4px"
              >待核实</span>
            </td>
            <td>{{ entry.region || '—' }}</td>
            <td class="small">{{ formatTime(entry.updated_at) }}</td>
            <td class="small">
              <a :href="buildShopDetailUrl(entry.shop_id)" target="_blank" rel="noreferrer">
                打开 FastMoss 店铺
              </a>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.shop-add {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.shop-add input {
  flex: 1;
  min-width: 260px;
}

.shop-stats {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  color: #4b5563;
}

.shop-filters {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.shop-filters input[type='search'] {
  flex: 1;
  min-width: 220px;
}

.shop-filters select {
  width: 140px;
}

.shop-cell {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 220px;
}

.shop-avatar {
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  object-fit: cover;
  background: #f1f5f9;
}

.shop-avatar.fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid #e2e8f0;
  color: #64748b;
  font-size: 12px;
}

.shop-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.shop-name {
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #1f2937;
}
</style>
