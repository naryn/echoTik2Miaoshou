/**
 * FastMoss 店铺类型解析单测：沿商品详情页关联店铺查询类型并缓存
 */
import { describe, expect, it } from 'vitest';
import {
  buildShopDetailUrl,
  createShopTypeResolver,
  isCrossBoardShopType,
  shopTypeLabel,
  type ShopTypeFetcher,
} from '@/modules/fastmoss/shop-type';

/** 记录请求路径的假 fetcher */
function fakeFetcher(
  handler: (path: string) => unknown,
  paths: string[] = [],
): ShopTypeFetcher {
  return async (path) => {
    paths.push(path);
    return handler(path);
  };
}

describe('FastMoss 店铺类型解析', () => {
  it('跨境店类型写死为 3', () => {
    expect(isCrossBoardShopType(3)).toBe(true);
    expect(isCrossBoardShopType('3')).toBe(true);
    expect(isCrossBoardShopType(2)).toBe(false);
    expect(isCrossBoardShopType(1)).toBe(false);
    expect(isCrossBoardShopType(undefined)).toBe(false);
  });

  it('店铺类型文案与详情页链接', () => {
    expect(shopTypeLabel(1)).toBe('全托管店');
    expect(shopTypeLabel(2)).toBe('本土店');
    expect(shopTypeLabel(3)).toBe('跨境店');
    expect(shopTypeLabel(undefined)).toBe('未知');
    expect(buildShopDetailUrl('700001')).toBe(
      'https://www.fastmoss.com/zh/shop-marketing/detail/700001',
    );
  });

  it('商品 → 详情页关联店铺 → 店铺类型', async () => {
    const paths: string[] = [];
    const fetcher = fakeFetcher((path) => {
      if (path.startsWith('/api/goods/v3/base')) {
        return {
          code: 200,
          data: { shop: { seller_id: '700001', name: '跨境小店', region: 'MX' } },
        };
      }
      return {
        code: 200,
        data: {
          seller_id: '700001',
          shop_name: '跨境小店',
          region: 'MX',
          is_cross_board: 3,
        },
      };
    }, paths);

    const resolver = createShopTypeResolver(fetcher, {});
    const info = await resolver.resolveProduct('900001');

    expect(info?.shop_id).toBe('700001');
    expect(info?.seller_type).toBe(3);
    expect(isCrossBoardShopType(info?.seller_type)).toBe(true);
    expect(paths).toEqual([
      '/api/goods/v3/base?product_id=900001',
      '/api/shop/v3/base?id=700001',
    ]);
    expect(resolver.snapshot().changed).toBe(true);
    expect(resolver.snapshot().cache['700001']?.seller_type).toBe(3);
    expect(resolver.snapshot().productCache['900001']?.seller_type).toBe(3);
    expect(resolver.snapshot().productChanged).toBe(true);
  });

  it('商品库命中后不再访问详情页和店铺详情', async () => {
    const paths: string[] = [];
    const fetcher = fakeFetcher(() => {
      throw new Error('命中商品库时不应发起请求');
    }, paths);
    const resolver = createShopTypeResolver(fetcher, {}, {
      initialProductCache: {
        '900009': {
          product_id: '900009',
          shop_id: '700009',
          shop_name: '已缓存小店',
          region: 'MX',
          seller_type: 3,
          updated_at: '2026-11-27T00:00:00.000Z',
        },
      },
    });

    const info = await resolver.resolveProduct('900009');

    expect(info?.shop_id).toBe('700009');
    expect(info?.seller_type).toBe(3);
    expect(paths).toEqual([]);
  });

  it('同一商品第二次解析直接命中商品库', async () => {
    const paths: string[] = [];
    const fetcher = fakeFetcher((path) => {
      if (path.startsWith('/api/goods/v3/base')) {
        return {
          code: 200,
          data: { shop: { seller_id: '700001', name: '跨境小店', region: 'MX' } },
        };
      }
      return {
        code: 200,
        data: {
          seller_id: '700001',
          shop_name: '跨境小店',
          region: 'MX',
          is_cross_board: 3,
        },
      };
    }, paths);
    const resolver = createShopTypeResolver(fetcher, {});

    await resolver.resolveProduct('900001');
    const firstRound = paths.length;
    const second = await resolver.resolveProduct('900001');

    expect(second?.seller_type).toBe(3);
    expect(paths.length).toBe(firstRound);
  });

  it('同一店铺只查询一次，缓存命中后不再请求', async () => {
    const paths: string[] = [];
    const fetcher = fakeFetcher((path) => {
      if (path.startsWith('/api/goods/v3/base')) {
        return { code: 200, data: { shop: { seller_id: '700001' } } };
      }
      return { code: 200, data: { seller_id: '700001', is_cross_board: 2 } };
    }, paths);

    const resolver = createShopTypeResolver(fetcher, {});
    const first = await resolver.resolveProduct('900001');
    const second = await resolver.resolveProduct('900002');

    expect(first?.seller_type).toBe(2);
    expect(second?.seller_type).toBe(2);
    expect(paths.filter((path) => path.startsWith('/api/shop/v3/base'))).toHaveLength(1);
  });

  it('已有缓存时直接返回，不发请求', async () => {
    const paths: string[] = [];
    const fetcher = fakeFetcher(() => {
      throw new Error('should not fetch');
    }, paths);

    const resolver = createShopTypeResolver(fetcher, {
      '700001': {
        shop_id: '700001',
        shop_name: '缓存小店',
        seller_type: 3,
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    });

    const info = await resolver.resolveShop('700001');

    expect(info?.seller_type).toBe(3);
    expect(paths).toEqual([]);
  });

  it('命中风控后停止后续解析', async () => {
    const paths: string[] = [];
    const fetcher = fakeFetcher(() => ({ code: 'MSG_SAFE_0001', data: {} }), paths);
    const resolver = createShopTypeResolver(fetcher, {});

    const first = await resolver.resolveProduct('900001');
    const second = await resolver.resolveProduct('900002');

    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(resolver.isBlocked()).toBe(true);
    expect(paths).toHaveLength(1);
  });
});
