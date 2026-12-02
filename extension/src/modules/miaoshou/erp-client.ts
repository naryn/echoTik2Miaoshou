/**
 * 管理台侧妙手操作调用入口（类型安全包装 `miaoshou.erp` 消息）
 */
import { sendMsg } from '@/shared/messaging';
import type { ErpOp, ErpOpParams, ErpOpResult } from './erp-ops';
import type { MessageMap } from '@/shared/types/messages';

/**
 * 调用 background 执行妙手 ERP 操作
 * @param op 操作类型
 * @param params 入参
 */
export async function erpCall<K extends ErpOp>(
  op: K,
  params: ErpOpParams<K>,
): Promise<ErpOpResult<K>> {
  const req = { op, params } as MessageMap['miaoshou.erp']['req'];
  const res = await sendMsg('miaoshou.erp', req);
  return res as ErpOpResult<K>;
}
