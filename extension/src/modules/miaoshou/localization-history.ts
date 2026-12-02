/**
 * 本地化翻译历史：每次翻译成功后记录标题与 SKU 对照，
 * 便于回溯某条商品当时翻了什么，也作为 SKU 词库提炼的原始素材。
 *
 * 只保留最近 HISTORY_LIMIT 条，避免 chrome.storage.local 无限增长。
 */
import {
  storageGet,
  storageSet,
  type LocalizationHistoryEntry,
  type LocalizationSkuTerm,
} from '@/modules/storage';
import { normalizeSkuValue } from './product-localization';

/** 从原始 SKU 与最终映射表汇总术语（译文取维度表优先，回退扁平表） */
export function buildSkuTerms(
  sku: { attributes?: Record<string, string> }[],
  valueMapping: Record<string, string>,
  scopedMapping: Record<string, Record<string, string>> = {},
): LocalizationSkuTerm[] {
  const terms: LocalizationSkuTerm[] = [];
  for (const item of sku) {
    for (const [dimension, source] of Object.entries(item.attributes ?? {})) {
      const standard = normalizeSkuValue(source);
      const target =
        scopedMapping[dimension]?.[source] ??
        valueMapping[source] ??
        scopedMapping[dimension]?.[standard] ??
        valueMapping[standard];
      if (target && target !== source) terms.push({ dimension, source, target });
    }
  }
  return terms;
}

/** 保留的历史条数上限 */
const HISTORY_LIMIT = 100;

/** 追加一条翻译历史（新的在前） */
export async function appendLocalizationHistory(
  entry: Omit<LocalizationHistoryEntry, 'id' | 'at'>,
): Promise<void> {
  const list = (await storageGet('localization_history')) ?? [];
  const record: LocalizationHistoryEntry = {
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: new Date().toISOString(),
  };
  await storageSet('localization_history', [record, ...list].slice(0, HISTORY_LIMIT));
}

/** 读取全部历史（按时间倒序） */
export async function loadLocalizationHistory(): Promise<LocalizationHistoryEntry[]> {
  return (await storageGet('localization_history')) ?? [];
}

/** 清空历史 */
export async function clearLocalizationHistory(): Promise<void> {
  await storageSet('localization_history', []);
}

/** 从历史中汇总 SKU 术语（用于词库提炼，按出现次数降序） */
export function extractTermsFromHistory(
  history: LocalizationHistoryEntry[],
): { dimension: string; source: string; target: string; count: number }[] {
  const counter = new Map<string, { dimension: string; source: string; target: string; count: number }>();
  for (const entry of history) {
    for (const term of entry.terms) {
      const key = `${term.dimension}||${term.source}`;
      const existing = counter.get(key);
      if (existing) existing.count += 1;
      else counter.set(key, { ...term, count: 1 });
    }
  }
  return Array.from(counter.values()).sort((a, b) => b.count - a.count);
}
