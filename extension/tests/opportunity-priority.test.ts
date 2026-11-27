import { describe, expect, it } from 'vitest';
import { minMax, parseCount } from '@/modules/miaoshou/opportunity-priority';

describe('parseCount', () => {
  it('解析妙手的粗桶与单位字符串', () => {
    expect(parseCount('< 10')).toBe(5);
    expect(parseCount('<100')).toBe(50);
    expect(parseCount('1.2k')).toBe(1200);
    expect(parseCount('3w')).toBe(30000);
    expect(parseCount('1,234')).toBe(1234);
    expect(parseCount('195')).toBe(195);
  });
  it('非法值返回 0', () => {
    expect(parseCount(null)).toBe(0);
    expect(parseCount('')).toBe(0);
    expect(parseCount('abc')).toBe(0);
  });
});

describe('minMax', () => {
  it('正常归一化', () => {
    expect(minMax([10, 20, 30])).toEqual([0, 0.5, 1]);
  });
  it('零方差返回中性 0.5', () => {
    expect(minMax([5, 5, 5])).toEqual([0.5, 0.5, 0.5]);
  });
  it('空数组返回空', () => {
    expect(minMax([])).toEqual([]);
  });
});
