import { beforeEach, describe, expect, it, vi } from 'vitest';

const { store } = vi.hoisted(() => ({ store: new Map<string, unknown>() }));

// Node 测试环境没有扩展运行时：用内存 Map 顶替 chrome.storage.local
vi.mock('@/modules/storage', () => ({
  storageGet: async (key: string) =>
    store.has(key) ? store.get(key) : key === 'opportunity_word_cache' ? [] : {},
  storageSet: async (key: string, value: unknown) => {
    store.set(key, value);
  },
  idbGet: async () => null,
  idbGetAll: async () => [],
  idbPut: async () => undefined,
  idbPutAll: async () => undefined,
  idbDelete: async () => undefined,
}));

import {
  markOpportunityWords,
  OPPORTUNITY_WORD_TTL_MS,
  skippedOpportunityWords,
} from '@/modules/opportunity/library';

const DAY = 86_400_000;

describe('商机词提报缓存', () => {
  beforeEach(() => store.clear());

  it('2 天内提报过的词会被跳过', async () => {
    await markOpportunityWords([
      { shop_id: 1, word: 'Guirnalda LED Navideña', title: 'Guirnalda LED Navideña', status: 'PENDING', at: Date.now() },
    ]);
    expect(await skippedOpportunityWords(1)).toEqual(['guirnalda led navidena']);
  });

  it('提报通过的词永久跳过（超过 2 天仍然命中）', async () => {
    await markOpportunityWords([
      { shop_id: 1, word: 'guirnalda led navidena', title: 'Guirnalda LED Navideña', status: 'APPROVED', at: Date.now() - 10 * DAY },
    ]);
    expect(await skippedOpportunityWords(1)).toEqual(['guirnalda led navidena']);
  });

  it('未通过的旧词超过 2 天后自动过期', async () => {
    await markOpportunityWords([
      { shop_id: 1, word: 'guirnalda led navidena', title: 'Guirnalda LED Navideña', status: 'REJECTED', at: Date.now() - OPPORTUNITY_WORD_TTL_MS - DAY },
    ]);
    expect(await skippedOpportunityWords(1)).toEqual([]);
  });

  it('按店铺隔离商机词', async () => {
    await markOpportunityWords([
      { shop_id: 1, word: 'guirnalda led navidena', title: 'Guirnalda LED Navideña', status: 'PENDING', at: Date.now() },
    ]);
    expect(await skippedOpportunityWords(2)).toEqual([]);
  });
});
