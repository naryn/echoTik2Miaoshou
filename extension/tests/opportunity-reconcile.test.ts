import { describe, expect, it } from 'vitest';
import type { SubmissionLedgerRecord, SubmissionRecord } from '@/shared/types/opportunity';
import { reconcileSubmissionRecords } from '@/modules/miaoshou/opportunity-reconcile';

const NOW = Date.parse('2026-12-01T10:00:00+08:00');
const DAY = 86_400_000;
const SHOP_ID = 20060318;

/** 远端提报记录 */
function remote(overrides: Partial<SubmissionRecord> = {}): SubmissionRecord {
  return {
    opportunityId: 'opp1',
    platformItemId: 'p1',
    status: 'APPROVED',
    rejectionReason: '',
    gmtSubmit: '2026-11-30 10:00:00',
    ...overrides,
  };
}

/** 本地台账记录 */
function ledgerRecord(overrides: Partial<SubmissionLedgerRecord> = {}): SubmissionLedgerRecord {
  return {
    id: `opp1:p1:${SHOP_ID}`,
    opportunity_id: 'opp1',
    platform_item_id: 'p1',
    shop_id: SHOP_ID,
    status: 'PENDING',
    reason: '',
    score: 88,
    title: 'Guirnalda LED Roja',
    at: NOW - 2 * DAY,
    dry_run: false,
    ...overrides,
  };
}

describe('reconcileSubmissionRecords', () => {
  it('APPROVED / PENDING 始终加入跳过集合', () => {
    const result = reconcileSubmissionRecords({
      records: [
        remote({ platformItemId: 'p1', status: 'APPROVED', gmtSubmit: '2020-01-01 00:00:00' }),
        remote({ platformItemId: 'p2', status: 'PENDING', gmtSubmit: '2020-01-01 00:00:00' }),
      ],
      ledger: [],
      shopId: SHOP_ID,
      now: NOW,
    });
    expect(result.knownPairs.has('opp1:p1')).toBe(true);
    expect(result.knownPairs.has('opp1:p2')).toBe(true);
  });

  it('REJECTED 只在 7 天冷却内跳过', () => {
    const result = reconcileSubmissionRecords({
      records: [
        remote({ platformItemId: 'p1', status: 'REJECTED', gmtSubmit: '2026-11-28 10:00:00' }),
        remote({ platformItemId: 'p2', status: 'REJECTED', gmtSubmit: '2026-11-20 10:00:00' }),
      ],
      ledger: [],
      shopId: SHOP_ID,
      now: NOW,
    });
    expect(result.knownPairs.has('opp1:p1')).toBe(true);
    expect(result.knownPairs.has('opp1:p2')).toBe(false);
  });

  it('REJECTED 缺少提报时间时保守跳过', () => {
    const result = reconcileSubmissionRecords({
      records: [remote({ status: 'REJECTED', gmtSubmit: '' })],
      ledger: [],
      shopId: SHOP_ID,
      now: NOW,
    });
    expect(result.knownPairs.has('opp1:p1')).toBe(true);
  });

  it('PENDING 对账为 APPROVED 时写回状态，保留本地标题与分数', () => {
    const local = ledgerRecord();
    const result = reconcileSubmissionRecords({
      records: [remote({ status: 'APPROVED' })],
      ledger: [local],
      shopId: SHOP_ID,
      now: NOW,
    });
    expect(result.changed).toHaveLength(1);
    expect(result.changed[0]).toMatchObject({
      id: local.id,
      status: 'APPROVED',
      title: 'Guirnalda LED Roja',
      score: 88,
      at: local.at,
    });
    expect(result.ledger[0].status).toBe('APPROVED');
  });

  it('本地 APPROVED 不被远端 REJECTED 降级', () => {
    const result = reconcileSubmissionRecords({
      records: [remote({ status: 'REJECTED', rejectionReason: '类目不符' })],
      ledger: [ledgerRecord({ status: 'APPROVED' })],
      shopId: SHOP_ID,
      now: NOW,
    });
    expect(result.changed).toHaveLength(0);
    expect(result.ledger[0].status).toBe('APPROVED');
  });

  it('远端独有记录补进台账，标题取商机标题、时间取提报时间', () => {
    const result = reconcileSubmissionRecords({
      records: [
        remote({
          platformItemId: 'p9',
          status: 'APPROVED',
          gmtSubmit: '2026-11-25 09:00:00',
        }),
      ],
      ledger: [],
      shopId: SHOP_ID,
      now: NOW,
      titleById: new Map([['opp1', 'Guirnalda LED Navideña']]),
    });
    expect(result.changed).toHaveLength(1);
    expect(result.changed[0]).toMatchObject({
      id: `opp1:p9:${SHOP_ID}`,
      opportunity_id: 'opp1',
      platform_item_id: 'p9',
      shop_id: SHOP_ID,
      status: 'APPROVED',
      title: 'Guirnalda LED Navideña',
      at: Date.parse('2026-11-25T09:00:00+08:00'),
      dry_run: false,
    });
  });

  it('不覆盖同一商机商品在其他店铺的台账', () => {
    const otherShop = ledgerRecord({
      id: 'opp1:p1:99',
      shop_id: 99,
      status: 'PENDING',
      title: 'Otra tienda',
    });
    const result = reconcileSubmissionRecords({
      records: [remote({ status: 'APPROVED' })],
      ledger: [otherShop],
      shopId: SHOP_ID,
      now: NOW,
    });
    expect(result.ledger.find((item) => item.shop_id === 99)).toEqual(otherShop);
    expect(result.ledger.find((item) => item.shop_id === SHOP_ID)?.status).toBe('APPROVED');
  });
});
