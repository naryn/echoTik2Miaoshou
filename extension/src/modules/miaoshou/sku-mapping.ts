/**
 * 妙手 SKU 名称替换的纯逻辑：解析 JSON 映射、单遍最长匹配替换、命中预览。
 *
 * 不依赖 DOM，便于单测；页面侧（content script）只负责取值、写值与展示。
 */

/** 单条映射：旧名称 → 新名称 */
export interface MappingEntry {
  /** 页面上的原 SKU 名称（大小写敏感，整串匹配） */
  from: string;
  /** 替换后的名称 */
  to: string;
}

/** 规格值名称长度上限（与页面输入框计数 n/50 对齐） */
export const MAX_SKU_NAME_LEN = 50;

/** 解析结果 */
export interface ParseMappingResult {
  /** 可执行的映射条目（已去重，重复 key 后者覆盖） */
  entries: MappingEntry[];
  /** 面向用户展示的跳过/错误说明 */
  errors: string[];
}

/** 单条映射的命中统计 */
export interface MappingHit {
  from: string;
  to: string;
  /** 命中处数（同一输入框内出现多次按多次计） */
  count: number;
}

/** 待改写的输入框 */
export interface PreviewChange {
  /** 输入框在候选集中的下标 */
  index: number;
  before: string;
  after: string;
}

/** 预览结果 */
export interface PreviewResult {
  hits: MappingHit[];
  changes: PreviewChange[];
  /** 命中总处数 */
  totalReplacements: number;
}

/**
 * 解析用户粘贴的 JSON 映射
 * 支持 `{"旧":"新"}` 与 `[{"from":"旧","to":"新"}]` 两种写法。
 * @param raw 映射文本
 */
export function parseMapping(raw: string): ParseMappingResult {
  const text = raw.trim();
  if (!text) return { entries: [], errors: ['映射内容为空'] };

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { entries: [], errors: [`不是合法 JSON：${(e as Error).message}`] };
  }

  const errors: string[] = [];
  const dict = new Map<string, string>();

  /** 校验并写入一条映射 */
  const add = (from: unknown, to: unknown, where: string): void => {
    if (typeof from !== 'string' || typeof to !== 'string') {
      errors.push(`${where}：键和值都必须是字符串`);
      return;
    }
    const key = from.trim();
    const val = to.trim();
    if (!key) {
      errors.push(`${where}：原名称为空，已跳过`);
      return;
    }
    if (!val) {
      errors.push(`「${key}」：新名称为空，已跳过`);
      return;
    }
    if (val.length > MAX_SKU_NAME_LEN) {
      errors.push(`「${key}」：新名称超过 ${MAX_SKU_NAME_LEN} 字，已跳过`);
      return;
    }
    if (dict.has(key)) errors.push(`「${key}」：重复出现，按后一条为准`);
    dict.set(key, val);
  };

  if (Array.isArray(data)) {
    data.forEach((item, i) => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        add(obj['from'], obj['to'], `第 ${i + 1} 项`);
      } else {
        errors.push(`第 ${i + 1} 项：不是 {from,to} 结构，已跳过`);
      }
    });
  } else if (data && typeof data === 'object') {
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) add(key, value, `「${key}」`);
  } else {
    errors.push('映射必须是对象 {"旧":"新"} 或数组 [{"from":"旧","to":"新"}]');
  }

  return { entries: [...dict].map(([from, to]) => ({ from, to })), errors };
}

/**
 * 单遍扫描替换：同一位置先尝试最长的 key，命中即整段替换，不回头再扫替换结果。
 * 这样 `{"鹿":"deer","大红麋鹿":"Big Red Reindeer"}` 不会产出「大红deer」，
 * 映射值里恰好包含另一个 key 时也不会级联替换。
 * @param text 原文本
 * @param entries 映射条目
 */
export function substitute(text: string, entries: MappingEntry[]): string {
  return scan(text, entries).out;
}

/**
 * 扫描文本并按映射改写，同时统计每条映射的命中次数
 * @param text 原文本
 * @param entries 映射条目
 */
function scan(text: string, entries: MappingEntry[]): { out: string; counts: Map<string, number> } {
  const counts = new Map<string, number>();
  if (!text) return { out: text, counts };
  // 长 key 优先，避免短名抢先命中
  const ordered = entries.filter((e) => e.from.length > 0).sort((a, b) => b.from.length - a.from.length);
  if (!ordered.length) return { out: text, counts };

  let out = '';
  let i = 0;
  while (i < text.length) {
    const hit = ordered.find((e) => text.startsWith(e.from, i));
    if (hit) {
      out += hit.to;
      counts.set(hit.from, (counts.get(hit.from) ?? 0) + 1);
      i += hit.from.length;
    } else {
      out += text[i];
      i += 1;
    }
  }
  return { out, counts };
}

/**
 * 预览：按当前输入框内容算出会改哪些、每条映射命中几处
 * @param values 各输入框当前值
 * @param entries 映射条目
 */
export function buildPreview(values: string[], entries: MappingEntry[]): PreviewResult {
  const counts = new Map<string, number>();
  const changes: PreviewChange[] = [];
  values.forEach((value, index) => {
    const { out, counts: hit } = scan(value, entries);
    if (out !== value) changes.push({ index, before: value, after: out });
    for (const [key, n] of hit) counts.set(key, (counts.get(key) ?? 0) + n);
  });
  const hits: MappingHit[] = entries
    .filter((e) => (counts.get(e.from) ?? 0) > 0)
    .map((e) => ({ from: e.from, to: e.to, count: counts.get(e.from) ?? 0 }));
  return {
    hits,
    changes,
    totalReplacements: hits.reduce((sum, h) => sum + h.count, 0),
  };
}
