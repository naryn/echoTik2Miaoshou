/**
 * SKU 名称映射逻辑测试
 * 重点：JSON 解析容错、最长 key 优先（避免「鹿」抢在「大红麋鹿」前替换）、无级联替换
 */
import { describe, expect, it } from 'vitest';
import { MAX_SKU_NAME_LEN, buildPreview, parseMapping, substitute } from '@/modules/miaoshou/sku-mapping';

describe('parseMapping', () => {
  it('解析对象写法并裁剪首尾空白', () => {
    const { entries, errors } = parseMapping('{" 大红麋鹿 ":" Big Red Reindeer ","SNOW":"Snow"}');
    expect(errors).toEqual([]);
    expect(entries).toEqual([
      { from: '大红麋鹿', to: 'Big Red Reindeer' },
      { from: 'SNOW', to: 'Snow' },
    ]);
  });

  it('解析数组写法', () => {
    const { entries, errors } = parseMapping('[{"from":"企鹅雪人","to":"Penguin Snowman"}]');
    expect(errors).toEqual([]);
    expect(entries).toEqual([{ from: '企鹅雪人', to: 'Penguin Snowman' }]);
  });

  it('非法 JSON 整体拒绝', () => {
    const { entries, errors } = parseMapping('{"a":}');
    expect(entries).toEqual([]);
    expect(errors[0]).toContain('不是合法 JSON');
  });

  it('空内容与空对象', () => {
    expect(parseMapping('   ').entries).toEqual([]);
    expect(parseMapping('   ').errors[0]).toContain('为空');
    expect(parseMapping('{}')).toEqual({ entries: [], errors: [] });
  });

  it('跳过空名称、空新名称、超长新名称与非字符串值', () => {
    const tooLong = 'x'.repeat(MAX_SKU_NAME_LEN + 1);
    const { entries, errors } = parseMapping(
      JSON.stringify({ '': 'a', 空值: '', 超长: tooLong, 数字: 12, 正常: 'ok' }),
    );
    expect(entries).toEqual([{ from: '正常', to: 'ok' }]);
    expect(errors.length).toBe(4);
    expect(errors.some((e) => e.includes('超过'))).toBe(true);
  });

  it('重复 key 以后一条为准并提示', () => {
    const { entries, errors } = parseMapping('[{"from":"A","to":"1"},{"from":"A","to":"2"}]');
    expect(entries).toEqual([{ from: 'A', to: '2' }]);
    expect(errors.some((e) => e.includes('重复'))).toBe(true);
  });

  it('顶层不是对象/数组时提示格式', () => {
    const { entries, errors } = parseMapping('"abc"');
    expect(entries).toEqual([]);
    expect(errors[0]).toContain('映射必须是对象');
  });
});

describe('substitute', () => {
  const entries = [
    { from: '鹿', to: 'deer' },
    { from: '大红麋鹿', to: 'Big Red Reindeer' },
  ];

  it('同一位置最长名称优先', () => {
    expect(substitute('大红麋鹿', entries)).toBe('Big Red Reindeer');
    expect(substitute('小鹿', entries)).toBe('小deer');
  });

  it('不做级联替换（映射值里的 key 不会被二次命中）', () => {
    expect(substitute('A', [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }])).toBe('B');
  });

  it('大小写敏感', () => {
    expect(substitute('SNOW', [{ from: 'snow', to: 'x' }])).toBe('SNOW');
    expect(substitute('snow', [{ from: 'snow', to: 'x' }])).toBe('x');
  });

  it('只替换命中的片段，保留其余文本', () => {
    expect(substitute('A-大红麋鹿-B', entries)).toBe('A-Big Red Reindeer-B');
  });

  it('空文本或空映射原样返回', () => {
    expect(substitute('', entries)).toBe('');
    expect(substitute('大红麋鹿', [])).toBe('大红麋鹿');
  });
});

describe('buildPreview', () => {
  it('统计命中输入框数、处数与逐条命中次数', () => {
    const result = buildPreview(
      ['大红麋鹿', 'SNOW', '鹿鹿', '未命中'],
      [
        { from: '大红麋鹿', to: 'Big Red Reindeer' },
        { from: '鹿', to: 'deer' },
        { from: 'SNOW', to: 'Snow' },
      ],
    );
    expect(result.changes.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(result.totalReplacements).toBe(4);
    expect(result.hits.find((h) => h.from === '鹿')?.count).toBe(2);
  });

  it('全部命中时 changes 覆盖所有输入框且顺序稳定', () => {
    const result = buildPreview(['A', 'A'], [{ from: 'A', to: 'B' }]);
    expect(result.changes).toEqual([
      { index: 0, before: 'A', after: 'B' },
      { index: 1, before: 'A', after: 'B' },
    ]);
  });
});
