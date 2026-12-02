import { describe, expect, it, vi } from 'vitest';
import { MiaoshouWebClient, toMetric } from '@/modules/miaoshou/web/client';
import { WebError } from '@/modules/miaoshou/web/errors';
import type {
  TransportRequest,
  TransportResponse,
  WebTransport,
} from '@/modules/miaoshou/web/transport';

/** 成功信封 */
function envelope(data: unknown): TransportResponse {
  return okJson({ result: 'success', code: '0', data });
}

/** 任意 JSON 响应 */
function okJson(body: unknown, status = 200): TransportResponse {
  return {
    status,
    ok: status < 400,
    text: JSON.stringify(body),
    url: 'https://erp.91miaoshou.com/api/x',
  };
}

/** 假传输层：按调用序号返回响应或抛错 */
function makeTransport(
  handler: (req: TransportRequest, index: number) => TransportResponse | Promise<TransportResponse>,
): { transport: WebTransport; calls: TransportRequest[] } {
  const calls: TransportRequest[] = [];
  return {
    calls,
    transport: {
      async request(req) {
        calls.push(req);
        return handler(req, calls.length - 1);
      },
    },
  };
}

/** 客户端 + 记录 sleep（时钟随 sleep 前进，避免限速等待混入重试断言） */
function makeClient(transport: WebTransport, overrides: Partial<ConstructorParameters<typeof MiaoshouWebClient>[0]> = {}) {
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const client = new MiaoshouWebClient({
    transport,
    jitterMs: 0,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    ...overrides,
  });
  return { client, sleeps };
}

describe('MiaoshouWebClient', () => {
  it('50001 立即抛 AUTH_EXPIRED 且不重试', async () => {
    const { transport, calls } = makeTransport(() => okJson({ result: 'fail', code: '50001', reason: '未登录' }));
    const { client, sleeps } = makeClient(transport);
    await expect(client.shops()).rejects.toMatchObject({ code: 'AUTH_EXPIRED' });
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
    const audit = client.getAudit();
    expect(audit[audit.length - 1]).toMatchObject({ ok: false, errorCode: 'AUTH_EXPIRED', attempt: 1 });
  });

  it('读取接口网络错误重试 2 次（1s、3s）后成功', async () => {
    const { transport, calls } = makeTransport((_req, index) => {
      if (index < 2) throw new Error('boom');
      return envelope({ supportSubmitShopList: [{ shopId: 1, shopName: 'MX', site: 'MX' }] });
    });
    const { client, sleeps } = makeClient(transport);
    const shops = await client.shops();
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1000, 3000]);
    expect(shops).toEqual([{ shopId: 1, shopName: 'MX', site: 'MX', siteName: '' }]);
  });

  it('读取接口网络错误超过重试次数后抛 NETWORK', async () => {
    const { transport, calls } = makeTransport(() => {
      throw new Error('boom');
    });
    const { client } = makeClient(transport);
    await expect(client.shops()).rejects.toMatchObject({ code: 'NETWORK' });
    expect(calls).toHaveLength(3);
  });

  it('提交网络失败只发一次请求并返回 UNKNOWN', async () => {
    const { transport, calls } = makeTransport(() => {
      throw new Error('socket hang up');
    });
    const { client } = makeClient(transport);
    const outcome = await client.submit({ opportunityId: 'o1', itemId: 'p1', shopId: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/api/platform/tiktok/item/opportunity/submitOpportunityItem');
    expect(outcome.status).toBe('UNKNOWN');
    expect(outcome.rejectionReason).toContain('socket hang up');
  });

  it('提交响应不是 JSON 时返回 UNKNOWN（不重试）', async () => {
    const { transport, calls } = makeTransport(() => ({
      status: 200,
      ok: true,
      text: '<html>login</html>',
      url: 'https://erp.91miaoshou.com/api/x',
    }));
    const { client } = makeClient(transport);
    const outcome = await client.submit({ opportunityId: 'o1', itemId: 'p1', shopId: 2 });
    expect(calls).toHaveLength(1);
    expect(outcome.status).toBe('UNKNOWN');
  });

  it('提交按 data.submission.status 归一化三态，未知值归 UNKNOWN', async () => {
    const statuses = ['APPROVED', 'PENDING', 'REJECTED', 'SOMETHING'];
    const { transport } = makeTransport((_req, index) =>
      envelope({ submission: { status: statuses[index], rejectionReason: 'r', id: 's1' } }),
    );
    const { client } = makeClient(transport);
    const results = [];
    for (const _ of statuses) {
      results.push(await client.submit({ opportunityId: 'o1', itemId: 'p1', shopId: 2 }));
    }
    expect(results.map((item) => item.status)).toEqual(['APPROVED', 'PENDING', 'REJECTED', 'UNKNOWN']);
    expect(results[0].submissionId).toBe('s1');
  });

  it('429 连续 3 次后停轮抛 RATE_LIMITED', async () => {
    const { transport, calls } = makeTransport(() => ({
      status: 429,
      ok: false,
      text: 'too many requests',
      url: 'https://erp.91miaoshou.com/api/x',
    }));
    const { client, sleeps } = makeClient(transport);
    await expect(client.shops()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([5000, 5000]);
  });

  it('total 达到平台上限且仍有下一页时标记 truncated 并记审计', async () => {
    const { transport } = makeTransport(() =>
      envelope({ total: 1000, list: [{ platformOpportunityId: 'a' }, { platformOpportunityId: 'b' }] }),
    );
    const { client } = makeClient(transport);
    const page = await client.opportunityPage({ shopIds: [1], page: 1, pageSize: 2 });
    expect(page.total).toBe(1000);
    expect(page.rows).toHaveLength(2);
    expect(page.truncated).toBe(true);
    expect(client.getAudit().some((entry) => entry.errorCode === 'TRUNCATED')).toBe(true);
  });

  it('无 total 时按列表长度推进分页并自动结束', async () => {
    const { transport, calls } = makeTransport((_req, index) =>
      index === 0
        ? envelope({ list: [{ platformOpportunityId: 'a' }, { platformOpportunityId: 'b' }] })
        : envelope({ list: [{ platformOpportunityId: 'c' }] }),
    );
    const { client } = makeClient(transport);
    const ids: string[] = [];
    for await (const row of client.iterateOpportunities({ shopIds: [1], pageSize: 2 })) {
      ids.push(row.platformOpportunityId);
    }
    expect(ids).toEqual(['a', 'b', 'c']);
    expect(calls).toHaveLength(2);
  });

  it('登录重定向（200 登录页 URL）判定为 AUTH_EXPIRED', async () => {
    const { transport } = makeTransport(() => ({
      status: 200,
      ok: true,
      text: JSON.stringify({ result: 'success', data: { list: [] } }),
      url: 'https://erp.91miaoshou.com/login?redirect=x',
    }));
    const { client } = makeClient(transport);
    await expect(client.shops()).rejects.toMatchObject({ code: 'AUTH_EXPIRED' });
  });

  it('审计缓冲按上限裁剪且不含请求体', async () => {
    const { transport } = makeTransport(() => envelope({ supportSubmitShopList: [] }));
    const { client } = makeClient(transport, { auditLimit: 2 });
    await client.shops();
    await client.shops();
    await client.shops();
    const audit = client.getAudit();
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ path: '/api/platform/tiktok/item/opportunity/getSupportSubmitShopList', method: 'GET', ok: true });
    expect(audit[0]).not.toHaveProperty('body');
    expect(audit[0]).not.toHaveProperty('title');
  });
});

describe('toMetric', () => {
  it('解析区间与带空格数值', () => {
    expect(toMetric('< 10')).toEqual({ raw: '< 10', value: 10 });
    expect(toMetric('195')).toEqual({ raw: '195', value: 195 });
    expect(toMetric('')).toEqual({ raw: '', value: null });
    expect(toMetric(null)).toEqual({ raw: '', value: null });
  });
});

describe('WebError', () => {
  it('网络与超时可重试，鉴权不可重试', () => {
    expect(new WebError('NETWORK', 'x').retriable).toBe(true);
    expect(new WebError('TIMEOUT', 'x').retriable).toBe(true);
    expect(new WebError('AUTH_EXPIRED', 'x').retriable).toBe(false);
  });
});

describe('HeaderPolicy 注入', () => {
  it('none 模式写入不附加业务头', async () => {
    const { transport, calls } = makeTransport(() => envelope({ submission: { status: 'APPROVED' } }));
    const { client } = makeClient(transport);
    await client.submit({ opportunityId: 'o1', itemId: 'p1', shopId: 1 });
    expect(calls[0].headers).toEqual({});
  });

  it('replay 模式写入附加录制头', async () => {
    const { transport, calls } = makeTransport(() => envelope({ submission: { status: 'APPROVED' } }));
    const { client } = makeClient(transport, { headerPolicy: 'replay' });
    await client.submit({ opportunityId: 'o1', itemId: 'p1', shopId: 1 });
    const headers = calls[0].headers ?? {};
    expect(headers['x-referer']).toContain('erp.91miaoshou.com');
    expect(headers['x-timestamp']).toBe('1000');
    expect(headers['x-app-hippo']).toMatch(/^[0-9a-f]{32}$/);
  });
});
