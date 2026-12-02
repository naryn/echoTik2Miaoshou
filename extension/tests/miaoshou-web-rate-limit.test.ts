import { describe, expect, it, vi } from 'vitest';
import {
  CLAIM_TTL_MS,
  RateLimiter,
  SubmissionClaims,
  createMemoryClaimStore,
  createStorageClaimStore,
} from '@/modules/miaoshou/web/rate-limit';

describe('RateLimiter', () => {
  it('按 1 QPS 串行，第二次请求等待一个间隔', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const limiter = new RateLimiter({
      qps: 1,
      jitterMs: 0,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      random: () => 0,
    });
    await limiter.acquire();
    await limiter.acquire();
    expect(sleeps).toEqual([1000]);
  });

  it('并发调用按顺序排队，不重叠', async () => {
    let clock = 0;
    const starts: number[] = [];
    const limiter = new RateLimiter({
      qps: 2,
      jitterMs: 0,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      random: () => 0,
    });
    await Promise.all([
      limiter.acquire().then(() => starts.push(clock)),
      limiter.acquire().then(() => starts.push(clock)),
      limiter.acquire().then(() => starts.push(clock)),
    ]);
    expect(starts).toEqual([0, 500, 1000]);
  });

  it('抖动落在 0–jitter 之间', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const limiter = new RateLimiter({
      qps: 1,
      jitterMs: 250,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      random: () => 0.4,
    });
    await limiter.acquire();
    await limiter.acquire();
    // 1000 基础间隔 + floor(0.4*250)=100 抖动
    expect(sleeps).toEqual([1100]);
  });
});

describe('SubmissionClaims', () => {
  it('同一组合只能抢占一次，释放后可再抢', async () => {
    const claims = new SubmissionClaims(createMemoryClaimStore());
    const key = claims.key('o1', 'p1', 1);
    expect(key).toBe('claim:o1:p1:1');
    expect(await claims.claim(key)).toBe(true);
    expect(await claims.claim(key)).toBe(false);
    await claims.release(key);
    expect(await claims.claim(key)).toBe(true);
  });

  it('过期 claim 可被重新抢占', async () => {
    let clock = 0;
    const claims = new SubmissionClaims(createMemoryClaimStore(), { now: () => clock });
    const key = claims.key('o1', 'p1', 1);
    expect(await claims.claim(key)).toBe(true);
    clock += CLAIM_TTL_MS + 1;
    expect(await claims.claim(key)).toBe(true);
  });

  it('storage 实现读写过期时间戳', async () => {
    const bag: Record<string, unknown> = {};
    const store = createStorageClaimStore({
      get: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        return Object.fromEntries(list.filter((key) => key in bag).map((key) => [key, bag[key]]));
      },
      set: async (items) => {
        Object.assign(bag, items);
      },
      remove: async (keys) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete bag[key];
      },
    });
    const claims = new SubmissionClaims(store);
    const key = claims.key('o1', 'p1', 1);
    expect(await claims.claim(key)).toBe(true);
    expect(bag[key]).toBeGreaterThan(Date.now());
    await claims.release(key);
    expect(bag[key]).toBeUndefined();
  });
});
