/**
 * FastMoss 店铺抓取单元测试：链接解析、排序参数、分页响应提取与商品归一化
 */
import { describe, expect, it } from 'vitest';
import {
  buildShopGoodsPath,
  buildTikTokProductUrl,
  extractShopGoodsPage,
  isOnSale,
  normalizeShopItem,
  normalizeShopTargets,
  parseShopTarget,
  shopSortOrder,
} from '@/modules/fastmoss/shop';

describe('parseShopTarget', () => {
  it('解析带语言前缀的店铺链接', () => {
    expect(parseShopTarget('https://www.fastmoss.com/zh/shop-marketing/detail/8648709367591569325')).toEqual({
      shopId: '8648709367591569325',
      shopUrl: 'https://www.fastmoss.com/zh/shop-marketing/detail/8648709367591569325',
    });
  });

  it('支持直接输入店铺 ID', () => {
    expect(parseShopTarget('8648709367591569325').shopId).toBe('8648709367591569325');
  });

  it('无法识别时给出明确错误', () => {
    expect(() => parseShopTarget('https://www.fastmoss.com/zh/e-commerce/detail/1')).toThrow('无法识别店铺 ID');
  });
});

describe('normalizeShopTargets', () => {
  const shopA = 'https://www.fastmoss.com/zh/shop-marketing/detail/8648709367591569325';
  const shopB = '7123456789012345678';

  it('按勾选顺序保留店铺，重复链接只保留一次', () => {
    const targets = normalizeShopTargets([shopA, shopB, shopA, '8648709367591569325']);
    expect(targets.map((t) => t.shopId)).toEqual(['8648709367591569325', '7123456789012345678']);
    expect(targets[1]!.shopUrl).toBe('https://www.fastmoss.com/zh/shop-marketing/detail/7123456789012345678');
  });

  it('空列表返回空数组', () => {
    expect(normalizeShopTargets([])).toEqual([]);
  });

  it('任一链接无法识别时直接报错', () => {
    expect(() => normalizeShopTargets([shopA, 'https://www.fastmoss.com/zh/e-commerce/detail/1'])).toThrow(
      '无法识别店铺 ID',
    );
  });
});

describe('shop sort and path', () => {
  it('默认销售额降序，并支持销量/上架时间', () => {
    expect(shopSortOrder('sale_amount')).toBe('2,2');
    expect(shopSortOrder('sold_count')).toBe('1,2');
    expect(shopSortOrder('listed_at')).toBe('3,2');
  });

  it('分页路径固定上架中状态与全部时间统计', () => {
    const path = buildShopGoodsPath('8648709367591569325', 2, 10, 'sale_amount');
    const query = new URL(`https://www.fastmoss.com${path}`).searchParams;
    expect(query.get('id')).toBe('8648709367591569325');
    expect(query.get('page')).toBe('2');
    expect(query.get('pagesize')).toBe('10');
    expect(query.get('d_type')).toBe('7');
    expect(query.get('date_type')).toBe('-1');
    expect(query.get('order')).toBe('2,2');
  });
});

describe('extractShopGoodsPage', () => {
  it('读取 data.product_list 与 total_cnt', () => {
    const page = extractShopGoodsPage({
      code: 200,
      data: {
        total_cnt: 121,
        product_list: [{ product_id: '1733256158916085677', off_shelves: 0 }],
      },
    });
    expect(page.total).toBe(121);
    expect(page.items).toHaveLength(1);
  });

  it('缺失字段时返回空列表', () => {
    expect(extractShopGoodsPage({ code: 200 })).toEqual({ items: [], total: null });
  });
});

describe('normalizeShopItem', () => {
  const item = {
    product_id: '1733256158916085677',
    title: 'Christmas Hanging Decoration',
    img: 'https://cdn.example.com/a.webp',
    region: 'MX',
    price: 'MX$23.83 - 187.01',
    currency: 'MXN',
    ctime: '2025-12-13 18:04:07',
    ctimestamp: 1765620247,
    category_name: ['居家日用'],
    sold_count: 3280,
    sale_amount: 99619.6,
    off_shelves: 0,
    shop_name: 'Favorite House',
    shop_info: { seller_id: '8648709367591569325', name: 'Favorite House' },
  };

  it('保留店铺、销量、销售额与上架时间，并生成 TikTok 详情链接', () => {
    const entry = normalizeShopItem(item, 'MX', 7);
    expect(entry.external_product_id).toBe('1733256158916085677');
    expect(entry.shop).toEqual({ id: '8648709367591569325', name: 'Favorite House' });
    expect(entry.sales?.value).toBe(3280);
    expect(entry.gmv?.value).toBeCloseTo(99619.6);
    expect(entry.detail_url).toBe(buildTikTokProductUrl('1733256158916085677'));
    expect(entry.raw_excerpt).toMatchObject({
      ctime: '2025-12-13 18:04:07',
      sold_count: 3280,
      sale_amount: 99619.6,
    });
    expect(entry.rank_position).toBe(7);
  });

  it('识别下架商品', () => {
    expect(isOnSale(item)).toBe(true);
    expect(isOnSale({ ...item, off_shelves: 1 })).toBe(false);
  });
});
