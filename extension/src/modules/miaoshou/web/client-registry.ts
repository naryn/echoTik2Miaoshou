/**
 * 妙手内部接口客户端注册表
 *
 * 限速器（1 QPS）与审计环形缓冲都挂在 `MiaoshouWebClient` 实例上。
 * background 每个 ERP 操作都新建实例会让限速与审计失效，因此按写入头策略
 * 复用实例：dry-run 与 live 各自一个，策略切换时新建。
 */
import type { MiaoshouWebClient } from './client';
import type { HeaderPolicyMode } from './header-policy';

/**
 * 创建按策略缓存的客户端获取函数
 * @param create 实际构造客户端
 */
export function createMiaoshouClientRegistry(
  create: (mode: HeaderPolicyMode) => MiaoshouWebClient,
): (mode: HeaderPolicyMode) => MiaoshouWebClient {
  const cache = new Map<HeaderPolicyMode, MiaoshouWebClient>();
  return (mode) => {
    let client = cache.get(mode);
    if (!client) {
      client = create(mode);
      cache.set(mode, client);
    }
    return client;
  };
}
