/**
 * FastMoss 榜单归一化选品字段单测：增速 / 达人数 / 上架时间 / 达人销量拆分
 */
import { describe, expect, it } from 'vitest';
import { normalizeFastMossItem, readCrossBorderFlag } from '@/modules/fastmoss/normalize';

describe('normalizeFastMossItem 选品信号字段', () => {
  it('保留增速/达人数/上架时间到 metrics 与 raw_excerpt', () => {
    const entry = normalizeFastMossItem(
      {
        product_id: '900001',
        title: '测试商品',
        sold_count: 1580,
        sold_count_inc_rate: '4.57%',
        author_count: 112,
        total_author_count: 723,
        launch_time: '2026-08-07 07:31:59',
      },
      'US',
      1,
    );

    expect(entry.metrics).toMatchObject({
      sold_count_inc_rate: 4.57,
      author_count: 112,
      total_author_count: 723,
      launch_time: '2026-08-07 07:31:59',
    });
    expect(entry.raw_excerpt?.launch_time).toBe('2026-08-07 07:31:59');
  });

  it('兼容 ctime 作为上架时间', () => {
    const entry = normalizeFastMossItem(
      { product_id: '900002', ctime: '2026-08-07 07:31:59' },
      'US',
      1,
    );
    expect(entry.metrics?.launch_time).toBe('2026-08-07 07:31:59');
  });

  it('从 video_list 计算 TOP1/TOP3 达人销量占比', () => {
    const entry = normalizeFastMossItem(
      {
        product_id: '900003',
        sold_count: 204,
        video_list: [
          { author_uid: 'A', sold_count: 100 },
          { author_uid: 'A', sold_count: 50 },
          { author_uid: 'B', sold_count: 40 },
          { author_uid: 'C', sold_count: 10 },
        ],
      },
      'US',
      1,
    );

    // A=150 / B=40 / C=10，合计 200：TOP1=75%，TOP3=100%
    expect(entry.metrics?.top1_author_share).toBeCloseTo(75, 5);
    expect(entry.metrics?.top3_author_share).toBeCloseTo(100, 5);
  });

  it('无 video_list 时不产出达人占比字段', () => {
    const entry = normalizeFastMossItem({ product_id: '900004', sold_count: 10 }, 'US', 1);
    expect(entry.metrics?.top1_author_share).toBeUndefined();
    expect(entry.metrics?.top3_author_share).toBeUndefined();
  });

  it('跨境标记写死为 1，并兼容嵌套 shop_info', () => {
    expect(readCrossBorderFlag({ is_cross_border: '1' })).toBe(true);
    expect(readCrossBorderFlag({ is_cross_border: '0' })).toBe(false);
    expect(readCrossBorderFlag({ shop_info: { is_cross_border: 1 } })).toBe(true);
    expect(readCrossBorderFlag({ product_id: '900005' })).toBeUndefined();

    const entry = normalizeFastMossItem(
      { product_id: '900005', is_cross_border: '0', shop_info: { seller_id: '700001', name: '本土小店' } },
      'MX',
      1,
    );
    expect(entry.raw_excerpt?.is_cross_border).toBe('0');
    expect(entry.shop).toEqual({ id: '700001', name: '本土小店' });
  });
});
