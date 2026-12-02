import { describe, expect, it, vi } from 'vitest';
import type { SubmissionLedgerRecord } from '@/shared/types/opportunity';
import {
  DEFAULT_DAILY_QUOTA,
  OpportunitySubmitter,
  countSubmittedToday,
  decideSkip,
  planSubmissions,
  resolveSubmitMode,
  shanghaiDayKey,
  submitLimitFor,
} from '@/modules/miaoshou/web/policy';
import { SubmissionClaims, createMemoryClaimStore } from '@/modules/miaoshou/web/rate-limit';

const NOW = Date.parse('2026-11-30T04:00:00+08:00');
const DAY = 86_400_000;

/** 台账记录 */
function record(overrides: Partial<SubmissionLedgerRecord> = {}): SubmissionLedgerRecord {
  return {
    id: 'o1:p1:1',
    opportunity_id: 'o1',
    platform_item_id: 'p1',
    shop_id: 1,
    status: 'APPROVED',
    reason: '',
    score: 90,
    title: 'Guirnalda LED',
    at: NOW,
    dry_run: false,
    ...overrides,
  };
}

describe('shanghaiDayKey', () => {
  it('按东八区划分自然日', () => {
    expect(shanghaiDayKey(Date.parse('2026-11-30T23:59:59+08:00'))).toBe('2026-11-30');
    expect(shanghaiDayKey(Date.parse('2026-12-01T00:00:01+08:00'))).toBe('2026-12-01');
  });
});

describe('decideSkip', () => {
  it('APPROVED 永久跳过', () => {
    expect(decideSkip(record({ status: 'APPROVED', at: NOW - 365 * DAY }), NOW).skip).toBe(true);
  });

  it('PENDING 跳过，UNKNOWN 未对账前跳过', () => {
    expect(decideSkip(record({ status: 'PENDING' }), NOW).skip).toBe(true);
    expect(decideSkip(record({ status: 'UNKNOWN' }), NOW).skip).toBe(true);
  });

  it('UNKNOWN 超过 24 小时允许重试，避免永久冻结', () => {
    expect(decideSkip(record({ status: 'UNKNOWN', at: NOW - 23 * 3_600_000 }), NOW).skip).toBe(true);
    expect(decideSkip(record({ status: 'UNKNOWN', at: NOW - 25 * 3_600_000 }), NOW).skip).toBe(false);
  });

  it('REJECTED 7 天内跳过，超过 7 天恢复', () => {
    expect(decideSkip(record({ status: 'REJECTED', at: NOW - 7 * DAY + 1000 }), NOW).skip).toBe(true);
    expect(decideSkip(record({ status: 'REJECTED', at: NOW - 7 * DAY - 1000 }), NOW).skip).toBe(false);
  });

  it('试运行记录不阻断真实提报', () => {
    expect(decideSkip(record({ status: 'APPROVED', dry_run: true }), NOW).skip).toBe(false);
  });

  it('无记录不跳过', () => {
    expect(decideSkip(null, NOW).skip).toBe(false);
  });
});

describe('countSubmittedToday / submitLimitFor', () => {
  it('只统计同商机同店铺当日非试运行记录', () => {
    const records = [
      record(),
      record({ id: 'o1:p2:1', platform_item_id: 'p2' }),
      record({ id: 'o1:p3:1', platform_item_id: 'p3', at: NOW - DAY }),
      record({ id: 'o2:p1:1', opportunity_id: 'o2' }),
      record({ id: 'o1:p4:1', platform_item_id: 'p4', dry_run: true }),
    ];
    expect(countSubmittedToday(records, { opportunityId: 'o1', shopId: 1, now: NOW })).toBe(2);
  });

  it('PRODUCT 5 / KEYWORD 10', () => {
    expect(submitLimitFor('PRODUCT')).toBe(5);
    expect(submitLimitFor('KEYWORD')).toBe(10);
    expect(submitLimitFor(undefined)).toBe(10);
    expect(submitLimitFor('PRODUCT', { PRODUCT: 2, KEYWORD: 3 })).toBe(2);
  });
});

describe('planSubmissions', () => {
  it('按分数降序，低于门槛标记 hold', () => {
    const plan = planSubmissions({
      candidates: [
        { id: 'p1', title: 'a', score: 60 },
        { id: 'p2', title: 'b', score: 90 },
      ],
      ledger: [],
      opportunityId: 'o1',
      shopId: 1,
      opportunityType: 'KEYWORD',
      submitMinScore: 76,
      now: NOW,
    });
    expect(plan.items.map((item) => [item.id, item.action])).toEqual([
      ['p2', 'submit'],
      ['p1', 'hold'],
    ]);
    expect(plan.remaining).toBe(9);
  });

  it('今日配额到顶后全部跳过', () => {
    const ledger = Array.from({ length: DEFAULT_DAILY_QUOTA.PRODUCT }, (_, index) =>
      record({ id: `o1:p${index}:1`, platform_item_id: `p${index}`, status: 'PENDING' }),
    );
    const plan = planSubmissions({
      candidates: [{ id: 'p9', title: 'x', score: 95 }],
      ledger,
      opportunityId: 'o1',
      shopId: 1,
      opportunityType: 'PRODUCT',
      submitMinScore: 76,
      now: NOW,
    });
    expect(plan.submittedToday).toBe(5);
    expect(plan.remaining).toBe(0);
    expect(plan.items[0]).toMatchObject({ action: 'skip', reason: '已达今日提报上限' });
  });

  it('已通过的候选跳过，不占用配额', () => {
    const plan = planSubmissions({
      candidates: [
        { id: 'p1', title: 'a', score: 95 },
        { id: 'p2', title: 'b', score: 90 },
      ],
      ledger: [record({ id: 'o1:p1:1', platform_item_id: 'p1', status: 'APPROVED' })],
      opportunityId: 'o1',
      shopId: 1,
      opportunityType: 'KEYWORD',
      submitMinScore: 76,
      now: NOW,
    });
    expect(plan.items.find((item) => item.id === 'p1')?.action).toBe('skip');
    expect(plan.items.find((item) => item.id === 'p2')?.action).toBe('submit');
  });

  it('全局剩余名额限制可提交条数', () => {
    const plan = planSubmissions({
      candidates: [
        { id: 'p1', title: 'a', score: 95 },
        { id: 'p2', title: 'b', score: 90 },
      ],
      ledger: [],
      opportunityId: 'o1',
      shopId: 1,
      opportunityType: 'KEYWORD',
      submitMinScore: 76,
      maxSubmissions: 1,
      now: NOW,
    });
    expect(plan.items.map((item) => item.action)).toEqual(['submit', 'skip']);
  });
});

describe('resolveSubmitMode', () => {
  it('优先 submitMode，旧配置按 dryRun 推断', () => {
    expect(resolveSubmitMode({ submitMode: 'live', dryRun: true })).toBe('live');
    expect(resolveSubmitMode({ dryRun: false })).toBe('live');
    expect(resolveSubmitMode({ dryRun: true })).toBe('dry-run');
  });
});

describe('OpportunitySubmitter', () => {
  const client = { submit: vi.fn(async () => ({ status: 'APPROVED' as const, rejectionReason: '', submissionId: 's1', at: NOW })) };

  it('off 不发请求，dry-run 不发请求', async () => {
    const off = new OpportunitySubmitter({ client, mode: 'off', now: () => NOW });
    const dry = new OpportunitySubmitter({ client, mode: 'dry-run', now: () => NOW });
    expect((await off.submitOne({ opportunityId: 'o1', itemId: 'p1', shopId: 1 })).status).toBe('SKIPPED');
    expect((await dry.submitOne({ opportunityId: 'o1', itemId: 'p1', shopId: 1 })).status).toBe('DRY_RUN');
    expect(client.submit).not.toHaveBeenCalled();
  });

  it('live 走 client.submit，并释放 claim', async () => {
    const claims = new SubmissionClaims(createMemoryClaimStore(), { now: () => NOW });
    const submitter = new OpportunitySubmitter({ client, mode: 'live', claims, now: () => NOW });
    const report = await submitter.submitOne({ opportunityId: 'o1', itemId: 'p1', shopId: 1 });
    expect(report.status).toBe('APPROVED');
    expect(client.submit).toHaveBeenCalledTimes(1);
    // 释放后可再次抢占
    expect(await claims.claim(claims.key('o1', 'p1', 1))).toBe(true);
  });

  it('claim 冲突时跳过，不调用提交', async () => {
    const store = createMemoryClaimStore();
    const claims = new SubmissionClaims(store, { now: () => NOW });
    await claims.claim(claims.key('o1', 'p1', 1));
    const submitter = new OpportunitySubmitter({ client, mode: 'live', claims, now: () => NOW });
    const report = await submitter.submitOne({ opportunityId: 'o1', itemId: 'p1', shopId: 1 });
    expect(report.status).toBe('SKIPPED');
    expect(report.rejectionReason).toBe('他处正在提交');
  });
});
