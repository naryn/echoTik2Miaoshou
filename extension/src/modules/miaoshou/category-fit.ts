/**
 * 编辑页类目适配：商品类目与店铺（预发布）类目不一致时，用本地 LLM 从
 * 允许的家居类目清单里挑选最合适的三级类目。
 *
 * 允许清单直接复用跨类目选品的 `CROSS_CATEGORY_SCENE_TREE`（7 个二级 / 96 个三级），
 * 保证选品与编辑页挂在同一套运营口径上。纯逻辑：不做 DOM 与网络。
 */
import type { ChatMessage } from '@/modules/llm/client';
import {
  CROSS_CATEGORY_SCENES,
  CROSS_CATEGORY_SCENE_TREE,
  resolveCrossCategoryLeaf,
  type CrossCategoryScene,
} from '@/modules/llm/cross-category';

/** 类目适配输入（content script 从编辑页读取） */
export interface CategoryFitInput {
  title: string;
  description: string;
  /** 当前商品类目路径（一级 → 末级），为空表示未选类目 */
  currentPath: string[];
}

/** 推荐结果 */
export interface CategoryFitRecommendation {
  /** 三级类目（必定在允许清单内） */
  leaf: string;
  /** 二级类目 */
  scene: CrossCategoryScene;
  /** 0–100，模型自评置信度 */
  confidence: number;
  /** 一句话理由 */
  reason: string;
}

/** 适配结果 */
export interface CategoryFitResult {
  /** 当前类目是否已在允许清单内 */
  matched: boolean;
  /** 当前类目末级（无则空串） */
  currentLeaf: string;
  recommendation: CategoryFitRecommendation | null;
  warnings: string[];
}

/** 允许的三级类目清单（去重后扁平化） */
export const ALLOWED_CATEGORY_LEAVES: readonly string[] = Array.from(
  new Set(CROSS_CATEGORY_SCENES.flatMap((scene) => CROSS_CATEGORY_SCENE_TREE[scene])),
);

const ALLOWED_BY_NORMALIZED = new Map<string, string>(
  ALLOWED_CATEGORY_LEAVES.map((leaf) => [leaf.replace(/\s+/g, ''), leaf]),
);

/** 是否属于允许清单（忽略空白差异） */
export function isAllowedCategoryLeaf(leaf: string): boolean {
  const text = leaf.trim();
  if (!text) return false;
  return ALLOWED_CATEGORY_LEAVES.includes(text) || ALLOWED_BY_NORMALIZED.has(text.replace(/\s+/g, ''));
}

/** 归一化到清单里的标准写法；不在清单返回 null */
export function normalizeCategoryLeaf(leaf: string): string | null {
  const text = leaf.trim();
  if (!text) return null;
  if (ALLOWED_CATEGORY_LEAVES.includes(text)) return text;
  return ALLOWED_BY_NORMALIZED.get(text.replace(/\s+/g, '')) ?? null;
}

/**
 * 判断当前类目是否与允许清单不匹配。
 * 未选类目、末级不在清单内都算不匹配。
 */
export function detectCategoryMismatch(currentPath: string[]): {
  matched: boolean;
  currentLeaf: string;
} {
  const currentLeaf = (currentPath[currentPath.length - 1] ?? '').trim();
  if (!currentLeaf) return { matched: false, currentLeaf: '' };
  return { matched: isAllowedCategoryLeaf(currentLeaf), currentLeaf };
}

/** 把清单按「二级：三级1、三级2…」压成一行行，供提示词使用 */
export function formatCategoryCatalog(): string {
  return CROSS_CATEGORY_SCENES.map(
    (scene) => `- ${scene}（${CROSS_CATEGORY_SCENE_TREE[scene].length} 个）：${CROSS_CATEGORY_SCENE_TREE[scene].join('、')}`,
  ).join('\n');
}

/** 类目适配系统提示词 */
export const CATEGORY_FIT_SYSTEM_PROMPT =
  'Eres experto en taxonomía de productos de TikTok Shop México. Clasificas el producto en UNA sola categoría de tercer nivel de la lista permitida. Devuelve SOLO JSON válido, sin texto fuera del JSON.';

/** 构造用户提示词：商品信息 + 完整允许清单 + 判定规则 */
export function buildCategoryFitUserPrompt(input: CategoryFitInput): string {
  const current = input.currentPath.filter(Boolean).join(' > ') || '（未选择类目）';
  return `【商品】
标题：${input.title || '（空）'}
描述：${(input.description || '（空）').slice(0, 800)}
当前类目：${current}

【允许的三级类目清单（只能从这里选一个，不得自创或改写）】
${formatCategoryCatalog()}

【判定规则】
1. 依据商品标题、描述、形态与用途判断它实质是什么商品，忽略店铺/供应商的原始类目。
2. 按「可挂靠销售」口径：必须从清单里选一个最接近的三级类目，即使原类目不在清单内也要挂靠（例：宠物零食袋 → 收纳包；灯串 → 节日装饰；宠物衣服 → 聚会帽子、面具与道具）。
3. 优先选商品本体形态最接近的一项，不要选仅使用场景相似的类目（例：灯串属节日装饰，不属于装饰挂件）。
4. 只有在商品完全无法用清单内任何类目承载时（如食品、纯电子设备、药品），才返回 leaf=""。
5. confidence 为 0–100 的整数；属于合理挂靠时给 60–85，非常确定时给 85 以上。
6. reason 用一句中文说明挂靠依据，不超过 40 字。

输出 JSON：
{"leaf":"三级类目原文","scene":"所属二级类目原文","confidence":85,"reason":"..."}`;
}

/** 构造 Ollama 消息 */
export function buildCategoryFitMessages(input: CategoryFitInput): ChatMessage[] {
  return [
    { role: 'system', content: CATEGORY_FIT_SYSTEM_PROMPT },
    { role: 'user', content: buildCategoryFitUserPrompt(input) },
  ];
}

/**
 * 解析模型输出：leaf 必须命中允许清单，否则返回 null。
 * 兼容根数组、字符串数字、缺字段。
 */
export function parseCategoryFitPayload(payload: unknown): {
  recommendation: CategoryFitRecommendation | null;
  warnings: string[];
} {
  const root = Array.isArray(payload) ? (payload[0] ?? {}) : (payload ?? {});
  const obj = (root && typeof root === 'object' ? root : {}) as Record<string, unknown>;
  const rawLeaf = typeof obj.leaf === 'string' ? obj.leaf : '';
  const resolved = resolveCrossCategoryLeaf(rawLeaf);
  const warnings: string[] = [];

  const rawWarnings = Array.isArray(obj.warnings)
    ? (obj.warnings as unknown[]).filter((w): w is string => typeof w === 'string')
    : [];

  if (!resolved) {
    if (rawLeaf.trim()) warnings.push(`模型给出的类目不在允许清单内：${rawLeaf.trim()}`);
    return { recommendation: null, warnings: [...warnings, ...rawWarnings] };
  }

  const confidenceRaw = Number(obj.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(100, Math.round(confidenceRaw))) : 0;
  const reason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 80) : '';

  return {
    recommendation: { leaf: resolved.leaf, scene: resolved.scene, confidence, reason },
    warnings: rawWarnings,
  };
}
