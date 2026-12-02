/**
 * 提报结果回传队列（outbox）
 *
 * 提交结果先落 IndexedDB `submission_outbox`，再批量上报服务端台账：
 * `submission_id = ${opportunityId}:${itemId}:${shopId}`，服务端按 client_id + submission_id 幂等。
 * 上报失败按 1s / 5s / 30s 退避重试，仍失败则留在队列下次启动补发，不阻塞提报。
 */
import type { SubmissionLedgerRecord } from '@/shared/types/opportunity';
import { idbDelete, idbGetAll, idbPutAll } from '@/modules/storage';

/** 回传条目（与服务端 batch 接口字段一致） */
export interface SubmissionOutboxItem {
  submission_id: string;
  opportunity_id: string;
  platform_item_id: string;
  shop_id: number;
  status: string;
  reason: string;
  score: number;
  title: string;
  at: number;
  dry_run: boolean;
}

/** 队列存储 */
export interface OutboxStore {
  enqueue(items: SubmissionOutboxItem[]): Promise<void>;
  pending(): Promise<SubmissionOutboxItem[]>;
  ack(submissionIds: string[]): Promise<void>;
}

/** 失败重试间隔（毫秒） */
export const OUTBOX_RETRY_DELAYS_MS = [1000, 5000, 30_000] as const;

/**
 * 生成 submission_id
 */
export function submissionOutboxId(
  opportunityId: string,
  platformItemId: string,
  shopId: number,
): string {
  return `${opportunityId}:${platformItemId}:${shopId}`;
}

/**
 * 台账记录 → 回传条目
 * @param record 本地台账
 */
export function toOutboxItem(record: SubmissionLedgerRecord): SubmissionOutboxItem {
  return {
    submission_id: record.id,
    opportunity_id: record.opportunity_id,
    platform_item_id: record.platform_item_id,
    shop_id: record.shop_id,
    status: record.status,
    reason: record.reason,
    score: record.score,
    title: record.title,
    at: record.at,
    dry_run: record.dry_run,
  };
}

/** IndexedDB 存储结构（主键固定为 id） */
interface StoredOutboxItem extends SubmissionOutboxItem {
  id: string;
}

/**
 * IndexedDB 实现（store：`submission_outbox`）
 */
export function createIndexedDbOutboxStore(): OutboxStore {
  return {
    async enqueue(items) {
      if (!items.length) return;
      await idbPutAll<StoredOutboxItem>(
        'submission_outbox',
        items.map((item) => ({ ...item, id: item.submission_id })),
      );
    },
    async pending() {
      const all = await idbGetAll<StoredOutboxItem>('submission_outbox');
      return all
        .sort((a, b) => a.at - b.at)
        .map(({ id: _id, ...item }) => item);
    },
    async ack(submissionIds) {
      for (const submissionId of submissionIds) {
        await idbDelete('submission_outbox', submissionId);
      }
    },
  };
}

/** 内存实现（单测） */
export function createMemoryOutboxStore(): OutboxStore {
  const map = new Map<string, SubmissionOutboxItem>();
  return {
    async enqueue(items) {
      for (const item of items) map.set(item.submission_id, item);
    },
    async pending() {
      return [...map.values()].sort((a, b) => a.at - b.at);
    },
    async ack(submissionIds) {
      for (const id of submissionIds) map.delete(id);
    },
  };
}

/** 回传队列依赖 */
export interface SubmissionOutboxOptions {
  store: OutboxStore;
  /** 批量上报（服务端幂等） */
  send: (items: SubmissionOutboxItem[]) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  delaysMs?: readonly number[];
  onError?: (error: unknown) => void;
}

/** 回传队列 */
export class SubmissionOutbox {
  private readonly store: OutboxStore;
  private readonly send: (items: SubmissionOutboxItem[]) => Promise<void>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly delaysMs: readonly number[];
  private readonly onError?: (error: unknown) => void;
  /** 串行化 flush，避免并发重复上报 */
  private flushing: Promise<{ synced: number; remaining: number }> | null = null;

  constructor(options: SubmissionOutboxOptions) {
    this.store = options.store;
    this.send = options.send;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.delaysMs = options.delaysMs ?? OUTBOX_RETRY_DELAYS_MS;
    this.onError = options.onError;
  }

  /**
   * 入队（幂等覆盖同 submission_id），不触发上报
   * @param items 回传条目
   */
  async enqueue(items: SubmissionOutboxItem[]): Promise<void> {
    if (!items.length) return;
    await this.store.enqueue(items);
  }

  /**
   * 上报队列；失败按退避重试，全部失败时保留条目
   */
  flush(): Promise<{ synced: number; remaining: number }> {
    if (!this.flushing) {
      this.flushing = this.runFlush().finally(() => {
        this.flushing = null;
      });
    }
    return this.flushing;
  }

  /** 实际上报流程 */
  private async runFlush(): Promise<{ synced: number; remaining: number }> {
    const pending = await this.store.pending();
    if (!pending.length) return { synced: 0, remaining: 0 };
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.delaysMs.length; attempt += 1) {
      try {
        await this.send(pending);
        await this.store.ack(pending.map((item) => item.submission_id));
        const remaining = await this.store.pending();
        return { synced: pending.length, remaining: remaining.length };
      } catch (e) {
        lastError = e;
        if (attempt < this.delaysMs.length) await this.sleep(this.delaysMs[attempt]);
      }
    }
    this.onError?.(lastError);
    return { synced: 0, remaining: pending.length };
  }
}
