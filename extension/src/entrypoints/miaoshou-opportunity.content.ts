/**
 * 妙手 ERP 商机页覆层：商机提报助手
 *
 * 仅在 `https://erp.91miaoshou.com/tiktok/item/opportunity/*` 注入，Shadow DOM 隔离样式。
 * 职责：
 * 1. 同源接口：店铺/类目/商机/候选池/提报记录/提报（依赖页面登录态 Cookie）
 * 2. 本地店铺商品库同步（background 落 IndexedDB）
 * 3. 方向簇 + 优先级展示，按簇/商机优先级顺序跑匹配与提报
 * 4. 试运行（默认）、暂停/继续/停止、断点续跑、结果导出
 *
 * 打分与聚类在 background 执行（调本地 Ollama，页面直调会被 CORS 拦）。
 */
import { browser } from 'wxt/browser';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { dlog } from '@/modules/debug/log';
import { sendMsg } from '@/shared/messaging';
import { storageGet, storageSet, DEFAULT_LLM_CONFIG, DEFAULT_OPPORTUNITY_CONFIG } from '@/modules/storage';
import {
  MiaoshouApiError,
  fetchAllOpportunities,
  fetchOpportunityDetail,
  fetchOpportunityItems,
  fetchSubmissionRecords,
  fetchSupportShops,
  isAuthExpired,
  normalizeOpportunityRow,
  submitOpportunityItem,
  type MiaoshouShop,
} from '@/modules/miaoshou/opportunity-api';
import { fetchItemStatusCounts, fetchShopProducts, shouldResync } from '@/modules/miaoshou/shop-products';
import { pickDiverse } from '@/modules/miaoshou/opportunity-match';
import { sortOpportunities } from '@/modules/miaoshou/opportunity-priority';
import type {
  LlmConfig,
  OpportunityAnalysis,
  OpportunityBrief,
  OpportunityRunState,
  ShopProduct,
} from '@/shared/types/opportunity';

/** 覆层宿主 ID */
const HOST_ID = 'etm-opportunity-host';
/** 商机详情缓存 / 运行上限（防止异常数据把页面拖死） */
const MAX_OPPORTUNITIES_PER_RUN = 200;
const MAX_RENDER_ROWS = 80;
/** 商机列表单页条数 */
const OPPORTUNITY_PAGE_SIZE = 96;

/** 单个商机的处理结果 */
interface OppOutcome {
  opp: OpportunityBrief;
  cluster: string;
  status: string;
  note: string;
  matches: { id: string; title: string; score: number; status: string; reason: string }[];
}

/** 页面内状态 */
interface UiState {
  shops: MiaoshouShop[];
  config: typeof DEFAULT_OPPORTUNITY_CONFIG;
  llm: LlmConfig;
  stats: { total: number; onsale: number; deleted: number; synced_at: number | null } | null;
  rows: OpportunityBrief[];
  analysis: OpportunityAnalysis | null;
  outcomes: Map<string, OppOutcome>;
  stage: string;
  running: boolean;
  paused: boolean;
  stopped: boolean;
  log: string[];
  checkpoint: OpportunityRunState | null;
}

const PANEL_HTML = `
<style>
  :host { all: initial; }
  .wrap {
    position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
    font: 13px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    color: #0f172a; display: flex; flex-direction: column; align-items: flex-end; gap: 10px;
  }
  .launcher {
    border: none; border-radius: 22px; padding: 10px 18px; cursor: pointer;
    background: linear-gradient(135deg, #2563eb, #7c3aed); color: #fff;
    box-shadow: 0 10px 24px rgba(37,99,235,.35); font-size: 13px; font-weight: 600;
  }
  .launcher.idle { background: #2563eb; }
  .panel {
    width: 760px; max-width: calc(100vw - 36px); max-height: calc(100vh - 60px);
    display: flex; flex-direction: column; background: #fff; border-radius: 12px;
    box-shadow: 0 24px 60px rgba(15,23,42,.28); overflow: hidden;
  }
  .panel.hidden, .wrap.collapsed .panel { display: none; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid #eef2f7; }
  h3 { margin: 0; font-size: 15px; font-weight: 700; }
  .muted { color: #64748b; font-weight: 400; font-size: 12px; margin-left: 8px; }
  .icon-btn { border: none; background: transparent; color: #64748b; font-size: 16px; cursor: pointer; padding: 4px; }
  .body { flex: 1 1 auto; overflow: auto; padding: 12px 16px 16px; }
  .grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 12px; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field > span { color: #475569; font-size: 12px; }
  select, input[type="number"], textarea {
    border: 1px solid #d7dee8; border-radius: 6px; padding: 6px 8px; font: inherit; color: #0f172a;
    background: #fff; outline: none;
  }
  select:focus, input[type="number"]:focus, textarea:focus { border-color: #2563eb; box-shadow: 0 0 0 3px rgba(37,99,235,.12); }
  textarea { min-height: 48px; resize: vertical; }
  .row { display: flex; align-items: center; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
  .row .grow { flex: 1 1 auto; }
  .chk { display: inline-flex; align-items: center; gap: 5px; color: #334155; cursor: pointer; }
  .btn { border: 1px solid #d7dee8; background: #fff; color: #334155; border-radius: 6px; padding: 6px 12px; cursor: pointer; font: inherit; }
  .btn:hover { background: #f8fafc; }
  .btn.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn.warn { background: #f59e0b; border-color: #f59e0b; color: #fff; }
  .btn.danger { color: #b91c1c; border-color: #fecaca; }
  .btn[disabled] { opacity: .5; cursor: not-allowed; }
  .status { font-size: 12px; color: #0f766e; }
  .status.err { color: #b91c1c; }
  .status.run { color: #1d4ed8; }
  .status.dry { color: #b45309; }
  h4 { margin: 14px 0 6px; font-size: 13px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  th { color: #64748b; font-weight: 600; background: #f8fafc; position: sticky; top: 0; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .pill { display: inline-block; padding: 0 6px; border-radius: 9px; font-size: 11px; line-height: 18px; background: #eef2ff; color: #4338ca; }
  .pill.ok { background: #dcfce7; color: #15803d; }
  .pill.bad { background: #fee2e2; color: #b91c1c; }
  .pill.wait { background: #fef3c7; color: #b45309; }
  .pill.muted { background: #f1f5f9; color: #64748b; }
  .scroll { max-height: 240px; overflow: auto; border: 1px solid #eef2f7; border-radius: 6px; }
  .log { margin-top: 8px; padding: 8px 10px; background: #0f172a; color: #cbd5e1; border-radius: 6px; font: 11px/1.6 ui-monospace, Menlo, monospace; max-height: 84px; overflow: auto; white-space: pre-wrap; }
  .hidden { display: none; }
</style>
<div class="wrap collapsed">
  <button class="launcher idle" type="button">妙手商机提报</button>
  <div class="panel hidden" role="dialog" aria-label="妙手商机提报助手">
    <header>
      <h3>妙手商机提报助手<span class="muted">方向簇 → 同类型商品 → 提报</span></h3>
      <button class="icon-btn close" type="button" aria-label="收起">✕</button>
    </header>
    <div class="body">
      <div class="grid">
        <label class="field"><span>站点</span><select class="site"></select></label>
        <label class="field"><span>店铺</span><select class="shop"></select></label>
        <label class="field"><span>每商机提报数</span><input class="pick" type="number" min="1" max="5" /></label>
        <label class="field"><span>每簇商机上限</span><input class="perCluster" type="number" min="1" max="50" /></label>
      </div>
      <div class="row">
        <span class="muted">按商机词逐条遍历：先取商机所属三级类目的本店商品，再交给 LLM 打分</span>
      </div>
      <div class="row">
        <label class="chk"><input class="dryRun" type="checkbox" />试运行（不真实提交）</label>
        <label class="chk">门槛 <input class="minScore" type="number" min="0" max="100" style="width:64px" /></label>
        <label class="chk">单次上限 <input class="maxSubmit" type="number" min="1" max="500" style="width:72px" /></label>
        <span class="grow"></span>
        <button class="btn sync" type="button">同步店铺商品</button>
        <button class="btn llm-test" type="button">测试 LLM</button>
      </div>
      <div class="row">
        <span class="shop-stats muted"></span>
        <span class="llm-status muted"></span>
      </div>
      <div class="row">
        <button class="btn primary start" type="button">开始</button>
        <button class="btn pause" type="button" disabled>暂停</button>
        <button class="btn danger stop" type="button" disabled>停止</button>
        <button class="btn export" type="button" disabled>导出 CSV</button>
        <span class="grow"></span>
        <span class="run-status status">待机</span>
      </div>
      <div class="log"></div>
      <h4>方向簇（按优先级）<span class="muted cluster-count"></span></h4>
      <div class="scroll"><table class="clusters"><thead><tr>
        <th>方向</th><th>商机词</th><th class="num">商机</th><th class="num">搜索量</th><th class="num">在售</th><th class="num">Δ7d</th><th class="num">优先级</th>
      </tr></thead><tbody></tbody></table></div>
      <h4>商机与匹配结果<span class="muted result-count"></span></h4>
      <div class="scroll" style="max-height:280px"><table class="results"><thead><tr>
        <th>商机</th><th>匹配商品（LLM 分）</th><th>状态</th>
      </tr></thead><tbody></tbody></table></div>
    </div>
  </div>
</div>`;

export default defineContentScript({
  matches: ['https://erp.91miaoshou.com/tiktok/item/opportunity/*'],
  runAt: 'document_idle',
  main() {
    void mount();
  },
});

/** 入口：挂载覆层并恢复配置 */
async function mount(): Promise<void> {
  if (document.getElementById(HOST_ID)) return;
  const host = document.createElement('div');
  host.id = HOST_ID;
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = PANEL_HTML;
  document.documentElement.appendChild(host);

  const $ = <T extends Element>(selector: string): T => shadow.querySelector(selector) as T;
  const wrap = $<HTMLDivElement>('.wrap');
  const panel = $<HTMLDivElement>('.panel');
  const launcher = $<HTMLButtonElement>('.launcher');

  const state: UiState = {
    shops: [],
    config: { ...DEFAULT_OPPORTUNITY_CONFIG },
    llm: { ...DEFAULT_LLM_CONFIG },
    stats: null,
    rows: [],
    analysis: null,
    outcomes: new Map(),
    stage: '待机',
    running: false,
    paused: false,
    stopped: false,
    log: [],
    checkpoint: null,
  };

  /** 追加一行日志（最多保留 6 行） */
  const log = (message: string): void => {
    state.log.push(`${new Date().toLocaleTimeString()} ${message}`);
    state.log = state.log.slice(-6);
    $<HTMLDivElement>('.log').textContent = state.log.join('\n');
    void dlog('miaoshou', message);
  };

  const setStatus = (text: string, kind: '' | 'err' | 'run' | 'dry' = ''): void => {
    const el = $<HTMLSpanElement>('.run-status');
    el.textContent = text;
    el.className = `run-status status ${kind}`.trim();
  };

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  /** 暂停门闸：暂停期间阻塞，停止后立即返回 */
  const gate = async (): Promise<void> => {
    while (state.paused && !state.stopped) await sleep(200);
  };

  // ---------- 配置读写 ----------
  const readConfigIntoForm = (): void => {
    $<HTMLInputElement>('.pick').value = String(state.config.pickPerOpportunity);
    $<HTMLInputElement>('.perCluster').value = String(state.config.opportunitiesPerCluster);
    $<HTMLInputElement>('.dryRun').checked = state.config.dryRun;
    $<HTMLInputElement>('.minScore').value = String(state.config.minScore);
    $<HTMLInputElement>('.maxSubmit').value = String(state.config.maxSubmissions);
  };

  const readForm = (): void => {
    state.config.pickPerOpportunity = Math.max(1, Math.min(5, Number($<HTMLInputElement>('.pick').value) || 5));
    state.config.opportunitiesPerCluster = Math.max(
      1,
      Math.min(50, Number($<HTMLInputElement>('.perCluster').value) || 10),
    );
    state.config.dryRun = $<HTMLInputElement>('.dryRun').checked;
    state.config.minScore = Math.max(0, Math.min(100, Number($<HTMLInputElement>('.minScore').value) || 60));
    state.config.maxSubmissions = Math.max(1, Number($<HTMLInputElement>('.maxSubmit').value) || 200);
    const shopId = Number($<HTMLSelectElement>('.shop').value);
    state.config.shopId = Number.isFinite(shopId) && shopId > 0 ? shopId : null;
    const site = $<HTMLSelectElement>('.site').value;
    if (site) state.config.site = site;
    void storageSet('opportunity_config', state.config);
  };

  const currentShop = (): MiaoshouShop | null =>
    state.shops.find((shop) => shop.shopId === state.config.shopId) ?? null;

  // ---------- 店铺 / 类目初始化 ----------
  const renderSites = (): void => {
    const sites = [...new Set(state.shops.map((shop) => shop.site).filter(Boolean))];
    $<HTMLSelectElement>('.site').innerHTML = (sites.length ? sites : [state.config.site])
      .map((site) => `<option value="${escapeHtml(site)}">${escapeHtml(site)}</option>`)
      .join('');
    $<HTMLSelectElement>('.site').value = state.config.site;
  };

  const renderShops = (): void => {
    const select = $<HTMLSelectElement>('.shop');
    select.innerHTML = state.shops
      .map(
        (shop) =>
          `<option value="${shop.shopId}">${escapeHtml(shop.shopName)}（${shop.shopId}）</option>`,
      )
      .join('');
    if (!state.config.shopId && state.shops[0]) state.config.shopId = state.shops[0].shopId;
    if (state.config.shopId) select.value = String(state.config.shopId);
  };

  const refreshShopStats = async (): Promise<void> => {
    if (!state.config.shopId) return;
    try {
      state.stats = await sendMsg('shopProducts.stats', { shopId: state.config.shopId });
    } catch {
      state.stats = null;
    }
    const stats = state.stats;
    $<HTMLSpanElement>('.shop-stats').textContent = stats
      ? `商品库 ${stats.total} 条 · 在售 ${stats.onsale} · 下架 ${stats.deleted} · ${
          stats.synced_at ? `${Math.round((Date.now() - stats.synced_at) / 60000)} 分钟前同步` : '未同步'
        }`
      : '商品库未同步';
  };

  const loadShops = async (): Promise<void> => {
    try {
      state.shops = await fetchSupportShops();
      if (!state.shops.length) {
        log('未取到可提报店铺，请确认妙手登录态与站点');
        return;
      }
      if (!state.config.shopId || !state.shops.some((s) => s.shopId === state.config.shopId)) {
        state.config.shopId = state.shops[0].shopId;
      }
      const shop = currentShop();
      if (shop?.site) state.config.site = shop.site;
      renderSites();
      renderShops();
      void storageSet('opportunity_config', state.config);
      await refreshShopStats();
    } catch (e) {
      log(`店铺加载失败：${errorText(e)}`);
    }
  };

  // ---------- 同步店铺商品 ----------
  const syncShopProducts = async (force: boolean): Promise<void> => {
    const shop = currentShop();
    if (!shop) {
      log('请先选择店铺');
      return;
    }
    const btn = $<HTMLButtonElement>('.sync');
    btn.disabled = true;
    setStatus('同步店铺商品…', 'run');
    try {
      const syncState = await sendMsg('shopProducts.syncState', { shopId: shop.shopId }).catch(() => null);
      const counts = await fetchItemStatusCounts(shop.shopId);
      const need = force || shouldResync(syncState?.status_counts, counts, syncState?.last_sync_at ?? null, Date.now());
      if (!need) {
        log('状态计数未变化且 6 小时内已同步，跳过');
        setStatus('待机');
        await refreshShopStats();
        return;
      }
      const items: ShopProduct[] = await fetchShopProducts(shop.shopId, shop.site, {}, (p) =>
        setStatus(`同步商品 ${p.fetched}${p.total ? `/${p.total}` : ''}…`, 'run'),
      );
      const res = await sendMsg('shopProducts.replace', {
        shopId: shop.shopId,
        site: shop.site,
        items,
      });
      log(`商品库已更新：共 ${res.total} 条，在售 ${res.onsale} 条`);
      setStatus('待机');
      await refreshShopStats();
    } catch (e) {
      log(`同步失败：${errorText(e)}`);
      setStatus('同步失败', 'err');
    } finally {
      btn.disabled = false;
    }
  };

  // ---------- 渲染簇与结果 ----------
  const renderClusters = (): void => {
    const tbody = $<HTMLTableSectionElement>('.clusters tbody');
    const clusters = state.analysis?.clusters ?? [];
    $<HTMLSpanElement>('.cluster-count').textContent = clusters.length
      ? `共 ${clusters.length} 个 · ${state.analysis?.degraded ? '聚类降级' : 'bge-m3'}`
      : '';
    tbody.innerHTML = clusters
      .map(
        (cluster) => `<tr>
          <td>${escapeHtml(cluster.rep.slice(0, 42))}</td>
          <td>${escapeHtml(cluster.keywords.slice(0, 4).join(' / '))}</td>
          <td class="num">${cluster.opportunityCount}</td>
          <td class="num">${formatNumber(cluster.searchVolumeSum)}</td>
          <td class="num">${cluster.competitorAvg}</td>
          <td class="num">${cluster.delta7d == null ? '-' : `${cluster.delta7d > 0 ? '+' : ''}${cluster.delta7d}%`}</td>
          <td class="num"><b>${cluster.priority}</b></td>
        </tr>`,
      )
      .join('');
  };

  const statusPill = (status: string): string => {
    const cls =
      status === 'APPROVED'
        ? 'ok'
        : status === 'REJECTED' || status === '失败'
          ? 'bad'
          : status === 'PENDING' || status === '已提交'
            ? 'wait'
            : status === '试运行'
              ? 'wait'
              : 'muted';
    return `<span class="pill ${cls}">${escapeHtml(status)}</span>`;
  };

  const renderResults = (): void => {
    const tbody = $<HTMLTableSectionElement>('.results tbody');
    const outcomes = [...state.outcomes.values()].slice(0, MAX_RENDER_ROWS);
    $<HTMLSpanElement>('.result-count').textContent = state.outcomes.size
      ? `共 ${state.outcomes.size} 个`
      : '';
    tbody.innerHTML = outcomes
      .map((outcome) => {
        const matches = outcome.matches.length
          ? outcome.matches
              .map(
                (m) =>
                  `<div>${escapeHtml(m.title.slice(0, 48))} <b>${m.score}</b> ${statusPill(m.status)}</div>`,
              )
              .join('')
          : `<span class="muted">${escapeHtml(outcome.note || '无匹配')}</span>`;
        return `<tr>
          <td>${escapeHtml(outcome.opp.title.slice(0, 40))}<div class="muted">${escapeHtml(outcome.cluster)}</div></td>
          <td>${matches}</td>
          <td>${statusPill(outcome.status)}${outcome.note ? `<div class="muted">${escapeHtml(outcome.note)}</div>` : ''}</td>
        </tr>`;
      })
      .join('');
    $<HTMLButtonElement>('.export').disabled = state.outcomes.size === 0;
  };

  const upsertOutcome = (outcome: OppOutcome): void => {
    state.outcomes.set(outcome.opp.id, outcome);
    renderResults();
  };

  // ---------- 主运行流程 ----------
  const run = async (): Promise<void> => {
    if (state.running) return;
    readForm();
    const shop = currentShop();
    if (!shop) {
      log('请先选择店铺');
      return;
    }
    state.running = true;
    state.stopped = false;
    state.paused = false;
    state.outcomes.clear();
    renderResults();
    const startBtn = $<HTMLButtonElement>('.start');
    const pauseBtn = $<HTMLButtonElement>('.pause');
    const stopBtn = $<HTMLButtonElement>('.stop');
    const syncBtn = $<HTMLButtonElement>('.sync');
    startBtn.disabled = true;
    syncBtn.disabled = true;
    pauseBtn.disabled = false;
    stopBtn.disabled = false;
    pauseBtn.textContent = '暂停';

    const checkpoint: OpportunityRunState = {
      run_id: `${Date.now()}`,
      started_at: Date.now(),
      updated_at: Date.now(),
      stage: 'INIT',
      shop_id: shop.shopId,
      site: shop.site,
      category_ids: [],
      done_opportunity_ids: [],
      stats: { submitted: 0, approved: 0, rejected: 0, pending: 0, skipped: 0, failed: 0 },
      dry_run: state.config.dryRun,
    };
    // 断点续跑：上次运行未结束时（刷新/中断），沿用已完成商机与统计
    const prev = state.checkpoint;
    if (
      prev &&
      !['DONE', 'FAILED'].includes(prev.stage) &&
      prev.shop_id === shop.shopId &&
      prev.site === shop.site &&
      prev.dry_run === state.config.dryRun &&
      prev.done_opportunity_ids.length
    ) {
      checkpoint.started_at = prev.started_at;
      checkpoint.done_opportunity_ids = [...prev.done_opportunity_ids];
      checkpoint.stats = { ...prev.stats };
      log(`续跑上次运行：已完成 ${checkpoint.done_opportunity_ids.length} 个商机`);
    }
    state.checkpoint = checkpoint;
    const saveCheckpoint = async (): Promise<void> => {
      checkpoint.updated_at = Date.now();
      await storageSet('opportunity_run_state', checkpoint).catch(() => undefined);
    };

    try {
      // 1. 拉商机：不预设类目，自动覆盖本店商机所在的全部三级类目（含子类目）
      setStatus('拉取商机…', 'run');
      checkpoint.stage = 'LISTING';
      const rawRows = await fetchAllOpportunities(
        { shopIds: [shop.shopId], pageSize: OPPORTUNITY_PAGE_SIZE },
        {},
        (p) => setStatus(`拉取商机 ${p.fetched}${p.total ? `/${p.total}` : ''}…`, 'run'),
      );
      const rows = rawRows.map(normalizeOpportunityRow).slice(0, MAX_OPPORTUNITIES_PER_RUN);
      state.rows = rows;
      const categoryIds = [
        ...new Set(rows.map((row) => row.categoryLevel3).filter((id): id is string => !!id)),
      ];
      checkpoint.category_ids = categoryIds;
      log(
        `商机 ${rows.length} 条，覆盖 ${new Set(rows.map((row) => row.cat).filter(Boolean)).size} 个三级类目`,
      );
      if (!rows.length) {
        setStatus('无商机', 'dry');
        return;
      }
      await gate();
      if (state.stopped) return;

      // 2. 聚类 + 优先级（background：bge-m3 + kmeans + 7 日快照）
      setStatus('聚类与排序…', 'run');
      checkpoint.stage = 'CLUSTERING';
      const analysis = await sendMsg('opportunity.analyze', { rows });
      state.analysis = analysis;
      renderClusters();
      log(`方向簇 ${analysis.clusters.length} 个${analysis.degraded ? '（聚类降级）' : ''}`);
      await saveCheckpoint();
      await gate();
      if (state.stopped) return;

      // 4. 预取提报记录 + 本地台账（三重幂等之一、之二）
      setStatus('预取提报记录…', 'run');
      const records = await fetchSubmissionRecords([shop.shopId], {}, 30);
      const knownPairs = new Set(records.map((r) => `${r.opportunityId}:${r.platformItemId}`));
      const localPairs = new Set(
        (await sendMsg('opportunity.submittedPairs', { withinHours: 24 }).catch(() => ({ pairs: [] }))).pairs,
      );
      const localProducts = (
        await sendMsg('shopProducts.list', { shopId: shop.shopId }).catch(() => ({ items: [] }))
      ).items;
      if (!localProducts.length) log('本地商品库为空，候选池回退为远端集合');
      log(`历史提报记录 ${records.length} 条，本地在售商品 ${localProducts.length} 条`);
      // 本次运行内已处理过的 (商机, 商品) 组合，避免重复打分/提交
      const usedPairs = new Set<string>();

      // 5. 按簇优先级处理商机
      const priority = analysis.opportunityPriority;
      const rowById = new Map(rows.map((row) => [row.id, row]));
      checkpoint.stage = 'MATCHING';
      const attempted = new Set<string>();

      for (const cluster of analysis.clusters) {
        const members = sortOpportunities(
          cluster.memberIds
            .map((id) => rowById.get(id))
            .filter((row): row is OpportunityBrief => !!row),
          priority,
        ).slice(0, state.config.opportunitiesPerCluster);

        for (const opp of members) {
          if (state.stopped) break;
          if (checkpoint.done_opportunity_ids.includes(opp.id)) continue;
          if (attempted.has(opp.id)) continue;
          attempted.add(opp.id);
          await gate();
          if (state.stopped) break;

          setStatus(`匹配：${opp.title.slice(0, 26)}…`, 'run');
          try {
            const outcome = await processOpportunity(
              opp,
              cluster.rep,
              shop,
              localProducts,
              knownPairs,
              localPairs,
              usedPairs,
              checkpoint,
              saveCheckpoint,
            );
            upsertOutcome(outcome);
          } catch (e) {
            if (isAuthExpired(e)) throw e;
            const outcome: OppOutcome = {
              opp,
              cluster: cluster.rep,
              status: '失败',
              note: errorText(e),
              matches: [],
            };
            checkpoint.stats.failed += 1;
            upsertOutcome(outcome);
          }
          if (!checkpoint.done_opportunity_ids.includes(opp.id)) {
            checkpoint.done_opportunity_ids.push(opp.id);
          }
          await saveCheckpoint();
          if (checkpoint.stats.submitted >= state.config.maxSubmissions) {
            log(`已达单次提交上限 ${state.config.maxSubmissions}，停止`);
            state.stopped = true;
            break;
          }
        }
        if (state.stopped) break;
      }
      checkpoint.stage = 'DONE';
      await saveCheckpoint();
      const stats = checkpoint.stats;
      setStatus(
        `完成：提交 ${stats.submitted}（通过 ${stats.approved} / 驳回 ${stats.rejected} / 待审 ${stats.pending}）`,
        state.config.dryRun ? 'dry' : '',
      );
      log(`运行结束：处理商机 ${checkpoint.done_opportunity_ids.length} 个`);
    } catch (e) {
      if (isAuthExpired(e)) {
        setStatus('妙手登录已失效，请重新登录后继续', 'err');
        log('登录已失效（50001），已保留断点');
      } else {
        setStatus('运行失败', 'err');
        log(`运行失败：${errorText(e)}`);
      }
      checkpoint.stage = isAuthExpired(e) ? 'PAUSED' : 'FAILED';
      await saveCheckpoint();
    } finally {
      state.running = false;
      startBtn.disabled = false;
      syncBtn.disabled = false;
      pauseBtn.disabled = true;
      stopBtn.disabled = true;
      $<HTMLButtonElement>('.export').disabled = state.outcomes.size === 0;
    }
  };

  /** 处理单个商机：详情 → 候选池 → 打分 → 提报 */
  const processOpportunity = async (
    opp: OpportunityBrief,
    clusterRep: string,
    shop: MiaoshouShop,
    localProducts: ShopProduct[],
    knownPairs: Set<string>,
    localPairs: Set<string>,
    usedPairs: Set<string>,
    checkpoint: OpportunityRunState,
    saveCheckpoint: () => Promise<void>,
  ): Promise<OppOutcome> => {
    const detail = await fetchOpportunityDetail(opp.id, shop.shopId).catch(() => null);
    const enriched: OpportunityBrief = detail
      ? { ...opp, requiredCat: detail.requiredCat || opp.requiredCat, brand: detail.brand ?? opp.brand }
      : opp;

    // 候选池：本地 onsale ∩ 远端权威集合；本地为空时回退远端
    const pool = await fetchOpportunityItems({
      platformOpportunityId: opp.id,
      site: opp.site || shop.site,
      shopIds: [shop.shopId],
    });
    const poolById = new Map(pool.map((item) => [item.platformItemId, item]));
    const localById = new Map(localProducts.map((item) => [item.platform_item_id, item]));
    const shouldSkip = (id: string): boolean => {
      const key = `${opp.id}:${id}`;
      return !id || knownPairs.has(key) || localPairs.has(key) || usedPairs.has(key);
    };
    /** 本店商品 ∩ 远端权威集合，过滤已提报 / 已提交 */
    const collectLocal = (source: ShopProduct[]): { id: string; title: string }[] => {
      const out: { id: string; title: string }[] = [];
      for (const item of source) {
        const remote = poolById.get(item.platform_item_id);
        if (!remote || remote.hasSubmitOpportunity || shouldSkip(item.platform_item_id)) continue;
        usedPairs.add(`${opp.id}:${item.platform_item_id}`);
        out.push({ id: item.platform_item_id, title: item.title });
      }
      return out;
    };
    /** 本地库为空时的回退：远端集合本身已按商机类目筛过 */
    const collectRemote = (): { id: string; title: string }[] => {
      const out: { id: string; title: string }[] = [];
      for (const item of poolById.values()) {
        if (item.hasSubmitOpportunity || shouldSkip(item.platformItemId)) continue;
        usedPairs.add(`${opp.id}:${item.platformItemId}`);
        out.push({ id: item.platformItemId, title: item.title });
      }
      return out;
    };

    let candidates: { id: string; title: string }[] = [];
    if (localById.size) {
      // 优先本店「同三级类目」商品；cid 为空的商品保留（无法判定类目）
      const sameCategory = opp.categoryLevel3
        ? localProducts.filter((item) => !item.cid || item.cid === opp.categoryLevel3)
        : localProducts;
      candidates = collectLocal(sameCategory);
      // 安全网：类目 ID 对不上时，远端池里仍有其它类目的可提报商品，则退回全店
      if (!candidates.length && sameCategory.length !== localProducts.length) {
        const poolHasOther = [...poolById.keys()].some((id) => {
          const local = localById.get(id);
          return !!local && !sameCategory.includes(local);
        });
        if (poolHasOther) candidates = collectLocal(localProducts);
      }
    } else {
      candidates = collectRemote();
    }

    if (!candidates.length) {
      return {
        opp,
        cluster: clusterRep,
        status: '无匹配',
        note: `候选池 ${pool.length} 条，均不可提报或已提报`,
        matches: [],
      };
    }

    const score = await sendMsg('opportunity.matchCandidates', {
      opportunity: enriched,
      candidates,
      minScore: state.config.minScore,
      pick: state.config.pickPerOpportunity,
    });
    const picks = pickDiverse(
      score.scores.filter(
        (item) => item.score >= state.config.minScore && item.tier !== 'SKIPPED',
      ),
      state.config.pickPerOpportunity,
    );

    if (!picks.length) {
      return {
        opp,
        cluster: clusterRep,
        status: '无匹配',
        note: `候选 ${candidates.length} 条，无 ≥${state.config.minScore} 分${score.degraded ? '（LLM 降级）' : ''}`,
        matches: score.scores.slice(0, 3).map((item) => ({
          id: item.id,
          title: item.title,
          score: item.score,
          status: '跳过',
          reason: item.reason,
        })),
      };
    }

    const matches: OppOutcome['matches'] = picks.map((item) => ({
      id: item.id,
      title: item.title,
      score: item.score,
      status: state.config.dryRun ? '试运行' : '待提交',
      reason: item.reason,
    }));

    if (state.config.dryRun) {
      return {
        opp,
        cluster: clusterRep,
        status: '试运行',
        note: `${picks.length} 条 ≥${state.config.minScore}（最高 ${picks[0].score}）`,
        matches,
      };
    }

    // 逐条提报（限速）
    const stats = checkpoint.stats;
    for (const [index, pick] of picks.entries()) {
      if (state.stopped) break;
      if (stats.submitted >= state.config.maxSubmissions) break;
      await gate();
      if (state.stopped) break;
      try {
        const res = await submitOpportunityItem({
          platformOpportunityId: opp.id,
          platformItemId: pick.id,
          shopId: shop.shopId,
        });
        const status = res.status || 'UNKNOWN';
        matches[index].status = status;
        matches[index].reason = res.rejectionReason || pick.reason;
        stats.submitted += 1;
        if (status === 'APPROVED') stats.approved += 1;
        else if (status === 'REJECTED') stats.rejected += 1;
        else if (status === 'PENDING') stats.pending += 1;
        await sendMsg('opportunity.saveSubmissions', {
          records: [
            {
              id: `${opp.id}:${pick.id}:${shop.shopId}`,
              opportunity_id: opp.id,
              platform_item_id: pick.id,
              shop_id: shop.shopId,
              status,
              reason: res.rejectionReason ?? '',
              score: pick.score,
              title: pick.title,
              at: Date.now(),
              dry_run: false,
            },
          ],
        }).catch(() => undefined);
        if (res.rejectionReason) log(`驳回：${res.rejectionReason}`);
      } catch (e) {
        if (isAuthExpired(e)) throw e;
        matches[index].status = '失败';
        matches[index].reason = errorText(e);
        stats.failed += 1;
        if (stats.failed >= 3) {
          state.paused = true;
          log('连续失败，已自动暂停');
        }
      }
      await sleep(Math.max(800, state.config.submitIntervalMs));
    }
    await saveCheckpoint();

    const approved = matches.filter((m) => m.status === 'APPROVED').length;
    const rejected = matches.filter((m) => m.status === 'REJECTED').length;
    const failed = matches.filter((m) => m.status === '失败').length;
    return {
      opp,
      cluster: clusterRep,
      status: failed === matches.length ? '失败' : '已提交',
      note: `提交 ${matches.length} 条｜通过 ${approved} · 驳回 ${rejected}${failed ? ` · 失败 ${failed}` : ''}`,
      matches,
    };
  };

  // ---------- 事件绑定 ----------
  launcher.addEventListener('click', () => {
    wrap.classList.remove('collapsed');
    panel.classList.remove('hidden');
    launcher.classList.add('hidden');
    void refreshShopStats();
  });
  $<HTMLButtonElement>('.close').addEventListener('click', () => {
    panel.classList.add('hidden');
    launcher.classList.remove('hidden');
  });
  $<HTMLSelectElement>('.shop').addEventListener('change', () => {
    readForm();
    const shop = currentShop();
    if (shop?.site) {
      state.config.site = shop.site;
      $<HTMLSelectElement>('.site').value = shop.site;
    }
    void storageSet('opportunity_config', state.config);
    void refreshShopStats();
  });
  $<HTMLSelectElement>('.site').addEventListener('change', () => readForm());
  ['.pick', '.perCluster', '.minScore', '.maxSubmit'].forEach((selector) => {
    $<HTMLInputElement>(selector).addEventListener('change', () => readForm());
  });
  $<HTMLInputElement>('.dryRun').addEventListener('change', () => readForm());
  $<HTMLButtonElement>('.sync').addEventListener('click', () => void syncShopProducts(true));
  $<HTMLButtonElement>('.llm-test').addEventListener('click', async () => {
    const el = $<HTMLSpanElement>('.llm-status');
    el.textContent = 'LLM 测试中…';
    try {
      const res = await sendMsg('opportunity.llmTest', { config: state.llm });
      el.textContent = res.connected
        ? `LLM ${res.model} 已连接（${res.ms}ms）`
        : `LLM 不可用：${res.error ?? '未知原因'}（将降级为词法）`;
    } catch (e) {
      el.textContent = `LLM 测试失败：${errorText(e)}`;
    }
  });
  $<HTMLButtonElement>('.start').addEventListener('click', () => {
    void run();
  });
  $<HTMLButtonElement>('.pause').addEventListener('click', (event) => {
    state.paused = !state.paused;
    const btn = event.currentTarget as HTMLButtonElement;
    btn.textContent = state.paused ? '继续' : '暂停';
    setStatus(state.paused ? '已暂停' : '运行中…', 'run');
  });
  $<HTMLButtonElement>('.stop').addEventListener('click', () => {
    state.stopped = true;
    state.paused = false;
    setStatus('已停止', 'dry');
  });
  $<HTMLButtonElement>('.export').addEventListener('click', () => exportCsv(state));

  // ---------- 初始化 ----------
  try {
    // 先从服务端恢复业务数据（配置/运行状态/提报台账），离线时保留本地
    await sendMsg('business.restore', undefined).catch(() => undefined);
    const [config, llm, checkpoint] = await Promise.all([
      storageGet('opportunity_config'),
      storageGet('llm_config'),
      storageGet('opportunity_run_state'),
    ]);
    state.config = { ...DEFAULT_OPPORTUNITY_CONFIG, ...config };
    state.llm = { ...DEFAULT_LLM_CONFIG, ...llm };
    state.checkpoint = checkpoint;
    readConfigIntoForm();
    renderSites();
    elLlmStatus($<HTMLSpanElement>('.llm-status'), state.llm);
    await loadShops();
    // 首次打开/超过 6h 自动同步商品库（失败不打断）
    if (state.config.shopId) {
      void syncShopProducts(false);
    }
    if (checkpoint?.done_opportunity_ids?.length) {
      log(`检测到上次断点（${checkpoint.done_opportunity_ids.length} 个商机已完成），重新开始会重新拉取商机`);
    }
  } catch (e) {
    log(`初始化失败：${errorText(e)}`);
  }
}

/** LLM 状态文案 */
function elLlmStatus(el: HTMLSpanElement, config: LlmConfig): void {
  el.textContent = `LLM ${config.model} · ${config.base_url.replace(/^https?:\/\//, '')}`;
}

/** 导出结果 CSV */
function exportCsv(state: {
  outcomes: Map<string, { opp: OpportunityBrief; cluster: string; status: string; note: string; matches: { id: string; title: string; score: number; status: string; reason: string }[] }>;
}): void {
  const header = ['商机ID', '商机标题', '方向簇', '商品ID', '商品标题', 'LLM分', '提报状态', '原因'];
  const lines = [header.join(',')];
  for (const outcome of state.outcomes.values()) {
    for (const match of outcome.matches) {
      lines.push(
        [
          outcome.opp.id,
          outcome.opp.title,
          outcome.cluster,
          match.id,
          match.title,
          String(match.score),
          match.status,
          match.reason,
        ]
          .map((value) => `"${String(value).replace(/"/g, '""')}"`)
          .join(','),
      );
    }
  }
  const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `miaoshou-opportunity-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

/** HTML 转义 */
function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 数字展示（千分位） */
function formatNumber(value: number): string {
  return Math.round(value).toLocaleString('zh-CN');
}

/** 错误文案 */
function errorText(e: unknown): string {
  if (e instanceof MiaoshouApiError) return e.message;
  return (e as Error)?.message || String(e);
}
