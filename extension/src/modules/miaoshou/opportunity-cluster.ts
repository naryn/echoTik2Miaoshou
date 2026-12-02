/**
 * 商机词聚类：把几百个商机收敛成「方向簇」（帽子簇、灯串簇、树裙簇…）。
 *
 * 主链路：bge-m3 向量化 `title + queryWords` → 余弦 k-means。
 * 向量不可用时降级为「标题词 → 种子簇」的贪心分配（只与种子比较，避免链式并簇）。
 */
import type { OpportunityBrief } from '@/shared/types/opportunity';
import { cosine, titleTokens } from './opportunity-match';
import { parseCount, type ClusterMetricsInput } from './opportunity-priority';

/** 向量化函数（可注入；background 用 Ollama /api/embed 实现） */
export type Embedder = (texts: string[]) => Promise<number[][]>;

/** 每簇目标商机数（用于推导 K） */
const TARGET_MEMBERS_PER_CLUSTER = 12;

/**
 * 推导聚类数 K（在单个类目桶内使用）：约每 12 条一簇，至少 2 簇、最多 60 簇
 * @param n 桶内商机数
 */
export function chooseK(n: number): number {
  if (n <= 1) return Math.max(1, n);
  return Math.min(60, Math.max(2, Math.ceil(n / TARGET_MEMBERS_PER_CLUSTER)));
}

/** L2 归一化（零向量原样返回） */
export function l2Normalize(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return norm ? vector.map((v) => v / norm) : vector;
}

/**
 * 余弦 k-means
 * @param vectors 原始向量（内部会归一化）
 * @param k 簇数
 * @param iterations 最大迭代次数
 * @returns 每个向量的簇标签（可能少于 k 个非空簇）
 */
export function kmeansCosine(vectors: number[][], k: number, iterations = 20): number[] {
  const n = vectors.length;
  if (!n) return [];
  const clusters = Math.max(1, Math.min(k, n));
  const unit = vectors.map(l2Normalize);
  const dims = unit[0].length;
  let centroids: number[][] = [];
  for (let i = 0; i < clusters; i += 1) {
    centroids.push([...unit[Math.floor((i * n) / clusters)]]);
  }
  const assign = new Array<number>(n).fill(0);
  for (let iter = 0; iter < iterations; iter += 1) {
    let changed = 0;
    for (let i = 0; i < n; i += 1) {
      let best = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < clusters; c += 1) {
        const sim = cosine(unit[i], centroids[c]);
        if (sim > bestSim) {
          bestSim = sim;
          best = c;
        }
      }
      if (assign[i] !== best) {
        assign[i] = best;
        changed += 1;
      }
    }
    const sums = Array.from({ length: clusters }, () => new Array<number>(dims).fill(0));
    const counts = new Array<number>(clusters).fill(0);
    for (let i = 0; i < n; i += 1) {
      counts[assign[i]] += 1;
      const sum = sums[assign[i]];
      for (let d = 0; d < dims; d += 1) sum[d] += unit[i][d];
    }
    centroids = sums.map((sum, c) => (counts[c] ? l2Normalize(sum) : centroids[c]));
    if (!changed) break;
  }
  return assign;
}

/** 商机距离/相似度用的文本：标题 + 商机词（类目作为硬分组，不参与向量，避免同类目全部并簇） */
export function opportunityText(row: OpportunityBrief): string {
  return `${row.title} ${row.keywords}`.trim();
}

/** 新鲜度：新建 30 天内 1，90 天内 0.6，180 天内 0.3，否则 0 */
export function freshnessOf(createdAt: string | undefined, now: number): number {
  if (!createdAt) return 0;
  const ts = new Date(String(createdAt).replace(' ', 'T') + '+08:00').getTime();
  if (!Number.isFinite(ts)) return 0;
  const days = (now - ts) / 86_400_000;
  if (days < 30) return 1;
  if (days < 90) return 0.6;
  if (days < 180) return 0.3;
  return 0;
}

/** 高频商机词（忽略大小写与空白，按出现次数降序，最多 6 个） */
export function topKeywords(rows: OpportunityBrief[], limit = 6): string[] {
  const counter = new Map<string, number>();
  for (const row of rows) {
    for (const raw of String(row.keywords ?? '').split(',')) {
      const word = raw.trim();
      if (!word) continue;
      const key = word.toLowerCase();
      counter.set(key, (counter.get(key) ?? 0) + 1);
    }
  }
  return [...counter.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([word]) => word);
}

/**
 * 把一组商机聚成方向簇并计算簇指标
 * @param rows 商机
 * @param embedder 向量化函数；抛错时自动降级
 * @param options.previousVolumes 7 天前的商机搜索量（用于算 delta7d）
 * @param options.now 当前时间戳
 */
export async function clusterOpportunities(
  rows: OpportunityBrief[],
  embedder: Embedder | null,
  options: { previousVolumes?: Record<string, number>; now?: number } = {},
): Promise<{ clusters: ClusterMetricsInput[]; degraded: boolean }> {
  if (!rows.length) return { clusters: [], degraded: false };
  const now = options.now ?? Date.now();

  // 先按三级类目硬分组：不同类目的商机不混进同一方向簇；再在类目内部做向量聚类。
  // 商品商机与关键词商机的指标口径不同（商品商机搜索量常为 0），同簇会互相稀释，因此类型也参与分组。
  const buckets = new Map<string, OpportunityBrief[]>();
  for (const row of rows) {
    const type = String(row.opportunityType ?? '').toUpperCase() === 'PRODUCT' ? 'PRODUCT' : 'KEYWORD';
    const key = `${type}|${row.cat || row.categoryLevel3 || 'unknown'}`;
    const list = buckets.get(key) ?? [];
    list.push(row);
    buckets.set(key, list);
  }

  const groups: OpportunityBrief[][] = [];
  let degraded = false;
  for (const list of buckets.values()) {
    if (list.length === 1) {
      groups.push(list);
      continue;
    }
    const k = chooseK(list.length);
    if (embedder) {
      try {
        const texts = list.map(opportunityText);
        const vectors = await embedder(texts);
        if (
          vectors.length !== texts.length ||
          !vectors.every((v) => v.length === vectors[0].length)
        ) {
          throw new Error('向量数量或维度不一致');
        }
        const labels = kmeansCosine(vectors, k);
        const sub = new Map<number, OpportunityBrief[]>();
        list.forEach((row, index) => {
          const label = labels[index] ?? 0;
          const members = sub.get(label) ?? [];
          members.push(row);
          sub.set(label, members);
        });
        groups.push(...sub.values());
      } catch {
        degraded = true;
        groups.push(...greedyTokenGroups(list, k));
      }
    } else {
      degraded = true;
      groups.push(...greedyTokenGroups(list, k));
    }
  }

  const clusters: ClusterMetricsInput[] = groups.map((members) => {
    const sorted = [...members].sort(
      (a, b) => parseCount(b.searchVolume) - parseCount(a.searchVolume),
    );
    const searchVolumeSum = sorted.reduce((sum, row) => sum + parseCount(row.searchVolume), 0);
    const competitorAvg =
      sorted.reduce((sum, row) => sum + parseCount(row.competitor), 0) / Math.max(1, sorted.length);
    const videoPvAvg =
      sorted.reduce((sum, row) => sum + parseCount(row.videoPv), 0) / Math.max(1, sorted.length);
    const hotRatio =
      sorted.filter((row) => /热门|缺货|趋势|hot|low supply/i.test(row.recom ?? '')).length /
      Math.max(1, sorted.length);
    const freshness =
      sorted.reduce((sum, row) => sum + freshnessOf(row.createdAt, now), 0) /
      Math.max(1, sorted.length);
    const previous = options.previousVolumes;
    let delta7d: number | null = null;
    if (previous) {
      const prevSum = sorted.reduce((sum, row) => sum + (previous[row.id] ?? 0), 0);
      if (prevSum > 0) delta7d = Math.round(((searchVolumeSum - prevSum) / prevSum) * 100);
    }
    return {
      rep: sorted[0]?.title ?? '',
      keywords: topKeywords(sorted),
      opportunityCount: sorted.length,
      searchVolumeSum,
      competitorAvg: Math.round(competitorAvg * 10) / 10,
      videoPvAvg: Math.round(videoPvAvg),
      hotRatio,
      freshness,
      delta7d,
      memberIds: sorted.map((row) => row.id),
    };
  });
  return { clusters, degraded };
}

/**
 * 降级聚类：按搜索量降序，与已有种子比较标题词重合度，超过阈值归入该种子簇
 * @param rows 商机
 * @param maxClusters 最大簇数
 */
export function greedyTokenGroups(rows: OpportunityBrief[], maxClusters: number): OpportunityBrief[][] {
  const sorted = [...rows].sort((a, b) => parseCount(b.searchVolume) - parseCount(a.searchVolume));
  const seeds: { tokens: Set<string>; members: OpportunityBrief[] }[] = [];
  for (const row of sorted) {
    const tokens = new Set(titleTokens(opportunityText(row)));
    if (!tokens.size) {
      seeds.push({ tokens, members: [row] });
      continue;
    }
    let best: { index: number; score: number } = { index: -1, score: 0 };
    seeds.forEach((seed, index) => {
      if (!seed.tokens.size) return;
      let inter = 0;
      for (const token of tokens) if (seed.tokens.has(token)) inter += 1;
      const score = inter / Math.min(tokens.size, seed.tokens.size);
      if (score > best.score) best = { index, score };
    });
    if (best.index >= 0 && best.score >= 0.34) {
      seeds[best.index].members.push(row);
    } else if (seeds.length < maxClusters) {
      seeds.push({ tokens, members: [row] });
    } else {
      // 达到簇数上限：并入最相似的簇，避免无限增长
      seeds[Math.max(0, best.index)].members.push(row);
    }
  }
  return seeds.map((seed) => seed.members);
}
