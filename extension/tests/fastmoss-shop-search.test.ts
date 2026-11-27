/**
 * FastMoss 类目商家搜索单元测试：路径构造、分页解析、商家归一化与类目解析
 */
import { describe, expect, it } from 'vitest';
import {
  buildShopCategoryPath,
  buildShopSearchPath,
  clampShopSearchPages,
  describeShopSearchPayload,
  extractShopCategories,
  extractShopCategoryTree,
  extractShopSearchPage,
  normalizeShopSearchItem,
  SHOP_SEARCH_MAX_PAGES,
  SHOP_SEARCH_PAGE_SIZE,
} from '@/modules/fastmoss/shop-search';

describe('buildShopSearchPath', () => {
  it('固定销量降序与单页条数，并携带站点/店铺类型/类目', () => {
    const path = buildShopSearchPath({
      page: 2,
      region: 'mx',
      sellerType: 2,
      l1CategoryId: '10',
    });
    const query = new URL(`https://www.fastmoss.com${path}`).searchParams;
    expect(path.startsWith('/api/shop/v3/search?')).toBe(true);
    expect(query.get('page')).toBe('2');
    expect(query.get('pagesize')).toBe(String(SHOP_SEARCH_PAGE_SIZE));
    expect(query.get('order')).toBe('1,2');
    expect(query.get('region')).toBe('MX');
    expect(query.get('seller_type')).toBe('2');
    expect(query.get('l1_cid')).toBe('10');
  });
});

describe('buildShopCategoryPath', () => {
  it('使用站点参数请求一级类目', () => {
    const path = buildShopCategoryPath('mx');
    expect(path).toBe('/api/shop/V3/categoryInfo?region=MX');
  });
});

describe('clampShopSearchPages', () => {
  it('限制在 1 到上限页数之间', () => {
    expect(clampShopSearchPages(0)).toBe(1);
    expect(clampShopSearchPages(3.8)).toBe(3);
    expect(clampShopSearchPages(99)).toBe(SHOP_SEARCH_MAX_PAGES);
    expect(clampShopSearchPages(Number.NaN)).toBe(1);
  });
});

describe('normalizeShopSearchItem', () => {
  it('优先读取 shop_info 内的店铺名与类目，并兼容数字字符串', () => {
    const item = normalizeShopSearchItem(
      {
        seller_id: '8648709367591569325',
        region: 'mx',
        sold_count: '12800',
        on_sell_product_count: 42,
        shop_info: {
          name: 'Favorite House',
          category_name: '居家日用',
          avatar: 'https://s.500fd.com/avatar.png',
        },
      },
      'US',
    );
    expect(item).toEqual({
      shop_id: '8648709367591569325',
      shop_name: 'Favorite House',
      avatar: 'https://s.500fd.com/avatar.png',
      region: 'MX',
      seller_type: 2,
      category: '居家日用',
      sold_count: 12800,
      on_sell_product_count: 42,
    });
  });

  it('读取接口返回的店铺类型，缺失时用筛选值兜底', () => {
    expect(
      normalizeShopSearchItem({ seller_id: '7123456789012345678', seller_type: 1 }, 'MX', 2)
        ?.seller_type,
    ).toBe(1);
    expect(
      normalizeShopSearchItem({ seller_id: '7123456789012345678' }, 'MX', 1)?.seller_type,
    ).toBe(1);
  });

  it('头像缺失或非 http(s) 地址时置空', () => {
    expect(normalizeShopSearchItem({ seller_id: '7123456789012345678' }, 'MX')?.avatar).toBe('');
    expect(
      normalizeShopSearchItem(
        { seller_id: '7123456789012345678', shop_info: { avatar: 'data:image/png;base64,xx' } },
        'MX',
      )?.avatar,
    ).toBe('');
  });

  it('缺少店铺 ID 时返回 null', () => {
    expect(normalizeShopSearchItem({ shop_info: { name: 'X' } }, 'MX')).toBeNull();
  });

  it('缺少站点时回填请求站点，缺少店铺名时用 ID 兜底', () => {
    const item = normalizeShopSearchItem({ seller_id: '7123456789012345678' }, 'MX');
    expect(item?.region).toBe('MX');
    expect(item?.shop_name).toBe('店铺 7123456789012345678');
    expect(item?.sold_count).toBeNull();
  });
});

describe('extractShopSearchPage', () => {
  it('读取 data.list 与 data.total，并过滤无效条目', () => {
    const page = extractShopSearchPage(
      {
        data: {
          total: 312,
          list: [
            { seller_id: '8648709367591569325', shop_info: { name: 'A' } },
            { shop_info: { name: '无 ID' } },
            { seller_id: '7123456789012345678', shop_info: { name: 'B' } },
          ],
        },
      },
      'MX',
    );
    expect(page.total).toBe(312);
    expect(page.items.map((i) => i.shop_name)).toEqual(['A', 'B']);
  });

  it('兼容 total_cnt 与缺失 list', () => {
    expect(extractShopSearchPage({ data: { total_cnt: '50' } }, 'MX')).toEqual({
      items: [],
      total: 50,
    });
    expect(extractShopSearchPage({ code: 200 }, 'MX')).toEqual({ items: [], total: null });
  });
});

describe('describeShopSearchPayload', () => {
  it('非 JSON 响应保留开头片段，便于识别风控页或 404 HTML', () => {
    expect(describeShopSearchPayload('  <html>blocked</html>  ')).toBe('非 JSON 响应：<html>blocked</html>');
  });

  it('报告 code、data 字段、条数与首条字段', () => {
    const text = describeShopSearchPayload({
      code: 'MAG_AUTH_3011',
      data: { list: [{ seller_id: '123456', shop_info: {} }], total: 5000 },
    });
    expect(text).toContain('code=MAG_AUTH_3011');
    expect(text).toContain('条数=1');
    expect(text).toContain('seller_id');
  });

  it('缺少 list 时明确标注', () => {
    expect(describeShopSearchPayload({ code: 200, data: { total: 0 } })).toContain('条数=无 list');
  });

  it('兼容根层级 list 与非法响应', () => {
    expect(describeShopSearchPayload({ list: [] })).toContain('条数=0');
    expect(describeShopSearchPayload(null)).toBe('响应类型 null');
  });
});

describe('extractShopCategories', () => {
  it('读取 category[].c_code/c_name 并去重', () => {
    const categories = extractShopCategories({
      data: {
        category: [
          { c_code: '10', c_name: '居家日用', sub: [] },
          { c_code: '14', c_name: '美妆个护' },
          { c_code: '10', c_name: '重复类目' },
          { c_code: '', c_name: '缺 ID' },
        ],
      },
    });
    expect(categories).toEqual([
      { id: '10', name: '居家日用' },
      { id: '14', name: '美妆个护' },
    ]);
  });

  it('缺失 category 时返回空数组', () => {
    expect(extractShopCategories({ code: 200 })).toEqual([]);
  });
});

describe('extractShopCategoryTree', () => {
  it('解析 sub 嵌套的二级类目并回填一级父 ID', () => {
    const nodes = extractShopCategoryTree({
      data: {
        category: [
          { c_code: '10', c_name: '居家日用', sub: [{ c_code: '848648', c_name: '收纳整理' }] },
          { c_code: '14', c_name: '美妆个护', sub: [] },
        ],
      },
    });
    expect(nodes).toEqual([
      { c_code: '10', c_name: '居家日用', parent_cid: null, level: 1 },
      { c_code: '848648', c_name: '收纳整理', parent_cid: '10', level: 2 },
      { c_code: '14', c_name: '美妆个护', parent_cid: null, level: 1 },
    ]);
  });

  it('兼容扁平返回的 parent_cid', () => {
    const nodes = extractShopCategoryTree({
      data: { category: [{ c_code: '848648', c_name: '收纳整理', parent_cid: '10' }] },
    });
    expect(nodes).toEqual([
      { c_code: '848648', c_name: '收纳整理', parent_cid: '10', level: 2 },
    ]);
  });
});