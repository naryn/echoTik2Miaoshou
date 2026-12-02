import { describe, expect, it, vi } from 'vitest';
import { runErpOp, type ErpOpsDeps } from '@/modules/miaoshou/erp-ops';
import { encodeForm, type FetchLike } from '@/modules/miaoshou/opportunity-api';
import { MiaoshouWebClient } from '@/modules/miaoshou/web/client';
import type { WebTransport } from '@/modules/miaoshou/web/transport';

/** 构造 JSON 响应 */
function json(body: unknown): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: true, status: 200, json: async () => body };
}

/** 用 FetchLike 造一个最小 transport：保留原测试对 URL / body 的断言 */
function makeClient(fetchImpl: FetchLike): MiaoshouWebClient {
  const transport: WebTransport = {
    async request(req) {
      const qs = req.query
        ? new URLSearchParams(Object.entries(req.query).map(([key, value]) => [key, String(value)])).toString()
        : '';
      const url = qs ? `${req.path}?${qs}` : req.path;
      const headers: Record<string, string> = { ...(req.headers ?? {}) };
      let body: string | undefined;
      if (req.json !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(req.json);
      } else if (req.form !== undefined) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = encodeForm(req.form);
      }
      const res = await fetchImpl(url, { method: req.method, headers, body });
      const data = await res.json();
      return { status: res.status, ok: res.ok, text: JSON.stringify(data), url };
    },
  };
  return new MiaoshouWebClient({ transport, jitterMs: 0, sleep: async () => undefined });
}

/** 默认依赖：商品库统计与整店替换用假实现 */
function makeDeps(fetchImpl: FetchLike, overrides: Partial<ErpOpsDeps> = {}): ErpOpsDeps {
  return {
    client: makeClient(fetchImpl),
    productFetchDeps: { fetchImpl },
    readSyncState: async () => null,
    replaceProducts: vi.fn(async () => ({ total: 2, onsale: 2, deleted: 0 })),
    productStats: async () => ({ total: 1, onsale: 1, deleted: 0, synced_at: 10 }),
    ...overrides,
  };
}

describe('runErpOp', () => {
  it('状态计数未变化且 6 小时内已同步时跳过商品库同步', async () => {
    const replaceProducts = vi.fn(async () => ({ total: 2, onsale: 2, deleted: 0 }));
    const deps = makeDeps(
      async () =>
        json({ result: 'success', data: { itemStatusCntMap: { onsale: 1, deleted: 0 } } }),
      {
        readSyncState: async () => ({
          last_sync_at: Date.now(),
          total: 1,
          status_counts: { onsale: 1, deleted: 0 },
        }),
        replaceProducts,
      },
    );
    const res = await runErpOp('syncShopProducts', { shopId: 1, site: 'MX' }, deps);
    expect(res).toEqual({ total: 1, onsale: 1, deleted: 0, skipped: true });
    expect(replaceProducts).not.toHaveBeenCalled();
  });

  it('强制同步会拉取商品并整店替换', async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes('getItemStatusCntInfo')) {
        return json({ result: 'success', data: { itemStatusCntMap: { onsale: 3 } } });
      }
      if (url.includes('searchItemList')) {
        return json({
          result: 'success',
          data: {
            itemList: [
              {
                itemId: 'i1',
                platformItemId: 'p1',
                shopId: 1,
                site: 'MX',
                status: 'onsale',
                title: 'Guirnalda LED',
              },
            ],
            total: 1,
          },
        });
      }
      return json({ result: 'success' });
    };
    const replaceProducts = vi.fn(async () => ({ total: 1, onsale: 1, deleted: 0 }));
    const res = await runErpOp(
      'syncShopProducts',
      { shopId: 1, site: 'MX', force: true },
      makeDeps(fetchImpl, { replaceProducts }),
    );
    expect(res).toEqual({ total: 1, onsale: 1, deleted: 0, skipped: false });
    expect(replaceProducts).toHaveBeenCalledTimes(1);
    const [shopId, items, site] = replaceProducts.mock.calls[0] as unknown as [
      number,
      { platform_item_id: string }[],
      string,
    ];
    expect(shopId).toBe(1);
    expect(site).toBe('MX');
    expect(items[0].platform_item_id).toBe('p1');
  });

  it('提报操作透传商机/商品/店铺，并返回平台状态', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return json({
        result: 'success',
        data: { submission: { status: 'APPROVED', rejectionReason: '', id: 's1' } },
      });
    };
    const res = await runErpOp(
      'submit',
      { platformOpportunityId: 'o1', platformItemId: 'p1', shopId: 2 },
      makeDeps(fetchImpl),
    );
    expect(res.status).toBe('APPROVED');
    expect(calls[0].url).toContain('submitOpportunityItem');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      platformOpportunityId: 'o1',
      platformItemId: 'p1',
      shopId: 2,
    });
  });

  it('商机查询透传 types：单类型写入 opportunityType', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ result: 'success', data: { list: [], total: 0 } });
    };
    await runErpOp('opportunities', { shopIds: [1], types: ['PRODUCT'] }, makeDeps(fetchImpl));
    const filter = bodies[0].filter as Record<string, unknown>;
    expect(filter.opportunityType).toBe('PRODUCT');
  });

  it('商机查询不传 types 时不限制商机类型', async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ result: 'success', data: { list: [], total: 0 } });
    };
    await runErpOp('opportunities', { shopIds: [1] }, makeDeps(fetchImpl));
    const filter = bodies[0].filter as Record<string, unknown>;
    expect('opportunityType' in filter).toBe(false);
  });
});
