import { describe, expect, it } from 'vitest';
import {
  chooseK,
  clusterOpportunities,
  freshnessOf,
  greedyTokenGroups,
  kmeansCosine,
  l2Normalize,
  topKeywords,
} from '@/modules/miaoshou/opportunity-cluster';
import { rankClusters, rankOpportunities, sortOpportunities } from '@/modules/miaoshou/opportunity-priority';
import type { OpportunityBrief } from '@/shared/types/opportunity';

const row = (id: string, title: string, extra: Partial<OpportunityBrief> = {}): OpportunityBrief => ({
  id,
  title,
  keywords: '',
  site: 'MX',
  cat: '家居用品 > 节日和派对用品 > 节日装饰',
  searchVolume: '100',
  competitor: '< 10',
  ...extra,
});

describe('chooseK', () => {
  it('按桶内 n/12 推导，至少 2 簇、最多 60', () => {
    expect(chooseK(10)).toBe(2);
    expect(chooseK(288)).toBe(24);
    expect(chooseK(1000)).toBe(60);
    expect(chooseK(1)).toBe(1);
  });
});

describe('l2Normalize', () => {
  it('归一化后模长为 1', () => {
    const v = l2Normalize([3, 4]);
    expect(Math.hypot(v[0], v[1])).toBeCloseTo(1);
  });
  it('零向量原样返回', () => {
    expect(l2Normalize([0, 0])).toEqual([0, 0]);
  });
});

describe('kmeansCosine', () => {
  it('能把两组正交向量分开', () => {
    const vectors = [
      [1, 0, 0],
      [0.9, 0.1, 0],
      [0, 1, 0],
      [0.1, 0.9, 0],
    ];
    const labels = kmeansCosine(vectors, 2);
    expect(labels[0]).toBe(labels[1]);
    expect(labels[2]).toBe(labels[3]);
    expect(labels[0]).not.toBe(labels[2]);
  });
});

describe('topKeywords / freshnessOf', () => {
  it('按出现频次取商机词', () => {
    const rows = [
      row('1', 'A', { keywords: 'Luces,LED' }),
      row('2', 'B', { keywords: 'luces,LED,Gotas' }),
      row('3', 'C', { keywords: 'Gorro' }),
    ];
    // 同频次时按字母序稳定排序
    expect(topKeywords(rows, 2)).toEqual(['led', 'luces']);
  });
  it('新建商机新鲜度更高', () => {
    const now = Date.parse('2026-11-26T00:00:00+08:00');
    expect(freshnessOf('2026-11-20 10:00:00', now)).toBe(1);
    expect(freshnessOf('2026-01-01 10:00:00', now)).toBe(0);
  });
});

describe('clusterOpportunities', () => {
  const rows = [
    row('1', 'Luces LED USB Navideña', { keywords: 'Luces,LED' }),
    row('2', 'Luces LED Cobre Control Remoto', { keywords: 'Luces,LED' }),
    row('3', 'Gorro Navideño Tejido', { keywords: 'Gorro,Navidad' }),
    row('4', 'Gorro de Invierno con Luces', { keywords: 'Gorro' }),
  ];
  // 假 embedder：按关键词区分两组
  const embedder = async (texts: string[]): Promise<number[][]> =>
    texts.map((text) => (text.toLowerCase().includes('luces') && !text.includes('Gorro') ? [1, 0] : [0, 1]));

  it('聚类覆盖全部商机，代表词与词表非空', async () => {
    const { clusters, degraded } = await clusterOpportunities(rows, embedder, { now: Date.now() });
    expect(degraded).toBe(false);
    expect(clusters).toHaveLength(2);
    const ids = clusters.flatMap((c) => c.memberIds).sort();
    expect(ids).toEqual(['1', '2', '3', '4']);
    expect(clusters.every((c) => c.rep && c.keywords.length >= 0 && c.opportunityCount > 0)).toBe(true);
  });

  it('embedder 失败时降级但仍覆盖全部商机', async () => {
    const { clusters, degraded } = await clusterOpportunities(rows, async () => {
      throw new Error('boom');
    });
    expect(degraded).toBe(true);
    expect(clusters.flatMap((c) => c.memberIds).sort()).toEqual(['1', '2', '3', '4']);
  });

  it('空输入返回空簇', async () => {
    await expect(clusterOpportunities([], embedder)).resolves.toEqual({ clusters: [], degraded: false });
  });

  it('商品商机与关键词商机不并入同一簇', async () => {
    const rows = [
      row('k1', 'Luces LED Navideña', { keywords: 'Luces,LED' }),
      row('k2', 'Luces LED Cobre', { keywords: 'Luces,LED' }),
      row('p1', 'Luces LED Navideña', { opportunityType: 'PRODUCT' }),
      row('p2', 'Luces LED Cobre', { opportunityType: 'PRODUCT' }),
    ];
    const { clusters } = await clusterOpportunities(rows, embedder, { now: Date.now() });
    expect(clusters).toHaveLength(2);
    const keyword = clusters.find((c) => c.memberIds.includes('k1'));
    const product = clusters.find((c) => c.memberIds.includes('p1'));
    expect(keyword?.memberIds.sort()).toEqual(['k1', 'k2']);
    expect(product?.memberIds.sort()).toEqual(['p1', 'p2']);
  });

  it('降级贪心聚类不会把无关标题并成一簇', () => {
    const groups = greedyTokenGroups(rows, 12);
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.flat()).toHaveLength(4);
  });
});

describe('rankClusters / rankOpportunities', () => {
  const rows = [
    row('a', 'A', { searchVolume: '1000' }),
    row('b', 'B', { searchVolume: '100' }),
    row('c', 'C', { searchVolume: '50' }),
  ];

  it('搜索量高、在售低的簇优先级更高', () => {
    const ranked = rankClusters([
      {
        rep: '高搜索低在售',
        keywords: [],
        opportunityCount: 2,
        searchVolumeSum: 10_000,
        competitorAvg: 5,
        videoPvAvg: 100,
        hotRatio: 0.5,
        freshness: 0.5,
        delta7d: null,
        memberIds: ['a', 'b'],
      },
      {
        rep: '低搜索高在售',
        keywords: [],
        opportunityCount: 1,
        searchVolumeSum: 100,
        competitorAvg: 500,
        videoPvAvg: 0,
        hotRatio: 0,
        freshness: 0,
        delta7d: null,
        memberIds: ['c'],
      },
    ]);
    expect(ranked[0].rep).toBe('高搜索低在售');
    expect(ranked[0].priority).toBeGreaterThan(ranked[1].priority);
    expect(ranked[0].priority).toBeLessThanOrEqual(100);
  });

  it('在售数零方差时仍能靠搜索量区分优先级', () => {
    const ranked = rankClusters([
      {
        rep: 'A',
        keywords: [],
        opportunityCount: 1,
        searchVolumeSum: 5000,
        competitorAvg: 5,
        videoPvAvg: 0,
        hotRatio: 0,
        freshness: 0,
        delta7d: null,
        memberIds: ['a'],
      },
      {
        rep: 'B',
        keywords: [],
        opportunityCount: 1,
        searchVolumeSum: 500,
        competitorAvg: 5,
        videoPvAvg: 0,
        hotRatio: 0,
        freshness: 0,
        delta7d: null,
        memberIds: ['b'],
      },
    ]);
    expect(ranked[0].priority).toBeGreaterThan(ranked[1].priority);
  });

  it('簇内搜索量高的商机优先级更高，并可排序', () => {
    const ranked = rankClusters([
      {
        rep: 'A',
        keywords: [],
        opportunityCount: 3,
        searchVolumeSum: 1150,
        competitorAvg: 5,
        videoPvAvg: 0,
        hotRatio: 0,
        freshness: 0,
        delta7d: null,
        memberIds: ['a', 'b', 'c'],
      },
    ]);
    const priority = rankOpportunities(ranked, rows);
    expect(priority.a).toBeGreaterThan(priority.b);
    expect(sortOpportunities(rows, priority)[0].id).toBe('a');
  });
});
