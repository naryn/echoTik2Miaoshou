import { describe, expect, it } from 'vitest';
import {
  decideOpportunityAutoRun,
  isOpportunityRunInProgress,
  normalizeOpportunitySchedule,
} from '@/modules/miaoshou/opportunity-schedule';
import type { OpportunityRunState } from '@/shared/types/opportunity';

const runState = (extra: Partial<OpportunityRunState> = {}): OpportunityRunState => ({
  run_id: 'r1',
  started_at: Date.parse('2026-12-01T08:00:00+08:00'),
  updated_at: Date.parse('2026-12-01T08:05:00+08:00'),
  stage: 'LISTING',
  shop_id: 1,
  site: 'MX',
  category_ids: [],
  done_opportunity_ids: [],
  stats: { submitted: 0, approved: 0, rejected: 0, pending: 0, skipped: 0, failed: 0 },
  dry_run: true,
  ...extra,
});

const NOW = Date.parse('2026-12-01T08:10:00+08:00');

describe('normalizeOpportunitySchedule', () => {
  it('空值回落为关闭 + 6 小时', () => {
    expect(normalizeOpportunitySchedule(null)).toEqual({ enabled: false, intervalMinutes: 360 });
    expect(normalizeOpportunitySchedule(undefined)).toEqual({ enabled: false, intervalMinutes: 360 });
  });

  it('间隔下限 30 分钟、上限 7 天，非法值回落默认', () => {
    expect(normalizeOpportunitySchedule({ enabled: true, intervalMinutes: 5 }).intervalMinutes).toBe(30);
    expect(normalizeOpportunitySchedule({ enabled: true, intervalMinutes: 99_999 }).intervalMinutes).toBe(
      7 * 24 * 60,
    );
    expect(normalizeOpportunitySchedule({ enabled: true, intervalMinutes: Number.NaN }).intervalMinutes).toBe(
      360,
    );
  });

  it('保留合法的上次触发信息，丢弃非法结果', () => {
    const kept = normalizeOpportunitySchedule({
      enabled: true,
      intervalMinutes: 60,
      last_triggered_at: NOW - 60_000,
      last_result: { at: NOW - 60_000, status: 'started', message: '已启动' },
    });
    expect(kept.last_triggered_at).toBe(NOW - 60_000);
    expect(kept.last_result?.status).toBe('started');

    const dropped = normalizeOpportunitySchedule({
      enabled: true,
      intervalMinutes: 60,
      last_triggered_at: Number.NaN,
      last_result: { at: NOW, status: 'bogus' as never, message: '' },
    });
    expect(dropped.last_triggered_at).toBeUndefined();
    expect(dropped.last_result).toBeUndefined();
  });
});

describe('isOpportunityRunInProgress', () => {
  it('没有检查点或已结束的阶段不算进行中', () => {
    expect(isOpportunityRunInProgress(null, NOW)).toBe(false);
    expect(isOpportunityRunInProgress(runState({ stage: 'DONE' }), NOW)).toBe(false);
    expect(isOpportunityRunInProgress(runState({ stage: 'PAUSED' }), NOW)).toBe(false);
    expect(isOpportunityRunInProgress(runState({ stage: 'FAILED' }), NOW)).toBe(false);
  });

  it('活跃阶段且检查点新鲜算进行中', () => {
    expect(isOpportunityRunInProgress(runState({ stage: 'INIT' }), NOW)).toBe(true);
    expect(isOpportunityRunInProgress(runState({ stage: 'MATCHING' }), NOW)).toBe(true);
  });

  it('活跃阶段但检查点超过 20 分钟未更新视为悬挂', () => {
    const stale = runState({ updated_at: NOW - 21 * 60 * 1000, stage: 'MATCHING' });
    expect(isOpportunityRunInProgress(stale, NOW)).toBe(false);
  });
});

describe('decideOpportunityAutoRun', () => {
  const enabled = { enabled: true, intervalMinutes: 60 };

  it('未开启开关不触发', () => {
    expect(decideOpportunityAutoRun({ schedule: { enabled: false, intervalMinutes: 60 }, runState: null, now: NOW }))
      .toEqual({ trigger: false, reason: 'disabled' });
  });

  it('已有运行进行中不触发', () => {
    expect(
      decideOpportunityAutoRun({ schedule: enabled, runState: runState({ stage: 'LISTING' }), now: NOW }),
    ).toEqual({ trigger: false, reason: 'running' });
  });

  it('刚触发过 5 分钟内不重复触发', () => {
    expect(
      decideOpportunityAutoRun({
        schedule: { ...enabled, last_triggered_at: NOW - 2 * 60 * 1000 },
        runState: runState({ stage: 'DONE' }),
        now: NOW,
      }),
    ).toEqual({ trigger: false, reason: 'throttled' });
  });

  it('空闲且超过节流窗口才触发', () => {
    expect(
      decideOpportunityAutoRun({
        schedule: { ...enabled, last_triggered_at: NOW - 10 * 60 * 1000 },
        runState: runState({ stage: 'DONE' }),
        now: NOW,
      }),
    ).toEqual({ trigger: true, reason: 'ok' });
    expect(decideOpportunityAutoRun({ schedule: enabled, runState: null, now: NOW })).toEqual({
      trigger: true,
      reason: 'ok',
    });
  });
});
