/**
 * 商机方向优先级：把搜索量、在售商品数、趋势信号折算成 0–100 的簇/商机优先级。
 *
 * 公式（设计文档 5.6）：
 *   demand   = normalize(log(1 + searchVolumeSum))
 *   scarcity = 1 - normalize(log(1 + competitorAvg))
 *   trend    = 0.4*hot + 0.3*delta7d + 0.2*videoPv + 0.1*freshness
 *   priority = 0.45*demand + 0.30*scarcity + 0.25*trend
 *
 * 实测 `competitorProductCount` 常全部是 `< 10`（零方差）：此时 scarcity 失效，
 * 把 0.30 权重按 50/50 分给 demand 与 trend，避免所有簇同分。
 */
import type { OpportunityBrief, OpportunityClusterSummary } from '@/shared/types/opportunity';

/**
 * 解析妙手数值字符串：支持 `<100`、`< 10`、`1.2k`、`3w`、`1,234`、纯数字
 * `<` 前缀是「小于」粗桶，按桶中值（数值一半）估算。
 * @param raw 原始字符串
 */
export function parseCount(raw: unknown): number {
  if (raw == null) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  const text = String(raw).replace(/[\s,]/g, '').toLowerCase();
  if (!text) return 0;
  const match = text.match(/^([<>]?)([\d.]+)(k|w|万)?$/);
  if (!match) return 0;
  let value = Number(match[2]);
  if (!Number.isFinite(value)) return 0;
  if (match[3] === 'k') value *= 1_000;
  if (match[3] === 'w' || match[3] === '万') value *= 10_000;
  if (match[1] === '<') value *= 0.5;
  return value;
}

/**
 * min-max 归一化；所有值相同时返回 0.5（中性），避免除零与虚假差异
 * @param values 原始值
 */
export function minMax(values: number[]): number[] {
  if (!values.length) return [];
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return values.map(() => 0.5);
  return values.map((v) => (v - min) / (max - min));
}

/** 簇指标输入（尚未计算优先级） */
export interface ClusterMetricsInput {
  rep: string;
  keywords: string[];
  opportunityCount: number;
  searchVolumeSum: number;
  competitorAvg: number;
  videoPvAvg: number;
  hotRatio: number;
  freshness: number;
  delta7d: number | null;
  memberIds: string[];
}

/**
 * 计算簇优先级并降序排序
 * @param clusters 簇指标
 */
export function rankClusters(clusters: ClusterMetricsInput[]): OpportunityClusterSummary[] {
  if (!clusters.length) return [];
  const demand = minMax(clusters.map((c) => Math.log1p(Math.max(0, c.searchVolumeSum))));
  const competitor = minMax(clusters.map((c) => Math.log1p(Math.max(0, c.competitorAvg))));
  const competitorZeroVariance = Math.max(...clusters.map((c) => c.competitorAvg)) ===
    Math.min(...clusters.map((c) => c.competitorAvg));
  const scarcity = competitor.map((v) => 1 - v);
  const video = minMax(clusters.map((c) => Math.log1p(Math.max(0, c.videoPvAvg))));
  const hasDelta = clusters.some((c) => c.delta7d != null);
  const delta = minMax(
    clusters.map((c) => (c.delta7d == null ? 0 : Math.max(0, Math.log1p(c.delta7d)))),
  );

  const weights = competitorZeroVariance
    ? { demand: 0.6, scarcity: 0, trend: 0.4 }
    : { demand: 0.45, scarcity: 0.3, trend: 0.25 };

  const out = clusters.map((cluster, i) => {
    const trend = hasDelta
      ? 0.4 * cluster.hotRatio + 0.3 * delta[i] + 0.2 * video[i] + 0.1 * cluster.freshness
      : 0.4 * cluster.hotRatio + 0.2 * video[i] + 0.4 * cluster.freshness;
    const priority = Math.round(
      100 * (weights.demand * demand[i] + weights.scarcity * scarcity[i] + weights.trend * trend),
    );
    return {
      id: 0,
      rep: cluster.rep,
      keywords: cluster.keywords,
      opportunityCount: cluster.opportunityCount,
      searchVolumeSum: cluster.searchVolumeSum,
      competitorAvg: cluster.competitorAvg,
      videoPvAvg: cluster.videoPvAvg,
      hotRatio: cluster.hotRatio,
      freshness: cluster.freshness,
      delta7d: cluster.delta7d,
      priority: Math.max(0, Math.min(100, priority)),
      memberIds: cluster.memberIds,
    };
  });

  out.sort((a, b) => b.priority - a.priority || b.searchVolumeSum - a.searchVolumeSum);
  out.forEach((cluster, index) => {
    cluster.id = index;
  });
  return out;
}

/**
 * 簇内商机优先级：簇优先级占 60%，簇内搜索量归一化占 40%
 * @param clusters 已排好序的簇
 * @param rows 商机摘要（按 id 关联）
 */
export function rankOpportunities(
  clusters: OpportunityClusterSummary[],
  rows: OpportunityBrief[],
): Record<string, number> {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const out: Record<string, number> = {};
  for (const cluster of clusters) {
    const members = cluster.memberIds
      .map((id) => byId.get(id))
      .filter((row): row is OpportunityBrief => !!row);
    const volumes = members.map((row) => Math.log1p(Math.max(0, parseCount(row.searchVolume))));
    const normalized = minMax(volumes);
    members.forEach((row, index) => {
      out[row.id] = Math.round(0.6 * cluster.priority + 0.4 * normalized[index] * 100);
    });
  }
  return out;
}

/**
 * 按商机类型交错簇顺序（关键词、商品、关键词、商品…）
 *
 * 商品商机的搜索量普遍为 0，全局按优先级排序会被关键词簇挤到队尾；
 * 交错后两类商机都能在单次提交上限用尽前被处理。
 * 簇类型取成员多数：商品商机占一半以上视为商品簇。
 * @param clusters 已按优先级降序的簇
 * @param rows 全部商机（用于判定成员类型）
 */
export function interleaveByOpportunityType(
  clusters: OpportunityClusterSummary[],
  rows: OpportunityBrief[],
): OpportunityClusterSummary[] {
  const typeById = new Map(
    rows.map((row) => [
      row.id,
      String(row.opportunityType ?? '').toUpperCase() === 'PRODUCT' ? 'PRODUCT' : 'KEYWORD',
    ]),
  );
  const keyword: OpportunityClusterSummary[] = [];
  const product: OpportunityClusterSummary[] = [];
  for (const cluster of clusters) {
    const productMembers = cluster.memberIds.filter(
      (id) => typeById.get(id) === 'PRODUCT',
    ).length;
    const isProduct =
      cluster.memberIds.length > 0 && productMembers * 2 >= cluster.memberIds.length;
    (isProduct ? product : keyword).push(cluster);
  }
  const out: OpportunityClusterSummary[] = [];
  const rounds = Math.max(keyword.length, product.length);
  for (let i = 0; i < rounds; i += 1) {
    if (keyword[i]) out.push(keyword[i]);
    if (product[i]) out.push(product[i]);
  }
  return out;
}

/**
 * 簇内商机排序：优先级降序；同分时搜索量高者优先
 * @param members 商机
 * @param priority 商机优先级表
 */
export function sortOpportunities(
  members: OpportunityBrief[],
  priority: Record<string, number>,
): OpportunityBrief[] {
  return [...members].sort(
    (a, b) =>
      (priority[b.id] ?? 0) - (priority[a.id] ?? 0) ||
      parseCount(b.searchVolume) - parseCount(a.searchVolume) ||
      a.title.localeCompare(b.title),
  );
}
