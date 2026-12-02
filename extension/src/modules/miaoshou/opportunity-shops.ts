/**
 * 多店铺顺序提报编排。
 *
 * 设计：
 * - 逐店调用 `opportunity-runner`，每店有独立配额/台账/断点；
 * - 单次运行的提交上限是「总预算」，跨店铺递减，避免多店放大写入量；
 * - 试运行不消耗预算（stats.submitted 恒为 0），每店都按完整上限跑；
 * - 任一店铺暂停/失败（登录失效、人机验证、手动停止）即中止后续店铺。
 */
import type { MiaoshouShop } from './opportunity-api';
import type { OpportunityConfig, OpportunityRunState } from '@/shared/types/opportunity';

/** 单店运行结果 */
export interface ShopRunOutcome {
  shop: MiaoshouShop;
  /** 正常返回的运行状态 */
  state?: OpportunityRunState;
  /** 运行抛错信息 */
  error?: string;
  /** 未运行的原因（预算用尽） */
  skipped?: string;
}

/** 顺序运行汇总 */
export interface SequentialRunResult {
  outcomes: ShopRunOutcome[];
  totalSubmitted: number;
}

/** 顺序运行入参 */
export interface SequentialRunArgs {
  shops: MiaoshouShop[];
  config: OpportunityConfig;
  /** 本次运行的总提交上限（跨店铺共享） */
  maxSubmissions: number;
  control: { stopped: boolean; paused: boolean };
  /** 单店执行器；返回运行状态 */
  runOne: (shop: MiaoshouShop, config: OpportunityConfig) => Promise<OpportunityRunState>;
  /** 店铺开始的回调（用于日志） */
  onShopStart?: (shop: MiaoshouShop, index: number, budget: number) => void;
}

/**
 * 按顺序逐店运行商机提报
 * @param args 店铺列表、配置、总预算与执行器
 */
export async function runShopsSequentially(args: SequentialRunArgs): Promise<SequentialRunResult> {
  const { shops, config, control, runOne, onShopStart } = args;
  const outcomes: ShopRunOutcome[] = [];
  let totalSubmitted = 0;

  for (const [index, shop] of shops.entries()) {
    if (control.stopped) break;
    const remaining = Math.max(0, args.maxSubmissions - totalSubmitted);
    if (remaining <= 0) {
      outcomes.push({ shop, skipped: '单次提交预算已用尽' });
      continue;
    }
    onShopStart?.(shop, index, remaining);
    try {
      const state = await runOne(shop, {
        ...config,
        shopId: shop.shopId,
        site: shop.site || config.site,
        maxSubmissions: remaining,
      });
      outcomes.push({ shop, state });
      totalSubmitted += state.stats?.submitted ?? 0;
      // 暂停/失败（登录失效、验证、手动停止）不再继续后续店铺
      if (state.stage !== 'DONE') break;
    } catch (e) {
      outcomes.push({ shop, error: (e as Error)?.message ?? String(e) });
      break;
    }
  }

  return { outcomes, totalSubmitted };
}
