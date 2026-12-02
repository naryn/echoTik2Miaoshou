import { describe, expect, it, vi } from 'vitest';
import { parseSkuTermsJson, saveSkuTerms, skuTermsToJson } from '@/modules/miaoshou/sku-terms';

/** 内存版 storage，避免依赖 chrome.storage */
const { store } = vi.hoisted(() => ({ store: {} as Record<string, unknown> }));

vi.mock('@/modules/storage', () => ({
  storageGet: async (key: string) => store[key],
  storageSet: async (key: string, value: unknown) => {
    store[key] = value;
  },
}));


describe('parseSkuTermsJson', () => {
  it('解析数组并去掉首尾空白', () => {
    const res = parseSkuTermsJson('[{"dimension":" 颜色 ","source":" 红色 ","target":" Rojo "}]');
    expect(res.errors).toEqual([]);
    expect(res.drafts).toEqual([{ dimension: '颜色', source: '红色', target: 'Rojo' }]);
  });

  it('报错：JSON 非法、字段缺失、重复条目', () => {
    expect(parseSkuTermsJson('{oops').errors[0]).toContain('JSON 解析失败');
    expect(parseSkuTermsJson('[{"dimension":"颜色","source":"红色","target":""}]').errors[0]).toContain(
      'target 不能为空',
    );
    const dup = parseSkuTermsJson(
      '[{"dimension":"颜色","source":"红色","target":"Rojo"},{"dimension":"颜色","source":"红色","target":"Rojo"}]',
    );
    expect(dup.errors[0]).toContain('重复条目');
  });

  it('兼容「维度||原值」键值写法', () => {
    const res = parseSkuTermsJson('{"颜色||红色":"Rojo"}');
    expect(res.drafts).toEqual([{ dimension: '颜色', source: '红色', target: 'Rojo' }]);
    expect(res.warnings.length).toBe(1);
  });
});

describe('saveSkuTerms', () => {
  it('保留出现次数，译文改动后不再标记为 LLM 生成，删除的条目被移除', async () => {
    store.sku_terms = {
      '颜色||红色': {
        dimension: '颜色',
        source: '红色',
        target: 'Rojo',
        count: 5,
        fromLlm: true,
        firstSeen: '2026-11-01T00:00:00.000Z',
        lastSeen: '2026-11-02T00:00:00.000Z',
      },
      '尺寸||大': {
        dimension: '尺寸',
        source: '大',
        target: 'Grande',
        count: 2,
        fromLlm: true,
        firstSeen: '2026-11-01T00:00:00.000Z',
        lastSeen: '2026-11-02T00:00:00.000Z',
      },
    };

    const total = await saveSkuTerms([
      { dimension: '颜色', source: '红色', target: 'Rojo intenso' },
      { dimension: '尺寸', source: '小', target: 'Chico' },
    ]);

    const terms = store.sku_terms as Record<string, any>;
    expect(total).toBe(2);
    expect(Object.keys(terms)).toEqual(['颜色||红色', '尺寸||小']);
    expect(terms['颜色||红色']).toMatchObject({
      target: 'Rojo intenso',
      count: 5,
      fromLlm: false,
      firstSeen: '2026-11-01T00:00:00.000Z',
    });
    expect(terms['尺寸||小']).toMatchObject({ count: 0, fromLlm: false });
  });

  it('导出 JSON 按维度与原值排序，且可回读', async () => {
    store.sku_terms = {
      '尺寸||大': { dimension: '尺寸', source: '大', target: 'Grande', count: 1, fromLlm: false, firstSeen: '', lastSeen: '' },
      '颜色||红色': { dimension: '颜色', source: '红色', target: 'Rojo', count: 3, fromLlm: true, firstSeen: '', lastSeen: '' },
    };
    const json = await skuTermsToJson();
    expect(JSON.parse(json)).toEqual([
      { dimension: '尺寸', source: '大', target: 'Grande' },
      { dimension: '颜色', source: '红色', target: 'Rojo' },
    ]);
    expect(parseSkuTermsJson(json).errors).toEqual([]);
  });
});
