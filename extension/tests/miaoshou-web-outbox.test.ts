import { describe, expect, it, vi } from 'vitest';
import type { SubmissionLedgerRecord } from '@/shared/types/opportunity';
import {
  SubmissionOutbox,
  createMemoryOutboxStore,
  submissionOutboxId,
  toOutboxItem,
  type SubmissionOutboxItem,
} from '@/modules/miaoshou/web/outbox';

const RECORD: SubmissionLedgerRecord = {
  id: 'o1:p1:1',
  opportunity_id: 'o1',
  platform_item_id: 'p1',
  shop_id: 1,
  status: 'APPROVED',
  reason: '',
  score: 88,
  title: 'Guirnalda',
  at: 1000,
  dry_run: false,
};

/** 构造 outbox */
function makeOutbox(send: (items: SubmissionOutboxItem[]) => Promise<void>) {
  const store = createMemoryOutboxStore();
  const sleeps: number[] = [];
  const outbox = new SubmissionOutbox({
    store,
    send,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    delaysMs: [1, 2, 3],
  });
  return { outbox, store, sleeps };
}

describe('outbox 条目', () => {
  it('submission_id 由三元组拼成', () => {
    expect(submissionOutboxId('o1', 'p1', 1)).toBe('o1:p1:1');
  });

  it('台账记录转换为回传条目', () => {
    expect(toOutboxItem(RECORD)).toEqual({
      submission_id: 'o1:p1:1',
      opportunity_id: 'o1',
      platform_item_id: 'p1',
      shop_id: 1,
      status: 'APPROVED',
      reason: '',
      score: 88,
      title: 'Guirnalda',
      at: 1000,
      dry_run: false,
    });
  });
});

describe('SubmissionOutbox', () => {
  it('入队按 submission_id 幂等，flush 成功后清空', async () => {
    const send = vi.fn(async () => undefined);
    const { outbox, store } = makeOutbox(send);
    await outbox.enqueue([toOutboxItem(RECORD)]);
    await outbox.enqueue([toOutboxItem({ ...RECORD, status: 'PENDING' })]);
    expect(await store.pending()).toHaveLength(1);
    const result = await outbox.flush();
    expect(result).toEqual({ synced: 1, remaining: 0 });
    expect(send).toHaveBeenCalledWith([expect.objectContaining({ status: 'PENDING' })]);
    expect(await store.pending()).toHaveLength(0);
  });

  it('空队列不调用上报', async () => {
    const send = vi.fn(async () => undefined);
    const { outbox } = makeOutbox(send);
    expect(await outbox.flush()).toEqual({ synced: 0, remaining: 0 });
    expect(send).not.toHaveBeenCalled();
  });

  it('失败按退避重试，成功后 ack', async () => {
    const send = vi.fn(async () => {
      if (send.mock.calls.length < 3) throw new Error('offline');
    });
    const { outbox, sleeps } = makeOutbox(send);
    await outbox.enqueue([toOutboxItem(RECORD)]);
    const result = await outbox.flush();
    expect(result).toEqual({ synced: 1, remaining: 0 });
    expect(sleeps).toEqual([1, 2]);
  });

  it('全部失败时保留条目并回调错误', async () => {
    const send = vi.fn(async () => {
      throw new Error('offline');
    });
    const onError = vi.fn();
    const store = createMemoryOutboxStore();
    const outbox = new SubmissionOutbox({
      store,
      send,
      sleep: async () => undefined,
      delaysMs: [1, 2],
      onError,
    });
    await outbox.enqueue([toOutboxItem(RECORD)]);
    const result = await outbox.flush();
    expect(result).toEqual({ synced: 0, remaining: 1 });
    expect(await store.pending()).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('并发 flush 复用同一轮上报', async () => {
    const send = vi.fn(async () => undefined);
    const { outbox } = makeOutbox(send);
    await outbox.enqueue([toOutboxItem(RECORD)]);
    await Promise.all([outbox.flush(), outbox.flush()]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
