import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubmissionLedgerRecord } from '@/shared/types/opportunity';

const state = vi.hoisted(() => ({ list: [] as SubmissionLedgerRecord[] }));

vi.mock('@/modules/storage', () => ({
  storageGet: vi.fn(async (key: string) => (key === 'opportunity_submissions' ? state.list : [])),
  storageSet: vi.fn(async (key: string, value: unknown) => {
    if (key === 'opportunity_submissions') state.list = value as SubmissionLedgerRecord[];
  }),
  idbDelete: vi.fn(),
  idbGet: vi.fn(),
  idbGetAll: vi.fn(async () => []),
  idbPut: vi.fn(),
  idbPutAll: vi.fn(),
}));

import { mergeSubmissionLedger } from '@/modules/opportunity/library';

const LOCAL: SubmissionLedgerRecord = {
  id: 'opp1:p1:1',
  opportunity_id: 'opp1',
  platform_item_id: 'p1',
  shop_id: 1,
  status: 'PENDING',
  reason: '',
  score: 88,
  title: 'Guirnalda LED Roja',
  at: 100,
  dry_run: false,
};

describe('mergeSubmissionLedger', () => {
  beforeEach(() => {
    state.list = [{ ...LOCAL }];
  });

  it('只更新状态与原因，保留本地标题、分数与提报时间', async () => {
    await mergeSubmissionLedger([
      {
        ...LOCAL,
        status: 'APPROVED',
        reason: '',
        score: 0,
        title: '',
        at: 999,
      },
    ]);
    expect(state.list).toHaveLength(1);
    expect(state.list[0]).toMatchObject({
      id: 'opp1:p1:1',
      status: 'APPROVED',
      title: 'Guirnalda LED Roja',
      score: 88,
      at: 100,
    });
  });

  it('新增远端独有记录并按提报时间倒序', async () => {
    await mergeSubmissionLedger([
      {
        id: 'opp1:p9:1',
        opportunity_id: 'opp1',
        platform_item_id: 'p9',
        shop_id: 1,
        status: 'APPROVED',
        reason: '',
        score: 0,
        title: 'Guirnalda LED Navideña',
        at: 200,
        dry_run: false,
      },
    ]);
    expect(state.list.map((item) => item.id)).toEqual(['opp1:p9:1', 'opp1:p1:1']);
  });

  it('不触碰其他店铺的台账', async () => {
    const other: SubmissionLedgerRecord = { ...LOCAL, id: 'opp1:p1:99', shop_id: 99, title: 'Otra' };
    state.list = [{ ...LOCAL }, other];
    await mergeSubmissionLedger([{ ...LOCAL, status: 'APPROVED' }]);
    expect(state.list.find((item) => item.shop_id === 99)).toEqual(other);
  });
});
