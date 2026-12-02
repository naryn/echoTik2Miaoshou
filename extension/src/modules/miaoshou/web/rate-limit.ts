/**
 * 限速与提交互斥
 *
 * - `RateLimiter`：单实例串行，最小间隔 = 1000/qps，另加 0–jitter 毫秒抖动
 * - `SubmissionClaims`：以 `${opportunityId}:${itemId}:${shopId}` 为键的跨标签页互斥，
 *   写 `chrome.storage.local`，TTL 5 分钟，提交完成后立即释放
 */

/** 提交互斥 TTL（毫秒） */
export const CLAIM_TTL_MS = 5 * 60_000;

/** claim 键前缀（与 chrome.storage.local 其它键隔离） */
export const CLAIM_KEY_PREFIX = 'claim:';

/** 限速器可注入依赖 */
export interface RateLimiterOptions {
  /** 每秒请求数（默认 1） */
  qps?: number;
  /** 抖动上限（毫秒，默认 250；0 表示不抖动） */
  jitterMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** 单实例串行限速器 */
export class RateLimiter {
  private readonly intervalMs: number;
  private readonly jitterMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  /** 下一个可用时间点 */
  private nextAt = 0;
  /** 串行队列尾部 */
  private tail: Promise<void> = Promise.resolve();

  constructor(options: RateLimiterOptions = {}) {
    const qps = options.qps && options.qps > 0 ? options.qps : 1;
    this.intervalMs = Math.ceil(1000 / qps);
    this.jitterMs = options.jitterMs ?? 250;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = options.random ?? Math.random;
  }

  /**
   * 取得一个发送许可；并发调用按调用顺序串行等待
   */
  acquire(): Promise<void> {
    const run = this.tail.then(() => this.schedule());
    // 队列不能因为某次失败而中断
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** 实际调度：等到可用时间点，再预约下一次 */
  private async schedule(): Promise<void> {
    const now = this.now();
    const startAt = Math.max(now, this.nextAt);
    if (startAt > now) await this.sleep(startAt - now);
    const jitter = this.jitterMs > 0 ? Math.floor(this.random() * this.jitterMs) : 0;
    this.nextAt = startAt + this.intervalMs + jitter;
  }
}

/** claim 存储（chrome.storage.local / 内存） */
export interface ClaimStore {
  /** 读取过期时间戳（不存在返回 null） */
  read(key: string): Promise<number | null>;
  /** 写入过期时间戳 */
  write(key: string, expireAt: number): Promise<void>;
  /** 删除 */
  remove(key: string): Promise<void>;
}

/** 内存实现（单测 / ego 页面） */
export function createMemoryClaimStore(initial: Record<string, number> = {}): ClaimStore {
  const map = new Map(Object.entries(initial));
  return {
    read: async (key) => map.get(key) ?? null,
    write: async (key, expireAt) => {
      map.set(key, expireAt);
    },
    remove: async (key) => {
      map.delete(key);
    },
  };
}

/** storage.local 的最小结构 */
export interface ClaimStorageLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

/** chrome.storage.local 实现（跨标签页共享） */
export function createStorageClaimStore(storage: ClaimStorageLike): ClaimStore {
  return {
    read: async (key) => {
      const bag = await storage.get(key);
      const value = Number(bag?.[key]);
      return Number.isFinite(value) && value > 0 ? value : null;
    },
    write: async (key, expireAt) => {
      await storage.set({ [key]: expireAt });
    },
    remove: async (key) => {
      await storage.remove(key);
    },
  };
}

/** 提交互斥上下文 */
export interface SubmissionClaimsOptions {
  ttlMs?: number;
  now?: () => number;
  prefix?: string;
}

/**
 * 提交互斥：同一（商机, 商品, 店铺）同一时刻只允许一个执行者
 */
export class SubmissionClaims {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly prefix: string;

  constructor(
    private readonly store: ClaimStore,
    options: SubmissionClaimsOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? CLAIM_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.prefix = options.prefix ?? CLAIM_KEY_PREFIX;
  }

  /**
   * 生成 claim 键
   */
  key(opportunityId: string, itemId: string, shopId: number): string {
    return `${this.prefix}${opportunityId}:${itemId}:${shopId}`;
  }

  /**
   * 抢占互斥；已被他处占用（未过期）返回 false
   * @param key claim 键
   */
  async claim(key: string): Promise<boolean> {
    const existing = await this.store.read(key);
    if (existing != null && existing > this.now()) return false;
    await this.store.write(key, this.now() + this.ttlMs);
    return true;
  }

  /**
   * 释放互斥（提交结束，无论成功失败）
   * @param key claim 键
   */
  async release(key: string): Promise<void> {
    await this.store.remove(key);
  }
}
