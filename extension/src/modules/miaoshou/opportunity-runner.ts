/**
 * 商机提报运行编排（与 DOM / 消息无关，全部依赖注入，便于单测）
 *
 * 流程：拉商机 → 方向簇聚类与优先级 → 预取提报记录/本地台账 → 按簇优先级逐条匹配与提报 → 落检查点。
 * 由管理台页面调用；关闭页面即停止，断点保存在 `opportunity_run_state`。
 */
import type {
  OpportunityAnalysis,
  OpportunityBrief,
  OpportunityConfig,
  OpportunityRunState,
  OpportunityWordSubmission,
  ScoreResult,
  ShopProduct,
  SubmissionLedgerRecord,
  SubmissionRecord,
} from '@/shared/types/opportunity';
import { DEFAULT_SUBMIT_MIN_SCORE } from '@/shared/types/opportunity';
import type { MiaoshouShop, OpportunityRow } from './opportunity-api';
import { normalizeOpportunityRow } from './opportunity-api';
import { normalizeTitle, pickDiverse } from './opportunity-match';
import { interleaveByOpportunityType, sortOpportunities } from './opportunity-priority';
import { planSubmissions, resolveSubmitMode } from './web/policy';
import { isVerificationRequired } from './web/errors';
import { parseSubmitTime, reconcileSubmissionRecords } from './opportunity-reconcile';

export { parseSubmitTime } from './opportunity-reconcile';

/** 单次运行最多处理的商机数（防止异常数据把页面拖死） */
export const MAX_OPPORTUNITIES_PER_RUN = 200;
/** 商机类型（按该顺序拉取与展示） */
export const OPPORTUNITY_TYPES = ['KEYWORD', 'PRODUCT'] as const;

/**
 * 按类型均衡分配商机预算，避免商品商机因搜索量为 0 被整体截断
 * @param rows 已去重的商机
 * @param total 总预算
 */
export function allocateByType(rows: OpportunityBrief[], total: number): OpportunityBrief[] {
  if (rows.length <= total) return rows;
  const groups = new Map<string, OpportunityBrief[]>();
  for (const row of rows) {
    const type = (row.opportunityType ?? 'KEYWORD').toUpperCase();
    const list = groups.get(type);
    if (list) list.push(row);
    else groups.set(type, [row]);
  }
  const share = Math.max(1, Math.floor(total / groups.size));
  const kept: OpportunityBrief[] = [];
  const overflow: OpportunityBrief[] = [];
  for (const list of groups.values()) {
    kept.push(...list.slice(0, share));
    overflow.push(...list.slice(share));
  }
  if (kept.length < total) kept.push(...overflow.slice(0, total - kept.length));
  return kept;
}
/** 商机词缓存窗口：2 天内提报过或已提报通过的词直接跳过 */
export const OPPORTUNITY_WORD_SKIP_HOURS = 48;
/** 只有真实服务端响应才占用商机词；UNKNOWN（网络失败）不占用，允许重试 */
const WORD_CACHE_STATUSES = new Set(['APPROVED', 'PENDING', 'REJECTED']);
/** 连续提报失败达到该次数后自动暂停 */
const MAX_CONSECUTIVE_FAILURES = 3;

/** 单个商机的匹配明细 */
export interface OppMatch {
  id: string;
  title: string;
  score: number;
  status: string;
  reason: string;
}

/** 单个商机的处理结果 */
export interface OppOutcome {
  opp: OpportunityBrief;
  cluster: string;
  status: string;
  note: string;
  matches: OppMatch[];
}

/** 运行阶段 */
export type RunStage = 'INIT' | 'LISTING' | 'CLUSTERING' | 'MATCHING' | 'DONE' | 'PAUSED' | 'FAILED';

/** 运行控制（页面持有的可变对象，runner 可写入暂停状态） */
export interface RunControl {
  paused: boolean;
  stopped: boolean;
}

/** 运行事件（页面据此更新 UI） */
export type RunEvent =
  | { type: 'stage'; text: string; kind: '' | 'run' | 'dry' | 'err' }
  | { type: 'log'; text: string }
  | { type: 'analysis'; analysis: OpportunityAnalysis }
  | { type: 'outcome'; outcome: OppOutcome }
  | { type: 'stats'; stats: OpportunityRunState['stats'] }
  | { type: 'progress'; text: string };

/** 数据通道（管理台 → background → 妙手页面） */
export interface RunnerErp {
  /** 远端可提报店铺 */
  shops(): Promise<MiaoshouShop[]>;
  /** 拉取全部商机（原始行）；`types` 不传表示不限类型 */
  opportunities(query: {
    shopIds: number[];
    pageSize: number;
    types?: Array<'PRODUCT' | 'KEYWORD'>;
  }): Promise<OpportunityRow[]>;
  /** 商机详情（提报要求） */
  detail(opportunityId: string, shopId: number): Promise<OpportunityBrief>;
  /** 某商机的远端可提报商品 */
  items(params: { platformOpportunityId: string; site: string; shopIds: number[] }): Promise<
    OpportunityItemLike[]
  >;
  /** 单条提报 */
  submit(params: { platformOpportunityId: string; platformItemId: string; shopId: number }): Promise<{
    status: string;
    rejectionReason: string;
  }>;
  /** 远端提报记录 */
  records(shopIds: number[], sinceDays: number): Promise<SubmissionRecord[]>;
}

/** 远端商品（与 OpportunityItem 结构一致，避免循环依赖） */
export interface OpportunityItemLike {
  platformItemId: string;
  hasSubmitOpportunity: boolean;
  title: string;
}

/** runner 依赖 */
export interface RunnerDeps {
  erp: RunnerErp;
  analyze(rows: OpportunityBrief[]): Promise<OpportunityAnalysis>;
  match(req: {
    opportunity: OpportunityBrief;
    candidates: { id: string; title: string }[];
    minScore: number;
    pick: number;
  }): Promise<ScoreResult>;
  listProducts(shopId: number): Promise<ShopProduct[]>;
  saveSubmissions(records: SubmissionLedgerRecord[]): Promise<void>;
  /** 合并远端对账结果到本地台账（只改状态，不写 outbox） */
  mergeSubmissions(records: SubmissionLedgerRecord[]): Promise<void>;
  /** 本地提报台账（判定跳过与每日配额） */
  ledgerRecords(): Promise<SubmissionLedgerRecord[]>;
  submittedPairs(withinHours: number): Promise<string[]>;
  /** 需要跳过的商机词（2 天内提报过或已提报通过） */
  submittedWords(shopId: number, withinHours: number): Promise<string[]>;
  /** 写入商机词提报缓存（通过的词永久跳过） */
  saveWordSubmissions(records: OpportunityWordSubmission[]): Promise<void>;
  loadCheckpoint(): Promise<OpportunityRunState | null>;
  saveCheckpoint(checkpoint: OpportunityRunState): Promise<void>;
  onEvent(event: RunEvent): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/** 参数 */
export interface RunOptions {
  config: OpportunityConfig;
  shop: MiaoshouShop;
  control: RunControl;
}

/** 是否为妙手登录失效（兼容 MiaoshouApiError 与消息错误前缀） */
export function isAuthExpiredError(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  if (code === 'AUTH_EXPIRED') return true;
  const message = (e as Error)?.message ?? String(e);
  return message.includes('AUTH_EXPIRED');
}

/** 是否需要人工完成验证（兼容 WebError 与消息错误前缀） */
export function isVerificationError(e: unknown): boolean {
  if (isVerificationRequired(e)) return true;
  const code = (e as { code?: string })?.code;
  if (code === 'VERIFICATION_REQUIRED') return true;
  const message = (e as Error)?.message ?? String(e);
  return message.includes('VERIFICATION_REQUIRED');
}

/** 错误文案 */
export function errorText(e: unknown): string {
  const message = (e as Error)?.message;
  return message || String(e);
}

/**
 * 是否可续跑上次运行：阶段未完成、店铺/站点/试运行模式一致且有已完成商机
 * @param prev 上次检查点
 * @param shop 当前店铺
 * @param config 当前配置
 */
export function canResume(
  prev: OpportunityRunState | null,
  shop: MiaoshouShop,
  config: OpportunityConfig,
): boolean {
  if (!prev) return false;
  if (prev.stage === 'DONE' || prev.stage === 'FAILED') return false;
  if (!prev.done_opportunity_ids.length) return false;
  return (
    prev.shop_id === shop.shopId &&
    prev.site === shop.site &&
    prev.dry_run === (resolveSubmitMode(config) !== 'live')
  );
}

/**
 * 执行一轮商机提报
 * @param deps 注入依赖
 * @param options 配置/店铺/控制
 */
export async function runOpportunityPipeline(
  deps: RunnerDeps,
  options: RunOptions,
): Promise<OpportunityRunState> {
  const { config, shop, control } = options;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const emit = deps.onEvent;
  /** off 不运行；只有 live 才真实提报 */
  const submitMode = resolveSubmitMode(config);
  const dryRun = submitMode !== 'live';

  /** 暂停门闸：暂停期间阻塞，停止后立即返回 */
  const gate = async (): Promise<void> => {
    while (control.paused && !control.stopped) await sleep(200);
  };

  const checkpoint: OpportunityRunState = {
    run_id: `${now()}`,
    started_at: now(),
    updated_at: now(),
    stage: 'INIT',
    shop_id: shop.shopId,
    site: shop.site,
    category_ids: [],
    done_opportunity_ids: [],
    stats: { submitted: 0, approved: 0, rejected: 0, pending: 0, skipped: 0, failed: 0 },
    dry_run: dryRun,
  };

  const prev = await deps.loadCheckpoint().catch(() => null);
  if (canResume(prev, shop, config) && prev) {
    checkpoint.started_at = prev.started_at;
    checkpoint.done_opportunity_ids = [...prev.done_opportunity_ids];
    checkpoint.stats = { ...prev.stats };
    emit({
      type: 'log',
      text: `续跑上次运行：已完成 ${checkpoint.done_opportunity_ids.length} 个商机`,
    });
  }

  const saveCheckpoint = async (): Promise<void> => {
    checkpoint.updated_at = now();
    await deps.saveCheckpoint(checkpoint);
    emit({ type: 'stats', stats: { ...checkpoint.stats } });
  };
  await saveCheckpoint();

  if (submitMode === 'off') {
    checkpoint.stage = 'DONE';
    await saveCheckpoint();
    emit({ type: 'stage', text: '提报已关闭（mode=off）', kind: 'dry' });
    return checkpoint;
  }

  try {
    // 1. 拉商机：不预设类目，自动覆盖本店商机所在的全部三级类目
    emit({ type: 'stage', text: '拉取商机…', kind: 'run' });
    checkpoint.stage = 'LISTING';
    const rawRows: OpportunityRow[] = [];
    const typeTotals: Record<string, number> = {};
    for (const type of OPPORTUNITY_TYPES) {
      const list = await deps.erp.opportunities({
        shopIds: [shop.shopId],
        pageSize: 96,
        types: [type],
      });
      typeTotals[type] = list.length;
      rawRows.push(...list);
      if (control.stopped) return finish(checkpoint, saveCheckpoint, control);
      await gate();
    }
    // 两次查询理论上不重叠，仍按商机 ID 去重，避免重复匹配
    const deduped = new Map<string, OpportunityBrief>();
    for (const raw of rawRows) {
      const row = normalizeOpportunityRow(raw);
      if (!row.id || deduped.has(row.id)) continue;
      deduped.set(row.id, row);
    }
    const rows = allocateByType([...deduped.values()], MAX_OPPORTUNITIES_PER_RUN);
    checkpoint.category_ids = [
      ...new Set(rows.map((row) => row.categoryLevel3).filter((id): id is string => !!id)),
    ];
    const keywordCount = rows.filter(
      (row) => (row.opportunityType ?? '').toUpperCase() !== 'PRODUCT',
    ).length;
    emit({
      type: 'log',
      text:
        `商机 ${rows.length} 条（关键词 ${keywordCount} / 商品 ${rows.length - keywordCount}；` +
        `接口返回 ${typeTotals.KEYWORD ?? 0}/${typeTotals.PRODUCT ?? 0}），` +
        `覆盖 ${new Set(rows.map((row) => row.cat).filter(Boolean)).size} 个三级类目`,
    });
    if (!rows.length) {
      emit({ type: 'stage', text: '无商机', kind: 'dry' });
      checkpoint.stage = 'DONE';
      await saveCheckpoint();
      return checkpoint;
    }
    await gate();
    if (control.stopped) return finish(checkpoint, saveCheckpoint, control);

    // 2. 聚类 + 优先级（background：bge-m3 + kmeans + 7 日快照）
    emit({ type: 'stage', text: '聚类与排序…', kind: 'run' });
    checkpoint.stage = 'CLUSTERING';
    const analysis = await deps.analyze(rows);
    emit({ type: 'analysis', analysis });
    emit({
      type: 'log',
      text: `方向簇 ${analysis.clusters.length} 个${analysis.degraded ? '（聚类降级）' : ''}`,
    });
    await saveCheckpoint();
    await gate();
    if (control.stopped) return finish(checkpoint, saveCheckpoint, control);

    // 3. 预取提报记录 + 本地台账（三重幂等之一、之二）
    emit({ type: 'stage', text: '预取提报记录…', kind: 'run' });
    const records = await deps.erp.records([shop.shopId], 30);
    const titleById = new Map(rows.map((row) => [row.id, row.title]));
    // 远端记录按状态决定跳过：通过/待审永久，驳回仅 7 天冷却；同时把状态变化对账进本地台账
    const ledgerBefore = await deps.ledgerRecords().catch(() => []);
    const reconciled = reconcileSubmissionRecords({
      records,
      ledger: ledgerBefore,
      shopId: shop.shopId,
      now: now(),
      titleById,
    });
    const knownPairs = reconciled.knownPairs;
    if (reconciled.changed.length) {
      await deps.mergeSubmissions(reconciled.changed).catch(() => undefined);
      emit({ type: 'log', text: `远端记录对账更新 ${reconciled.changed.length} 条` });
    }
    const localPairs = new Set(await deps.submittedPairs(24).catch(() => []));
    const localProducts = await deps.listProducts(shop.shopId).catch(() => []);
    if (!localProducts.length) emit({ type: 'log', text: '本地商品库为空，候选池回退为远端集合' });
    emit({
      type: 'log',
      text: `历史提报记录 ${records.length} 条（跳过 ${knownPairs.size} 条），本地在售商品 ${localProducts.length} 条`,
    });

    // 商机词缓存：2 天内提报过或已提报通过的词不再提报，避免占用店铺其他商品额度
    const blockedWords = new Map<string, string>();
    const cachedWords = await deps
      .submittedWords(shop.shopId, OPPORTUNITY_WORD_SKIP_HOURS)
      .catch(() => []);
    for (const word of cachedWords) {
      if (word) blockedWords.set(word, `该商机词 ${OPPORTUNITY_WORD_SKIP_HOURS / 24} 天内已提报`);
    }
    // 远端历史记录补充：同一商机词可能换了商品，按商机 ID 映射回标题再判重
    const typeById = new Map(
      rows.map((row) => [row.id, (row.opportunityType ?? '').toUpperCase()]),
    );
    for (const record of records) {
      // 商品商机标题不是搜索词，不参与商机词缓存
      if (typeById.get(record.opportunityId) === 'PRODUCT') continue;
      const word = normalizeTitle(titleById.get(record.opportunityId) ?? '');
      if (!word) continue;
      if (record.status === 'APPROVED') {
        blockedWords.set(word, '该商机词已提报通过');
        continue;
      }
      if (blockedWords.has(word)) continue;
      const submittedAt = parseSubmitTime(record.gmtSubmit);
      if (submittedAt != null && now() - submittedAt <= OPPORTUNITY_WORD_SKIP_HOURS * 3_600_000) {
        blockedWords.set(word, `该商机词 ${OPPORTUNITY_WORD_SKIP_HOURS / 24} 天内已提报`);
      }
    }
    if (blockedWords.size) {
      emit({
        type: 'log',
        text: `商机词缓存命中 ${blockedWords.size} 个，本次不再重复提报`,
      });
    }
    // 本次运行内已处理过的 (商机, 商品) 组合，避免重复打分/提交
    const usedPairs = new Set<string>();

    // 4. 按簇优先级处理商机
    const priority = analysis.opportunityPriority;
    const rowById = new Map(rows.map((row) => [row.id, row]));
    checkpoint.stage = 'MATCHING';
    const attempted = new Set<string>();

    for (const cluster of interleaveByOpportunityType(analysis.clusters, rows)) {
      const members = sortOpportunities(
        cluster.memberIds
          .map((id) => rowById.get(id))
          .filter((row): row is OpportunityBrief => !!row),
        priority,
      ).slice(0, config.opportunitiesPerCluster);

      for (const opp of members) {
        if (control.stopped) break;
        if (checkpoint.done_opportunity_ids.includes(opp.id)) continue;
        if (attempted.has(opp.id)) continue;
        attempted.add(opp.id);
        await gate();
        if (control.stopped) break;

        // 商机词缓存只对关键词商机生效；商品商机标题不是搜索词
        const blockedReason =
          opp.opportunityType === 'PRODUCT'
            ? undefined
            : blockedWords.get(normalizeTitle(opp.title));
        if (blockedReason) {
          checkpoint.stats.skipped += 1;
          emit({
            type: 'outcome',
            outcome: { opp, cluster: cluster.rep, status: '跳过', note: blockedReason, matches: [] },
          });
          if (!checkpoint.done_opportunity_ids.includes(opp.id)) {
            checkpoint.done_opportunity_ids.push(opp.id);
          }
          await saveCheckpoint();
          continue;
        }

        emit({ type: 'progress', text: `匹配：${opp.title.slice(0, 26)}…` });
        try {
          const outcome = await processOpportunity(deps, {
            opp,
            clusterRep: cluster.rep,
            shop,
            localProducts,
            knownPairs,
            localPairs,
            usedPairs,
            blockedWords,
            checkpoint,
            config,
            dryRun,
            control,
            gate,
            sleep,
            emit,
            saveCheckpoint,
          });
          emit({ type: 'outcome', outcome });
        } catch (e) {
          if (isAuthExpiredError(e)) throw e;
          const outcome: OppOutcome = {
            opp,
            cluster: cluster.rep,
            status: '失败',
            note: errorText(e),
            matches: [],
          };
          checkpoint.stats.failed += 1;
          emit({ type: 'outcome', outcome });
        }
        if (!checkpoint.done_opportunity_ids.includes(opp.id)) {
          checkpoint.done_opportunity_ids.push(opp.id);
        }
        await saveCheckpoint();
        if (checkpoint.stats.submitted >= config.maxSubmissions) {
          emit({ type: 'log', text: `已达单次提交上限 ${config.maxSubmissions}，停止` });
          control.stopped = true;
          break;
        }
      }
      if (control.stopped) break;
    }

    return finish(checkpoint, saveCheckpoint, control);
  } catch (e) {
    if (isAuthExpiredError(e)) {
      emit({ type: 'stage', text: '妙手登录已失效，请重新登录后继续', kind: 'err' });
      emit({ type: 'log', text: '登录已失效（50001），已保留断点' });
      checkpoint.stage = 'PAUSED';
    } else if (isVerificationError(e)) {
      emit({ type: 'stage', text: '妙手触发人机验证，请人工完成后继续', kind: 'err' });
      emit({ type: 'log', text: '已暂停并保留断点，未尝试绕过验证' });
      checkpoint.stage = 'PAUSED';
    } else {
      emit({ type: 'stage', text: '运行失败', kind: 'err' });
      emit({ type: 'log', text: `运行失败：${errorText(e)}` });
      checkpoint.stage = 'FAILED';
    }
    await saveCheckpoint();
    return checkpoint;
  }
}

/** 结束一轮：手动停止记为 PAUSED 便于续跑，否则 DONE */
async function finish(
  checkpoint: OpportunityRunState,
  save: () => Promise<void>,
  control: RunControl,
): Promise<OpportunityRunState> {
  checkpoint.stage = control.stopped ? 'PAUSED' : 'DONE';
  await save();
  return checkpoint;
}

/** 单商机处理上下文 */
interface ProcessContext {
  opp: OpportunityBrief;
  clusterRep: string;
  shop: MiaoshouShop;
  localProducts: ShopProduct[];
  knownPairs: Set<string>;
  localPairs: Set<string>;
  usedPairs: Set<string>;
  /** 商机词缓存（词 → 跳过原因），提报成功后同步写入 */
  blockedWords: Map<string, string>;
  checkpoint: OpportunityRunState;
  config: OpportunityConfig;
  /** 本轮是否为非 live（试运行 / 关闭提报） */
  dryRun: boolean;
  control: RunControl;
  gate: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  emit: (event: RunEvent) => void;
  saveCheckpoint: () => Promise<void>;
}

/**
 * 处理单个商机：详情 → 候选池 → LLM 打分 → 试运行/提报
 */
async function processOpportunity(deps: RunnerDeps, ctx: ProcessContext): Promise<OppOutcome> {
  const { opp, clusterRep, shop, localProducts, knownPairs, localPairs, usedPairs, config, dryRun } = ctx;

  const detail = await deps.erp.detail(opp.id, shop.shopId).catch(() => null);
  const enriched: OpportunityBrief = detail
    ? { ...opp, requiredCat: detail.requiredCat || opp.requiredCat, brand: detail.brand ?? opp.brand }
    : opp;

  // 候选池：本地 onsale ∩ 远端权威集合；本地为空时回退远端
  const pool = await deps.erp.items({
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

  const score = await deps.match({
    opportunity: enriched,
    candidates,
    minScore: config.minScore,
    pick: config.pickPerOpportunity,
  });
  // LLM 降级时匹配分不可信，本轮只出结果、不自动提交
  const degraded = !!score.degraded;
  const picks = pickDiverse(
    score.scores.filter((item) => item.score >= config.minScore && item.tier !== 'SKIPPED'),
    config.pickPerOpportunity,
  );
  // 两段门槛：minScore 决定是否进入结果表，submitMinScore 决定是否自动提交
  const submitMinScore = Math.max(
    config.minScore,
    config.submitMinScore ?? DEFAULT_SUBMIT_MIN_SCORE,
  );

  if (!picks.length) {
    return {
      opp,
      cluster: clusterRep,
      status: '无匹配',
      note: `候选 ${candidates.length} 条，无 ≥${config.minScore} 分${score.degraded ? '（LLM 降级）' : ''}`,
      matches: score.scores.slice(0, 3).map((item) => ({
        id: item.id,
        title: item.title,
        score: item.score,
        status: '跳过',
        reason: item.reason,
      })),
    };
  }

  const matches: OppMatch[] = picks.map((item) => ({
    id: item.id,
    title: item.title,
    score: item.score,
    status: dryRun
      ? '试运行'
      : !degraded && item.score >= submitMinScore
        ? '待提交'
        : '待复核',
    reason: item.reason,
  }));

  if (dryRun) {
    const submittable = picks.filter((item) => item.score >= submitMinScore).length;
    return {
      opp,
      cluster: clusterRep,
      status: '试运行',
      note: `${picks.length} 条 ≥${config.minScore}（最高 ${picks[0].score}）｜可自动提交 ${submittable} 条`,
      matches,
    };
  }

  // 逐条提报（限速）
  const stats = ctx.checkpoint.stats;
  // 跳过规则 / 今日配额 / 分数门槛统一由 policy 决策（商机 × 店铺 × 自然日）
  const ledger = await deps.ledgerRecords().catch(() => []);
  const plan = planSubmissions({
    candidates: picks.map((item) => ({ id: item.id, title: item.title, score: item.score })),
    ledger,
    opportunityId: opp.id,
    shopId: shop.shopId,
    opportunityType: opp.opportunityType,
    submitMinScore,
    maxSubmissions: Math.max(0, config.maxSubmissions - stats.submitted),
    quota: config.dailyQuota,
  });
  const decisionById = new Map(plan.items.map((item) => [item.id, item]));
  if (degraded) {
    for (const item of plan.items) {
      if (item.action !== 'submit') continue;
      item.action = 'hold';
      item.reason = 'LLM 降级，本轮不自动提交';
    }
    ctx.emit({ type: 'log', text: 'LLM 降级：本轮只标记待复核，不自动提交' });
  }
  if (plan.submittedToday >= plan.limit) {
    ctx.emit({
      type: 'log',
      text: `商机 ${opp.id} 今日已达提报上限 ${plan.limit}，本轮跳过`,
    });
  }
  /** 本商机词本轮提报结果（用于写入词缓存；APPROVED 永久跳过） */
  let wordStatus = '';
  for (const [index, pick] of picks.entries()) {
    if (ctx.control.stopped) break;
    if (stats.submitted >= config.maxSubmissions) break;
    const decision = decisionById.get(pick.id);
    // 跳过：已通过 / 待审 / 冷却期内 / 今日配额已满
    if (!decision || decision.action === 'skip') {
      matches[index].status = '跳过';
      matches[index].reason = decision?.reason || '策略跳过';
      stats.skipped += 1;
      continue;
    }
    // 中段分只标记待复核，避免平台高驳回
    if (decision.action === 'hold') {
      matches[index].reason = `${pick.reason} | ${decision.reason}`;
      continue;
    }
    await ctx.gate();
    if (ctx.control.stopped) break;
    try {
      const res = await deps.erp.submit({
        platformOpportunityId: opp.id,
        platformItemId: pick.id,
        shopId: shop.shopId,
      });
      const status = res.status || 'UNKNOWN';
      // 他处已抢占同一条提交：不计入本轮提报，也不写台账
      if (status === 'SKIPPED') {
        matches[index].status = '跳过';
        matches[index].reason = res.rejectionReason || '他处正在提交';
        stats.skipped += 1;
        continue;
      }
      matches[index].status = status;
      matches[index].reason = res.rejectionReason || pick.reason;
      wordStatus = wordStatus === 'APPROVED' || status === 'APPROVED' ? 'APPROVED' : status;
      stats.submitted += 1;
      if (status === 'APPROVED') stats.approved += 1;
      else if (status === 'REJECTED') stats.rejected += 1;
      else if (status === 'PENDING') stats.pending += 1;
      await deps
        .saveSubmissions([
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
        ])
        .catch(() => undefined);
      if (res.rejectionReason) ctx.emit({ type: 'log', text: `驳回：${res.rejectionReason}` });
    } catch (e) {
      if (isAuthExpiredError(e)) throw e;
      // 触发人机验证：整轮停止，等人工完成后再续跑
      if (isVerificationError(e)) throw e;
      matches[index].status = '失败';
      matches[index].reason = errorText(e);
      stats.failed += 1;
      if (stats.failed >= MAX_CONSECUTIVE_FAILURES) {
        ctx.control.paused = true;
        ctx.emit({ type: 'log', text: '连续失败，已自动暂停' });
      }
    }
    await ctx.sleep(Math.max(800, config.submitIntervalMs));
  }
  // 提报成功后写入商机词缓存：2 天内不再重复提报该词，通过的词永久跳过
  if (wordStatus && WORD_CACHE_STATUSES.has(wordStatus)) {
    const word = normalizeTitle(opp.title);
    if (word) {
      ctx.blockedWords.set(
        word,
        `该商机词 ${OPPORTUNITY_WORD_SKIP_HOURS / 24} 天内已提报`,
      );
      await deps
        .saveWordSubmissions([
          {
            shop_id: shop.shopId,
            word,
            title: opp.title,
            status: wordStatus,
            at: Date.now(),
          },
        ])
        .catch(() => undefined);
    }
  }
  await ctx.saveCheckpoint();

  const approved = matches.filter((m) => m.status === 'APPROVED').length;
  const rejected = matches.filter((m) => m.status === 'REJECTED').length;
  const failed = matches.filter((m) => m.status === '失败').length;
  const held = matches.filter((m) => m.status === '待复核').length;
  // 被手动停止时剩余候选仍为「待提交」，不计入已提交
  const submittedCount = matches.filter(
    (m) => m.status !== '待复核' && m.status !== '待提交',
  ).length;
  return {
    opp,
    cluster: clusterRep,
    status:
      failed === matches.length ? '失败' : submittedCount === 0 ? '待复核' : '已提交',
    note: `候选 ${matches.length} 条｜已提交 ${submittedCount} · 待复核 ${held}｜通过 ${approved} · 驳回 ${rejected}${failed ? ` · 失败 ${failed}` : ''}`,
    matches,
  };
}
