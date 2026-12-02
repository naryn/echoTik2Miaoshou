/**
 * 商品本地化纯逻辑测试：词典优先合并、SKU 翻译、JSON 解析容错、提示词拼装。
 */
import { describe, expect, it } from 'vitest';
import {
  applySkuDictionary,
  buildAppliedRecord,
  buildLocalizationMessages,
  buildLocalizationUserPrompt,
  buildReplayInput,
  buildSkuReverseMap,
  findAppliedRecord,
  mergeSkuMappings,
  normalizeSkuValue,
  parseLocalizationPayload,
  prependAppliedRecord,
  replaceAppliedDescription,
  resolveSkuMappingConflicts,
  translateSkuItems,
  type LocalizationAppliedRecord,
  type ProductLocalizationInput,
  type ProductLocalizationResult,
} from '@/modules/miaoshou/product-localization';

const sampleInput: ProductLocalizationInput = {
  title: 'USB铜线LED灯串',
  description: '柔性铜线，节日装饰',
  attributes: { 材质: '铜线', 供电: 'USB' },
  sku: [
    { id: 'sku_001', attributes: { 颜色: '暖白色', 规格: '1米10灯' } },
    { id: 'sku_002', attributes: { 颜色: '彩色', 规格: '2米20灯' } },
  ],
};

describe('normalizeSkuValue', () => {
  it('去掉营销词与装饰符号', () => {
    expect(normalizeSkuValue('🔥爆款现货 红色')).toBe('红色');
    expect(normalizeSkuValue('黑色包邮')).toBe('黑色');
  });

  it('括号内仅含营销词时删除，含规格信息则保留', () => {
    expect(normalizeSkuValue('红色(热销)')).toBe('红色');
    expect(normalizeSkuValue('红色(加厚)')).toBe('红色(加厚)');
  });

  it('单字颜色补全为标准名', () => {
    expect(normalizeSkuValue('红')).toBe('红色');
    expect(normalizeSkuValue('蓝')).toBe('蓝色');
  });

  it('清洗后为空或只剩修饰字时回退原文', () => {
    expect(normalizeSkuValue('包邮')).toBe('包邮');
    expect(normalizeSkuValue('现货款')).toBe('现货款');
    expect(normalizeSkuValue('1米10灯')).toBe('1米10灯');
  });

  it('全角字母数字转半角', () => {
    expect(normalizeSkuValue('ＸＬ')).toBe('XL');
  });
});

describe('applySkuDictionary', () => {
  it('命中词典的维度名与值返回映射，未命中项忽略', () => {
    const dict = applySkuDictionary([
      { id: 'a', attributes: { 颜色: '暖白色', 未知维度: '未知值' } },
    ]);
    expect(dict.attribute_mapping).toEqual({ 颜色: 'Color' });
    expect(dict.value_mapping).toEqual({ 暖白色: 'Blanco cálido' });
  });

  it('空 SKU 返回空映射', () => {
    expect(applySkuDictionary([])).toEqual({
      attribute_mapping: {},
      value_mapping: {},
      value_mapping_by_attribute: {},
    });
  });

  it('维度内词典优先：尺寸里的「小」译 Pequeño', () => {
    const dict = applySkuDictionary([{ id: 'a', attributes: { 尺寸: '小' } }]);
    expect(dict.value_mapping_by_attribute).toEqual({ 尺寸: { 小: 'Pequeño' } });
    expect(dict.value_mapping['小']).toBe('Pequeño');
  });

  it('颜色值命中通用词典', () => {
    const dict = applySkuDictionary([{ id: 'a', attributes: { 颜色: '红色' } }]);
    expect(dict.value_mapping['红色']).toBe('Rojo');
    expect(dict.attribute_mapping['颜色']).toBe('Color');
  });

  it('未命中词典的值不写入映射，交给 LLM', () => {
    const dict = applySkuDictionary([{ id: 'a', attributes: { 颜色: '雾霾蓝' } }]);
    expect(dict.value_mapping['雾霾蓝']).toBeUndefined();
  });

  it('同值多译：扁平表移除，仅保留维度映射并给出警告', () => {
    const resolved = resolveSkuMappingConflicts({
      attribute_mapping: { 尺寸: 'Tamaño', 款式: 'Diseño' },
      value_mapping: { 大: 'Grande' },
      value_mapping_by_attribute: {
        尺寸: { 大: 'Grande' },
        款式: { 大: 'Diseño grande' },
      },
    });
    expect(resolved.mappings.value_mapping['大']).toBeUndefined();
    expect(resolved.mappings.value_mapping_by_attribute['尺寸']['大']).toBe('Grande');
    expect(resolved.mappings.value_mapping_by_attribute['款式']['大']).toBe('Diseño grande');
    expect(resolved.warnings[0]).toContain('多种译法');
  });

  it('无冲突时保留扁平映射且不产生警告', () => {
    const resolved = resolveSkuMappingConflicts({
      attribute_mapping: { 颜色: 'Color' },
      value_mapping: { 红色: 'Rojo' },
      value_mapping_by_attribute: { 颜色: { 红色: 'Rojo' } },
    });
    expect(resolved.mappings.value_mapping['红色']).toBe('Rojo');
    expect(resolved.warnings).toEqual([]);
  });

  it('translateSkuItems 按维度取译文', () => {
    const items = translateSkuItems(
      [{ id: 'a', attributes: { 尺寸: '大', 颜色: '红色' } }],
      { 尺寸: 'Tamaño', 颜色: 'Color' },
      { 红色: 'Rojo' },
      { 尺寸: { 大: 'Grande' } },
    );
    expect(items[0].attributes).toEqual({ Tamaño: 'Grande', Color: 'Rojo' });
  });
});

describe('mergeSkuMappings', () => {
  it('词典命中项优先覆盖 LLM 结果', () => {
    const merged = mergeSkuMappings(
      { attribute_mapping: { 颜色: 'Color' }, value_mapping: { 暖白色: 'Blanco cálido' } },
      { attribute_mapping: { 颜色: 'Couleur', 型号: 'Modelo' }, value_mapping: { 暖白色: 'Blanc' } },
    );
    expect(merged.attribute_mapping['颜色']).toBe('Color');
    expect(merged.attribute_mapping['型号']).toBe('Modelo');
    expect(merged.value_mapping['暖白色']).toBe('Blanco cálido');
  });
});

describe('translateSkuItems', () => {
  it('按映射翻译维度名与值，保留 id，未命中项保留原文', () => {
    const items = translateSkuItems(
      sampleInput.sku,
      { 颜色: 'Color', 规格: 'Variante' },
      { 暖白色: 'Blanco cálido', 彩色: 'Multicolor' },
    );
    expect(items).toEqual([
      { id: 'sku_001', attributes: { Color: 'Blanco cálido', Variante: '1米10灯' } },
      { id: 'sku_002', attributes: { Color: 'Multicolor', Variante: '2米20灯' } },
    ]);
  });
});

describe('parseLocalizationPayload', () => {
  it('解析完整结构', () => {
    const result = parseLocalizationPayload({
      content: {
        'zh-CN': { title: '中文标题', description: '中文描述' },
        'es-MX': { title: 'Título', description: 'Descripción' },
      },
      sku: {
        attribute_mapping: { 颜色: 'Color' },
        value_mapping: { 暖白色: 'Blanco cálido' },
        items: [{ id: 'sku_001', attributes: { Color: 'Blanco cálido' } }],
      },
      warnings: ['测试警告'],
    });
    expect(result.content['es-MX'].title).toBe('Título');
    expect(result.sku.value_mapping['暖白色']).toBe('Blanco cálido');
    expect(result.sku.items[0].attributes).toEqual({ Color: 'Blanco cálido' });
    expect(result.warnings).toEqual(['测试警告']);
  });

  it('缺字段时返回安全空值', () => {
    const result = parseLocalizationPayload({});
    expect(result.content['es-MX'].title).toBe('');
    expect(result.content['zh-CN'].description).toBe('');
    expect(result.sku.attribute_mapping).toEqual({});
    expect(result.sku.value_mapping).toEqual({});
    expect(result.sku.items).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('根为数组时取首个元素', () => {
    const result = parseLocalizationPayload([
      { content: { 'es-MX': { title: 'T', description: 'D' }, 'zh-CN': { title: '', description: '' } } },
    ]);
    expect(result.content['es-MX'].title).toBe('T');
  });

  it('过滤非字符串字段与警告', () => {
    const result = parseLocalizationPayload({
      content: { 'es-MX': { title: 123 }, 'zh-CN': {} },
      sku: { value_mapping: { a: 1, b: 'B' } },
      warnings: ['ok', 2, null],
    });
    expect(result.content['es-MX'].title).toBe('');
    expect(result.sku.value_mapping).toEqual({ b: 'B' });
    expect(result.warnings).toEqual(['ok']);
  });
});

describe('已应用记录（二次点击先看历史对比）', () => {
  const input: ProductLocalizationInput = {
    title: '圣诞树裙 红色',
    description: '红色树裙，厂家直销',
    extraInfo: '加厚无纺布，适合 1.2 米圣诞树，可重复使用',
    sku: [
      { id: '颜色:红色', attributes: { 颜色: '红色' } },
      { id: '尺寸:48英寸', attributes: { 尺寸: '48英寸' } },
    ],
  };
  const result: ProductLocalizationResult = {
    content: {
      'zh-CN': { title: '圣诞树裙 红色', description: '红色树裙' },
      'es-MX': { title: 'Falda de árbol roja', description: 'Falda roja para árbol' },
    },
    sku: {
      attribute_mapping: { 颜色: 'Color', 尺寸: 'Tamaño' },
      value_mapping: { 红色: 'Rojo' },
      items: [
        { id: '颜色:红色', attributes: { Color: 'Rojo' } },
        { id: '尺寸:48英寸', attributes: { Tamaño: '48 pulgadas' } },
      ],
    },
    warnings: [],
  };
  const record = buildAppliedRecord(input, result, '2026-12-02T10:00:00.000Z', 'https://erp.91miaoshou.com/x');

  it('生成记录：保留中文原值与西语结果、SKU 前后对照', () => {
    expect(record.sourceTitle).toBe('圣诞树裙 红色');
    expect(record.targetTitle).toBe('Falda de árbol roja');
    expect(record.sourceDescription).toBe('红色树裙，厂家直销');
    expect(record.extraInfo).toBe('加厚无纺布，适合 1.2 米圣诞树，可重复使用');
    expect(record.sku).toEqual([
      { dimension: '颜色', from: '红色', to: 'Rojo' },
      { dimension: '尺寸', from: '48英寸', to: '48 pulgadas' },
    ]);
  });

  it('按页面当前标题匹配历史记录（忽略多余空白）', () => {
    expect(findAppliedRecord([record], '  Falda de árbol  roja ')?.targetTitle).toBe(
      'Falda de árbol roja',
    );
    expect(findAppliedRecord([record], '其他标题')).toBeNull();
    expect(findAppliedRecord([record], '')).toBeNull();
  });

  it('再次翻译时还原中文输入', () => {
    const replay = buildReplayInput(record);
    expect(replay.title).toBe('圣诞树裙 红色');
    expect(replay.description).toBe('红色树裙，厂家直销');
    expect(replay.extraInfo).toBe('加厚无纺布，适合 1.2 米圣诞树，可重复使用');
    expect(replay.attributes).toEqual({ 颜色: '红色', 尺寸: '48英寸' });
    expect(replay.sku.map((s) => s.attributes)).toEqual([{ 颜色: '红色' }, { 尺寸: '48英寸' }]);
  });

  it('反向映射把页面上的西语值还原成中文', () => {
    const reverse = buildSkuReverseMap(record);
    expect(reverse.byAttribute['颜色']['Rojo']).toBe('红色');
    expect(reverse.global['48 pulgadas']).toBe('48英寸');
  });

  it('描述写回：替换上次译文并保留后面原有中文', () => {
    const current = 'Falda roja para árbol\n\n红色树裙，厂家直销';
    expect(replaceAppliedDescription(current, 'Falda roja para árbol', 'Falda navideña roja')).toBe(
      'Falda navideña roja\n\n红色树裙，厂家直销',
    );
    expect(replaceAppliedDescription('原文描述', '旧译文', '新译文')).toBe('新译文\n\n原文描述');
  });

  it('保存记录：同标题去重并保留最新，超出上限淘汰最旧', () => {
    const older: LocalizationAppliedRecord = { ...record, targetTitle: '旧标题', at: '2026-12-01T00:00:00.000Z' };
    const same = { ...record, at: '2026-12-02T11:00:00.000Z' };
    const list = prependAppliedRecord([record, older], same, 2);
    expect(list).toHaveLength(2);
    expect(list[0].at).toBe('2026-12-02T11:00:00.000Z');
    expect(list.filter((r) => r.targetTitle === 'Falda de árbol roja')).toHaveLength(1);
    const capped = prependAppliedRecord([older, { ...older, targetTitle: '更旧' }], same, 2);
    expect(capped).toHaveLength(2);
    expect(capped[0].targetTitle).toBe('Falda de árbol roja');
  });
});

describe('buildLocalizationMessages', () => {
  it('包含原始标题、描述与词典内容', () => {
    const messages = buildLocalizationMessages(sampleInput);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('system');
    expect(messages[1].role).toBe('user');
    const user = messages[1].content;
    expect(user).toContain('USB铜线LED灯串');
    expect(user).toContain('柔性铜线，节日装饰');
    expect(user).toContain('暖白色→Blanco cálido');
  });

  it('用户提示词为纯字符串', () => {
    expect(typeof buildLocalizationUserPrompt(sampleInput)).toBe('string');
  });

  it('补充信息写入提示词，作为描述参考', () => {
    const user = buildLocalizationMessages({
      ...sampleInput,
      extraInfo: '加厚铜线，适合户外使用',
    })[1].content;
    expect(user).toContain('卖家补充信息');
    expect(user).toContain('加厚铜线，适合户外使用');
    expect(user).not.toContain('{{extra_info}}');
  });

  it('页面自动抓取字段写入提示词', () => {
    const user = buildLocalizationMessages({
      ...sampleInput,
      pageFacts: { 材质: '铜线', 品牌: 'Echo' },
    })[1].content;
    expect(user).toContain('页面自动抓取字段');
    expect(user).toContain('材质: 铜线');
    expect(user).not.toContain('{{page_facts}}');
  });

  it('自定义提示词模板会替换占位符', () => {
    const user = buildLocalizationUserPrompt(
      sampleInput,
      '标题={{title}}；描述={{description}}；SKU={{sku}}',
    );
    expect(user).toContain('标题=USB铜线LED灯串');
    expect(user).toContain('描述=柔性铜线，节日装饰');
    expect(user).toContain('颜色=暖白色');
    expect(user).not.toContain('{{title}}');
  });

  it('未知占位符原样保留，空模板回退内置默认', () => {
    expect(buildLocalizationUserPrompt(sampleInput, '{{unknown}}')).toBe('{{unknown}}');
    expect(buildLocalizationUserPrompt(sampleInput, '   ')).toContain('【要求】');
  });

  it('自定义系统提示词覆盖内置默认', () => {
    const messages = buildLocalizationMessages(sampleInput, {
      systemPrompt: '自定义系统提示词',
      userPromptTemplate: '{{title}}',
    });
    expect(messages[0].content).toBe('自定义系统提示词');
    expect(messages[1].content).toBe('USB铜线LED灯串');
  });
});
