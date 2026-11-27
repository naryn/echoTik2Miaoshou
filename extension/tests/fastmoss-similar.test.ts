/**
 * FastMoss 新品榜「相似商品」补采单测
 */
import { describe, expect, it } from 'vitest';
import { collectSimilarRankingEntries, type FastMossTransport } from '@/modules/fastmoss/adapter';
import { normalizeFastMossItem } from '@/modules/fastmoss/normalize';

/** 构造一条相似商品接口条目 */
function similarItem(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    product_id: id,
    title: `相似商品 ${id}`,
    region: 'MX',
    category_name: '居家日用',
    cover: `https://cdn.example.com/${id}.webp`,
    sale_cnt_show: '1.2万',
    sale_amount_show: 'MX$1,234.00',
    is_cross_border: '1',
    ...extra,
  };
}

/** 按 product_id 返回指定响应的传输层 */
function fakeTransport(
  byProduct: Record<string, unknown>,
  paths: string[] = [],
): FastMossTransport {
  return {
    async request(req) {
      paths.push(req.path);
      const id = new URL(req.path, 'https://www.fastmoss.com').searchParams.get('product_id') ?? '';
      return byProduct[id] ?? { code: 200, data: { list: [] } };
    },
    async readCapturedCalls() {
      return [];
    },
    async readPageSelection() {
      return {};
    },
    async checkChallenge() {
      return { state: 'CLEAR', evidence: '' };
    },
  };
}

/** 构造榜单种子条目 */
function seed(id: string, rank: number) {
  return normalizeFastMossItem({ product_id: id, title: `榜单 ${id}` }, 'MX', rank);
}

describe('FastMoss 相似商品补采', () => {
  it('归一化读取相似商品接口字段', () => {
    const entry = normalizeFastMossItem(similarItem('900009'), 'MX', 1);

    expect(entry.sales?.value).toBe(12000);
    expect(entry.gmv?.value).toBe(1234);
    expect(entry.category).toBe('居家日用');
    expect(entry.region).toBe('MX');
    expect(entry.image_url).toBe('https://cdn.example.com/900009.webp');
  });

  it('跨种子去重、过滤本土店并标记来源', async () => {
    const payload = (list: Record<string, unknown>[]) => ({ code: 200, data: { list } });
    const transport = fakeTransport({
      '900001': payload([similarItem('900001'), similarItem('900003')]),
      '900002': payload([
        similarItem('900003'),
        similarItem('900004', { is_cross_border: '0' }),
      ]),
    });

    const entries = await collectSimilarRankingEntries(transport, [seed('900001', 1), seed('900002', 2)], {
      region: 'MX',
      startRank: 3,
      maxEntries: 10,
    });

    expect(entries.map((entry) => entry.external_product_id)).toEqual(['900003']);
    expect(entries[0]?.rank_position).toBe(3);
    expect(entries[0]?.raw_excerpt?.similar_of).toBe('900001');
  });

  it('最多补采到指定条数', async () => {
    const transport = fakeTransport({
      '900001': {
        code: 200,
        data: { list: [similarItem('900003'), similarItem('900004'), similarItem('900005')] },
      },
    });

    const entries = await collectSimilarRankingEntries(transport, [seed('900001', 1)], {
      region: 'MX',
      startRank: 2,
      maxEntries: 2,
    });

    expect(entries.map((entry) => entry.external_product_id)).toEqual(['900003', '900004']);
  });

  it('第 1 页跨境店不足时继续翻页，单个种子补满 6 个', async () => {
    const pages: string[] = [];
    const transport: FastMossTransport = {
      async request(req) {
        const url = new URL(req.path, 'https://www.fastmoss.com');
        const page = url.searchParams.get('page') ?? '';
        pages.push(page);
        if (page === '1') {
          return {
            code: 200,
            data: {
              list: Array.from({ length: 6 }, (_, i) =>
                similarItem(`80000${i}`, { is_cross_border: '0' }),
              ),
            },
          };
        }
        return {
          code: 200,
          data: {
            list: Array.from({ length: 6 }, (_, i) => similarItem(`90100${i}`)),
          },
        };
      },
      async readCapturedCalls() {
        return [];
      },
      async readPageSelection() {
        return {};
      },
      async checkChallenge() {
        return { state: 'CLEAR', evidence: '' };
      },
    };

    const entries = await collectSimilarRankingEntries(transport, [seed('900001', 1)], {
      region: 'MX',
      startRank: 2,
      maxEntries: 10,
    });

    expect(entries).toHaveLength(6);
    expect(pages).toEqual(['1', '2']);
  });

  it('会员额度用尽时保留本批返回的相似商品并停止后续种子', async () => {
    const paths: string[] = [];
    const transport = fakeTransport(
      {
        '900001': { code: 'MAG_AUTH_3002', data: { list: [similarItem('900003')] } },
        '900002': { code: 200, data: { list: [similarItem('900004')] } },
      },
      paths,
    );

    const entries = await collectSimilarRankingEntries(
      transport,
      [seed('900001', 1), seed('900002', 2)],
      {
        region: 'MX',
        startRank: 2,
        maxEntries: 10,
      },
    );

    expect(entries.map((entry) => entry.external_product_id)).toEqual(['900003']);
    expect(paths).toHaveLength(1);
  });

  it('没有店铺信息时按详情页关联店铺判断跨境，并回填店铺', async () => {
    const transport = fakeTransport({
      '900001': {
        code: 200,
        data: {
          list: [
            similarItem('900003', { is_cross_border: undefined }),
            similarItem('900004', { is_cross_border: undefined }),
            similarItem('900005', { is_cross_border: undefined }),
          ],
        },
      },
    });
    const checked: string[] = [];

    const entries = await collectSimilarRankingEntries(transport, [seed('900001', 1)], {
      region: 'MX',
      startRank: 2,
      maxEntries: 10,
      checkShop: async (productId) => {
        checked.push(productId);
        if (productId === '900003') {
          return { cross_border: true, seller_type: 3, shop: { id: '700001', name: '跨境小店' } };
        }
        if (productId === '900004') return { cross_border: false, seller_type: 2 };
        return undefined;
      },
    });

    expect(checked).toEqual(['900003', '900004', '900005']);
    expect(entries.map((entry) => entry.external_product_id)).toEqual(['900003']);
    expect(entries[0]?.shop).toEqual({ id: '700001', name: '跨境小店' });
    expect(entries[0]?.raw_excerpt?.seller_type).toBe(3);
  });

  it('未提供店铺检查时，无跨境标记的相似商品不收录（写死跨境要求）', async () => {
    const transport = fakeTransport({
      '900001': {
        code: 200,
        data: { list: [similarItem('900003', { is_cross_border: undefined })] },
      },
    });

    const entries = await collectSimilarRankingEntries(transport, [seed('900001', 1)], {
      region: 'MX',
      startRank: 2,
      maxEntries: 10,
    });

    expect(entries).toEqual([]);
  });

  it('命中风控时停止补采并保留空结果', async () => {
    const transport = fakeTransport({ '900001': { code: 'MSG_SAFE_0001', data: {} } });

    const entries = await collectSimilarRankingEntries(transport, [seed('900001', 1)], {
      region: 'MX',
      startRank: 2,
      maxEntries: 10,
    });

    expect(entries).toEqual([]);
  });
});
