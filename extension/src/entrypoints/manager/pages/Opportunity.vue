<script setup lang="ts">
/**
 * 商机提报页：妙手 ERP 商机 → 本店同三级类目商品 → LLM 匹配 → 提报
 *
 * 管理台独立页面（仅管理员）：同源请求由 background 注入妙手页面完成，
 * 运行编排在 `opportunity-runner`，本页只负责表单、状态渲染与结果导出。
 * 关闭或切换页面会停止运行并保留断点（opportunity_run_state）。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { browser } from 'wxt/browser';
import { sendMsg } from '@/shared/messaging';
import { storageGet, storageSet, DEFAULT_LLM_CONFIG, DEFAULT_OPPORTUNITY_CONFIG } from '@/modules/storage';
import { erpCall } from '@/modules/miaoshou/erp-client';
import type { MiaoshouShop } from '@/modules/miaoshou/opportunity-api';
import { normalizeOpportunitySchedule } from '@/modules/miaoshou/opportunity-schedule';
import { runShopsSequentially } from '@/modules/miaoshou/opportunity-shops';
import {
  canResume,
  errorText,
  runOpportunityPipeline,
  type OppOutcome,
  type RunnerDeps,
  type RunControl,
  type RunEvent,
} from '@/modules/miaoshou/opportunity-runner';
import type {
  LlmConfig,
  OpportunityAnalysis,
  OpportunityConfig,
  OpportunityRunState,
  OpportunitySchedule,
  ShopProduct,
} from '@/shared/types/opportunity';
import { downloadText, toCsv } from '../utils';

/** 妙手商机中心（登录/数据通道落地页） */
const MIAOSHOU_OPPORTUNITY_URL = 'https://erp.91miaoshou.com/tiktok/item/opportunity/index';

/** 配置 */
const config = reactive<OpportunityConfig>({ ...DEFAULT_OPPORTUNITY_CONFIG });
/** 店铺列表 */
const shops = ref<MiaoshouShop[]>([]);
/** LLM 配置 */
const llm = ref<LlmConfig>({ ...DEFAULT_LLM_CONFIG });
/** 本地商品库统计 */
const stats = ref<{ total: number; onsale: number; deleted: number; synced_at: number | null } | null>(
  null,
);
/** 聚类分析结果 */
const analysis = ref<OpportunityAnalysis | null>(null);
/** 商机处理结果 */
const outcomeList = ref<OppOutcome[]>([]);
/** 实时统计 */
const liveStats = ref<OpportunityRunState['stats'] | null>(null);
/** 检查点（断点续跑提示） */
const checkpoint = ref<OpportunityRunState | null>(null);
/** 运行状态文案与样式 */
const stageText = ref('待机');
const stageKind = ref<'' | 'run' | 'dry' | 'err'>('');
/** 日志（最多保留 50 行） */
const logs = ref<string[]>([]);
/** LLM 连接状态 */
const llmStatus = ref('');
/** 运行控制 */
const control = reactive<RunControl>({ paused: false, stopped: false });
/** 按钮状态 */
const running = ref(false);
const syncing = ref(false);
const testing = ref(false);
/** 定时试运行配置（background 负责 alarm，本页负责实际运行） */
const schedule = reactive<OpportunitySchedule>(normalizeOpportunitySchedule(null));
/** 定时配置保存中 */
const scheduleSaving = ref(false);
/** 定时触发：background 打开/刷新本页时带 autorun=1 */
const autoRunRequested =
  typeof location !== 'undefined'
  && new URLSearchParams(location.search).get('autorun') === '1';
/** 多店铺运行时的事件前缀（店铺名），仅影响结果展示 */
let activeShopLabel = '';

const currentShop = computed(
  () => shops.value.find((shop) => shop.shopId === config.shopId) ?? null,
);
const siteOptions = computed(() => [
  ...new Set(shops.value.map((shop) => shop.site).filter(Boolean)),
]);
const canStart = computed(
  () => !running.value && !syncing.value && !!(config.runAllShops ? shops.value.length : config.shopId),
);
const canResumeHint = computed(() => {
  const shop = currentShop.value;
  return !!shop && !config.runAllShops && canResume(checkpoint.value, shop, config);
});

/** 分钟数 → 可读间隔 */
function formatInterval(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时`;
  return `${minutes} 分钟`;
}

/** 定时试运行状态文案 */
const scheduleStatusText = computed(() => {
  if (!schedule.enabled) return '未开启';
  const base = `每 ${formatInterval(schedule.intervalMinutes)}`;
  const last = schedule.last_result;
  if (!last) return `${base} · 尚未触发`;
  return `${base} · 上次 ${new Date(last.at).toLocaleString()}：${last.message}`;
});

/** 追加日志 */
function log(message: string): void {
  logs.value = [...logs.value, `${new Date().toLocaleTimeString()} ${message}`].slice(-50);
}

/** 持久化配置 */
function persistConfig(): void {
  void storageSet('opportunity_config', { ...config });
}

/** 切换提报模式：同步旧字段 dryRun（其它页面/断点续跑仍读它） */
function onModeChange(): void {
  config.dryRun = config.submitMode !== 'live';
  persistConfig();
}

/** 下拉店铺切换：同步站点并刷新商品库统计 */
function onShopChange(): void {
  const shop = currentShop.value;
  if (shop?.site) config.site = shop.site;
  persistConfig();
  void refreshStats();
}

/** 刷新本地商品库统计（可按店铺） */
async function refreshStats(shopId: number | null = config.shopId): Promise<void> {
  if (!shopId) {
    stats.value = null;
    return;
  }
  try {
    stats.value = await erpCall('shopProductStats', { shopId });
  } catch {
    stats.value = null;
  }
}

/** 加载可提报店铺 */
async function loadShops(): Promise<void> {
  try {
    const list = await erpCall('shops', undefined);
    if (!list.length) {
      log('未取到可提报店铺，请确认妙手登录态与站点');
      return;
    }
    shops.value = list;
    if (!config.shopId || !list.some((shop) => shop.shopId === config.shopId)) {
      config.shopId = list[0].shopId;
    }
    const shop = currentShop.value;
    if (shop?.site) config.site = shop.site;
    persistConfig();
    await refreshStats();
  } catch (e) {
    log(`店铺加载失败：${errorText(e)}`);
  }
}

/**
 * 同步指定店铺的商品库
 * @returns 是否成功（失败已写日志与界面状态，调用方据此阻断运行）
 */
async function syncProductsFor(shop: MiaoshouShop, force: boolean): Promise<boolean> {
  const label = config.runAllShops ? `[${shop.shopName}] ` : '';
  syncing.value = true;
  stageText.value = `同步店铺商品（${shop.shopName}）…`;
  stageKind.value = 'run';
  try {
    const res = await erpCall('syncShopProducts', {
      shopId: shop.shopId,
      site: shop.site,
      force,
    });
    if (res.skipped) log(`${label}状态计数未变化且 6 小时内已同步，跳过`);
    else log(`${label}商品库已更新：共 ${res.total} 条，在售 ${res.onsale} 条`);
    stageText.value = '待机';
    stageKind.value = '';
    await refreshStats(shop.shopId);
    return true;
  } catch (e) {
    log(`${label}同步失败：${errorText(e)}`);
    stageText.value = '同步失败';
    stageKind.value = 'err';
    return false;
  } finally {
    syncing.value = false;
  }
}

/** 同步当前店铺商品库（按钮） */
async function syncProducts(force: boolean): Promise<boolean> {
  const shop = currentShop.value;
  if (!shop) {
    log('请先选择店铺');
    return false;
  }
  return syncProductsFor(shop, force);
}

/** 测试 LLM 连接 */
async function testLlm(): Promise<void> {
  testing.value = true;
  llmStatus.value = 'LLM 测试中…';
  try {
    const res = await sendMsg('opportunity.llmTest', { config: llm.value });
    llmStatus.value = res.connected
      ? `LLM ${res.model} 已连接（${res.ms}ms）`
      : `LLM 不可用：${res.error ?? '未知原因'}（将降级为词法）`;
  } catch (e) {
    llmStatus.value = `LLM 测试失败：${errorText(e)}`;
  } finally {
    testing.value = false;
  }
}

/** 打开妙手商机页（登录/确认登录态） */
async function openMiaoshou(): Promise<void> {
  await browser.tabs.create({ url: MIAOSHOU_OPPORTUNITY_URL, active: true }).catch(() => undefined);
}

/** 运行事件 → 页面状态 */
function onEvent(event: RunEvent): void {
  switch (event.type) {
    case 'stage':
      stageText.value = event.text;
      stageKind.value = event.kind;
      break;
    case 'progress':
      stageText.value = event.text;
      stageKind.value = 'run';
      break;
    case 'log':
      log(event.text);
      break;
    case 'analysis':
      analysis.value = event.analysis;
      break;
    case 'outcome': {
      if (activeShopLabel) event.outcome.cluster = `${activeShopLabel}${event.outcome.cluster}`;
      const index = outcomeList.value.findIndex((item) => item.opp.id === event.outcome.opp.id);
      if (index >= 0) outcomeList.value[index] = event.outcome;
      else outcomeList.value = [...outcomeList.value, event.outcome];
      break;
    }
    case 'stats':
      liveStats.value = event.stats;
      break;
  }
}

/** 运行依赖（ERP 操作走 background，聚类/打分走既有消息） */
function buildDeps(): RunnerDeps {
  return {
    erp: {
      shops: () => erpCall('shops', undefined),
      opportunities: (query) => erpCall('opportunities', query),
      detail: (opportunityId, shopId) =>
        erpCall('opportunityDetail', { opportunityId, shopId }),
      items: (params) => erpCall('opportunityItems', params),
      submit: (params) => erpCall('submit', params),
      records: (shopIds, sinceDays) =>
        erpCall('submissionRecords', { shopIds, sinceDays }),
    },
    analyze: (rows) => sendMsg('opportunity.analyze', { rows }),
    match: (req) => sendMsg('opportunity.matchCandidates', req),
    listProducts: async (shopId) =>
      (await sendMsg('shopProducts.list', { shopId })).items as ShopProduct[],
    saveSubmissions: async (records) => {
      await sendMsg('opportunity.saveSubmissions', { records });
    },
    mergeSubmissions: async (records) => {
      await sendMsg('opportunity.reconcileSubmissions', { records });
    },
    ledgerRecords: () => storageGet('opportunity_submissions'),
    submittedPairs: async (withinHours) =>
      (await sendMsg('opportunity.submittedPairs', { withinHours })).pairs,
    submittedWords: async (shopId, withinHours) =>
      (await sendMsg('opportunity.submittedWords', { shopId, withinHours })).words,
    saveWordSubmissions: async (records) => {
      await sendMsg('opportunity.saveWords', { records });
    },
    loadCheckpoint: () => storageGet('opportunity_run_state'),
    saveCheckpoint: (next) => storageSet('opportunity_run_state', next),
    onEvent,
  };
}

/** 保存定时试运行配置（background 据此创建/清理 alarm） */
async function saveSchedule(): Promise<void> {
  scheduleSaving.value = true;
  try {
    const res = await sendMsg('opportunity.schedule', { schedule: { ...schedule } });
    Object.assign(schedule, res.schedule);
    log(
      schedule.enabled
        ? `定时试运行已开启：每 ${formatInterval(schedule.intervalMinutes)}（只跑 dry-run）`
        : '定时试运行已关闭',
    );
  } catch (e) {
    log(`定时配置保存失败：${errorText(e)}`);
  } finally {
    scheduleSaving.value = false;
  }
}

/** 定时触发的收尾：把结果写回定时配置，供下次打开页面展示 */
async function finishAutoRun(status: 'started' | 'error', message: string): Promise<void> {
  if (schedule.last_triggered_at == null) schedule.last_triggered_at = Date.now();
  schedule.last_result = { at: Date.now(), status, message };
  await storageSet('opportunity_schedule', { ...schedule }).catch(() => undefined);
}

/**
 * 开始运行
 * @param auto 定时触发：强制 dry-run、跳过 live 确认、并把结果写回定时配置
 */
async function startRun(auto = false): Promise<void> {
  if (running.value || syncing.value) return;
  const targetShops = config.runAllShops
    ? [...shops.value]
    : currentShop.value
      ? [currentShop.value]
      : [];
  if (!targetShops.length) {
    log('请先选择店铺');
    if (auto) void finishAutoRun('error', '没有可用店铺，定时试运行未启动');
    return;
  }
  // live 每轮显式确认：避免误触把真实提报跑出去；定时触发一律不碰 live
  if (!auto && config.submitMode === 'live') {
    const names = targetShops.slice(0, 5).map((item) => item.shopName).join('、');
    const more = targetShops.length > 5 ? ` 等 ${targetShops.length} 个店铺` : '';
    const ok = window.confirm(
      `即将真实提报：${names}${more}；\n单次总上限 ${config.maxSubmissions} 条（跨店铺共享），` +
        `每商机每店铺每日上限 PRODUCT 5 / KEYWORD 10。确认继续？`,
    );
    if (!ok) return;
  }
  // 定时触发不覆盖用户保存的 live 配置，只在本次运行内强制 dry-run
  const runConfig: OpportunityConfig = auto
    ? { ...config, submitMode: 'dry-run', dryRun: true }
    : { ...config };
  if (auto) log('定时触发：本轮强制 dry-run（真实提报仍需手动确认）');
  else persistConfig();
  running.value = true;
  control.stopped = false;
  control.paused = false;
  outcomeList.value = [];
  analysis.value = null;
  liveStats.value = null;
  const multi = targetShops.length > 1;
  try {
    const aggregate = await runShopsSequentially({
      shops: targetShops,
      config: runConfig,
      maxSubmissions: runConfig.maxSubmissions,
      control,
      onShopStart: (shop, index, budget) => {
        activeShopLabel = multi ? `[${shop.shopName}] ` : '';
        stageText.value = `运行中：${shop.shopName}（${index + 1}/${targetShops.length}）`;
        stageKind.value = 'run';
        if (multi) log(`店铺 ${shop.shopName}（${shop.shopId}）开始，本轮预算 ${budget} 条`);
      },
      runOne: async (targetShop, shopConfig) => {
        // 开始前先同步商品库；失败即阻断，避免用陈旧/空库匹配
        const synced = await syncProductsFor(targetShop, false);
        if (!synced) throw new Error(`商品库同步失败，已取消店铺 ${targetShop.shopName}`);
        const result = await runOpportunityPipeline(buildDeps(), {
          config: shopConfig,
          shop: targetShop,
          control,
        });
        checkpoint.value = result;
        if (multi) {
          log(
            `店铺 ${targetShop.shopName} 结束：${result.stage}（处理 ${result.done_opportunity_ids.length} 个商机，提交 ${result.stats.submitted}）`,
          );
        }
        return result;
      },
    });
    const processed = aggregate.outcomes.reduce(
      (sum, item) => sum + (item.state?.done_opportunity_ids.length ?? 0),
      0,
    );
    const skippedShops = aggregate.outcomes.filter((item) => item.skipped).length;
    const failure = aggregate.outcomes.find((item) => item.error);
    const halted = aggregate.outcomes.find((item) => item.state && item.state.stage !== 'DONE');
    if (failure) {
      stageText.value = '运行失败';
      stageKind.value = 'err';
      log(`运行失败：${failure.error}`);
      if (auto) void finishAutoRun('error', `定时试运行失败：${failure.error}`);
    } else if (halted) {
      stageText.value = `已暂停：${halted.shop.shopName}`;
      stageKind.value = 'dry';
      log(
        `店铺 ${halted.shop.shopName} 暂停/失败（${halted.state?.stage}），已保留断点，后续店铺未执行`,
      );
      if (auto) void finishAutoRun('error', `定时试运行在 ${halted.shop.shopName} 中断（${halted.state?.stage}）`);
    } else {
      const sums = aggregate.outcomes.reduce(
        (acc, item) => {
          const state = item.state?.stats;
          if (state) {
            acc.approved += state.approved;
            acc.rejected += state.rejected;
            acc.pending += state.pending;
          }
          return acc;
        },
        { approved: 0, rejected: 0, pending: 0 },
      );
      stageText.value =
        `完成：处理 ${processed} 个商机，提交 ${aggregate.totalSubmitted} 条` +
        `（通过 ${sums.approved} / 驳回 ${sums.rejected} / 待审 ${sums.pending}）` +
        (skippedShops ? `｜${skippedShops} 个店铺预算用尽跳过` : '');
      stageKind.value = runConfig.submitMode === 'live' ? '' : 'dry';
      log(`运行结束：店铺 ${aggregate.outcomes.length} 个，处理商机 ${processed} 个`);
      if (auto) {
        void finishAutoRun(
          'started',
          `定时试运行完成：${aggregate.outcomes.length} 个店铺，处理 ${processed} 个商机，提交 ${aggregate.totalSubmitted}`,
        );
      }
    }
  } catch (e) {
    stageText.value = '运行失败';
    stageKind.value = 'err';
    log(`运行失败：${errorText(e)}`);
    if (auto) void finishAutoRun('error', `定时试运行失败：${errorText(e)}`);
  } finally {
    activeShopLabel = '';
    running.value = false;
    control.stopped = false;
  }
}

/** 暂停/继续 */
function togglePause(): void {
  control.paused = !control.paused;
  stageText.value = control.paused ? '已暂停' : '运行中…';
  stageKind.value = 'run';
}

/** 停止运行（保留断点） */
function stopRun(): void {
  control.stopped = true;
  control.paused = false;
  stageText.value = '已停止';
  stageKind.value = 'dry';
}

/** 导出结果 CSV */
function exportCsv(): void {
  const headers = ['商机ID', '商机标题', '方向簇', '商品ID', '商品标题', 'LLM分', '提报状态', '原因'];
  const rows: (string | number)[][] = [];
  for (const outcome of outcomeList.value) {
    for (const match of outcome.matches) {
      rows.push([
        outcome.opp.id,
        outcome.opp.title,
        outcome.cluster,
        match.id,
        match.title,
        match.score,
        match.status,
        match.reason,
      ]);
    }
  }
  downloadText(
    `miaoshou-opportunity-${new Date().toISOString().slice(0, 10)}.csv`,
    toCsv(headers, rows),
  );
}

/** 结果状态 → badge 样式 */
function statusClass(status: string): string {
  if (status === 'APPROVED') return 'badge ok';
  if (status === 'REJECTED' || status === '失败') return 'badge err';
  if (status === 'PENDING' || status === '已提交' || status === '试运行') return 'badge warn';
  return 'badge info';
}

/** 商机库统计文案 */
const statsText = computed(() => {
  const value = stats.value;
  if (!value) return '商品库未同步';
  const synced = value.synced_at
    ? `${Math.max(0, Math.round((Date.now() - value.synced_at) / 60_000))} 分钟前同步`
    : '未同步';
  return `商品库 ${value.total} 条 · 在售 ${value.onsale} · 下架 ${value.deleted} · ${synced}`;
});

onMounted(async () => {
  try {
    // 先从服务端恢复业务数据（配置/运行状态/提报台账），离线时保留本地
    await sendMsg('business.restore', undefined).catch(() => undefined);
    const [savedConfig, savedLlm, savedCheckpoint, savedSchedule] = await Promise.all([
      storageGet('opportunity_config'),
      storageGet('llm_config'),
      storageGet('opportunity_run_state'),
      storageGet('opportunity_schedule'),
    ]);
    Object.assign(config, DEFAULT_OPPORTUNITY_CONFIG, savedConfig);
    Object.assign(schedule, normalizeOpportunitySchedule(savedSchedule));
    llm.value = { ...DEFAULT_LLM_CONFIG, ...savedLlm };
    // 本机已安装 27B 时自动切换并落库，避免沿用旧的 14B 配置
    const choice = await sendMsg('crossCategory.models', undefined).catch(() => null);
    if (choice?.preferred && choice.model && choice.model !== llm.value.model) {
      llm.value = { ...llm.value, model: choice.model };
      await storageSet('llm_config', llm.value);
      log(choice.note);
    }
    checkpoint.value = savedCheckpoint;
    llmStatus.value = `LLM ${llm.value.model} · ${llm.value.base_url.replace(/^https?:\/\//, '')}`;
    if (savedCheckpoint?.done_opportunity_ids?.length) {
      log(
        `检测到上次断点（${savedCheckpoint.done_opportunity_ids.length} 个商机已完成），重新开始会重新拉取商机`,
      );
    }
    await loadShops();
    // 首次打开/超过 6h 自动同步商品库（失败不打断）；定时触发由 startRun 逐店同步
    if (config.shopId && !autoRunRequested) void syncProducts(false);
    if (autoRunRequested) {
      // 定时任务只允许 dry-run：暂停中的真实提报断点必须人工处理，不能被覆盖
      if (checkpoint.value?.stage === 'PAUSED' && !checkpoint.value.dry_run) {
        log('检测到暂停中的真实提报断点，本次定时试运行跳过（请先人工续跑或清除断点）');
        void finishAutoRun('skipped', '存在暂停中的真实提报断点，已跳过本次试运行');
      } else {
        log('检测到 autorun=1：开始定时试运行（dry-run）');
        await startRun(true);
      }
    }
  } catch (e) {
    log(`初始化失败：${errorText(e)}`);
    if (autoRunRequested) void finishAutoRun('error', `初始化失败：${errorText(e)}`);
  }
});

onBeforeUnmount(() => {
  // 关闭/切换页面即停止运行，断点由 runner 落盘
  if (running.value) {
    control.stopped = true;
    control.paused = false;
  }
});
</script>

<template>
  <div class="opportunity-page">
    <div class="card">
      <h3>商机提报（妙手 ERP）<span class="muted small">方向簇 → 同类型商品 → 提报</span></h3>
      <div class="form-row">
        <label>站点</label>
        <select v-model="config.site" @change="persistConfig">
          <option v-for="site in siteOptions" :key="site" :value="site">{{ site }}</option>
        </select>
        <label class="secondary-label">店铺</label>
        <select v-model.number="config.shopId" :disabled="config.runAllShops" @change="onShopChange">
          <option v-for="shop in shops" :key="shop.shopId" :value="shop.shopId">
            {{ shop.shopName }}（{{ shop.shopId }}）
          </option>
        </select>
        <label class="inline-label secondary-label" title="逐店顺序运行，单次总上限跨店共享">
          <input v-model="config.runAllShops" type="checkbox" @change="persistConfig" />
          全部店铺顺序跑
        </label>
        <span v-if="config.runAllShops" class="muted small">
          共 {{ shops.length }} 店 · 总上限 {{ config.maxSubmissions }} 跨店共享
        </span>
      </div>
      <div class="form-row">
        <label>每商机提报</label>
        <input v-model.number="config.pickPerOpportunity" type="number" min="1" max="5" @change="persistConfig" />
        <label class="secondary-label">每簇上限</label>
        <input v-model.number="config.opportunitiesPerCluster" type="number" min="1" max="50" @change="persistConfig" />
        <label class="secondary-label">匹配门槛</label>
        <input v-model.number="config.minScore" type="number" min="0" max="100" @change="persistConfig" />
        <label class="secondary-label">自动提交门槛</label>
        <input v-model.number="config.submitMinScore" type="number" min="0" max="100" @change="persistConfig" />
        <label class="secondary-label">单次上限</label>
        <input v-model.number="config.maxSubmissions" type="number" min="1" max="500" @change="persistConfig" />
      </div>
      <div class="form-row">
        <label>提报模式</label>
        <select v-model="config.submitMode" @change="onModeChange">
          <option value="off">关闭提报</option>
          <option value="dry-run">试运行（只出清单）</option>
          <option value="live">真实提报（每轮确认）</option>
        </select>
        <span class="muted small">默认试运行；live 每次开始前二次确认</span>
      </div>
      <div class="btn-row">
        <button class="act" :disabled="!canStart || syncing" @click="syncProducts(true)">
          {{ syncing ? '同步中…' : '同步店铺商品' }}
        </button>
        <button class="act" :disabled="testing" @click="testLlm">
          {{ testing ? '测试中…' : '测试 LLM' }}
        </button>
        <button class="act" :disabled="!canStart" @click="startRun">开始</button>
        <button class="act" :disabled="!running" @click="togglePause">
          {{ control.paused ? '继续' : '暂停' }}
        </button>
        <button class="act" :disabled="!running" @click="stopRun">停止</button>
        <button class="act" :disabled="!outcomeList.length" @click="exportCsv">导出 CSV</button>
        <button class="act" @click="openMiaoshou">打开妙手</button>
        <span class="muted small">{{ statsText }}</span>
        <span class="muted small">{{ llmStatus }}</span>
      </div>
    </div>

    <div class="card">
      <h3>
        定时试运行
        <span class="muted small">管理台页面托管 · 只跑 dry-run，真实提报仍需手动确认</span>
      </h3>
      <div class="form-row">
        <label class="inline-label">
          <input
            v-model="schedule.enabled"
            type="checkbox"
            :disabled="scheduleSaving"
            @change="saveSchedule"
          />
          启用
        </label>
        <label class="secondary-label">间隔（分钟）</label>
        <input
          v-model.number="schedule.intervalMinutes"
          type="number"
          min="30"
          max="10080"
          step="30"
          :disabled="!schedule.enabled || scheduleSaving"
          @change="saveSchedule"
        />
        <button class="act" :disabled="!canStart" @click="startRun(true)">立即试跑</button>
        <span class="muted small">{{ scheduleStatusText }}</span>
      </div>
      <div class="muted small">
        触发时打开/刷新本页并以 dry-run 自动开跑；检测到已有运行、或 5 分钟内刚触发过会跳过。
      </div>
    </div>

    <div class="card">
      <h3>
        运行状态
        <span :class="['badge', stageKind === 'err' ? 'err' : stageKind === 'dry' ? 'warn' : stageKind === 'run' ? 'run' : 'info']">
          {{ stageText }}
        </span>
        <span v-if="liveStats" class="muted small">
          提交 {{ liveStats.submitted }} · 通过 {{ liveStats.approved }} · 驳回 {{ liveStats.rejected }} · 待审
          {{ liveStats.pending }} · 失败 {{ liveStats.failed }}
        </span>
      </h3>
      <div v-if="canResumeHint" class="resume-hint small">
        检测到上次未完成的断点，重新开始会跳过已处理商机。
      </div>
      <div class="log-panel">
        <div v-if="!logs.length" class="muted small">暂无日志</div>
        <div v-for="(line, index) in logs" :key="index">{{ line }}</div>
      </div>
    </div>

    <div class="card log-card">
      <h3>方向簇（按优先级）<span class="muted small">共 {{ analysis?.clusters.length ?? 0 }} 个</span></h3>
      <table class="list">
        <thead>
          <tr>
            <th>方向</th>
            <th>商机词</th>
            <th>商机</th>
            <th>搜索量</th>
            <th>在售</th>
            <th>Δ7d</th>
            <th>优先级</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!analysis?.clusters.length">
            <td colspan="7" class="muted">尚无聚类结果</td>
          </tr>
          <tr v-for="cluster in analysis?.clusters ?? []" :key="cluster.id">
            <td>{{ cluster.rep.slice(0, 42) }}</td>
            <td>{{ cluster.keywords.slice(0, 4).join(' / ') }}</td>
            <td>{{ cluster.opportunityCount }}</td>
            <td>{{ Math.round(cluster.searchVolumeSum).toLocaleString('zh-CN') }}</td>
            <td>{{ cluster.competitorAvg }}</td>
            <td>{{ cluster.delta7d == null ? '-' : `${cluster.delta7d > 0 ? '+' : ''}${cluster.delta7d}%` }}</td>
            <td><b>{{ cluster.priority }}</b></td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="card log-card">
      <h3>商机与匹配结果<span class="muted small">共 {{ outcomeList.length }} 个</span></h3>
      <table class="list">
        <thead>
          <tr>
            <th style="width: 32%">商机</th>
            <th>匹配商品（LLM 分）</th>
            <th style="width: 20%">状态</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!outcomeList.length">
            <td colspan="3" class="muted">尚无匹配结果</td>
          </tr>
          <tr v-for="outcome in outcomeList" :key="outcome.opp.id">
            <td>
              {{ outcome.opp.title.slice(0, 40) }}
              <div class="muted small">{{ outcome.cluster }}</div>
            </td>
            <td>
              <template v-if="outcome.matches.length">
                <div v-for="match in outcome.matches" :key="match.id">
                  {{ match.title.slice(0, 48) }}
                  <b>{{ match.score }}</b>
                  <span :class="statusClass(match.status)">{{ match.status }}</span>
                </div>
              </template>
              <span v-else class="muted">{{ outcome.note || '无匹配' }}</span>
            </td>
            <td>
              <span :class="statusClass(outcome.status)">{{ outcome.status }}</span>
              <div v-if="outcome.note" class="muted small">{{ outcome.note }}</div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.opportunity-page { display: flex; flex-direction: column; gap: 0; }
.form-row .secondary-label { width: auto; margin-left: 8px; }
.form-row .inline-label { display: inline-flex; align-items: center; gap: 6px; width: auto; }
.log-panel {
  background: #0f172a;
  color: #cbd5e1;
  border-radius: 8px;
  padding: 8px 10px;
  font: 11px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace;
  max-height: 180px;
  overflow: auto;
  white-space: pre-wrap;
}
.resume-hint {
  background: #fef9c3;
  color: #a16207;
  border-radius: 6px;
  padding: 6px 8px;
  margin-bottom: 8px;
}
.log-card { overflow-x: auto; }
</style>
