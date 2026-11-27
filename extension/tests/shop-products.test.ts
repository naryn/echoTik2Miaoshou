import { describe, expect, it } from 'vitest';
import {
  countStatuses,
  fetchItemStatusCounts,
  fetchShopProducts,
  mergeShopProducts,
  onsaleProducts,
  shouldResync,
} from '@/modules/miaoshou/shop-products';
import { normalizeShopItemRow, type FetchLike } from '@/modules/miaoshou/opportunity-api';
import type { ShopProduct } from '@/shared/types/opportunity';

/** 假 fetch：记录请求体并按页返回 itemList */
function pagedFetch(pages: Record<string, unknown>, total: number): { impl: FetchLike; bodies: string[] } {
  const bodies: string[] = [];
  const impl: FetchLike = async (_url, init) => {
    const body = String(init?.body ?? '');
    bodies.push(body);
    const pageNo = Number(new URLSearchParams(body).get('pageNo') ?? '1');
    return {
      ok: true,
      status: 200,
      json: async () => ({ itemList: pages[String(pageNo)] ?? [], total }),
    };
  };
  return { impl, bodies };
}

const rawItem = (id: string, status = 'onsale') => ({
  itemId: `m-${id}`,
  platformItemId: id,
  shopId: '20060318',
  site: 'MX',
  status,
  platformStatus: '4',
  title: `Luces LED ${id}`,
  cid: '600009',
  breadcrumb: 'Hogar>Fiestas>Decoraciones',
  originalPrice: '100.00',
  salePrice: null,
  stock: '20',
  skuCount: '2',
  gmtPlatformModified: '2026-11-26 02:07:34',
});

describe('fetchShopProducts', () => {
  it('使用 pageNo 分页并在达到 total 后终止', async () => {
    const { impl, bodies } = pagedFetch(
      { '1': [rawItem('1'), rawItem('2')], '2': [rawItem('3')] },
      3,
    );
    const items = await fetchShopProducts(20060318, 'MX', { fetchImpl: impl });
    expect(items.map((i) => i.platform_item_id)).toEqual(['1', '2', '3']);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toContain('pageNo=2');
    expect(bodies[0]).toContain('shopId%5B0%5D=20060318');
    expect(bodies[0]).not.toContain('status=');
  });

  it('同商品重复返回时按 platformItemId 去重', async () => {
    const { impl } = pagedFetch({ '1': [rawItem('1')], '2': [rawItem('1')] }, 1);
    const items = await fetchShopProducts(1, 'MX', { fetchImpl: impl });
    expect(items).toHaveLength(1);
  });
});

describe('normalizeShopItemRow', () => {
  it('映射字段并以 status 判定可提报', () => {
    const item = normalizeShopItemRow(rawItem('9'), 'MX', 123);
    expect(item.id).toBe('20060318:9');
    expect(item.title_norm).toBe('luces led 9');
    expect(item.status).toBe('onsale');
    expect(item.price).toBe('100.00');
    expect(item.synced_at).toBe(123);
  });
  it('未知状态按 deleted 处理', () => {
    const item = normalizeShopItemRow(rawItem('9', 'weird'), 'MX', 1);
    expect(item.status).toBe('deleted');
  });
});

describe('fetchItemStatusCounts', () => {
  it('解析 itemStatusCntMap', async () => {
    const impl: FetchLike = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: 'success', data: { itemStatusCntMap: { onsale: 82, deleted: 5 } } }),
    });
    await expect(fetchItemStatusCounts(1, { fetchImpl: impl })).resolves.toEqual({
      onsale: 82,
      deleted: 5,
    });
  });
});

describe('shouldResync', () => {
  it('6 小时内且计数一致则跳过', () => {
    const now = Date.now();
    expect(shouldResync({ onsale: 82 }, { onsale: 82, deleted: 5 }, now - 3_600_000, now)).toBe(false);
  });
  it('活动状态计数变化需要同步', () => {
    expect(shouldResync({ onsale: 82 }, { onsale: 80 }, Date.now(), Date.now())).toBe(true);
  });
  it('超过 6 小时需要同步', () => {
    const now = Date.now();
    expect(shouldResync({ onsale: 82 }, { onsale: 82 }, now - 7 * 3_600_000, now)).toBe(true);
  });
  it('从未同步过需要同步', () => {
    expect(shouldResync(null, { onsale: 1 }, null, Date.now())).toBe(true);
  });
});

describe('mergeShopProducts', () => {
  const base: ShopProduct = {
    id: '1:a',
    shop_id: 1,
    platform_item_id: 'a',
    item_id: 'm',
    site: 'MX',
    title: 'A',
    title_norm: 'a',
    status: 'onsale',
    platform_status: '4',
    cid: '1',
    breadcrumb: '',
    price: '',
    stock: '',
    pic_url: '',
    sku_count: '',
    has_submit_opportunity: false,
    gmt_platform_modified: '',
    synced_at: 1,
  };
  const other = { ...base, id: '1:b', platform_item_id: 'b' };

  it('本次未返回的旧商品标记 deleted', () => {
    const merged = mergeShopProducts([base, other], [base], 2);
    const b = merged.find((item) => item.platform_item_id === 'b');
    expect(b?.status).toBe('deleted');
    expect(merged.find((item) => item.platform_item_id === 'a')?.synced_at).toBe(1);
  });

  it('统计与在售过滤', () => {
    const merged = mergeShopProducts([base, other], [base], 2);
    expect(countStatuses(merged)).toEqual({ onsale: 1, deleted: 1 });
    expect(onsaleProducts(merged)).toHaveLength(1);
  });
});
