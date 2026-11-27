/**
 * 商机匹配的纯函数工具：标题归一化、evidence 校验、节庆硬校验、词法兜底分、多样性过滤。
 * 全部与 DOM / 网络无关，便于单测与在 content script / background 之间复用。
 */

/** 节庆词典：商机文本命中某个节庆时，商品标题必须出现该节庆的任一关键词 */
export const FESTIVALS: { name: string; words: string[] }[] = [
  {
    name: 'Halloween',
    words: ['halloween', 'fantasma', 'calabaza', 'bruja', 'esqueleto', 'murcielago'],
  },
  {
    name: 'Navidad',
    words: [
      'navidad',
      'naviden',
      'nochebuena',
      'noche buena',
      'papa noel',
      'santa claus',
      'reno',
      'muneco de nieve',
      'arbol de navidad',
      'pesebre',
    ],
  },
  {
    name: 'Día de Muertos',
    words: [
      'dia de muertos',
      'muertos',
      'catrina',
      'calavera',
      'cempasuchil',
      'cempaschil',
      'papel picado',
      'ofrenda',
    ],
  },
  { name: 'San Valentín', words: ['san valentin', 'corazon'] },
  { name: 'Baby Shower', words: ['baby shower'] },
];

/**
 * 标题归一化：小写、去重音、非字母数字/中文压缩为单空格
 * @param raw 原始文本
 */
export function normalizeTitle(raw: string): string {
  return String(raw ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

/** 归一化后的词元（长度 > 2 才参与匹配，过滤 the/de/la 等短词） */
export function titleTokens(raw: string): string[] {
  return normalizeTitle(raw)
    .split(' ')
    .filter((w) => w.length > 2);
}

/**
 * 节庆冲突：商机文本命中某节庆，但商品标题没有任何该节庆关键词
 * @param oppText 商机标题 + 商机词
 * @param productTitle 商品标题
 */
export function festivalMismatch(oppText: string, productTitle: string): boolean {
  const o = normalizeTitle(oppText);
  const t = normalizeTitle(productTitle);
  for (const festival of FESTIVALS) {
    if (!festival.words.some((w) => o.includes(w))) continue;
    if (!festival.words.some((w) => t.includes(w))) return true;
  }
  return false;
}

/**
 * evidence 是否能在商品标题中字面命中：
 * 1) 归一化后整段包含；2) 否则要求 evidence 的实词 >=80% 出现在标题里（容忍词序/连接词差异）
 * @param evidence LLM 摘录的原文片段
 * @param title 商品标题
 */
export function evidenceValid(evidence: string, title: string): boolean {
  const ev = normalizeTitle(evidence);
  if (!ev) return false;
  const t = normalizeTitle(title);
  if (t.includes(ev)) return true;
  const tokens = ev.split(' ').filter((w) => w.length > 2);
  if (tokens.length < 2) return false;
  const hit = tokens.filter((w) => t.includes(w)).length;
  return hit / tokens.length >= 0.8;
}

/**
 * 余弦相似度（向量已归一化时等价点积，这里仍做完整计算以兼容未归一化输入）
 */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

/**
 * 词法兜底分（LLM 不可用时使用）：商机词元在商品标题中的覆盖率，映射到 0–95
 * 只覆盖词元交集，不判断类型，因此最高分故意不到 100，避免与 LLM 高分混淆。
 * @param oppText 商机标题 + 关键词
 * @param productTitle 商品标题
 */
export function lexicalScore(oppText: string, productTitle: string): number {
  const oppTokens = [...new Set(titleTokens(oppText))];
  if (!oppTokens.length) return 0;
  const title = normalizeTitle(productTitle);
  const titleTokensSet = new Set(titleTokens(productTitle));
  let hit = 0;
  for (const token of oppTokens) {
    // 长词允许前缀命中（navideña / navideno 这类西语词形变化）
    if (titleTokensSet.has(token) || (token.length >= 5 && title.includes(token.slice(0, 5)))) {
      hit += 1;
    }
  }
  const coverage = hit / oppTokens.length;
  return Math.round(Math.min(95, coverage * 95));
}

/**
 * 与已选集合的标题相似度（词元 Jaccard）；用于跳过近似同款重复提报
 */
export function titleSimilarity(a: string, b: string): number {
  const sa = new Set(titleTokens(a));
  const sb = new Set(titleTokens(b));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

/**
 * 多样性过滤：按输入顺序保留与已选标题相似度不超过阈值的条目
 * @param items 候选（按分降序）
 * @param limit 最多保留条数
 * @param threshold 相似度阈值（默认 0.85）
 */
export function pickDiverse<T extends { title: string }>(
  items: T[],
  limit: number,
  threshold = 0.85,
): T[] {
  const picked: T[] = [];
  for (const item of items) {
    if (picked.length >= limit) break;
    if (picked.some((p) => titleSimilarity(p.title, item.title) > threshold)) continue;
    picked.push(item);
  }
  return picked;
}
