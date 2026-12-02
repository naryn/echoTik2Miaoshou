import { describe, expect, it } from 'vitest';
import type { FetchLike, OpportunityRow } from '@/modules/miaoshou/opportunity-api';
import {
  collectMarketFromMiaoshou,
  highPotentialRowsFromOpportunities,
  hotProductRowsFromTopList,
  keywordRowsFromOpportunities,
} from '@/modules/market/miaoshou-source';

function json(body: unknown): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body };
}

const KEYWORD_ROW: OpportunityRow = {
  platformOpportunityId: 'kw-1',
  title: 'Guirnalda LED Navideña',
  queryWords: 'Guirnalda,LED,Navideña',
  opportunityType: 'KEYWORD',
  searchVolume: '5868',
  competitorProductCount: '< 10',
  categoryNameLevel1: 'Hogar',
  categoryNameLevel2: 'Fiesta',
  categoryNameLevel3: 'Decoración',
  tagCodes: ['low_competition'],
};

const PRODUCT_ROW: OpportunityRow = {
  platformOpportunityId: 'pd-1',
  title: 'Burro De Planchar Plegable Maxima Handy Jr 90x33 Cm',
  opportunityType: 'PRODUCT',
  referenceImages: ['https://img/1.jpg'],
  estMarketSalesVolume: '<100',
  estMarketGmv: '<100',
  searchVolume: '0',
  competitorProductCount: '< 10',
  categoryNameLevel1: '家居用品',
  categoryNameLevel2: '洗衣工具与配件',
  categoryNameLevel3: '熨衣板',
  tagCodes: ['top_product'],
  shopList: [{ shopId: 1, shopName: 'Hogalia' }],
};

const HOT_SALE_ITEM = {
  productId: '1732069307515831898',
  productName: 'Sudadera casual con capucha',
  firstCoverUrl: 'https://img/hot.jpg',
  sellerName: 'Super de Ropa',
  spuAvgPrice: 129.35253493013934,
  minPrice: '5.74',
  currency: 'MXN',
  currencySymbol: 'MX$',
  totalSaleCnt: '5540',
  categoryName: '女装与女士内衣',
};

describe('keywordRowsFromOpportunities', () => {
  it('用完整关键词短语（title），不拆 queryWords 切词', () => {
    const rows = keywordRowsFromOpportunities([KEYWORD_ROW]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lead_id: 'kw-1',
      keyword: 'Guirnalda LED Navideña',
      list_kind: 'undiscovered',
      search_volume: '5868',
      online_products: '< 10',
      level3_cate_name: 'Decoración',
      lead_source: 'miaoshou',
      rank_position: 1,
    });
  });

  it('title 为空时回退到 queryWords 拼接，且按关键词去重', () => {
    const rows = keywordRowsFromOpportunities([
      { ...KEYWORD_ROW, title: '', platformOpportunityId: 'kw-2', tagCodes: [] },
      { ...KEYWORD_ROW, title: '', platformOpportunityId: 'kw-3' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].keyword).toBe('Guirnalda LED Navideña');
    expect(rows[0].list_kind).toBe('hot');
  });
});

describe('highPotentialRowsFromOpportunities', () => {
  it('产品商机全部归入高潜力，保留妙手商机 ID 与类目', () => {
    const rows = highPotentialRowsFromOpportunities([PRODUCT_ROW]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      lead_id: 'pd-1',
      title: 'Burro De Planchar Plegable Maxima Handy Jr 90x33 Cm',
      image_url: 'https://img/1.jpg',
      shop_name: 'Hogalia',
      l30d_sales_volume: '<100',
      gmv: '<100',
      level3_cate_name: '熨衣板',
      rank_position: 1,
    });
  });

  it('跳过非产品商机与重复 ID', () => {
    const rows = highPotentialRowsFromOpportunities([
      { ...KEYWORD_ROW },
      PRODUCT_ROW,
      { ...PRODUCT_ROW },
    ]);
    expect(rows.map((row) => row.lead_id)).toEqual(['pd-1']);
  });
});

describe('hotProductRowsFromTopList', () => {
  it('热销榜带 TikTok 商品 ID，可直接按 ID 匹配', () => {
    const rows = hotProductRowsFromTopList([HOT_SALE_ITEM], 11);
    expect(rows[0]).toMatchObject({
      lead_id: '1732069307515831898',
      external_product_id: '1732069307515831898',
      title: 'Sudadera casual con capucha',
      image_url: 'https://img/hot.jpg',
      shop_name: 'Super de Ropa',
      display_price: 'MX$129.35',
      sales: '5540',
      lead_source: 'miaoshou_hot_sale',
      level1_cate_name: '女装与女士内衣',
      rank_position: 11,
    });
    expect(rows[0].price).toBeCloseTo(129.35);
  });

  it('缺少商品 ID 或标题时跳过', () => {
    expect(
      hotProductRowsFromTopList([{ ...HOT_SALE_ITEM, productId: '' }, { ...HOT_SALE_ITEM, productName: '' }]),
    ).toEqual([]);
  });
});

describe('collectMarketFromMiaoshou', () => {
  it('按站点过滤店铺，分别拉取关键词、产品商机与热销榜', async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push(url);
      if (url.includes('getSupportSubmitShopList')) {
        return json({
          result: 'success',
          data: {
            supportSubmitShopList: [
              { shopId: 1, shopName: 'MX Shop', site: 'MX', siteName: '墨西哥' },
              { shopId: 2, shopName: 'US Shop', site: 'US', siteName: '美国' },
            ],
          },
        });
      }
      if (url.includes('searchProductTopList')) {
        return json({ result: 'success', total: 1, productTopList: [HOT_SALE_ITEM] });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        filter: { opportunityType: string; shopIds: number[] };
      };
      const rows = body.filter.opportunityType === 'KEYWORD' ? [KEYWORD_ROW] : [PRODUCT_ROW];
      return json({ result: 'success', data: { total: rows.length, list: rows } });
    };
    const result = await collectMarketFromMiaoshou({ fetchImpl }, { region: 'mx' });
    expect(result.keywords).toHaveLength(1);
    expect(result.keywords[0].keyword).toBe('Guirnalda LED Navideña');
    expect(result.high_potential).toHaveLength(1);
    expect(result.hot_products).toHaveLength(1);
    expect(result.hot_products[0].external_product_id).toBe('1732069307515831898');
    expect(result.is_complete).toBe(true);
    expect(result.source_url).toContain('/tiktok/item/opportunity/index');
    expect(result.warnings).toEqual([]);
  });

  it('站点下无妙手店铺时抛错', async () => {
    const fetchImpl: FetchLike = async () =>
      json({ result: 'success', data: { supportSubmitShopList: [] } });
    await expect(
      collectMarketFromMiaoshou({ fetchImpl }, { region: 'MX' }),
    ).rejects.toThrow(/未找到 MX 站点店铺/);
  });

  it('热销榜失败时保留热词/高潜力并给出告警', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes('getSupportSubmitShopList')) {
        return json({
          result: 'success',
          data: { supportSubmitShopList: [{ shopId: 1, shopName: 'MX', site: 'MX' }] },
        });
      }
      if (url.includes('searchProductTopList')) {
        return json({ result: 'fail', message: '无权限' });
      }
      return json({ result: 'success', data: { total: 1, list: [KEYWORD_ROW] } });
    };
    const result = await collectMarketFromMiaoshou({ fetchImpl }, { region: 'MX' });
    expect(result.hot_products).toEqual([]);
    expect(result.warnings.some((item) => item.includes('热销榜同步失败'))).toBe(true);
  });

  it('翻页达到上限时标记不完整并给出告警', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes('getSupportSubmitShopList')) {
        return json({
          result: 'success',
          data: { supportSubmitShopList: [{ shopId: 1, shopName: 'MX', site: 'MX' }] },
        });
      }
      if (url.includes('searchProductTopList')) {
        return json({ result: 'success', total: 0, productTopList: [] });
      }
      const list = Array.from({ length: 100 }, (_, index) => ({
        ...KEYWORD_ROW,
        platformOpportunityId: `kw-${index}`,
      }));
      return json({ result: 'success', data: { total: 1000, list } });
    };
    const result = await collectMarketFromMiaoshou({ fetchImpl }, { region: 'MX', maxPages: 2 });
    expect(result.is_complete).toBe(false);
    expect(result.warnings.some((item) => item.includes('超过 2 页'))).toBe(true);
  });
});
