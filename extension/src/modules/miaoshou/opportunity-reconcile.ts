/**
 * 远端提报记录对账
 *
 * `searchSubmissionRecordList` 是妙手侧的真实结果：每轮把远端记录并入本地台账，
 * 并按状态决定本轮是否跳过候选：
 * - APPROVED / PENDING：永久跳过（已通过 / 待审核，等下一轮对账）
 * - REJECTED：只在 7 天冷却内跳过，超期恢复可提报
 * - 其他状态或缺少提报时间：保守跳过，避免重复提报
 *
 * 对账只更新本地台账，不写 outbox——远端记录本身就是服务端的权威结果，
 * 回写 outbox 会用远端信息覆盖服务端已有的标题/分数/提报时间。
 */
import type { SubmissionLedgerRecord, SubmissionRecord } from '@/shared/types/opportunity';
import { REJECTION_COOLDOWN_DAYS } from './web/policy';

const DAY_MS = 86_400_000;

/** 对账入参 */
export interface ReconcileOptions {
  /** 远端提报记录（按店铺查询） */
  records: SubmissionRecord[];
  /** 本地台账快照 */
  ledger: SubmissionLedgerRecord[];
  /** 当前店铺 */
  shopId: number;
  /** 当前时间 */
  now: number;
  /** 商机 ID → 标题，用于给远端独有记录补标题 */
  titleById?: Map<string, string>;
  /** 驳回冷却天数（默认 7） */
  cooldownDays?: number;
}

/** 对账结果 */
export interface ReconcileResult {
  /** 本轮应跳过的（商机:商品）集合 */
  knownPairs: Set<string>;
  /** 合并后的本地台账 */
  ledger: SubmissionLedgerRecord[];
  /** 新增或状态变化、需要落盘的记录 */
  changed: SubmissionLedgerRecord[];
}

/**
 * 解析妙手提报时间（`YYYY-MM-DD HH:mm:ss`，东八区）
 * @param text 原始时间字符串
 */
export function parseSubmitTime(text: string): number | null {
  if (!text) return null;
  const normalized = text.includes('T') ? text : text.replace(' ', 'T');
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalized) ? normalized : `${normalized}+08:00`;
  const ts = new Date(withZone).getTime();
  return Number.isFinite(ts) ? ts : null;
}

/**
 * 远端记录是否应阻断本轮提报
 * @param status 远端状态（已转大写）
 * @param submittedAt 提报时间戳
 * @param now 当前时间
 * @param cooldownMs 驳回冷却时长
 */
function shouldSkipRemote(
  status: string,
  submittedAt: number | null,
  now: number,
  cooldownMs: number,
): boolean {
  if (status === 'APPROVED' || status === 'PENDING') return true;
  if (status === 'REJECTED') {
    // 缺少提报时间时无法判断冷却是否结束，保守跳过
    if (submittedAt == null) return true;
    return now - submittedAt < cooldownMs;
  }
  return true;
}

/**
 * 合并状态：APPROVED 最高，其次 REJECTED，PENDING 不覆盖已终结状态
 * @param previous 本地状态
 * @param remote 远端状态
 */
function mergeStatus(previous: string, remote: string): string {
  const prev = previous.toUpperCase();
  const next = remote.toUpperCase();
  if (!next || prev === next) return prev || next || 'UNKNOWN';
  if (prev === 'APPROVED') return prev;
  if (next === 'APPROVED') return next;
  // 远端仍是待审核时不覆盖已驳回的结论
  if (prev === 'REJECTED' && next === 'PENDING') return prev;
  return next;
}

/** 配对键（不含店铺，台账按商铺分别保存） */
function pairKey(opportunityId: string, platformItemId: string): string {
  return `${opportunityId}:${platformItemId}`;
}

/**
 * 对账：远端记录 → 跳过集合 + 合并后的本地台账
 * @param options 对账入参
 */
export function reconcileSubmissionRecords(options: ReconcileOptions): ReconcileResult {
  const cooldownDays = options.cooldownDays ?? REJECTION_COOLDOWN_DAYS;
  const cooldownMs = Math.max(0, cooldownDays) * DAY_MS;
  const knownPairs = new Set<string>();
  const changed: SubmissionLedgerRecord[] = [];
  const ledger = [...options.ledger];
  const index = new Map<string, number>();
  ledger.forEach((item, i) => {
    if (item.shop_id === options.shopId) {
      index.set(pairKey(item.opportunity_id, item.platform_item_id), i);
    }
  });

  for (const record of options.records) {
    const opportunityId = String(record.opportunityId ?? '').trim();
    const platformItemId = String(record.platformItemId ?? '').trim();
    if (!opportunityId || !platformItemId) continue;

    const key = pairKey(opportunityId, platformItemId);
    const status = String(record.status ?? '').toUpperCase();
    const submittedAt = parseSubmitTime(record.gmtSubmit ?? '');
    if (shouldSkipRemote(status, submittedAt, options.now, cooldownMs)) {
      knownPairs.add(key);
    }

    const at = index.get(key);
    if (at == null) {
      const created: SubmissionLedgerRecord = {
        id: `${opportunityId}:${platformItemId}:${options.shopId}`,
        opportunity_id: opportunityId,
        platform_item_id: platformItemId,
        shop_id: options.shopId,
        status: status || 'UNKNOWN',
        reason: record.rejectionReason ?? '',
        score: 0,
        title: options.titleById?.get(opportunityId) ?? '',
        at: submittedAt ?? options.now,
        dry_run: false,
      };
      ledger.push(created);
      changed.push(created);
      index.set(key, ledger.length - 1);
      continue;
    }

    const previous = ledger[at];
    const nextStatus = mergeStatus(previous.status, status);
    // 只有驳回结论才写入原因，避免把驳回原因挂到已通过/待审核记录上
    const nextReason =
      nextStatus === 'REJECTED' ? record.rejectionReason || previous.reason : previous.reason;
    const statusChanged = nextStatus !== previous.status.toUpperCase();
    const reasonChanged = nextReason !== previous.reason;
    if (!statusChanged && !reasonChanged) continue;
    const updated: SubmissionLedgerRecord = {
      ...previous,
      status: nextStatus,
      reason: nextReason,
    };
    ledger[at] = updated;
    changed.push(updated);
  }

  return { knownPairs, ledger, changed };
}
