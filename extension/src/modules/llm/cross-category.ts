/**
 * 跨类目选品：轻小件判断 + 场景挂靠（单提示词 + 确定性硬门槛）。
 *
 * 流程：先用价格上限与大件关键词做硬过滤，再把剩余标题按小批交给本地
 * Ollama 判断「是否轻小件 / 可挂靠哪些家居场景 / 匹配分」；只有
 * `lightSmall && scenes.length && score >= minScore` 才允许入池。
 *
 * 提示词只做判断，不生成商品信息；输出必须可通过 parse 保底解析。
 */
import { chatJson, type ChatMessage } from './client';
import type { LlmConfig } from '@/shared/types/opportunity';

/** 允许挂靠的场景（与 server/app/services/cross_category_service.py 保持一致） */
export const CROSS_CATEGORY_SCENES = [
  '家居收纳',
  '浴室用品',
  '装饰',
  '家庭护理用品',
  '洗衣工具',
  '节庆及派对用品',
  '家居日用',
] as const;

export type CrossCategoryScene = (typeof CROSS_CATEGORY_SCENES)[number];

/**
 * 场景下可挂靠的三级类目（运营口径，共 96 个）。
 * 商品只需能落到其中任意一个三级类目即可入池，不要求原类目一致。
 */
export const CROSS_CATEGORY_SCENE_TREE: Record<CrossCategoryScene, readonly string[]> = {
  家居收纳: ['收纳盒', '收纳篮', '衣架和衣夹', '收纳包', '收纳架', '收纳瓶罐', '挂钩'],
  浴室用品: [
    '马桶刷和马桶塞',
    '坐便垫',
    '皂液容器和洗手液盒',
    '漱口杯',
    '牙刷架',
    '浴帘与浴帘杆',
    '皂盒',
    '便携洗脸盆、洗脚盆',
    '毛巾',
    '浴室小物件',
    '浴室套装',
    '浴室垫',
    '浴室帽',
  ],
  装饰: [
    '小摆件与雕像',
    '钟表',
    '家居装饰贴',
    '相框',
    '装饰钩、架',
    '装饰假花干花、假植物、假水果',
    '花瓶和花瓶填充物',
    '人形立牌',
    '音乐盒',
    '装饰挂毯',
    '挂饰',
    '蜡烛',
    '烛台',
    '装饰镜&穿衣镜',
    '冰箱贴',
    '风水摆件',
    '宗教装饰',
    '装饰牌',
    '相册',
    '储蓄罐',
    '扇子',
    '印刷制品',
  ],
  家庭护理用品: [
    '除尘掸/掸头',
    '清洁手套',
    '垃圾袋',
    '垃圾桶',
    '清洁抹布',
    '扫把',
    '玻璃刮',
    '拖布',
    '围裙',
    '防蛀、防霉和防潮用品',
    '防虫害用品',
    '甲醛清除剂',
    '家居香薰',
    '家用清洁剂',
    '厕所用纸 & 湿巾',
    '防尘罩',
    '防溅罩',
    '清洁水桶',
    '清洁海绵与百洁布',
    '厨房用纸&湿巾',
    '餐巾纸&湿巾',
    '一次性鞋套',
  ],
  洗衣工具: [
    '护洗袋',
    '晾衣绳',
    '熨衣板',
    '晾衣架',
    '洗衣球',
    '洗衣板',
    '洗衣篮',
    '漂白剂',
    '干燥片',
    '织物除臭剂',
    '液体织物柔顺剂',
    '去污剂',
    '淀粉和抗静电喷雾',
    '洗衣机清洁剂',
  ],
  节庆及派对用品: [
    '节日装饰',
    '气球',
    '五彩纸屑和彩带',
    '背景、横幅',
    '一次性餐具',
    '聚会帽子、面具与道具',
    '聚会小礼品',
    '蛋糕装饰',
    '孔明灯',
    '婚礼用品',
    '打火机',
  ],
  家居日用: ['防雨布', '雨伞', '雨衣', '雨鞋', '热水袋', '打火机配件', '电热水壶'],
};

/** 三级类目总数（提示词中展示，避免手工维护） */
const CROSS_CATEGORY_LEAF_COUNT = CROSS_CATEGORY_SCENES.reduce(
  (sum, scene) => sum + CROSS_CATEGORY_SCENE_TREE[scene].length,
  0,
);

/** 三级类目 → 场景 的精确查找表（含去空格兜底） */
const LEAF_SCENE_BY_NAME = new Map<string, CrossCategoryScene>();
const LEAF_SCENE_BY_NORMALIZED = new Map<string, { leaf: string; scene: CrossCategoryScene }>();
for (const scene of CROSS_CATEGORY_SCENES) {
  for (const leaf of CROSS_CATEGORY_SCENE_TREE[scene]) {
    LEAF_SCENE_BY_NAME.set(leaf, scene);
    LEAF_SCENE_BY_NORMALIZED.set(leaf.replace(/\s+/g, ''), { leaf, scene });
  }
}

/** 把模型给出的三级类目解析为场景；不合法返回 undefined */
export function resolveCrossCategoryLeaf(
  value: unknown,
): { leaf: string; scene: CrossCategoryScene } | undefined {
  const text = String(value ?? '').trim();
  if (!text) return undefined;
  const scene = LEAF_SCENE_BY_NAME.get(text);
  if (scene) return { leaf: text, scene };
  return LEAF_SCENE_BY_NORMALIZED.get(text.replace(/\s+/g, ''));
}

/** 单批判断条数：太大容易漏项，8 条在本地 27B 上稳定 */
export const CROSS_CATEGORY_BATCH_SIZE = 8;

/** 默认提报分数 */
export const CROSS_CATEGORY_MIN_SCORE = 60;

/** 默认价格上限（墨西哥比索）；0 表示不做价格过滤 */
export const CROSS_CATEGORY_PRICE_CAP = 500;

/**
 * 默认大件关键词（高精度，宁漏勿错）。
 * 只收「本身就是大件」的品类；沙发套、浴室置物架、门挂装饰等含大件词的
 * 轻小件不在此列，交给 LLM 结合标题判断，避免硬门槛误杀。
 */
export const DEFAULT_BIG_ITEM_KEYWORDS = [
  'mueble',
  'muebles',
  'colchón',
  'colchon',
  'base para cama',
  'cama matrimonial',
  'cama individual',
  'cama queen',
  'cama king',
  'cama doble',
  'litera',
  'armario',
  'ropero',
  'clóset',
  'closet',
  'refrigerador',
  'refrigeradora',
  'nevera',
  'lavadora',
  'secadora',
  'lavavajillas',
  'estufa',
  'parrilla',
  'aire acondicionado',
  'ventilador de techo',
  'calentador de agua',
  'boiler',
  'televisor',
  'televisión',
  'television',
  'treadmill',
  'caminadora',
  'coche de bebé',
  'coche de bebe',
  'carriola',
  'columpio',
  'piscina',
  'jacuzzi',
  'tina de baño',
  'juego de comedor',
  'furniture',
  'mattress',
  'wardrobe',
  'refrigerator',
  'fridge',
  'washing machine',
  'dryer',
  'dishwasher',
  'stove',
  'air conditioner',
  'ceiling fan',
  'water heater',
  'television',
  'treadmill',
  'stroller',
  'pool',
  'bathtub',
] as const;

/** 送入判断的榜单条目（最小字段集） */
export interface CrossCategorySourceItem {
  external_product_id: string;
  region: string;
  title: string;
  price?: number;
  sales?: number;
  rank_position?: number;
  image_url?: string;
  detail_url?: string;
  shop_id?: string;
  shop_name?: string;
  /** 商品自身类目（来自榜单字段，仅用于判断展示） */
  category?: string;
  /** 来源 FastMoss 一级类目 ID / 名称（服务端池记录用） */
  source_category_id?: string;
  source_category_name?: string;
  /** 商品自身类目全路径（服务端池记录用） */
  product_category?: string;
  /** 来源榜单快照 ID（服务端池记录用） */
  snapshot_id?: string;
}

/** 硬过滤结果 */
export interface CrossCategoryGateResult {
  pass: boolean;
  reason: string;
}

/** 单条 LLM 判定 */
export interface CrossCategoryVerdict {
  lightSmall: boolean;
  scenes: CrossCategoryScene[];
  /** 命中的三级类目（模型从固定清单中选取） */
  matched?: string;
  /** 三级类目所属场景（由 matched 解析，保证与场景一致） */
  matchedScene?: CrossCategoryScene;
  score: number;
  reason: string;
}

/** 入池条目（原条目 + 判定） */
export interface CrossCategoryApprovedItem extends CrossCategorySourceItem {
  light_small: true;
  scenes: CrossCategoryScene[];
  score: number;
  reason: string;
}

/** 判断选项 */
export interface CrossCategoryJudgeOptions {
  minScore?: number;
  /** 价格上限；0 关闭价格过滤 */
  priceCap?: number;
  extraBlockKeywords?: string[];
  /** 返回 true 时停止后续批次（取消） */
  shouldStop?: () => boolean;
  onProgress?: (message: string) => void;
  /** 跨多次调用的连续失败计数：按类目分批调用时保持同一中止策略 */
  failureStreak?: { count: number };
  /** 每条判定的观察回调（日志/验证用，不影响入池结果） */
  onVerdict?: (
    item: CrossCategorySourceItem,
    verdict: CrossCategoryVerdict,
    approved: boolean,
  ) => void;
}

/** 判断汇总 */
export interface CrossCategoryJudgeResult {
  approved: CrossCategoryApprovedItem[];
  /** 通过硬门槛、送入 LLM 的条数 */
  judged: number;
  /** 硬门槛直接剔除的条数 */
  gated: number;
  /** 判定失败或模型返回缺项而丢弃的条数 */
  dropped: number;
  errors: string[];
  /** LLM 连续失败提前中止 */
  aborted: boolean;
}

/** 配件/软质词：命中时跳过「大件词」硬过滤，避免误杀冰箱收纳盒、沙发套等轻小件 */
const ACCESSORY_MARKERS = [
  'funda',
  'forro',
  'cubre',
  'protector',
  'organizador',
  'organizadora',
  'cesta',
  'canasta',
  'bolsa',
  'contenedor',
  'soporte',
  'gancho',
  'adhesivo',
  'imán',
  'iman',
  'cojín',
  'cojin',
  'almohada',
  'sábana',
  'sabana',
  'cortina',
  'mantel',
  'camino de mesa',
  'delantal',
  'guante',
  'limpiador',
  'limpia',
  'cepillo',
  'repuesto',
  'accesorio',
  'sticker',
  'parche',
  'cover',
  'organizer',
  'holder',
  'hook',
  'liner',
  'mat',
  'pad',
] as const;

/** 去音调并转小写，便于关键词匹配 */
export function normalizeTitle(text: string): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 硬门槛：标题、价格上限、大件关键词。
 * 价格缺失时不因价格剔除（交给 LLM 结合标题判断）。
 */
export function hardGate(
  item: CrossCategorySourceItem,
  options: Pick<CrossCategoryJudgeOptions, 'priceCap' | 'extraBlockKeywords'> = {},
): CrossCategoryGateResult {
  const title = String(item.title ?? '').trim();
  if (!title) return { pass: false, reason: '缺少标题' };

  const cap = options.priceCap ?? CROSS_CATEGORY_PRICE_CAP;
  const price = Number(item.price);
  if (cap > 0 && Number.isFinite(price) && price > cap) {
    return { pass: false, reason: `价格 ${price.toFixed(0)} 超过上限 ${cap}` };
  }

  const normalized = normalizeTitle(title);
  const matches = (word: string): boolean => {
    const needle = normalizeTitle(word).trim();
    if (!needle) return false;
    const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(needle)}(?=$|[^a-z0-9])`);
    return pattern.test(normalized);
  };
  // 轻小配件（冰箱收纳盒、沙发套等）可能标题里带大件词，交给 LLM 判断尺寸；
  // 用户额外填写的屏蔽词优先级更高，始终生效
  const accessory = ACCESSORY_MARKERS.some((marker) => matches(marker));
  const keywords = [
    ...(accessory ? [] : DEFAULT_BIG_ITEM_KEYWORDS),
    ...(options.extraBlockKeywords ?? []),
  ];
  for (const keyword of keywords) {
    if (matches(keyword)) {
      return { pass: false, reason: `命中大件关键词「${keyword}」` };
    }
  }
  return { pass: true, reason: '' };
}

/** 系统提示词：固定角色与输出契约 */
export const CROSS_CATEGORY_SYSTEM_PROMPT =
  'Eres comprador transfronterizo de TikTok Shop México. Evalúas si un producto de una lista de novedades de otra categoría es un artículo LIGERO Y PEQUEÑO que puede listarse en escenarios del hogar. Devuelve SOLO JSON válido, sin explicaciones fuera del JSON.';

/**
 * 构造单批判断提示词。
 * 「一个提示词」指一次调用内同时完成轻小件、场景与打分，不拆多次链式调用。
 */
export function buildCrossCategoryPrompt(
  items: CrossCategorySourceItem[],
  sourceCategoryName = '',
): string {
  const lines = items.map((item, index) => {
    const price = Number(item.price);
    const priceText = Number.isFinite(price) && price > 0 ? `$${price.toFixed(0)} MXN` : '价格未知';
    const category = item.category ? ` | 原类目：${item.category}` : '';
    return `${index + 1}. ${item.title} | ${priceText}${category}`;
  });
  const sceneTree = CROSS_CATEGORY_SCENES.map(
    (scene) =>
      `- ${scene}（${CROSS_CATEGORY_SCENE_TREE[scene].length}）：${CROSS_CATEGORY_SCENE_TREE[scene].join('、')}`,
  ).join('\n');
  return `来源类目：${sourceCategoryName || '未指定'}
CANDIDATOS (índice. título | precio | categoría original):
${lines.join('\n')}

PASO 1 — 轻小件（lightSmall）：单件商品可由一人单手拿起或单手拎起，包装后体积大致小于 30×30×30 cm、重量小于 2 kg；可折叠的软质大件（如衣物、布艺）也算。
- 明确排除：家具（沙发/床/床垫/衣柜/书架/桌椅）、大家电（冰箱/洗衣机/烘干机/微波炉/烤箱/电视）、健身器材、婴儿车、浴缸/马桶/洗手池、门窗、整卷大地毯、发电机、保险柜、大型灯具。
- 只看标题与价格，不要假设未写明的尺寸；标题像大件就 lightSmall=false。

PASO 2 — 场景与三级类目（scenes + matched）：
只接受能落到下列 7 个场景、共 ${CROSS_CATEGORY_LEAF_COUNT} 个三级类目的商品。请从商品用途出发，选一个最贴合的三级类目原样写入 matched（必须逐字复制），再给出场景 scenes（1–3 个）。不要求商品原类目属于该场景，只看买家会不会在对应家居/节庆场景使用。
${sceneTree}
宽松原则：只要商品能合理上架其中任意一个三级类目即可；美妆、宠物、玩具、文具等类目的轻小件，如果也能用于这些场景，应当给分。完全落不到任何三级类目时，scenes 输出空数组、matched 输出空字符串。

PASO 3 — 打分（score，0–100）：
- lightSmall=false => score <= 29。
- lightSmall=true 但 matched 为空 => score <= 49。
- 能落到 1 个三级类目且是典型轻小件 => 60–79。
- 能落到多个三级类目，或明显是家居/节庆高频小件 => 80–100。
- 谨慎但不要苛刻：60 分表示「可以上架试试」，90 分表示「非常契合」。

输出格式（必须包含全部 ${items.length} 个索引）：
{"items":[{"i":1,"lightSmall":true,"scenes":["家居收纳"],"matched":"收纳盒","score":72,"reason":"小件收纳，可挂家居"}]}
reason 用中文，最多 20 个字；scenes 只能使用上面 7 个场景名；matched 必须从上面三级类目中原样复制一个，无法匹配则输出空字符串。`;
}

/** 构造发送给 Ollama 的消息（单条 system + 单条 user） */
export function buildCrossCategoryMessages(
  items: CrossCategorySourceItem[],
  sourceCategoryName = '',
): ChatMessage[] {
  return [
    { role: 'system', content: CROSS_CATEGORY_SYSTEM_PROMPT },
    { role: 'user', content: buildCrossCategoryPrompt(items, sourceCategoryName) },
  ];
}

/** 解析场景：只保留合法值、去重、最多 3 个 */
export function parseScenes(value: unknown): CrossCategoryScene[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: CrossCategoryScene[] = [];
  for (const raw of value) {
    const scene = String(raw ?? '').trim();
    if (!(CROSS_CATEGORY_SCENES as readonly string[]).includes(scene) || seen.has(scene)) continue;
    seen.add(scene);
    out.push(scene as CrossCategoryScene);
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 解析模型输出：兼容根数组与 {items: []}；缺项返回空 Map。
 * score 截断到 0–100；lightSmall 缺省视为 false（宁缺勿滥）。
 */
export function parseCrossCategoryPayload(
  payload: unknown,
  batchSize: number,
): Map<number, CrossCategoryVerdict> {
  const root = Array.isArray(payload)
    ? payload
    : ((payload ?? {}) as Record<string, unknown>).items;
  const rows = Array.isArray(root) ? (root as Record<string, unknown>[]) : [];
  const out = new Map<number, CrossCategoryVerdict>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const index = Number(row.i);
    if (!Number.isInteger(index) || index < 1 || index > batchSize) continue;
    const score = Math.max(0, Math.min(100, Math.round(Number(row.score) || 0)));
    const matched = resolveCrossCategoryLeaf(row.matched);
    const scenes = parseScenes(row.scenes);
    // 命中三级类目时以其所属场景为准，避免模型给出的场景与类目互相矛盾
    if (matched && !scenes.includes(matched.scene)) {
      scenes.unshift(matched.scene);
    }
    if (scenes.length > 3) scenes.length = 3;
    out.set(index, {
      lightSmall: row.lightSmall === true,
      scenes,
      matched: matched?.leaf,
      matchedScene: matched?.scene,
      score,
      reason: String(row.reason ?? '').slice(0, 40),
    });
  }
  return out;
}

/**
 * 批量判断：硬门槛 → LLM 分批 → 按门槛收口。
 * 单批失败不中断（记录错误）；连续 3 批失败视为 Ollama 不可用，提前中止。
 */
export async function judgeCrossCategoryItems(
  items: CrossCategorySourceItem[],
  config: LlmConfig,
  options: CrossCategoryJudgeOptions = {},
): Promise<CrossCategoryJudgeResult> {
  const minScore = options.minScore ?? CROSS_CATEGORY_MIN_SCORE;
  const approved: CrossCategoryApprovedItem[] = [];
  const errors: string[] = [];
  let gated = 0;
  let judged = 0;
  let dropped = 0;
  const streak = options.failureStreak ?? { count: 0 };
  let aborted = false;

  const eligible: CrossCategorySourceItem[] = [];
  for (const item of items) {
    const gate = hardGate(item, options);
    if (!gate.pass) {
      gated += 1;
      continue;
    }
    eligible.push(item);
  }

  for (let start = 0; start < eligible.length; start += CROSS_CATEGORY_BATCH_SIZE) {
    if (aborted) break;
    if (options.shouldStop?.()) break;
    const batch = eligible.slice(start, start + CROSS_CATEGORY_BATCH_SIZE);
    judged += batch.length;
    options.onProgress?.(
      `LLM 判断 ${Math.min(start + batch.length, eligible.length)}/${eligible.length}`,
    );
    try {
      const payload = await chatJson(
        config,
        buildCrossCategoryMessages(batch, batch[0]?.source_category_name ?? ''),
        1200,
      );
      const verdicts = parseCrossCategoryPayload(payload, batch.length);
      streak.count = 0;
      batch.forEach((item, index) => {
        const verdict = verdicts.get(index + 1);
        if (!verdict) {
          dropped += 1;
          return;
        }
        const approvedItem = Boolean(
          verdict.lightSmall && verdict.scenes.length && verdict.score >= minScore,
        );
        options.onVerdict?.(item, verdict, approvedItem);
        if (approvedItem) {
          const reason = verdict.matched
            ? `适配「${verdict.matched}」${verdict.reason ? `：${verdict.reason}` : ''}`.slice(0, 120)
            : verdict.reason;
          approved.push({
            ...item,
            light_small: true,
            scenes: verdict.scenes,
            score: verdict.score,
            reason: reason.slice(0, 200),
          });
        }
      });
    } catch (e) {
      streak.count += 1;
      errors.push(
        `第 ${start + 1}-${start + batch.length} 条判断失败：${e instanceof Error ? e.message : String(e)}`,
      );
      if (streak.count >= 3) {
        aborted = true;
        errors.push('LLM 连续失败，已中止本次判断；请确认 Ollama 与模型可用');
      }
    }
  }

  return { approved, judged, gated, dropped, errors, aborted };
}

/** 本地模型选择结果 */
export interface CrossCategoryModelChoice {
  model: string;
  models: string[];
  /** 是否为自动选中的 27B 模型 */
  preferred: boolean;
  /** 自动选择时的说明 */
  note: string;
}

/**
 * 从 Ollama 模型列表中优先选择 27B 模型。
 * 优先精确包含 `:27b` 的标签；找不到时退回配置里的模型并给出说明。
 */
export function chooseCrossCategoryModel(
  models: string[],
  configuredModel: string,
): CrossCategoryModelChoice {
  const normalized = models.filter(Boolean);
  const exact = normalized.find((name) => /:27b(?:$|[-_.])/i.test(name));
  const loose = normalized.find((name) => /27b/i.test(name));
  const hit = exact ?? loose;
  if (hit) {
    return {
      model: hit,
      models: normalized,
      preferred: true,
      note: `已自动使用本地 27B 模型：${hit}`,
    };
  }
  return {
    model: configuredModel,
    models: normalized,
    preferred: false,
    note: normalized.length
      ? `本地未发现 27B 模型，暂用配置模型 ${configuredModel}`
      : `未读取到本地模型列表，暂用配置模型 ${configuredModel}`,
  };
}