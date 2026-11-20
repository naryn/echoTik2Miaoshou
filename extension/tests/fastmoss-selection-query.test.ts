import { describe, expect, it } from 'vitest';
import { buildReplayUrl, type CapturedApiCall } from '@/modules/fastmoss/adapter';

describe('FastMoss 墨西哥跨境居家日用选品查询', () => {
  it('新品榜携带 MX、居家日用、跨境和显式近7天窗口', () => {
    const template: CapturedApiCall = {
      method: 'GET',
      url: 'https://www.fastmoss.com/api/goods/newProduct?rank_type=11&page=1&pagesize=10&order=1%2C2',
      at: 'test',
    };
    const replay = buildReplayUrl(template, 2, 10, {
      source: 'FASTMOSS',
      region: 'MX',
      categoryId: '10',
      sellerType: 'cross-border',
      rankingVariant: 'news-burst',
      period: { type: 'daily', startDate: '2026-11-09', endDate: '2026-11-16' },
      startRank: 1,
      limit: 50,
    });
    const url = new URL(replay.path, 'https://www.fastmoss.com');

    expect(url.pathname).toBe('/api/goods/newProduct');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('region')).toBe('MX');
    expect(url.searchParams.get('l1_cid')).toBe('10');
    expect(url.searchParams.get('seller_type')).toBe('2');
    expect(url.searchParams.get('is_cross_border')).toBe('1');
    expect(url.searchParams.get('start_date')).toBe('2026-11-09');
    expect(url.searchParams.get('end_date')).toBe('2026-11-16');
  });
});
