/**
 * 商机定时试运行的纯函数规则（background 与页面共用）。
 *
 * 设计约束：
 * - 定时任务只跑 dry-run，真实提报必须人工在页面确认（用户决策）；
 * - MV3 后台会被挂起，定时器由 `chrome.alarms` 驱动，页面负责真正的运行；
 * - 运行中的判定依赖 `opportunity_run_state` 的活跃阶段 + 检查点新鲜度，
 *   避免对悬挂/已结束的检查点重复拉起管理台。
 */
import type { OpportunityRunState, OpportunitySchedule } from '@/shared/types/opportunity';

/** 默认间隔：6 小时 */
export const DEFAULT_OPPORTUNITY_SCHEDULE_INTERVAL_MINUTES = 360;

/** 间隔下限（alarms 周期过短会造成频繁开页） */
export const OPPORTUNITY_SCHEDULE_MIN_MINUTES = 30;

/** 间隔上限（7 天） */
export const OPPORTUNITY_SCHEDULE_MAX_MINUTES = 7 * 24 * 60;

/** 重复触发的节流窗口（5 分钟） */
export const OPPORTUNITY_SCHEDULE_TRIGGER_GAP_MS = 5 * 60 * 1000;

/** 检查点超过该时长未更新视为悬挂（毫秒） */
export const OPPORTUNITY_RUN_STALE_MS = 20 * 60 * 1000;

/** 仍可能正在运行的阶段（DONE/PAUSED/FAILED 不算） */
const ACTIVE_STAGES = new Set(['INIT', 'LISTING', 'CLUSTERING', 'MATCHING']);

/** 默认定时配置：关闭 */
export const DEFAULT_OPPORTUNITY_SCHEDULE: OpportunitySchedule = {
  enabled: false,
  intervalMinutes: DEFAULT_OPPORTUNITY_SCHEDULE_INTERVAL_MINUTES,
};

/**
 * 归一化定时配置：间隔收敛到 30 分钟–7 天，丢弃非法的时间/结果字段
 * @param input 存储里的原始值（可能为空或来自旧版本）
 */
export function normalizeOpportunitySchedule(
  input?: Partial<OpportunitySchedule> | null,
): OpportunitySchedule {
  const rawInterval = Number(input?.intervalMinutes);
  const intervalMinutes = Number.isFinite(rawInterval)
    ? Math.min(
        OPPORTUNITY_SCHEDULE_MAX_MINUTES,
        Math.max(OPPORTUNITY_SCHEDULE_MIN_MINUTES, Math.round(rawInterval)),
      )
    : DEFAULT_OPPORTUNITY_SCHEDULE_INTERVAL_MINUTES;
  const out: OpportunitySchedule = {
    enabled: input?.enabled === true,
    intervalMinutes,
  };
  const triggered = Number(input?.last_triggered_at);
  if (Number.isFinite(triggered) && triggered > 0) out.last_triggered_at = triggered;
  const result = input?.last_result;
  if (
    result
    && Number.isFinite(Number(result.at))
    && (result.status === 'started' || result.status === 'skipped' || result.status === 'error')
  ) {
    out.last_result = {
      at: Number(result.at),
      status: result.status,
      message: String(result.message ?? ''),
    };
  }
  return out;
}

/**
 * 是否有商机运行正在进行
 * @param state 运行检查点
 * @param now 当前时间（毫秒）
 * @param staleMs 检查点未更新超过该时长视为悬挂
 */
export function isOpportunityRunInProgress(
  state: OpportunityRunState | null | undefined,
  now: number,
  staleMs = OPPORTUNITY_RUN_STALE_MS,
): boolean {
  if (!state) return false;
  if (!ACTIVE_STAGES.has(state.stage)) return false;
  return now - state.updated_at <= staleMs;
}

export interface AutoRunDecision {
  trigger: boolean;
  reason: 'ok' | 'disabled' | 'running' | 'throttled';
}

/**
 * 判断这次的定时 alarm 是否应该打开管理台跑一轮
 * @param options.schedule 归一化后的定时配置
 * @param options.runState 最近一次运行检查点
 * @param options.now 当前时间（毫秒）
 */
export function decideOpportunityAutoRun(options: {
  schedule: OpportunitySchedule;
  runState: OpportunityRunState | null | undefined;
  now: number;
}): AutoRunDecision {
  const { schedule, runState, now } = options;
  if (!schedule.enabled) return { trigger: false, reason: 'disabled' };
  if (isOpportunityRunInProgress(runState, now)) return { trigger: false, reason: 'running' };
  if (
    schedule.last_triggered_at != null
    && now - schedule.last_triggered_at < OPPORTUNITY_SCHEDULE_TRIGGER_GAP_MS
  ) {
    return { trigger: false, reason: 'throttled' };
  }
  return { trigger: true, reason: 'ok' };
}
