import { describe, expect, it, vi } from 'vitest';
import { runShopsSequentially } from '@/modules/miaoshou/opportunity-shops';
import type { MiaoshouShop } from '@/modules/miaoshou/opportunity-api';
import type { OpportunityConfig, OpportunityRunState } from '@/shared/types/opportunity';

const CONFIG: OpportunityConfig = {
  site: 'MX',
  shopId: 1,
  pickPerOpportunity: 5,
  opportunitiesPerCluster: 10,
  dryRun: false,
  minScore: 60,
  submitMinScore: 76,
  maxSubmissions: 100,
  submitIntervalMs: 1,
};

function shop(id: number): MiaoshouShop {
  return { shopId: id, shopName: `Shop ${id}`, site: 'MX', siteName: 'Mexico' } as MiaoshouShop;
}

function done(submitted: number, stage: OpportunityRunState['stage'] = 'DONE'): OpportunityRunState {
  return {
    run_id: `r${submitted}`,
    started_at: 1,
    updated_at: 2,
    stage,
    shop_id: 1,
    site: 'MX',
    category_ids: [],
    done_opportunity_ids: [],
    stats: { submitted, approved: 0, rejected: 0, pending: 0, skipped: 0, failed: 0 },
    dry_run: false,
  };
}

describe('runShopsSequentially', () => {
  it('按顺序逐店运行，单次预算逐店扣减', async () => {
    const calls: { shopId: number; budget: number }[] = [];
    const result = await runShopsSequentially({
      shops: [shop(1), shop(2)],
      config: CONFIG,
      maxSubmissions: 10,
      control: { paused: false, stopped: false },
      runOne: async (target, config) => {
        calls.push({ shopId: target.shopId, budget: config.maxSubmissions });
        return done(target.shopId === 1 ? 4 : 2);
      },
    });
    expect(calls).toEqual([
      { shopId: 1, budget: 10 },
      { shopId: 2, budget: 6 },
    ]);
    expect(result.totalSubmitted).toBe(6);
    expect(result.outcomes.map((item) => item.shop.shopId)).toEqual([1, 2]);
  });

  it('预算用尽后跳过后续店铺', async () => {
    const runOne = vi.fn(async () => done(5));
    const result = await runShopsSequentially({
      shops: [shop(1), shop(2)],
      config: CONFIG,
      maxSubmissions: 5,
      control: { paused: false, stopped: false },
      runOne,
    });
    expect(runOne).toHaveBeenCalledTimes(1);
    expect(result.outcomes[1]).toMatchObject({ shop: { shopId: 2 }, skipped: '单次提交预算已用尽' });
  });

  it('非 DONE 阶段中止后续店铺（暂停/登录失效/验证）', async () => {
    const runOne = vi.fn(async () => done(1, 'PAUSED'));
    const result = await runShopsSequentially({
      shops: [shop(1), shop(2)],
      config: CONFIG,
      maxSubmissions: 10,
      control: { paused: false, stopped: false },
      runOne,
    });
    expect(runOne).toHaveBeenCalledTimes(1);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0].state?.stage).toBe('PAUSED');
  });

  it('单店抛错时记录并中止，不再跑下一店', async () => {
    const runOne = vi.fn(async () => {
      throw new Error('boom');
    });
    const result = await runShopsSequentially({
      shops: [shop(1), shop(2)],
      config: CONFIG,
      maxSubmissions: 10,
      control: { paused: false, stopped: false },
      runOne,
    });
    expect(runOne).toHaveBeenCalledTimes(1);
    expect(result.outcomes[0].error).toBe('boom');
  });

  it('已请求停止时不运行任何店铺', async () => {
    const runOne = vi.fn(async () => done(0));
    const result = await runShopsSequentially({
      shops: [shop(1)],
      config: CONFIG,
      maxSubmissions: 10,
      control: { paused: false, stopped: true },
      runOne,
    });
    expect(runOne).not.toHaveBeenCalled();
    expect(result.outcomes).toEqual([]);
  });

  it('试运行不扣预算，每店都拿到完整预算', async () => {
    const budgets: number[] = [];
    await runShopsSequentially({
      shops: [shop(1), shop(2)],
      config: { ...CONFIG, dryRun: true },
      maxSubmissions: 10,
      control: { paused: false, stopped: false },
      runOne: async (_target, config) => {
        budgets.push(config.maxSubmissions);
        return done(0);
      },
    });
    expect(budgets).toEqual([10, 10]);
  });
});
