/**
 * SKU 术语沉淀：编辑页每次翻译后，把「维度 + 原值 + 译文」累积到本地存储，
 * 供后续汇总成标准词库（SKU_VALUE_DICTIONARY / SKU_VALUE_DICTIONARY_BY_ATTRIBUTE）。
 *
 * 只做累积与导出，不自动修改代码里的词典——词库需要人工审校后回填。
 */
import { storageGet, storageSet, type SkuTermRecord } from '@/modules/storage';
import type { ProductLocalizationSkuItem } from '@/modules/miaoshou/product-localization';

/** 术语索引键 */
export function skuTermKey(dimension: string, source: string): string {
  return `${dimension}||${source}`;
}

/**
 * 累积本次翻译产生的术语。
 * @param items 原始 SKU 列表（用于反查值所属维度）
 * @param dictionaryValues 内置词典已命中的值（原始 → 译文）
 * @param finalValues 本次最终使用的扁平映射（原始 → 译文）
 * @returns 本次新增或更新的条数
 */
export async function recordSkuTerms(
  items: ProductLocalizationSkuItem[],
  dictionaryValues: Record<string, string>,
  finalValues: Record<string, string>,
): Promise<number> {
  const now = new Date().toISOString();
  const terms = (await storageGet('sku_terms')) ?? {};
  let changed = 0;

  for (const item of items) {
    for (const [dimension, source] of Object.entries(item.attributes ?? {})) {
      const target = finalValues[source];
      if (!dimension || !source || !target) continue;
      const key = skuTermKey(dimension, source);
      const existing = terms[key];
      if (existing) {
        // 同值同译只累加次数；译法变了则保留最新译文并标记来源变化
        if (existing.target !== target) {
          existing.target = target;
          existing.fromLlm = !dictionaryValues[source];
        }
        existing.count += 1;
        existing.lastSeen = now;
      } else {
        terms[key] = {
          dimension,
          source,
          target,
          count: 1,
          fromLlm: !dictionaryValues[source],
          firstSeen: now,
          lastSeen: now,
        };
      }
      changed += 1;
    }
  }

  if (changed) await storageSet('sku_terms', terms);
  return changed;
}

/** 读取全部术语（按出现次数降序） */
export async function loadSkuTerms(): Promise<SkuTermRecord[]> {
  const terms = (await storageGet('sku_terms')) ?? {};
  return Object.values(terms).sort((a, b) => b.count - a.count);
}

/** 清空术语库 */
export async function clearSkuTerms(): Promise<void> {
  await storageSet('sku_terms', {});
}

/** 可编辑的词库条目（只保留人工维护需要的三个字段） */
export interface SkuTermDraft {
  dimension: string;
  source: string;
  target: string;
}

/** 把词库导出为可编辑的 JSON 文本（数组，按维度与原值排序） */
export async function skuTermsToJson(): Promise<string> {
  const terms = await loadSkuTerms();
  const drafts: SkuTermDraft[] = terms
    .slice()
    .sort((a, b) => a.dimension.localeCompare(b.dimension, 'zh') || a.source.localeCompare(b.source, 'zh'))
    .map(({ dimension, source, target }) => ({ dimension, source, target }));
  return JSON.stringify(drafts, null, 2);
}

/**
 * 解析人工维护的 JSON 文本。
 * 支持数组 `[{dimension, source, target}]`，也兼容 `{"维度||原值": "译文"}` 的键值写法。
 * @param text 文本框内容
 */
export function parseSkuTermsJson(text: string): {
  drafts: SkuTermDraft[];
  errors: string[];
  warnings: string[];
} {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { drafts: [], errors: [`JSON 解析失败：${e instanceof Error ? e.message : String(e)}`], warnings: [] };
  }

  const drafts: SkuTermDraft[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  const push = (dimension: unknown, source: unknown, target: unknown, where: string): void => {
    const d = typeof dimension === 'string' ? dimension.trim() : '';
    const s = typeof source === 'string' ? source.trim() : '';
    const t = typeof target === 'string' ? target.trim() : '';
    if (!d || !s) {
      errors.push(`${where}：dimension / source 不能为空`);
      return;
    }
    if (!t) {
      errors.push(`${where}（${d}：${s}）：target 不能为空`);
      return;
    }
    const key = skuTermKey(d, s);
    if (seen.has(key)) {
      errors.push(`${where}：重复条目「${d}：${s}」`);
      return;
    }
    seen.add(key);
    drafts.push({ dimension: d, source: s, target: t });
  };

  if (Array.isArray(raw)) {
    raw.forEach((item, i) => {
      if (!item || typeof item !== 'object') {
        errors.push(`第 ${i + 1} 条：应为 {dimension, source, target} 对象`);
        return;
      }
      const obj = item as Record<string, unknown>;
      push(obj.dimension, obj.source, obj.target, `第 ${i + 1} 条`);
    });
    return { drafts, errors, warnings: [] };
  }

  if (raw && typeof raw === 'object') {
    let i = 0;
    for (const [key, target] of Object.entries(raw as Record<string, unknown>)) {
      i += 1;
      const [dimension, source] = key.split('||');
      push(dimension, source, target, `第 ${i} 条`);
    }
    return { drafts, errors, warnings: ['已按「维度||原值」键值格式解析'] };
  }

  return { drafts: [], errors: ['顶层应为数组或对象'], warnings: [] };
}

/**
 * 用人工编辑后的条目整体替换词库：既有条目保留出现次数与首末次时间，
 * 译文被改动时标记为人工校对（fromLlm=false）；新条目计数从 0 开始。
 * @param drafts 解析后的条目
 * @returns 保存后的总条数
 */
export async function saveSkuTerms(drafts: SkuTermDraft[]): Promise<number> {
  const now = new Date().toISOString();
  const existing = (await storageGet('sku_terms')) ?? {};
  const next: Record<string, SkuTermRecord> = {};

  for (const { dimension, source, target } of drafts) {
    const key = skuTermKey(dimension, source);
    const prev = existing[key];
    // 译文被人工改动后不再算 LLM 生成，视为已校对
    const fromLlm = prev ? (prev.target === target ? prev.fromLlm : false) : false;
    next[key] = {
      dimension,
      source,
      target,
      count: prev?.count ?? 0,
      fromLlm,
      firstSeen: prev?.firstSeen ?? now,
      lastSeen: prev?.lastSeen ?? now,
    };
  }

  await storageSet('sku_terms', next);
  return drafts.length;
}

/** 导出为通用词典 TS 片段（无维度歧义的值） */
export async function exportGeneralDictionary(): Promise<string> {
  const terms = await loadSkuTerms();
  return terms.map((t) => `  ${t.source}: '${t.target}',`).join('\n');
}

/** 导出为维度覆盖词典 TS 片段 */
export async function exportScopedDictionary(): Promise<string> {
  const terms = await loadSkuTerms();
  const byDimension = new Map<string, SkuTermRecord[]>();
  for (const term of terms) {
    const list = byDimension.get(term.dimension) ?? [];
    list.push(term);
    byDimension.set(term.dimension, list);
  }
  return Array.from(byDimension.entries())
    .map(
      ([dimension, list]) =>
        `  ${dimension}: {\n${list.map((t) => `    ${t.source}: '${t.target}',`).join('\n')}\n  },`,
    )
    .join('\n');
}
