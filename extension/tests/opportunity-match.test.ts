import { describe, expect, it } from 'vitest';
import {
  evidenceValid,
  festivalMismatch,
  lexicalScore,
  normalizeTitle,
  pickDiverse,
  titleSimilarity,
} from '@/modules/miaoshou/opportunity-match';

describe('normalizeTitle', () => {
  it('去重音并压缩非字母数字字符', () => {
    expect(normalizeTitle('Guirnalda LED USB Navideña, 2m')).toBe('guirnalda led usb navidena 2m');
    expect(normalizeTitle('  Día de Muertos  ')).toBe('dia de muertos');
  });
});

describe('evidenceValid', () => {
  const title = 'Guirnalda de Nochebuena con Luces LED USB Bayas Artificiales';
  it('整段命中为 true', () => {
    expect(evidenceValid('Luces LED USB', title)).toBe(true);
  });
  it('词序不同但实词命中 >=80% 为 true', () => {
    expect(evidenceValid('USB Luces LED', title)).toBe(true);
  });
  it('编造内容为 false', () => {
    expect(evidenceValid('control remoto', title)).toBe(false);
    expect(evidenceValid('', title)).toBe(false);
  });
});

describe('festivalMismatch', () => {
  it('商机是亡灵节、商品是圣诞 -> 冲突', () => {
    expect(
      festivalMismatch(
        'Guirnalda Luces LED Flores Cempaschil',
        'Guirnalda Navideña con Luces LED 2 Metros',
      ),
    ).toBe(true);
  });
  it('商品含同名节庆词 -> 不冲突', () => {
    expect(
      festivalMismatch('Guirnalda Luces LED Flores Cempaschil', 'Flores de Cempasúchil artificiales'),
    ).toBe(false);
  });
  it('商机不含节庆 -> 永不冲突', () => {
    expect(festivalMismatch('USB 8 Mode Remote Fairy Lights', 'Cortina navideña')).toBe(false);
  });
});

describe('lexicalScore', () => {
  it('覆盖率高的标题得分更高', () => {
    const opp = 'Luces LED Gotas Doradas';
    const good = lexicalScore(opp, 'Luces LED Gotas Doradas para árbol');
    const bad = lexicalScore(opp, 'Falda de árbol de Navidad de fieltro');
    expect(good).toBeGreaterThan(bad);
    expect(good).toBeLessThanOrEqual(95);
  });
});

describe('pickDiverse', () => {
  it('跳过近似同款标题', () => {
    const items = [
      { title: 'Luces LED de Cobre con Control Remoto 8 Modos USB' },
      { title: 'Luces LED de Cobre con Control Remoto 8 Modos USB' },
      { title: 'Falda Navideña de Felpa 3D para Árbol' },
    ];
    const picked = pickDiverse(items, 5);
    expect(picked).toHaveLength(2);
    expect(titleSimilarity(items[0].title, items[1].title)).toBe(1);
  });
});
