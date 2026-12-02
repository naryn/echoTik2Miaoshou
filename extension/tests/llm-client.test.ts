import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildScoreMessages,
  buildScorePrompt,
  buildVerifyPrompt,
  chatJsonOpenAI,
  extractJson,
  guardScore,
  parseScorePayload,
  parseVerifyPayload,
  prefilterCandidates,
  scoreAndPick,
} from '@/modules/llm/client';
import type { LlmConfig, OpportunityBrief } from '@/shared/types/opportunity';

const config: LlmConfig = {
  base_url: 'http://127.0.0.1:11434',
  model: 'qwen3:14b',
  embed_model: 'bge-m3',
  timeout_ms: 5000,
};

const opp: OpportunityBrief = {
  id: 'o1',
  title: 'Guirnalda LED USB Navideña',
  keywords: 'Guirnalda,LED,USB',
  site: 'MX',
  cat: '家居用品 > 节日和派对用品 > 节日装饰',
};

/** 构造 ollama 响应 */
function ollama(payload: unknown): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return {
    ok: true,
    status: 200,
    json: async () => ({ message: { content: JSON.stringify(payload) } }),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('extractJson', () => {
  it('剥离 ```json 围栏', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });
  it('从解释性文本里截取 JSON', () => {
    expect(extractJson('结果如下：{"a":2} 完毕')).toEqual({ a: 2 });
  });
  it('非法输出返回 null', () => {
    expect(extractJson('not json')).toBeNull();
    expect(extractJson('')).toBeNull();
  });
  it('剥离订阅转 API 网关的 <escape> 包裹', () => {
    expect(extractJson('<escape>{"a":3}</escape>')).toEqual({ a: 3 });
  });
});

describe('chatJsonOpenAI', () => {
  it('按 OpenAI 兼容协议请求并解析 JSON', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '<escape>{"ok":true}</escape>' } }],
        }),
      };
    });
    const out = await chatJsonOpenAI(
      {
        base_url: 'http://127.0.0.1:8000/v1/',
        api_key: 'secret',
        model: 'gpt-6-mini',
        timeout_ms: 5000,
      },
      [{ role: 'user', content: 'hi' }],
      512,
      { temperature: 0.2 },
    );
    expect(out).toEqual({ ok: true });
    expect(calls[0].url).toBe('http://127.0.0.1:8000/v1/chat/completions');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer secret');
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.model).toBe('gpt-6-mini');
    expect(body.max_tokens).toBe(512);
    expect(body.temperature).toBe(0.2);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.stream).toBe(false);
  });
});

describe('parseScorePayload', () => {
  it('截断分数、忽略越界索引、缺项不补', () => {
    const parsed = parseScorePayload(
      {
        requiredType: 'luces LED',
        requiredAttrs: 'Navidad + USB',
        scores: [
          { i: 1, score: 150, evidence: 'a', reason: 'r', sameType: true },
          { i: 2, score: -5, evidence: '', reason: 'r' },
          { i: 9, score: 90, evidence: '', reason: 'r' },
        ],
      },
      2,
    );
    expect(parsed.requiredType).toBe('luces LED');
    expect(parsed.items.size).toBe(2);
    expect(parsed.items.get(1)?.score).toBe(100);
    expect(parsed.items.get(2)?.score).toBe(0);
  });

  it('缺少布尔字段时默认 true，避免误压分', () => {
    const parsed = parseScorePayload({ scores: [{ i: 1, score: 88 }] }, 1);
    expect(parsed.items.get(1)).toMatchObject({ sameType: true, festivalOk: true, attrsOk: true });
  });
});

describe('guardScore', () => {
  const title = 'Guirnalda de Nochebuena con Luces LED USB';
  it('evidence 无效压到 55', () => {
    expect(guardScore(90, 'control remoto inalámbrico', title, opp.title).score).toBe(55);
  });
  it('跨节庆压到 55', () => {
    expect(
      guardScore(90, 'Luces LED USB', 'Luces LED USB para Halloween', 'Guirnalda Navideña').score,
    ).toBe(55);
  });
  it('低分不处理', () => {
    expect(guardScore(40, '', title, opp.title)).toEqual({ score: 40, note: '' });
  });
  it('全部通过保持原分', () => {
    expect(guardScore(90, 'Luces LED USB', title, opp.title).score).toBe(90);
  });
});

describe('提示词', () => {
  it('包含四步结构与全部索引要求', () => {
    const prompt = buildScorePrompt(opp, [{ title: 'A' }, { title: 'B' }]);
    expect(prompt).toContain('PASO 1');
    expect(prompt).toContain('PASO 4');
    expect(prompt).toContain('requiredType');
    expect(prompt).toContain('con TODOS los índices (2)');
    expect(prompt).toContain('OPORTUNIDAD');
  });

  it('few-shot：1 system + 4 组往返 + 本次用户消息', () => {
    const messages = buildScoreMessages(opp, [{ title: 'A' }]);
    expect(messages).toHaveLength(10);
    expect(messages[0].role).toBe('system');
    expect(messages.at(-1)?.role).toBe('user');
  });

  it('复核提示词带上类型与属性', () => {
    const prompt = buildVerifyPrompt(opp, 'luces LED', 'USB + 2 metros', [{ title: 'A' }]);
    expect(prompt).toContain('luces LED');
    expect(prompt).toContain('USB + 2 metros');
    expect(prompt).toContain('TODOS los índices (1)');
  });
});

describe('parseVerifyPayload', () => {
  it('解析二分类结果并忽略越界', () => {
    const checks = parseVerifyPayload(
      { checks: [{ i: 1, ok: true }, { i: 2, ok: false, missing: 'falta USB' }, { i: 5, ok: true }] },
      2,
    );
    expect(checks.get(1)?.ok).toBe(true);
    expect(checks.get(2)).toEqual({ ok: false, missing: 'falta USB' });
    expect(checks.has(5)).toBe(false);
  });
});

describe('prefilterCandidates', () => {
  it('向量接口失败时按词法分取 topK', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('offline');
    }));
    const candidates = [
      { id: '1', title: 'Falda de árbol de fieltro' },
      { id: '2', title: 'Guirnalda LED USB Navideña' },
      { id: '3', title: 'Gorro de invierno' },
    ];
    const picked = await prefilterCandidates(opp, candidates, config, 1);
    expect(picked).toHaveLength(1);
    expect(picked[0].id).toBe('2');
  });
});

describe('scoreAndPick', () => {
  const candidates = [
    { id: '1', title: 'Guirnalda LED USB Navideña 2 Metros' },
    { id: '2', title: 'Falda Navideña de Felpa para Árbol' },
  ];

  it('高分候选经复核保留，缺复核项保留原分', async () => {
    const fetchMock = vi
      .fn()
      // 第一批打分
      .mockResolvedValueOnce(
        ollama({
          requiredType: 'guirnalda LED',
          requiredAttrs: 'Navidad + USB',
          scores: [
            { i: 1, sameType: true, festivalOk: true, attrsOk: true, score: 92, evidence: 'Guirnalda LED USB', reason: 'ok' },
            { i: 2, sameType: true, festivalOk: true, attrsOk: true, score: 80, evidence: 'Falda Navideña', reason: 'ok' },
          ],
        }),
      )
      // 二段复核只确认第 1 条：第 2 条缺项应保留原分，而不是压到 55
      .mockResolvedValueOnce(ollama({ checks: [{ i: 1, ok: true }] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await scoreAndPick(opp, candidates, config, { minScore: 60, pick: 5 });
    expect(result.degraded).toBe(false);
    expect(result.requiredType).toBe('guirnalda LED');
    expect(result.scores.find((s) => s.id === '1')).toMatchObject({
      score: 92,
      tier: 'SAME_PRODUCT',
      highConfidence: true,
    });
    expect(result.scores.find((s) => s.id === '2')?.score).toBe(80);
    expect(result.scores.find((s) => s.id === '2')?.reason).toContain('复核缺项');
  });

  it('复核显式 ok=false 仍压到 55', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        ollama({
          requiredType: 'guirnalda LED',
          requiredAttrs: 'Navidad + USB',
          scores: [
            { i: 1, sameType: true, festivalOk: true, attrsOk: true, score: 92, evidence: 'Guirnalda LED USB', reason: 'ok' },
            { i: 2, sameType: true, festivalOk: true, attrsOk: true, score: 80, evidence: 'Falda Navideña', reason: 'ok' },
          ],
        }),
      )
      .mockResolvedValueOnce(
        ollama({
          checks: [
            { i: 1, ok: true },
            { i: 2, ok: false, missing: 'falta USB' },
          ],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await scoreAndPick(opp, candidates, config, { minScore: 60, pick: 5 });
    expect(result.scores.find((s) => s.id === '2')?.score).toBe(55);
    expect(result.scores.filter((s) => s.score >= 60).map((s) => s.id)).toEqual(['1']);
  });

  it('LLM 不可用时降级为词法分', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('offline');
    }));
    const result = await scoreAndPick(opp, candidates, config, { minScore: 60, pick: 5 });
    expect(result.degraded).toBe(true);
    expect(result.scores[0].id).toBe('1');
    expect(result.scores.every((s) => s.reason.includes('词法降级'))).toBe(true);
  });

  it('空候选直接返回空结果', async () => {
    await expect(scoreAndPick(opp, [], config, { minScore: 60, pick: 5 })).resolves.toMatchObject({
      scores: [],
      degraded: false,
      ms: 0,
    });
  });
});
