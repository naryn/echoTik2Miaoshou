import { describe, expect, it, vi } from 'vitest';
import {
  canResume,
  runOpportunityPipeline,
  type RunnerDeps,
} from '@/modules/miaoshou/opportunity-runner';
import type { OpportunityRow } from '@/modules/miaoshou/opportunity-api';
import type {
  OpportunityAnalysis,
  OpportunityBrief,
  OpportunityConfig,
  OpportunityRunState,
  ScoreResult,
  ShopProduct,
  SubmissionLedgerRecord,
} from '@/shared/types/opportunity';

const BRIEF: OpportunityBrief = {
  id: 'opp1',
  title: 'Guirnalda LED Navideña',
  keywords: 'guirnalda led',
  site: 'MX',
  cat: 'Hogar > Fiesta > Decoración',
  categoryLevel3: 'c3',
};

const ROW: OpportunityRow = {
  platformOpportunityId: 'opp1',
  title: 'Guirnalda LED Navideña',
  site: 'MX',
  categoryIdLevel3: 'c3',
  categoryNameLevel1: 'Hogar',
  categoryNameLevel2: 'Fiesta',
  categoryNameLevel3: 'Decoración',
};

const PRODUCT: ShopProduct = {
  id: '1:p1',
  shop_id: 1,
  platform_item_id: 'p1',
  item_id: 'i1',
  site: 'MX',
  title: 'Guirnalda LED Roja',
  title_norm: 'guirnalda led roja',
  status: 'onsale',
  platform_status: '4',
  cid: 'c3',
  breadcrumb: '',
  price: '10',
  stock: '5',
  pic_url: '',
  sku_count: '1',
  has_submit_opportunity: false,
  gmt_platform_modified: '',
  synced_at: 1,
};

const ANALYSIS: OpportunityAnalysis = {
  clusters: [
    {
      id: 1,
      rep: 'Guirnalda LED',
      keywords: ['guirnalda'],
      opportunityCount: 1,
      searchVolumeSum: 1000,
      competitorAvg: 10,
      videoPvAvg: 0,
      hotRatio: 0,
      freshness: 1,
      delta7d: null,
      priority: 80,
      memberIds: ['opp1'],
    },
  ],
  opportunityPriority: { opp1: 80 },
  degraded: false,
  total: 1,
};

const SCORE: ScoreResult = {
  requiredType: '',
  requiredAttrs: '',
  scores: [
    {
      id: 'p1',
      title: 'Guirnalda LED Roja',
      score: 88,
      evidence: '',
      reason: 'same product',
      highConfidence: true,
      tier: 'SAME_PRODUCT',
    },
  ],
  degraded: false,
  ms: 0,
};

const SHOP = { shopId: 1, shopName: 'MX Shop', site: 'MX', siteName: 'Mexico' };

const CONFIG: OpportunityConfig = {
  site: 'MX',
  shopId: 1,
  pickPerOpportunity: 5,
  opportunitiesPerCluster: 10,
  dryRun: true,
  minScore: 60,
  submitMinScore: 76,
  maxSubmissions: 100,
  submitIntervalMs: 1,
};

function makeDeps(overrides: {
  rows?: OpportunityRow[];
  score?: ScoreResult;
  records?: { opportunityId: string; platformItemId: string }[];
  recordsWithTime?: {
    opportunityId: string;
    platformItemId: string;
    status: string;
    rejectionReason?: string;
    gmtSubmit: string;
  }[];
  words?: string[];
  submit?: RunnerDeps['erp']['submit'];
  loadCheckpoint?: () => Promise<OpportunityRunState | null>;
  opportunities?: RunnerDeps['erp']['opportunities'];
} = {}): RunnerDeps {
  return {
    erp: {
      shops: async () => [SHOP],
      opportunities: overrides.opportunities ?? (async () => overrides.rows ?? [ROW]),
      detail: async () => BRIEF,
      items: async () => [
        { platformItemId: 'p1', title: 'Guirnalda LED Roja', hasSubmitOpportunity: false },
      ],
      submit: overrides.submit ?? (async () => ({ status: 'APPROVED', rejectionReason: '' })),
      records: async () =>
        (overrides.recordsWithTime ?? []).length
          ? overrides.recordsWithTime!.map((record) => ({
              rejectionReason: '',
              ...record,
            }))
          : (overrides.records ?? []).map((record) => ({
              ...record,
              status: 'APPROVED',
              rejectionReason: '',
              gmtSubmit: '',
            })),
    },
    analyze: async () => ANALYSIS,
    match: async () => overrides.score ?? SCORE,
    listProducts: async () => [PRODUCT],
    saveSubmissions: async () => undefined,
    mergeSubmissions: async () => undefined,
    ledgerRecords: async () => [],
    submittedPairs: async () => [],
    submittedWords: async () => overrides.words ?? [],
    saveWordSubmissions: async () => undefined,
    loadCheckpoint: overrides.loadCheckpoint ?? (async () => null),
    saveCheckpoint: async () => undefined,
    onEvent: () => undefined,
    sleep: async () => undefined,
    now: () => 1_000,
  };
}

function baseState(overrides: Partial<OpportunityRunState> = {}): OpportunityRunState {
  return {
    run_id: 'prev',
    started_at: 1,
    updated_at: 2,
    stage: 'MATCHING',
    shop_id: 1,
    site: 'MX',
    category_ids: [],
    done_opportunity_ids: [],
    stats: { submitted: 0, approved: 0, rejected: 0, pending: 0, skipped: 0, failed: 0 },
    dry_run: true,
    ...overrides,
  };
}

describe('runOpportunityPipeline', () => {
  it('试运行只产出匹配结果，不调用提报接口', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const outcomes: string[] = [];
    const deps = makeDeps({ submit });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') outcomes.push(event.outcome.status);
    };
    const state = await runOpportunityPipeline(deps, {
      config: CONFIG,
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(outcomes).toEqual(['试运行']);
    expect(state.stage).toBe('DONE');
  });

  it('低于门槛不产出提报', async () => {
    let submitCalls = 0;
    const deps = makeDeps({
      score: { ...SCORE, scores: [{ ...SCORE.scores[0], score: 30, tier: 'SKIPPED' }] },
      submit: async () => {
        submitCalls += 1;
        return { status: 'APPROVED', rejectionReason: '' };
      },
    });
    const statuses: string[] = [];
    deps.onEvent = (event) => {
      if (event.type === 'outcome') statuses.push(event.outcome.status);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submitCalls).toBe(0);
    expect(statuses).toEqual(['无匹配']);
  });

  it('中段分只标记待复核，不真实提交', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const statuses: string[] = [];
    let matchStatus = '';
    const deps = makeDeps({
      score: { ...SCORE, scores: [{ ...SCORE.scores[0], score: 63, tier: 'SAME_TYPE' }] },
      submit,
    });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') {
        statuses.push(event.outcome.status);
        matchStatus = event.outcome.matches[0]?.status ?? '';
      }
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(statuses).toEqual(['待复核']);
    expect(matchStatus).toBe('待复核');
  });

  it('远端已有提报记录时跳过候选', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const statuses: string[] = [];
    const deps = makeDeps({
      recordsWithTime: [
        {
          opportunityId: 'opp1',
          platformItemId: 'p1',
          status: 'REJECTED',
          gmtSubmit: '',
        },
      ],
      submit,
    });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') statuses.push(event.outcome.status);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(statuses).toEqual(['无匹配']);
  });

  it('远端 REJECTED 超过 7 天冷却后恢复提报', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const deps = makeDeps({
      recordsWithTime: [
        {
          opportunityId: 'opp1',
          platformItemId: 'p1',
          status: 'REJECTED',
          gmtSubmit: '2026-11-20 10:00:00',
        },
      ],
      submit,
    });
    deps.now = () => Date.parse('2026-12-01T10:00:00+08:00');
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('远端状态变化对账写回本地台账', async () => {
    const merged: SubmissionLedgerRecord[] = [];
    const local: SubmissionLedgerRecord = {
      id: 'opp1:p1:1',
      opportunity_id: 'opp1',
      platform_item_id: 'p1',
      shop_id: 1,
      status: 'PENDING',
      reason: '',
      score: 88,
      title: 'Guirnalda LED Roja',
      at: Date.parse('2026-11-29T10:00:00+08:00'),
      dry_run: false,
    };
    const deps = makeDeps({
      recordsWithTime: [
        {
          opportunityId: 'opp1',
          platformItemId: 'p1',
          status: 'APPROVED',
          gmtSubmit: '2026-11-30 10:00:00',
        },
      ],
    });
    deps.now = () => Date.parse('2026-12-01T10:00:00+08:00');
    deps.ledgerRecords = async () => [local];
    deps.mergeSubmissions = async (records) => {
      merged.push(...records);
    };
    await runOpportunityPipeline(deps, {
      config: CONFIG,
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      id: 'opp1:p1:1',
      status: 'APPROVED',
      title: 'Guirnalda LED Roja',
      score: 88,
      at: local.at,
    });
  });

  it('LLM 降级时不自动提交，只标记待复核', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const statuses: string[] = [];
    const deps = makeDeps({ score: { ...SCORE, degraded: true }, submit });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') statuses.push(event.outcome.matches[0]?.status ?? '');
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(statuses).toEqual(['待复核']);
  });

  it('商品商机的提报记录不会命中关键词缓存', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const productRow: OpportunityRow = {
      ...ROW,
      platformOpportunityId: 'prod1',
      opportunityType: 'PRODUCT',
    };
    const deps = makeDeps({
      rows: [ROW, productRow],
      recordsWithTime: [
        {
          opportunityId: 'prod1',
          platformItemId: 'p1',
          status: 'APPROVED',
          gmtSubmit: '2026-11-30 10:00:00',
        },
      ],
      submit,
    });
    deps.now = () => Date.parse('2026-12-01T10:00:00+08:00');
    deps.analyze = async () => ({
      ...ANALYSIS,
      clusters: [
        { ...ANALYSIS.clusters[0], rep: '关键词簇', memberIds: ['opp1'] },
        {
          ...ANALYSIS.clusters[0],
          id: 1,
          rep: '商品簇',
          memberIds: ['prod1'],
          priority: 10,
        },
      ],
      opportunityPriority: { opp1: 80, prod1: 10 },
      total: 2,
    });
    const statuses: string[] = [];
    deps.onEvent = (event) => {
      if (event.type === 'outcome') statuses.push(`${event.outcome.opp.id}:${event.outcome.status}`);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(statuses).not.toContain('opp1:跳过');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('商机词 2 天内提报过时整条跳过', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const statuses: string[] = [];
    const deps = makeDeps({ words: ['guirnalda led navidena'], submit });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') statuses.push(event.outcome.status);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(statuses).toEqual(['跳过']);
  });

  it('商机词已提报通过时永久跳过', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    const statuses: string[] = [];
    const deps = makeDeps({
      recordsWithTime: [
        {
          opportunityId: 'opp1',
          platformItemId: 'p1',
          status: 'APPROVED',
          gmtSubmit: '2020-01-01 00:00:00',
        },
      ],
      submit,
    });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') statuses.push(event.outcome.status);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(statuses).toEqual(['跳过']);
  });

  it('提报成功后写入商机词缓存', async () => {
    const saved: { word: string; status: string }[] = [];
    const deps = makeDeps({
      submit: async () => ({ status: 'PENDING', rejectionReason: '' }),
    });
    deps.saveWordSubmissions = async (records) => {
      saved.push(...records.map((record) => ({ word: record.word, status: record.status })));
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(saved).toEqual([{ word: 'guirnalda led navidena', status: 'PENDING' }]);
  });

  it('UNKNOWN 提交结果不写商机词缓存，允许之后重试', async () => {
    const saved: unknown[] = [];
    const ledger: SubmissionLedgerRecord[] = [];
    const deps = makeDeps({
      submit: async () => ({ status: 'UNKNOWN', rejectionReason: 'NETWORK' }),
    });
    deps.saveWordSubmissions = async (records) => {
      saved.push(...records);
    };
    deps.saveSubmissions = async (records) => {
      ledger.push(...records);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(saved).toEqual([]);
    expect(ledger.map((item) => item.status)).toEqual(['UNKNOWN']);
  });

  it('达到单次提交上限即停止', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    await runOpportunityPipeline(makeDeps({ submit }), {
      config: { ...CONFIG, dryRun: false, maxSubmissions: 1 },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('续跑跳过已完成商机', async () => {
    const submit = vi.fn(async () => ({ status: 'APPROVED', rejectionReason: '' }));
    let outcomes = 0;
    const deps = makeDeps({
      submit,
      loadCheckpoint: async () =>
        baseState({ done_opportunity_ids: ['opp1'], dry_run: false }),
    });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') outcomes += 1;
    };
    const state = await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(submit).not.toHaveBeenCalled();
    expect(outcomes).toBe(0);
    expect(state.done_opportunity_ids).toEqual(['opp1']);
  });

  it('手动停止记为 PAUSED 并保留断点', async () => {
    const analyze = vi.fn(async () => ANALYSIS);
    const deps = makeDeps();
    deps.analyze = analyze;
    const state = await runOpportunityPipeline(deps, {
      config: CONFIG,
      shop: SHOP,
      control: { paused: false, stopped: true },
    });
    expect(state.stage).toBe('PAUSED');
    expect(analyze).not.toHaveBeenCalled();
  });

  it('登录失效记为 PAUSED', async () => {
    const deps = makeDeps({
      opportunities: async () => {
        throw new Error('AUTH_EXPIRED: 妙手登录已失效');
      },
    });
    const state = await runOpportunityPipeline(deps, {
      config: CONFIG,
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    expect(state.stage).toBe('PAUSED');
  });

  it('连续提报失败达到 3 次自动暂停', async () => {
    const titles: Record<string, string> = {
      p1: 'Guirnalda LED Roja',
      p2: 'Collar de Perlas Dorado',
      p3: 'Taza de Cerámica Blanca',
    };
    const score: ScoreResult = {
      ...SCORE,
      scores: Object.entries(titles).map(([id, title]) => ({
        ...SCORE.scores[0],
        id,
        title,
      })),
    };
    const deps = makeDeps({
      score,
      submit: async () => {
        throw new Error('提交失败');
      },
    });
    deps.erp.items = async () =>
      Object.entries(titles).map(([id, title]) => ({
        platformItemId: id,
        title,
        hasSubmitOpportunity: false,
      }));
    deps.listProducts = async () =>
      Object.entries(titles).map(([id, title]) => ({
        ...PRODUCT,
        id: `1:${id}`,
        platform_item_id: id,
        title,
        title_norm: title.toLowerCase(),
      }));
    const control = { paused: false, stopped: false };
    const state = await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: false },
      shop: SHOP,
      control,
    });
    expect(control.paused).toBe(true);
    expect(state.stats.failed).toBe(3);
  });
});

describe('商机类型遍历', () => {
  it('分别按 KEYWORD / PRODUCT 拉取商机', async () => {
    const queries: Array<{ types?: string[] }> = [];
    const deps = makeDeps({
      opportunities: async (query) => {
        queries.push({ types: query.types });
        return query.types?.includes('PRODUCT')
          ? [{ ...ROW, platformOpportunityId: 'opp2', opportunityType: 'PRODUCT' }]
          : [ROW];
      },
    });
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: true },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    const types = queries.flatMap((query) => query.types ?? []);
    expect(types).toContain('KEYWORD');
    expect(types).toContain('PRODUCT');
  });

  it('商品商机的标题不参与商机词缓存跳过', async () => {
    const outcome = vi.fn();
    const deps = makeDeps({
      opportunities: async (query) =>
        query.types?.includes('PRODUCT')
          ? [{ ...ROW, platformOpportunityId: 'opp2', opportunityType: 'PRODUCT' }]
          : [],
      words: ['guirnalda led navideña'],
    });
    deps.analyze = async (rows) => ({
      ...ANALYSIS,
      clusters: [{ ...ANALYSIS.clusters[0], opportunityCount: rows.length, memberIds: rows.map((row) => row.id) }],
      opportunityPriority: Object.fromEntries(rows.map((row) => [row.id, 80])),
      total: rows.length,
    });
    deps.onEvent = (event) => {
      if (event.type === 'outcome') outcome(event.outcome);
    };
    await runOpportunityPipeline(deps, {
      config: { ...CONFIG, dryRun: true },
      shop: SHOP,
      control: { paused: false, stopped: false },
    });
    // 商品商机正常进入匹配；若被词缓存跳过则 outcome 状态为「跳过」
    expect(outcome).toHaveBeenCalled();
    expect(outcome.mock.calls[0][0].status).not.toBe('跳过');
  });
});

describe('canResume', () => {
  it('店铺/站点/试运行模式一致且有已完成商机时可续跑', () => {
    expect(
      canResume(baseState({ done_opportunity_ids: ['opp1'] }), SHOP, CONFIG),
    ).toBe(true);
  });

  it('阶段已完成或店铺不一致时不可续跑', () => {
    expect(canResume(baseState({ stage: 'DONE', done_opportunity_ids: ['opp1'] }), SHOP, CONFIG)).toBe(
      false,
    );
    expect(
      canResume(
        baseState({ shop_id: 2, done_opportunity_ids: ['opp1'] }),
        SHOP,
        CONFIG,
      ),
    ).toBe(false);
    expect(canResume(baseState({ done_opportunity_ids: ['opp1'] }), SHOP, { ...CONFIG, dryRun: false })).toBe(
      false,
    );
  });
});
