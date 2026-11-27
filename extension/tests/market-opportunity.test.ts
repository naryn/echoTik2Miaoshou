/**
 * 商机中心归一化与 CDP 辅助函数单元测试
 */
import { describe, expect, it } from 'vitest';
import {
  extractLeadPage,
  keywordKey,
  normalizeHighPotential,
  normalizeHotProduct,
  normalizeKeyword,
  normalizeMarketRow,
} from '@/modules/market/opportunity';
import { sanitizeCapturedHeaders, withPageNumber } from '@/modules/market/cdp';

describe('extractLeadPage', () => {
  it('识别 data 数组与总条数', () => {
    const page = extractLeadPage({
      code: 0,
      message: 'ok',
      total_product_count: 738,
      data: [{ lead_id: '1' }, { lead_id: '2' }],
    });
    expect(page.items).toHaveLength(2);
    expect(page.total).toBe(738);
    expect(page.code).toBe(0);
  });

  it('兼容 data.list 容器', () => {
    const page = extractLeadPage({ data: { list: [{ lead_id: 'a' }], total: 90 } });
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(90);
  });

  it('无有效数组时返回空列表', () => {
    const page = extractLeadPage({ data: { total: 0 } });
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
  });
});

describe('normalizeKeyword', () => {
  it('映射热词字段并识别新品标签', () => {
    const row = normalizeKeyword(
      {
        lead_id: 'k1',
        lead_name: 'phone case',
        search_volume: '7,569',
        search_volume_format: '7.5k+',
        search_volume_ring_ratio: '+12%',
        online_products: '820',
        level1_cate_name: '手机配件',
        level2_cate_name: '保护壳',
        level3_cate_name: '手机壳',
        lead_source_tag: { code: 'SEARCH_HOT_SEARCH' },
        incentive_tags: ['new_product_exposure'],
      },
      'hot',
      3,
    );
    expect(row).toMatchObject({
      lead_id: 'k1',
      keyword: 'phone case',
      list_kind: 'hot',
      search_volume: '7,569',
      search_volume_display: '7.5k+',
      search_volume_ring_ratio: '+12%',
      online_products: '820',
      level3_cate_name: '手机壳',
      lead_source: 'SEARCH_HOT_SEARCH',
      is_new_product: true,
      rank_position: 3,
    });
  });

  it('缺 lead_id 或关键词时丢弃', () => {
    expect(normalizeKeyword({ lead_name: 'x' }, 'hot', 1)).toBeNull();
    expect(normalizeKeyword({ lead_id: '1' }, 'hot', 1)).toBeNull();
  });
});

describe('normalizeHighPotential', () => {
  it('优先取 real_external_product_id 与 categories 类目', () => {
    const row = normalizeHighPotential(
      {
        lead_id: 'h1',
        lead_name: 'LED strip',
        real_external_product_id: '1729000000000000001',
        pic_url: ['https://img/1.jpg'],
        recommend_price_low: 12.5,
        recommend_price_high: 18,
        l30d_sales_volume: '8,278',
        l30d_sales_volume_format: '8.2k',
        potential_score: 92,
        gmv_l30d: 12000,
        categories: [
          { level: 1, name: '家居' },
          { level: 2, name: '灯饰' },
          { level: 3, name: '装饰灯' },
        ],
      },
      5,
    );
    expect(row).toMatchObject({
      lead_id: 'h1',
      external_product_id: '1729000000000000001',
      image_url: 'https://img/1.jpg',
      price_low: 12.5,
      price_high: 18,
      l30d_sales_volume: '8,278',
      potential_score: 92,
      gmv: 12000,
      level1_cate_name: '家居',
      level3_cate_name: '装饰灯',
      rank_position: 5,
    });
  });

  it('商品 ID 为 0 视为缺失', () => {
    const row = normalizeHighPotential(
      { lead_id: 'h2', lead_name: 'x', real_external_product_id: '0' },
      1,
    );
    expect(row?.external_product_id).toBeNull();
  });
});

describe('normalizeHotProduct', () => {
  it('兼容销量字段别名且无商品 ID', () => {
    const row = normalizeHotProduct(
      {
        lead_id: 'p1',
        lead_name: 'mini fan',
        real_external_product_id: '0',
        sold_count: '1,234',
        sold_count_format: '1.2k+',
        price: 9.9,
        keyword: 'fan',
        lead_source_tag: 'SEARCH_OUT_STOCK',
      },
      7,
    );
    expect(row).toMatchObject({
      lead_id: 'p1',
      external_product_id: null,
      sales: '1,234',
      sales_display: '1.2k+',
      price: 9.9,
      keyword: 'fan',
      lead_source: 'SEARCH_OUT_STOCK',
      rank_position: 7,
    });
  });
});

describe('normalizeMarketRow', () => {
  it('高潜力页签忽略 opportunity_type', () => {
    const result = normalizeMarketRow(
      'high_potential',
      { lead_id: 'h1', lead_name: 'x', opportunity_type: 202 },
      1,
    );
    expect(result?.kind).toBe('high_potential');
  });

  it('关键词页签按 201/202 分派，未发掘页签标记 list_kind', () => {
    const keyword = normalizeMarketRow(
      'undiscovered_keywords',
      { lead_id: 'k1', lead_name: 'word', opportunity_type: 201 },
      2,
    );
    expect(keyword?.kind).toBe('keyword');
    if (keyword?.kind === 'keyword') expect(keyword.row.list_kind).toBe('undiscovered');

    const hot = normalizeMarketRow(
      'hot_keywords',
      { lead_id: 'p1', lead_name: 'card', opportunity_type: 202 },
      1,
    );
    expect(hot?.kind).toBe('hot_product');
  });
});

describe('keywordKey', () => {
  it('小写并合并空白', () => {
    expect(keywordKey('  Phone   Case ')).toBe('phone case');
  });
});

describe('withPageNumber', () => {
  it('只改已有 page_number 参数', () => {
    const next = withPageNumber(
      'https://api.example.com/lead/list?page_number=1&X-Bogus=abc',
      3,
    );
    const url = new URL(next);
    expect(url.searchParams.get('page_number')).toBe('3');
    expect(url.searchParams.get('X-Bogus')).toBe('abc');
  });

  it('不新增不存在页码参数', () => {
    const url = 'https://api.example.com/lead/list?X-Bogus=abc';
    expect(withPageNumber(url, 2)).toBe(url);
  });
});

describe('sanitizeCapturedHeaders', () => {
  it('过滤伪头与 fetch 禁止设置的头', () => {
    const headers = sanitizeCapturedHeaders({
      ':authority': 'api.example.com',
      host: 'api.example.com',
      'content-length': '12',
      origin: 'https://seller.example.com',
      'x-tt-oec-region': 'MX',
      'content-type': 'application/json',
    });
    expect(headers).toEqual({
      'x-tt-oec-region': 'MX',
      'content-type': 'application/json',
    });
  });
});
