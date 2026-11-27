/**
 * FastMoss 商品详情页深度验证解析单测（真实接口结构）
 */
import { describe, expect, it } from 'vitest';
import {
  extractShopId,
  hasUsableDetailSignal,
  normalizeDetailSignals,
  parseDetailTarget,
} from '@/modules/fastmoss/detail';

describe('parseDetailTarget', () => {
  it('解析真实详情链接 /zh/e-commerce/detail/{id}', () => {
    expect(parseDetailTarget('https://www.fastmoss.com/zh/e-commerce/detail/1737775729109665378').productId)
      .toBe('1737775729109665378');
  });

  it('解析纯商品 ID', () => {
    expect(parseDetailTarget('90000123').productId).toBe('90000123');
  });

  it('非法输入抛错', () => {
    expect(() => parseDetailTarget('abc')).toThrow();
  });
});

describe('extractShopId', () => {
  it('从 base 响应读取 shop.seller_id', () => {
    const shopId = extractShopId([
      {
        url: 'https://www.fastmoss.com/api/goods/v3/base?product_id=1738542257916184488',
        fullBody: { code: 200, data: { shop: { seller_id: '8655917922747647912' } } },
      },
    ]);

    expect(shopId).toBe('8655917922747647912');
  });

  it('兼容 product.seller_id 结构', () => {
    const shopId = extractShopId([
      {
        url: 'https://www.fastmoss.com/api/goods/v3/baseInfo?product_id=1',
        fullBody: { code: 200, data: { product: { seller_id: '7496098610930092618' } } },
      },
    ]);

    expect(shopId).toBe('7496098610930092618');
  });

  it('没有店铺字段时返回 undefined', () => {
    expect(
      extractShopId([
        {
          url: 'https://www.fastmoss.com/api/goods/v3/base?product_id=1',
          fullBody: { code: 200, data: { product: { title: '无店铺' } } },
        },
      ]),
    ).toBeUndefined();
  });
});

describe('normalizeDetailSignals', () => {
  it('近7天响应覆盖页面初始的近28天响应', () => {
    const signal = normalizeDetailSignals(
      [
        {
          url: 'https://www.fastmoss.com/api/goods/v3/overview?d_type=28',
          fullBody: { data: { overview: { sold_count: 999 }, chart_list: [{ sold_count: 999 }] } },
        },
        {
          url: 'https://www.fastmoss.com/api/goods/v3/overview?d_type=7',
          fullBody: { data: { overview: { sold_count: 137 }, chart_list: [{ sold_count: 137 }] } },
        },
      ],
      '900000',
      'MX',
    );
    expect(signal.seven_day_sales).toBe(137);
    expect(signal.sales_series).toEqual([137]);
  });

  it('合并 baseInfo/overview/author 三个真实接口为深度验证信号', () => {
    const signal = normalizeDetailSignals(
      [
        {
          url: 'https://www.fastmoss.com/api/goods/v3/baseInfo',
          fullBody: {
            code: 200,
            data: { product: { launch_time: 1790857055, review_count: 4593, region: 'VN' } },
          },
        },
        {
          url: 'https://www.fastmoss.com/api/goods/v3/overview',
          fullBody: {
            code: 200,
            data: {
              overview: { sold_count: 86836, author_count: 1228 },
              marketing_strategy: {
                transaction_channels: [
                  { name: '商品卡', percentage: '97.08%', sold_count: 84298 },
                  { name: '达人带货', percentage: '2.92%', sold_count: 2538 },
                ],
              },
              chart_list: [
                { dt: '2026-10-16', sold_count: 1579, inc_author_count: 50 },
                { dt: '2026-10-17', sold_count: 3300, inc_author_count: 60 },
                { dt: '2026-10-18', sold_count: 4082, inc_author_count: 80 },
                { dt: '2026-10-19', sold_count: 5655, inc_author_count: 80 },
                { dt: '2026-10-20', sold_count: 9280, inc_author_count: 98 },
                { dt: '2026-10-21', sold_count: 10960, inc_author_count: 80 },
                { dt: '2026-10-22', sold_count: 17021, inc_author_count: 77 },
              ],
            },
          },
        },
        {
          url: 'https://www.fastmoss.com/api/goods/v3/author',
          fullBody: {
            code: 200,
            data: {
              list: [
                { uid: 'a1', sold_count: 9726 },
                { uid: 'a2', sold_count: 9283 },
                { uid: 'a3', sold_count: 3500 },
                { uid: 'a4', sold_count: 2000 },
              ],
            },
          },
        },
      ],
      '900001',
      'VN',
    );

    expect(signal.external_product_id).toBe('900001');
    expect(signal.region).toBe('VN');
    expect(signal.author_count).toBe(1228);
    expect(signal.seven_day_sales).toBe(86836);
    expect(signal.product_card_share).toBe(97.08);
    // 近 7 天销量曲线（时间正序）
    expect(signal.sales_series).toEqual([1579, 3300, 4082, 5655, 9280, 10960, 17021]);
    // TOP1 占比 = 9726 / 86836 ≈ 11.20%
    expect(signal.top1_author_share).toBeCloseTo(11.2, 1);
    // TOP3 占比 = (9726 + 9283 + 3500) / 86836 ≈ 25.92%
    expect(signal.top3_author_share).toBeCloseTo(25.92, 1);
    // 达人采纳增长 = 50+60+80+80+98+80+77 = 525
    expect(signal.author_adoption_growth).toBe(525);
    // 上架时间 unix → 服务端可解析字符串，存进 raw_excerpt 顶层
    expect(signal.raw_excerpt?.launch_time).toBe('2026-10-01 12:17:35');
    expect(signal.raw_excerpt?.review_count).toBe(4593);
    expect(hasUsableDetailSignal(signal)).toBe(true);
  });

  it('无有效字段时 hasUsableDetailSignal 为 false', () => {
    const signal = normalizeDetailSignals(
      [{ url: 'https://www.fastmoss.com/api/info/pagerInfo', fullBody: { data: { foo: 1 } } }],
      '900002',
      'US',
    );
    expect(hasUsableDetailSignal(signal)).toBe(false);
  });
});
