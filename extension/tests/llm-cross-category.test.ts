import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CROSS_CATEGORY_SCENE_TREE,
  CROSS_CATEGORY_SCENES,
  buildCrossCategoryPrompt,
  chooseCrossCategoryModel,
  hardGate,
  judgeCrossCategoryItems,
  parseCrossCategoryPayload,
  parseScenes,
  resolveCrossCategoryLeaf,
} from '@/modules/llm/cross-category';
import type { LlmConfig } from '@/shared/types/opportunity';

const CONFIG: LlmConfig = {
  base_url: 'http://127.0.0.1:11434',
  model: 'qwen3:27b',
  embed_model: 'bge-m3',
  timeout_ms: 5_000,
};

function item(overrides: Partial<Parameters<typeof hardGate>[0]> = {}) {
  return {
    external_product_id: '1729000001',
    region: 'MX',
    title: 'Organizador de ducha adhesivo',
    price: 129,
    ...overrides,
  };
}

describe('hardGate', () => {
  it('正常轻小件通过', () => {
    expect(hardGate(item()).pass).toBe(true);
  });

  it('价格超过上限时剔除，0 表示关闭价格过滤', () => {
    expect(hardGate(item({ price: 800 }), { priceCap: 500 }).pass).toBe(false);
    expect(hardGate(item({ price: 800 }), { priceCap: 0 }).pass).toBe(true);
  });

  it('命中大件关键词时剔除，忽略重音与大小写', () => {
    expect(hardGate(item({ title: 'Refrigerador francés 400L' })).pass).toBe(false);
    expect(hardGate(item({ title: 'COLCHON queen size' })).pass).toBe(false);
  });

  it('含大件词但本身是轻小配件时放行，交给 LLM 判断', () => {
    expect(hardGate(item({ title: 'Funda para sofá impermeable' })).pass).toBe(true);
    expect(hardGate(item({ title: 'Organizador de lavabo adhesivo' })).pass).toBe(true);
    expect(hardGate(item({ title: 'Organizador para refrigerador' })).pass).toBe(true);
  });

  it('用户额外屏蔽词即使命中配件词也始终生效', () => {
    expect(
      hardGate(item({ title: 'Organizador para refrigerador' }), {
        extraBlockKeywords: ['refrigerador'],
      }).pass,
    ).toBe(false);
  });

  it('关键词按词边界匹配，不误伤包含同串的普通词', () => {
    expect(hardGate(item({ title: 'Salad spinner manual' })).pass).toBe(true);
    expect(hardGate(item({ title: 'Juego de comedor 6 sillas' })).pass).toBe(false);
  });

  it('支持追加自定义屏蔽词', () => {
    expect(
      hardGate(item({ title: 'Caja de herramientas grande' }), {
        extraBlockKeywords: ['caja de herramientas'],
      }).pass,
    ).toBe(false);
  });

  it('缺少标题直接剔除', () => {
    expect(hardGate(item({ title: '   ' })).pass).toBe(false);
  });
});

describe('parseScenes', () => {
  it('只保留合法场景、去重且最多 3 个', () => {
    expect(
      parseScenes(['家居收纳', '不存在的场景', '家居收纳', '浴室用品', '装饰', '洗衣工具']),
    ).toEqual(['家居收纳', '浴室用品', '装饰']);
    expect(parseScenes('家居收纳')).toEqual([]);
  });
});

describe('parseCrossCategoryPayload', () => {
  it('兼容根数组并截断分数、丢弃越界索引', () => {
    const result = parseCrossCategoryPayload(
      [
        { i: 1, lightSmall: true, scenes: ['装饰'], score: 240, reason: 'ok' },
        { i: 3, lightSmall: false, scenes: [], score: -5 },
        { i: 99, lightSmall: true, scenes: ['家居收纳'], score: 80 },
      ],
      2,
    );
    expect(result.get(1)).toMatchObject({ lightSmall: true, score: 100, scenes: ['装饰'] });
    expect(result.get(2)).toBeUndefined();
    expect(result.get(3)).toBeUndefined();
    expect(result.size).toBe(1);
  });

  it('兼容 {items: []} 且缺省 lightSmall 视为 false', () => {
    const result = parseCrossCategoryPayload(
      { items: [{ i: 1, scenes: ['家居日用'], score: 70 }] },
      1,
    );
    expect(result.get(1)?.lightSmall).toBe(false);
  });

  it('matched 命中三级类目时补全对应场景', () => {
    const result = parseCrossCategoryPayload(
      {
        items: [
          { i: 1, lightSmall: true, scenes: [], matched: '气球', score: 75, reason: '派对' },
        ],
      },
      1,
    );
    expect(result.get(1)?.matched).toBe('气球');
    expect(result.get(1)?.matchedScene).toBe('节庆及派对用品');
    expect(result.get(1)?.scenes).toEqual(['节庆及派对用品']);
  });

  it('matched 不合法时忽略，不改动 scenes', () => {
    const result = parseCrossCategoryPayload(
      {
        items: [
          {
            i: 1,
            lightSmall: true,
            scenes: ['装饰'],
            matched: '不存在的类目',
            score: 75,
          },
        ],
      },
      1,
    );
    expect(result.get(1)?.matched).toBeUndefined();
    expect(result.get(1)?.scenes).toEqual(['装饰']);
  });
});

describe('chooseCrossCategoryModel', () => {
  it('优先选择 27B 模型', () => {
    const choice = chooseCrossCategoryModel(
      ['qwen3:14b', 'qwen3:27b', 'llama3:70b'],
      'qwen3:14b',
    );
    expect(choice.model).toBe('qwen3:27b');
    expect(choice.preferred).toBe(true);
  });

  it('没有 27B 时回退配置模型并说明', () => {
    const choice = chooseCrossCategoryModel(['qwen3:14b'], 'qwen3:14b');
    expect(choice.model).toBe('qwen3:14b');
    expect(choice.preferred).toBe(false);
    expect(choice.note).toContain('未发现 27B');
  });
});

describe('judgeCrossCategoryItems', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubLlm(payloads: unknown[]) {
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const content = JSON.stringify(payloads[Math.min(call, payloads.length - 1)]);
        call += 1;
        return {
          ok: true,
          json: async () => ({ message: { content } }),
        } as unknown as Response;
      }),
    );
  }

  it('只把轻小件且命中场景、达到分数的条目入池', async () => {
    stubLlm([
      {
        items: [
          { i: 1, lightSmall: true, scenes: ['浴室用品'], score: 78, reason: '浴室收纳' },
          { i: 2, lightSmall: false, scenes: ['装饰'], score: 80, reason: '大件' },
          { i: 3, lightSmall: true, scenes: [], score: 70, reason: '无场景' },
        ],
      },
    ]);
    const result = await judgeCrossCategoryItems(
      [
        item(),
        item({ external_product_id: '1729000002', title: 'Colchón queen size' }),
        item({ external_product_id: '1729000003', title: 'Cable USB corto' }),
      ],
      CONFIG,
      { minScore: 60 },
    );
    expect(result.gated).toBe(1);
    expect(result.approved).toHaveLength(1);
    expect(result.approved[0]).toMatchObject({
      external_product_id: '1729000001',
      scenes: ['浴室用品'],
      score: 78,
    });
  });

  it('模型缺项时丢弃，不按 0 分入池', async () => {
    stubLlm([{ items: [{ i: 1, lightSmall: true, scenes: ['装饰'], score: 90 }] }]);
    const result = await judgeCrossCategoryItems(
      [item(), item({ external_product_id: '1729000002', title: 'Sticker set' })],
      CONFIG,
    );
    expect(result.approved).toHaveLength(1);
    expect(result.dropped).toBe(1);
  });

  it('连续 3 批失败后中止', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
    );
    const items = Array.from({ length: 17 }, (_, i) =>
      item({ external_product_id: `17290000${i}`, title: `Hook adhesivo ${i}` }),
    );
    const result = await judgeCrossCategoryItems(items, CONFIG);
    expect(result.aborted).toBe(true);
    expect(result.approved).toHaveLength(0);
    expect(result.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('按类目分批调用时可共享连续失败计数', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
    );
    const failureStreak = { count: 0 };
    const first = await judgeCrossCategoryItems(
      Array.from({ length: 16 }, (_, i) =>
        item({ external_product_id: `17292000${i}`, title: `Hook adhesivo ${i}` }),
      ),
      CONFIG,
      { failureStreak },
    );
    expect(first.aborted).toBe(false);
    expect(failureStreak.count).toBe(2);

    const second = await judgeCrossCategoryItems(
      Array.from({ length: 8 }, (_, i) =>
        item({ external_product_id: `17293000${i}`, title: `Hook adhesivo ${i}` }),
      ),
      CONFIG,
      { failureStreak },
    );
    expect(second.aborted).toBe(true);
  });

  it('shouldStop 为 true 时停止后续批次', async () => {
    stubLlm([
      { items: [{ i: 1, lightSmall: true, scenes: ['家居日用'], score: 70 }] },
    ]);
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        return {
          ok: true,
          json: async () => ({
            message: {
              content: JSON.stringify({
                items: [{ i: 1, lightSmall: true, scenes: ['家居日用'], score: 70 }],
              }),
            },
          }),
        } as unknown as Response;
      }),
    );
    const items = Array.from({ length: 9 }, (_, i) =>
      item({ external_product_id: `17291000${i}`, title: `Organizador ${i}` }),
    );
    const result = await judgeCrossCategoryItems(items, CONFIG, {
      shouldStop: () => calls >= 1,
    });
    expect(calls).toBe(1);
    expect(result.approved.length).toBeLessThanOrEqual(8);
  });

  it('入池条目的 reason 标注命中的三级类目', async () => {
    stubLlm([
      {
        items: [
          {
            i: 1,
            lightSmall: true,
            scenes: [],
            matched: '气球',
            score: 82,
            reason: '派对装饰',
          },
        ],
      },
    ]);
    const result = await judgeCrossCategoryItems(
      [item({ title: 'Globos de fiesta 50 piezas' })],
      CONFIG,
    );
    expect(result.approved).toHaveLength(1);
    expect(result.approved[0].scenes).toEqual(['节庆及派对用品']);
    expect(result.approved[0].reason).toContain('气球');
  });

  it('onVerdict 回调返回每条判定与是否通过', async () => {
    stubLlm([
      {
        items: [
          { i: 1, lightSmall: true, scenes: ['装饰'], score: 80, reason: '通过' },
          { i: 2, lightSmall: true, scenes: ['装饰'], score: 20, reason: '低分' },
        ],
      },
    ]);
    const seen: Array<[string, boolean]> = [];
    await judgeCrossCategoryItems(
      [item(), item({ external_product_id: '1729000002', title: 'Cable USB corto' })],
      CONFIG,
      {
        onVerdict: (source, _verdict, approved) =>
          seen.push([source.external_product_id, approved]),
      },
    );
    expect(seen).toEqual([
      ['1729000001', true],
      ['1729000002', false],
    ]);
  });
});

describe('scene tree', () => {
  it('固定 7 个场景且三级类目数与运营口径一致', () => {
    expect(CROSS_CATEGORY_SCENES).toHaveLength(7);
    const counts = Object.fromEntries(
      CROSS_CATEGORY_SCENES.map((scene) => [scene, CROSS_CATEGORY_SCENE_TREE[scene].length]),
    );
    expect(counts).toEqual({
      家居收纳: 7,
      浴室用品: 13,
      装饰: 22,
      家庭护理用品: 22,
      洗衣工具: 14,
      节庆及派对用品: 11,
      家居日用: 7,
    });
    expect(Object.values(CROSS_CATEGORY_SCENE_TREE).flat()).toHaveLength(96);
  });

  it('三级类目可反查场景，并容忍空格差异', () => {
    expect(resolveCrossCategoryLeaf('气球')?.scene).toBe('节庆及派对用品');
    expect(resolveCrossCategoryLeaf('厕所用纸&湿巾')?.scene).toBe('家庭护理用品');
    expect(resolveCrossCategoryLeaf('收纳盒')?.scene).toBe('家居收纳');
    expect(resolveCrossCategoryLeaf('不存在')).toBeUndefined();
  });

  it('提示词内嵌三级类目与 matched 输出要求', () => {
    const prompt = buildCrossCategoryPrompt([item()], '宠物用品');
    expect(prompt).toContain('气球');
    expect(prompt).toContain('洗衣机清洁剂');
    expect(prompt).toContain('收纳盒');
    expect(prompt).toContain('matched');
    expect(prompt).toContain('96');
  });
});