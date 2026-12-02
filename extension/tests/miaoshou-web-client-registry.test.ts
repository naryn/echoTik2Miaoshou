import { describe, expect, it, vi } from 'vitest';
import type { MiaoshouWebClient } from '@/modules/miaoshou/web/client';
import type { HeaderPolicyMode } from '@/modules/miaoshou/web/header-policy';
import { createMiaoshouClientRegistry } from '@/modules/miaoshou/web/client-registry';

describe('createMiaoshouClientRegistry', () => {
  it('同一写入头策略复用同一个客户端实例', () => {
    const create = vi.fn(
      (mode: HeaderPolicyMode) => ({ mode }) as unknown as MiaoshouWebClient,
    );
    const getClient = createMiaoshouClientRegistry(create);
    const first = getClient('none');
    const second = getClient('none');
    expect(first).toBe(second);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith('none');
  });

  it('策略切换时新建实例，切换回来仍复用旧实例', () => {
    const create = vi.fn(
      (mode: HeaderPolicyMode) => ({ mode }) as unknown as MiaoshouWebClient,
    );
    const getClient = createMiaoshouClientRegistry(create);
    const none = getClient('none');
    const replay = getClient('replay');
    expect(replay).not.toBe(none);
    expect(getClient('none')).toBe(none);
    expect(getClient('replay')).toBe(replay);
    expect(create).toHaveBeenCalledTimes(2);
  });
});
