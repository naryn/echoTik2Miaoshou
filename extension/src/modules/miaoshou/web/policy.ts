/**
 * 提报策略（OpportunitySubmitter）
 *
 * 只回答「该不该提报这条」，不负责遍历商机与打分：
 * - 跳过规则：已通过永久、待审、7 天内被拒、UNKNOWN 未对账、今日达上限
 * - 配额：按「商机 × 店铺 × 自然日」计，PRODUCT 5 / KEYWORD 10，时区 Asia/Shanghai
 * - 提交：mode=live 才发请求，提交前抢占跨标签页 claim
 */
import type {
  OpportunityConfig,
  OpportunitySubmitMode,
  SubmissionLedgerRecord,
} from '@/shared/types/opportunity';
import type { SubmitStatus } from './client';
import type { SubmissionClaims } from './rate-limit';

/** 提报模式 */
export type SubmitMode = OpportunitySubmitMode;

/** 每日配额 */
export interface DailyQuota {
  PRODUCT: number;
  KEYWORD: number;
}

/** 默认每日配额（前端常量 OPPORTUNITY_TYPE_LIST 的 submitLimit） */
export const DEFAULT_DAILY_QUOTA: DailyQuota = { PRODUCT: 5, KEYWORD: 10 };

/** 拒绝冷却天数 */
export const REJECTION_COOLDOWN_DAYS = 7;

/**
 * UNKNOWN 重试窗口（小时）。
 * 提交网络失败会记 UNKNOWN；对账 24 小时仍没有远端记录时允许重试，
 * 避免该（商机+商品）被永久冻结。重试仍有远端 hasSubmitOpportunity 兜底。
 */
export const UNKNOWN_RETRY_HOURS = 24;

/** 统计时区（与选品队列一致） */
export const QUOTA_TIMEZONE = 'Asia/Shanghai';

const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: QUOTA_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * 东八区自然日键（`YYYY-MM-DD`）
 * @param ts 时间戳
 */
export function shanghaiDayKey(ts: number): string {
  return dayFormatter.format(new Date(ts));
}

/**
 * 解析实际提报模式：新配置用 submitMode，旧配置按 dryRun 推断
 * @param config 覆层配置
 */
export function resolveSubmitMode(
  config: Pick<OpportunityConfig, 'submitMode' | 'dryRun'>,
): SubmitMode {
  if (config.submitMode) return config.submitMode;
  return config.dryRun === false ? 'live' : 'dry-run';
}

/** 跳过判定结果 */
export type SkipDecision = { skip: true; reason: string } | { skip: false };

/**
 * 同一条台账是否应跳过
 * @param record 该（商机, 商品, 店铺）最新台账
 * @param now 当前时间
 * @param options.cooldownDays 拒绝冷却天数（默认 7）
 */
export function decideSkip(
  record: SubmissionLedgerRecord | null | undefined,
  now: number,
  options: { cooldownDays?: number } = {},
): SkipDecision {
  if (!record || record.dry_run) return { skip: false };
  const status = String(record.status ?? '').toUpperCase();
  if (status === 'APPROVED') return { skip: true, reason: '该商品已提报通过' };
  if (status === 'PENDING') return { skip: true, reason: '该商品已提报待审核' };
  if (status === 'UNKNOWN') {
    // 对账窗口内保守跳过；超时后允许重试（远端提交态与提报记录仍会兜底）
    if (!record.at || now - record.at < UNKNOWN_RETRY_HOURS * 3_600_000) {
      return { skip: true, reason: '上次提报结果未知，待对账' };
    }
    return { skip: false };
  }
  if (status === 'REJECTED') {
    const cooldownDays = options.cooldownDays ?? REJECTION_COOLDOWN_DAYS;
    const cooldownMs = cooldownDays * 86_400_000;
    if (!record.at || now - record.at < cooldownMs) {
      return { skip: true, reason: `该商品 ${cooldownDays} 天内被驳回` };
    }
  }
  return { skip: false };
}

/**
 * 某商机某店铺当日已提报条数（不含试运行）
 * @param records 台账
 * @param args 商机/店铺/时间
 */
export function countSubmittedToday(
  records: SubmissionLedgerRecord[],
  args: { opportunityId: string; shopId: number; now: number },
): number {
  const day = shanghaiDayKey(args.now);
  return records.filter(
    (record) =>
      !record.dry_run &&
      record.opportunity_id === args.opportunityId &&
      record.shop_id === args.shopId &&
      shanghaiDayKey(record.at) === day,
  ).length;
}

/**
 * 商机类型对应的每日上限
 * @param opportunityType PRODUCT / KEYWORD（缺省按 KEYWORD）
 * @param quota 自定义配额
 */
export function submitLimitFor(
  opportunityType: string | undefined,
  quota: DailyQuota = DEFAULT_DAILY_QUOTA,
): number {
  return String(opportunityType ?? '').toUpperCase() === 'PRODUCT'
    ? Math.max(0, quota.PRODUCT)
    : Math.max(0, quota.KEYWORD);
}

/** 提报候选 */
export interface SubmissionCandidate {
  id: string;
  title: string;
  score: number;
}

/** 单条计划 */
export interface SubmissionPlanItem extends SubmissionCandidate {
  action: 'submit' | 'hold' | 'skip';
  reason: string;
}

/** 计划入参 */
export interface SubmissionPlanArgs {
  candidates: SubmissionCandidate[];
  ledger: SubmissionLedgerRecord[];
  opportunityId: string;
  shopId: number;
  opportunityType?: string;
  /** 自动提交门槛 */
  submitMinScore: number;
  /** 本轮全局剩余名额（可选） */
  maxSubmissions?: number;
  now?: number;
  quota?: DailyQuota;
  cooldownDays?: number;
}

/** 计划结果 */
export interface SubmissionPlan {
  items: SubmissionPlanItem[];
  submittedToday: number;
  limit: number;
  remaining: number;
}

/**
 * 生成提报计划：阈值 → 跳过 → 配额 → 按分降序取到上限
 * @param args 计划入参
 */
export function planSubmissions(args: SubmissionPlanArgs): SubmissionPlan {
  const now = args.now ?? Date.now();
  const limit = submitLimitFor(args.opportunityType, args.quota);
  const submittedToday = countSubmittedToday(args.ledger, {
    opportunityId: args.opportunityId,
    shopId: args.shopId,
    now,
  });
  const globalLeft = args.maxSubmissions == null ? Number.POSITIVE_INFINITY : Math.max(0, args.maxSubmissions);
  let slots = Math.max(0, Math.min(limit - submittedToday, globalLeft));

  const sorted = [...args.candidates].sort((a, b) => b.score - a.score);
  const items: SubmissionPlanItem[] = [];
  for (const candidate of sorted) {
    const record = args.ledger.find(
      (item) =>
        !item.dry_run &&
        item.opportunity_id === args.opportunityId &&
        item.platform_item_id === candidate.id &&
        item.shop_id === args.shopId,
    );
    const skipped = decideSkip(record, now, { cooldownDays: args.cooldownDays });
    if (skipped.skip) {
      items.push({ ...candidate, action: 'skip', reason: skipped.reason });
      continue;
    }
    if (candidate.score < args.submitMinScore) {
      items.push({ ...candidate, action: 'hold', reason: `低于自动提交门槛 ${args.submitMinScore}` });
      continue;
    }
    if (slots <= 0) {
      items.push({ ...candidate, action: 'skip', reason: '已达今日提报上限' });
      continue;
    }
    slots -= 1;
    items.push({ ...candidate, action: 'submit', reason: '' });
  }
  return { items, submittedToday, limit, remaining: slots };
}

/** 单条提交结果 */
export interface SubmitReport {
  itemId: string;
  status: SubmitStatus | 'DRY_RUN' | 'SKIPPED';
  rejectionReason: string;
  submissionId: string;
  at: number;
}

/** 提交器依赖 */
export interface OpportunitySubmitterOptions {
  /** 只依赖提交方法，便于单测注入 */
  client: { submit(params: { opportunityId: string; itemId: string; shopId: number }): Promise<{
    status: SubmitStatus;
    rejectionReason: string;
    submissionId: string;
    at: number;
  }> };
  mode: SubmitMode;
  claims?: SubmissionClaims;
  now?: () => number;
}

/**
 * 提报执行器：模式门闸 + 跨标签页互斥 + 结果归一
 */
export class OpportunitySubmitter {
  private readonly client: OpportunitySubmitterOptions['client'];
  private readonly mode: SubmitMode;
  private readonly claims?: SubmissionClaims;
  private readonly now: () => number;

  constructor(options: OpportunitySubmitterOptions) {
    this.client = options.client;
    this.mode = options.mode;
    this.claims = options.claims;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * 提交一条
   * @param params 商机 / 商品 / 店铺
   */
  async submitOne(params: {
    opportunityId: string;
    itemId: string;
    shopId: number;
  }): Promise<SubmitReport> {
    const at = this.now();
    const base = { itemId: params.itemId, submissionId: '', at };
    if (this.mode === 'off') {
      return { ...base, status: 'SKIPPED', rejectionReason: '提报已关闭' };
    }
    if (this.mode === 'dry-run') {
      return { ...base, status: 'DRY_RUN', rejectionReason: '' };
    }
    let key: string | undefined;
    if (this.claims) {
      key = this.claims.key(params.opportunityId, params.itemId, params.shopId);
      if (!(await this.claims.claim(key))) {
        return { ...base, status: 'SKIPPED', rejectionReason: '他处正在提交' };
      }
    }
    try {
      const outcome = await this.client.submit(params);
      return {
        itemId: params.itemId,
        status: outcome.status,
        rejectionReason: outcome.rejectionReason,
        submissionId: outcome.submissionId,
        at: outcome.at,
      };
    } finally {
      if (key && this.claims) await this.claims.release(key).catch(() => undefined);
    }
  }
}
