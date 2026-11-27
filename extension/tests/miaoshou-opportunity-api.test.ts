import { describe, expect, it } from 'vitest';
import {
  MiaoshouApiError,
  encodeForm,
  extractList,
  fetchAllOpportunities,
  fetchCategoryNodes,
  flattenCategoryTree,
  miaoshouApi,
  normalizeOpportunityRow,
  parseEnvelope,
  resolveCategoryIds,
  type FetchLike,
} from '@/modules/miaoshou/opportunity-api';

/** 构造一个按顺序返回 JSON 的假 fetch */
function fakeFetch(responses: unknown[]): { impl: FetchLike; calls: { url: string; init?: RequestInit }[] } {
  const calls: { url: string; init?: RequestInit }[] = [];
  let index = 0;
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const body = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return { ok: true, status: 200, json: async () => body };
  };
  return { impl, calls };
}

describe('parseEnvelope', () => {
  it('识别成功与失败信封', () => {
    expect(parseEnvelope({ result: 'success', data: { total: 1 } })).toEqual({
      ok: true,
      data: { total: 1 },
      code: undefined,
      reason: undefined,
    });
    const fail = parseEnvelope({ result: 'fail', code: 50001, reason: '登录过期' });
    expect(fail.ok).toBe(false);
    expect(fail.code).toBe(50001);
  });
  it('兼容顶层 itemList 响应', () => {
    const env = parseEnvelope({ itemList: [], total: 0 });
    expect(env.ok).toBe(true);
  });
});

describe('extractList', () => {
  it('支持 data.list / 顶层 rows / 嵌套', () => {
    expect(extractList({ list: [1] })).toEqual([1]);
    expect(extractList({ rows: [{ a: 1 }] })).toEqual([{ a: 1 }]);
    expect(extractList({ data: { list: [{ b: 2 }] } })).toEqual([{ b: 2 }]);
    expect(extractList(null)).toEqual([]);
  });
});

describe('encodeForm', () => {
  it('数组按 key[i] 展开', () => {
    expect(encodeForm({ shopId: [20060318], pageNo: 1 })).toBe(
      'shopId%5B0%5D=20060318&pageNo=1',
    );
  });
});

describe('miaoshouApi', () => {
  it('50001 抛 AUTH_EXPIRED', async () => {
    const { impl } = fakeFetch([{ result: 'fail', code: 50001, reason: '您的授权已经过期，请重新登录' }]);
    await expect(miaoshouApi('/x', { method: 'GET' }, { fetchImpl: impl })).rejects.toBeInstanceOf(
      MiaoshouApiError,
    );
    await expect(miaoshouApi('/x', { method: 'GET' }, { fetchImpl: impl })).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
    });
  });

  it('携带 Cookie（credentials=include）', async () => {
    const { impl, calls } = fakeFetch([{ result: 'success', data: 1 }]);
    await miaoshouApi('/x', { json: { a: 1 } }, { fetchImpl: impl });
    expect(calls[0].init?.credentials).toBe('include');
    expect(calls[0].init?.headers).toMatchObject({ 'Content-Type': 'application/json' });
    expect(calls[0].init?.body).toBe('{"a":1}');
  });
});

describe('商机分页', () => {
  it('按 total 终止并累积', async () => {
    const pages = [
      { result: 'success', data: { total: 3, list: [{ platformOpportunityId: '1' }, { platformOpportunityId: '2' }] } },
      { result: 'success', data: { total: 3, list: [{ platformOpportunityId: '3' }] } },
    ];
    const { impl, calls } = fakeFetch(pages);
    const rows = await fetchAllOpportunities({ shopIds: [20060318] }, { fetchImpl: impl });
    expect(rows.map((r) => r.platformOpportunityId)).toEqual(['1', '2', '3']);
    expect(calls).toHaveLength(2);
    const body = JSON.parse(String(calls[1].init?.body));
    expect(body.pagination.page).toBe(2);
  });

  it('空页立即终止', async () => {
    const { impl, calls } = fakeFetch([{ result: 'success', data: { total: 100, list: [] } }]);
    await fetchAllOpportunities({ shopIds: [1] }, { fetchImpl: impl });
    expect(calls).toHaveLength(1);
  });
});

describe('类目树', () => {
  const tree = {
    result: 'success',
    data: {
      cateTree: {
        '1': {
          cid: '1',
          name: 'Hogar',
          nameChinese: '家居用品',
          children: {
            '2': {
              cid: '2',
              name: 'Fiestas',
              nameChinese: '节日和派对用品',
              children: {
                '3': {
                  cid: '3',
                  name: 'Decoración festiva',
                  nameChinese: '节日装饰',
                  isLastLevel: '1',
                },
              },
            },
          },
        },
      },
    },
  };

  it('扁平化并保留中文路径', () => {
    const nodes = flattenCategoryTree(tree.data);
    expect(nodes).toHaveLength(3);
    expect(nodes[2]).toMatchObject({ cid: '3', nameChinese: '节日装饰', level: 3 });
    expect(nodes[2].path).toEqual(['家居用品', '节日和派对用品', '节日装饰']);
  });

  it('按中文全路径与叶子名解析', () => {
    const nodes = flattenCategoryTree(tree.data);
    expect(resolveCategoryIds(nodes, ['家居用品 > 节日和派对用品 > 节日装饰']).ids).toEqual(['3']);
    expect(resolveCategoryIds(nodes, ['节日装饰']).ids).toEqual(['3']);
    const missing = resolveCategoryIds(nodes, ['不存在的类目']);
    expect(missing.ids).toEqual([]);
    expect(missing.missing).toEqual(['不存在的类目']);
  });

  it('form-urlencoded 请求类目树（site=MX）', async () => {
    const { impl, calls } = fakeFetch([tree]);
    await fetchCategoryNodes('MX', { fetchImpl: impl });
    expect(calls[0].init?.body).toBe('site=MX');
    expect(calls[0].init?.method).toBe('POST');
  });
});

describe('normalizeOpportunityRow', () => {
  it('拼接三级类目并保留搜索量', () => {
    const brief = normalizeOpportunityRow({
      platformOpportunityId: '9',
      title: 'Luces LED',
      queryWords: 'Luces,LED',
      site: 'MX',
      categoryNameLevel1: '家居用品',
      categoryNameLevel2: '节日和派对用品',
      categoryNameLevel3: '节日装饰',
      searchVolume: '195',
    });
    expect(brief).toMatchObject({
      id: '9',
      cat: '家居用品 > 节日和派对用品 > 节日装饰',
      searchVolume: '195',
      site: 'MX',
    });
  });
});
