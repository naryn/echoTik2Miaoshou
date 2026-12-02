import { describe, expect, it } from 'vitest';
import {
  interleaveByOpportunityType,
  minMax,
  parseCount,
} from '@/modules/miaoshou/opportunity-priority';
import type { OpportunityBrief, OpportunityClusterSummary } from '@/shared/types/opportunity';

describe('parseCount', () => {
  it('解析妙手的粗桶与单位字符串', () => {
    expect(parseCount('< 10')).toBe(5);
    expect(parseCount('<100')).toBe(50);
    expect(parseCount('1.2k')).toBe(1200);
    expect(parseCount('3w')).toBe(30000);
    expect(parseCount('1,234')).toBe(1234);
    expect(parseCount('195')).toBe(195);
  });
  it('非法值返回 0', () => {
    expect(parseCount(null)).toBe(0);
    expect(parseCount('')).toBe(0);
    expect(parseCount('abc')).toBe(0);
  });
});

describe('minMax', () => {
  it('正常归一化', () => {
    expect(minMax([10, 20, 30])).toEqual([0, 0.5, 1]);
  });
  it('零方差返回中性 0.5', () => {
    expect(minMax([5, 5, 5])).toEqual([0.5, 0.5, 0.5]);
  });
  it('空数组返回空', () => {
    expect(minMax([])).toEqual([]);
  });
});

describe('interleaveByOpportunityType', () => {
  const brief = (id: string, opportunityType?: 'PRODUCT' | 'KEYWORD'): OpportunityBrief => ({
    id,
    title: id,
    keywords: '',
    site: 'MX',
    cat: 'c',
    ...(opportunityType ? { opportunityType } : {}),
  });

  const cluster = (
    rep: string,
    memberIds: string[],
    priority: number,
  ): OpportunityClusterSummary => ({
    id: 0,
    rep,
    keywords: [],
    opportunityCount: memberIds.length,
    searchVolumeSum: 0,
    competitorAvg: 0,
    videoPvAvg: 0,
    hotRatio: 0,
    freshness: 0,
    delta7d: null,
    priority,
    memberIds,
  });

  it('商品簇与关键词簇交错，商品簇不再被挤到队尾', () => {
    const rows = [brief('k1'), brief('k2'), brief('k3'), brief('p1', 'PRODUCT')];
    const clusters = [
      cluster('K1', ['k1'], 90),
      cluster('K2', ['k2'], 80),
      cluster('K3', ['k3'], 70),
      cluster('P1', ['p1'], 10),
    ];
    expect(interleaveByOpportunityType(clusters, rows).map((item) => item.rep)).toEqual([
      'K1',
      'P1',
      'K2',
      'K3',
    ]);
  });

  it('只有关键词簇时保持原有优先级顺序', () => {
    const rows = [brief('k1'), brief('k2')];
    const clusters = [cluster('K1', ['k1'], 90), cluster('K2', ['k2'], 80)];
    expect(interleaveByOpportunityType(clusters, rows).map((item) => item.rep)).toEqual([
      'K1',
      'K2',
    ]);
  });
});
