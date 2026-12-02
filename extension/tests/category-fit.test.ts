/**
 * 类目适配纯逻辑测试：允许清单、匹配判定、提示词、解析容错。
 */
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_CATEGORY_LEAVES,
  buildCategoryFitMessages,
  buildCategoryFitUserPrompt,
  detectCategoryMismatch,
  formatCategoryCatalog,
  isAllowedCategoryLeaf,
  normalizeCategoryLeaf,
  parseCategoryFitPayload,
} from '@/modules/miaoshou/category-fit';

describe('允许清单', () => {
  it('覆盖 7 个二级类目共 96 个三级类目', () => {
    expect(ALLOWED_CATEGORY_LEAVES).toHaveLength(96);
  });

  it('命中清单内的类目', () => {
    expect(isAllowedCategoryLeaf('气球')).toBe(true);
    expect(isAllowedCategoryLeaf('收纳盒')).toBe(true);
    expect(isAllowedCategoryLeaf('洗衣机清洁剂')).toBe(true);
  });

  it('忽略空白差异', () => {
    expect(normalizeCategoryLeaf(' 厕所用纸&湿巾 ')).toBe('厕所用纸 & 湿巾');
    expect(isAllowedCategoryLeaf('厕所用纸 & 湿巾')).toBe(true);
  });

  it('清单外类目不算命中', () => {
    expect(isAllowedCategoryLeaf('宠物零食')).toBe(false);
    expect(normalizeCategoryLeaf('宠物零食')).toBeNull();
  });
});

describe('detectCategoryMismatch', () => {
  it('未选类目视为不匹配', () => {
    expect(detectCategoryMismatch([])).toEqual({ matched: false, currentLeaf: '' });
  });

  it('末级在清单内视为匹配', () => {
    expect(detectCategoryMismatch(['家居日用', '雨伞'])).toEqual({ matched: true, currentLeaf: '雨伞' });
  });

  it('末级不在清单内视为不匹配', () => {
    expect(detectCategoryMismatch(['宠物用品', '宠物零食'])).toEqual({
      matched: false,
      currentLeaf: '宠物零食',
    });
  });
});

describe('parseCategoryFitPayload', () => {
  it('解析清单内类目并归一化', () => {
    const r = parseCategoryFitPayload({ leaf: '气球', scene: '节庆及派对用品', confidence: 88, reason: '派对装饰' });
    expect(r.recommendation).toEqual({
      leaf: '气球',
      scene: '节庆及派对用品',
      confidence: 88,
      reason: '派对装饰',
    });
    expect(r.warnings).toEqual([]);
  });

  it('清单外类目返回 null 并给出警告', () => {
    const r = parseCategoryFitPayload({ leaf: '宠物零食', confidence: 90 });
    expect(r.recommendation).toBeNull();
    expect(r.warnings[0]).toContain('不在允许清单内');
  });

  it('空 leaf 视为未匹配且不产生警告', () => {
    const r = parseCategoryFitPayload({ leaf: '' });
    expect(r.recommendation).toBeNull();
    expect(r.warnings).toEqual([]);
  });

  it('根为数组取首元素，置信度裁剪到 0-100', () => {
    const r = parseCategoryFitPayload([{ leaf: '收纳盒', confidence: 130 }]);
    expect(r.recommendation?.leaf).toBe('收纳盒');
    expect(r.recommendation?.confidence).toBe(100);
  });

  it('非法类型安全降级', () => {
    const r = parseCategoryFitPayload({ leaf: 123, confidence: 'abc' });
    expect(r.recommendation).toBeNull();
    expect(r.warnings).toEqual([]);
  });
});

describe('提示词', () => {
  it('清单按二级分组展示', () => {
    const catalog = formatCategoryCatalog();
    expect(catalog).toContain('节庆及派对用品（11 个）');
    expect(catalog).toContain('洗衣工具（14 个）');
  });

  it('包含商品信息与当前类目', () => {
    const prompt = buildCategoryFitUserPrompt({
      title: '万圣节宠物衣服',
      description: '搞怪拿刀变身装',
      currentPath: ['宠物用品', '宠物服装'],
    });
    expect(prompt).toContain('万圣节宠物衣服');
    expect(prompt).toContain('宠物用品 > 宠物服装');
    expect(prompt).toContain('不得自创');
  });

  it('消息为 system + user 两条', () => {
    const messages = buildCategoryFitMessages({ title: 't', description: 'd', currentPath: [] });
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(messages[1].content).toContain('（未选择类目）');
  });
});
