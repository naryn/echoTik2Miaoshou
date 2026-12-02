/**
 * 商品本地化（标题 / 描述 / SKU 翻译）纯逻辑。
 *
 * 参考 design：docs/superpowers/specs/2026-11-26-miaoshou-sku-rename-design.md 与
 * 商品本地化 Skill（product-localization-v1.md）。职责只做「输入拼装 → 提示词 →
 * 解析模型 JSON → 词典优先合并」，不碰 DOM 与网络；content script 负责取值/写值，
 * background 负责调翻译模型（默认本地 OpenAI 兼容网关，可切 Ollama）。
 */
import type { ChatMessage } from '@/modules/llm/client';

/** 商品本地化输入（content script 从编辑页提取） */
export interface ProductLocalizationInput {
  /** 原始商品标题 */
  title: string;
  /** 原始商品描述 */
  description: string;
  /** 商品级属性（材质/供电等），缺失可为空 */
  attributes?: Record<string, string>;
  /** SKU 列表；多规格时每个 sku 对应一组属性值 */
  sku: ProductLocalizationSkuItem[];
  /** 卖家补充信息（弹窗里手填，生成描述时作为参考） */
  extraInfo?: string;
  /** 编辑页自动抓取的字段（材质/品牌/尺寸等），作为标题与描述的参考 */
  pageFacts?: Record<string, string>;
  /** 来源页面地址（写入翻译历史用） */
  url?: string;
}

/** 单条 SKU */
export interface ProductLocalizationSkuItem {
  id: string;
  attributes: Record<string, string>;
}

/** 单语言文案 */
export interface ProductLocalizationText {
  title: string;
  description: string;
}

/** SKU 翻译结果 */
export interface ProductLocalizationSkuResult {
  /** 属性维度名映射：原始 → es-MX */
  attribute_mapping: Record<string, string>;
  /** 属性值映射：原始 → es-MX（无维度冲突时的扁平表） */
  value_mapping: Record<string, string>;
  /** 按属性维度覆盖的值映射：{ 维度: { 原始值: es-MX } }，优先于扁平表 */
  value_mapping_by_attribute?: Record<string, Record<string, string>>;
  /** 逐条 SKU 的翻译结果（保留 id 与映射关系） */
  items: ProductLocalizationSkuItem[];
}

/** 本地化结果 */
export interface ProductLocalizationResult {
  content: {
    'zh-CN': ProductLocalizationText;
    'es-MX': ProductLocalizationText;
  };
  sku: ProductLocalizationSkuResult;
  warnings: string[];
}

/** SKU 属性维度名标准词典（常规词典优先，LLM 只补未命中） */
export const SKU_ATTRIBUTE_DICTIONARY: Record<string, string> = {
  颜色: 'Color',
  尺寸: 'Tamaño',
  数量: 'Cantidad',
  款式: 'Diseño',
  型号: 'Modelo',
  材质: 'Material',
  长度: 'Longitud',
  规格: 'Variante',
};

/**
 * SKU 属性值标准词典（颜色/尺寸/数量/灯珠等高频项）。
 * 命中的值不再交给 LLM，保证同一词永远输出同一译文。
 */
export const SKU_VALUE_DICTIONARY: Record<string, string> = {
  // 颜色
  红色: 'Rojo',
  酒红色: 'Vino tinto',
  粉色: 'Rosa',
  紫色: 'Morado',
  浅紫色: 'Lila',
  黑色: 'Negro',
  白色: 'Blanco',
  蓝色: 'Azul',
  天蓝色: 'Azul cielo',
  绿色: 'Verde',
  黄色: 'Amarillo',
  橙色: 'Naranja',
  灰色: 'Gris',
  棕色: 'Marrón',
  金色: 'Dorado',
  银色: 'Plateado',
  透明: 'Transparente',
  暖白: 'Blanco cálido',
  暖白色: 'Blanco cálido',
  冷白: 'Blanco frío',
  彩色: 'Multicolor',
  混合颜色: 'Colores surtidos',
  随机颜色: 'Color aleatorio',
  // 尺寸
  小号: 'Pequeño',
  中号: 'Mediano',
  大号: 'Grande',
  均码: 'Talla única',
  // 数量 / 包装
  '1件': '1 pza',
  '2件': '2 pzas',
  '3件': '3 pzas',
  '3件套': 'Set de 3 piezas',
  '4件套': 'Set de 4 piezas',
  '5件套': 'Set de 5 piezas',
  单个: '1 pza',
  一个: '1 pza',
  一对: 'Par',
  套装: 'Set',
  // 款式 / 功能
  不含枕芯: 'Sin relleno',
  电池款: 'Con pilas',
  USB款: 'USB',
  充电款: 'Recargable',
  // 灯串
  '1米10灯': '1 m - 10 LED',
  '2米20灯': '2 m - 20 LED',
};

/**
 * 按属性维度覆盖的 SKU 值词典：同一原值在不同维度下译文不同时写在这里。
 * 查找顺序：维度表 → 全局表 → LLM。例：尺寸里的「小」译 Pequeño，
 * 而其他维度出现「小」时不一定是尺寸含义，交由 LLM 判断。
 */
export const SKU_VALUE_DICTIONARY_BY_ATTRIBUTE: Record<string, Record<string, string>> = {
  尺寸: {
    小: 'Pequeño',
    中: 'Mediano',
    大: 'Grande',
    S: 'S',
    M: 'M',
    L: 'L',
    XL: 'XL',
    XXL: 'XXL',
  },
  颜色: {
    多色: 'Multicolor',
  },
};

/** 与规格无关的营销/促销噪音词（翻译前清除） */
const SKU_NOISE_WORDS = [
  '现货速发', '厂家直销', '官方正品', '免运费', '包邮', '热销', '爆款', '新款',
  '特价', '促销', '秒杀', '清仓', '赠品', '正品', '批发', '现货', '限量',
  '网红', '同款', '超值', '高品质', '优质', '高档', '推荐',
];
const SKU_NOISE_RE = new RegExp(SKU_NOISE_WORDS.join('|'), 'g');
/** 装饰符号与 emoji */
const SKU_DECOR_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/gu;
/** 单字颜色/规格别名 → 标准名（仅整值匹配时替换） */
const SKU_VALUE_ALIASES: Record<string, string> = {
  红: '红色', 蓝: '蓝色', 黑: '黑色', 白: '白色', 绿: '绿色', 粉: '粉色',
  紫: '紫色', 黄: '黄色', 灰: '灰色', 橙: '橙色', 棕: '棕色', 金: '金色', 银: '银色',
};

/**
 * 中文 SKU 值标准化：清除营销词、装饰符号、全角差异，补全单字颜色。
 * 清洗后为空或只剩修饰性单字时回退原文，避免把有效规格抹掉。
 * @param raw 页面上的原始规格值
 */
export function normalizeSkuValue(raw: string): string {
  const original = raw.trim();
  if (!original) return original;

  let s = original
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    )
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(SKU_DECOR_RE, ' ')
    .replace(SKU_NOISE_RE, ' ');

  // 括号内仅含营销词时整段删除，含规格信息则保留
  s = s
    .replace(/\(([^()]*)\)/g, (all, inner: string) => {
      const text = inner.trim();
      if (!text) return '';
      return SKU_NOISE_WORDS.includes(text) ? '' : all;
    })
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-_|/,:：、]+|[\s\-_|/,:：、]+$/g, '')
    .trim();

  if (!s) return original;
  if (SKU_VALUE_ALIASES[s]) return SKU_VALUE_ALIASES[s];
  // 清洗后只剩「款/色/装」等修饰字，说明原文信息被删光，回退
  if (s.length === 1 && /[款色装号型个只]/.test(s)) return original;
  return s;
}

/** 系统提示词：固定角色 + 输出契约 */
export const LOCALIZATION_SYSTEM_PROMPT =
  'Eres especialista en localización de productos de TikTok Shop México. Reescribes título y descripción en español mexicano natural y traduces los valores de SKU con precisión. ' +
  'Para SKU: usa primero el diccionario estándar y solo completa con LLM lo que no esté cubierto; traducción precisa y concisa, sin SEO ni reescritura de marketing; ' +
  'conserva el ID de SKU, la dimensión del atributo, números, unidades, modelo y las relaciones de mapeo; no fusiones SKU distintos; ' +
  'distingue cantidad de producto, cantidad de paquete, longitud y número de LED; devuelve advertencias estructuradas ante ambigüedad o conflicto. ' +
  'Devuelve SOLO JSON válido, sin explicaciones fuera del JSON.';

/**
 * 按标准词典做确定性翻译（优先命中；不修改原始输入）。
 * @param sku SKU 列表
 */
export function applySkuDictionary(sku: ProductLocalizationSkuItem[]): {
  attribute_mapping: Record<string, string>;
  value_mapping: Record<string, string>;
  value_mapping_by_attribute: Record<string, Record<string, string>>;
} {
  const attribute_mapping: Record<string, string> = {};
  const value_mapping: Record<string, string> = {};
  const value_mapping_by_attribute: Record<string, Record<string, string>> = {};
  for (const item of sku) {
    for (const [key, value] of Object.entries(item.attributes ?? {})) {
      const attrHit = SKU_ATTRIBUTE_DICTIONARY[key];
      if (attrHit && !(key in attribute_mapping)) attribute_mapping[key] = attrHit;

      // 先标准化中文名再查词典；映射仍以原值为 key，保证写回能匹配输入框
      const standard = normalizeSkuValue(value);
      const scoped =
        SKU_VALUE_DICTIONARY_BY_ATTRIBUTE[key]?.[standard] ??
        SKU_VALUE_DICTIONARY_BY_ATTRIBUTE[key]?.[value];
      if (scoped) {
        value_mapping_by_attribute[key] = { ...(value_mapping_by_attribute[key] ?? {}), [value]: scoped };
        if (!(value in value_mapping)) value_mapping[value] = scoped;
        continue;
      }
      const valueHit = SKU_VALUE_DICTIONARY[standard] ?? SKU_VALUE_DICTIONARY[value];
      if (valueHit && !(value in value_mapping)) value_mapping[value] = valueHit;
    }
  }
  return { attribute_mapping, value_mapping, value_mapping_by_attribute };
}

/**
 * 词典优先合并：词典已命中的项优先保留，LLM 结果仅补充词典未覆盖项。
 * @param dict 词典结果
 * @param llm LLM 结果
 */
type SkuMappingBundle = {
  attribute_mapping: Record<string, string>;
  value_mapping: Record<string, string>;
  value_mapping_by_attribute: Record<string, Record<string, string>>;
};

export function mergeSkuMappings(
  dict: {
    attribute_mapping: Record<string, string>;
    value_mapping: Record<string, string>;
    value_mapping_by_attribute?: Record<string, Record<string, string>>;
  },
  llm: {
    attribute_mapping?: Record<string, string>;
    value_mapping?: Record<string, string>;
    value_mapping_by_attribute?: Record<string, Record<string, string>>;
  },
): SkuMappingBundle {
  const byAttribute: Record<string, Record<string, string>> = {};
  for (const source of [llm.value_mapping_by_attribute ?? {}, dict.value_mapping_by_attribute ?? {}]) {
    for (const [dimension, mapping] of Object.entries(source)) {
      byAttribute[dimension] = { ...(byAttribute[dimension] ?? {}), ...mapping };
    }
  }
  return {
    attribute_mapping: { ...(llm.attribute_mapping ?? {}), ...dict.attribute_mapping },
    value_mapping: { ...(llm.value_mapping ?? {}), ...dict.value_mapping },
    value_mapping_by_attribute: byAttribute,
  };
}

/**
 * 冲突消解：同一原值在不同维度下出现多种译文时，从扁平表移除，
 * 仅在维度表内保留，并输出结构化警告（对应 Skill「简单的原名映射仅在无冲突时输出」）。
 */
export function resolveSkuMappingConflicts(bundle: SkuMappingBundle): {
  mappings: SkuMappingBundle;
  warnings: string[];
} {
  const translationsByValue = new Map<string, Set<string>>();
  for (const mapping of Object.values(bundle.value_mapping_by_attribute)) {
    for (const [value, translated] of Object.entries(mapping)) {
      const set = translationsByValue.get(value) ?? new Set<string>();
      set.add(translated);
      translationsByValue.set(value, set);
    }
  }
  const conflicts = Array.from(translationsByValue.entries()).filter(([, set]) => set.size > 1);
  if (!conflicts.length) return { mappings: bundle, warnings: [] };

  const flat = { ...bundle.value_mapping };
  const warnings: string[] = [];
  for (const [value, set] of conflicts) {
    delete flat[value];
    warnings.push(
      `SKU 值「${value}」在不同维度下存在多种译法（${Array.from(set).join(' / ')}），已按维度分别映射，请人工确认`,
    );
  }
  return { mappings: { ...bundle, value_mapping: flat }, warnings };
}

/** 把原始 SKU 属性名/值按最终映射表翻译（原值未命中时保留原文） */
export function translateSkuItems(
  sku: ProductLocalizationSkuItem[],
  attribute_mapping: Record<string, string>,
  value_mapping: Record<string, string>,
  value_mapping_by_attribute?: Record<string, Record<string, string>>,
): ProductLocalizationSkuItem[] {
  return sku.map((item) => {
    const attributes: Record<string, string> = {};
    for (const [key, value] of Object.entries(item.attributes ?? {})) {
      const attrKey = attribute_mapping[key] ?? key;
      const standard = normalizeSkuValue(value);
      const scoped = value_mapping_by_attribute?.[key]?.[value] ?? value_mapping_by_attribute?.[key]?.[standard];
      attributes[attrKey] = scoped ?? value_mapping[value] ?? value_mapping[standard] ?? value;
    }
    return { id: item.id, attributes };
  });
}

/**
 * 翻译规范摘要（弹窗里展示给运营看，与下方提示词模板保持同一口径）。
 * 只做展示，不参与模型调用。
 */
export const LOCALIZATION_GUIDE = {
  title:
    '自然墨西哥西班牙语 + 电商本地化/SEO 风格；核心商品词前置，目标约 200 字符；不凑字数、不重复关键词；可加入真实相关场景（Navidad、Bodas、XV Años）；不得编造材质/尺寸/数量/功效/认证/品牌，不得加 Buen Fin、Black Friday、NEW 等活动前缀。',
  description:
    '结构：① 一句话场景/用途引入；② 3–5 条真实卖点（材质、尺寸、功能、适用场景/人群，不足不凑数）；③ 保留影响购买的规格、包装内容、配件排除与安全提示；④ 删除供应商/批发/物流等非消费者信息。可参考「卖家补充信息」，但不得编造未提供的参数。描述末尾须固定加入尺寸说明——中文「产品尺寸为手工测量，可能存在误差，尺寸详情见图。」，西语「Las dimensiones del producto se miden manualmente, puede haber ligeras variaciones; consulte la imagen para conocer las dimensiones detalladas.」。',
  sku:
    '属性维度名与属性值优先命中标准词典，仅未命中项交给模型；保留 SKU ID、维度、数字、单位、型号与映射关系，不合并不同 SKU；区分商品数量、包装数量、长度与灯珠数量；不做 SEO/营销改写；同值多译按维度区分并输出 warning。',
} as const;

/**
 * 用户提示词默认模板。可被配置项 `localization_config.user_prompt_template` 整体替换，
 * 占位符见 LOCALIZATION_PROMPT_PLACEHOLDERS。
 */
export const LOCALIZATION_USER_PROMPT_TEMPLATE = `市场：MX（墨西哥），目标语言：es-MX，源语言：zh-CN。以下信息来自商品编辑页，请只依据这些事实改写，不得补充未经证实的材质/尺寸/数量/功效/认证/品牌，也不得加入 Buen Fin、Black Friday、NEW 等活动前缀。

【原始商品】
标题：{{title}}
描述：{{description}}
属性：
{{attributes}}
SKU：
{{sku}}

【卖家补充信息（卖家手填，仅作描述参考，不得据此编造未提供的参数）】
{{extra_info}}

【SKU 标准词典（优先使用，仅对未命中项补充）】
属性维度名：{{attribute_dict}}
属性值：{{value_dict}}
维度内覆盖（优先级最高）：{{scoped_dict}}

【要求】
1. 标题：用自然墨西哥西班牙语重写，采用电商本地化 + SEO 风格，核心商品词前置，目标约 200 字符，不凑字数、不重复关键词；可参考【页面自动抓取字段】里的材质/尺寸等真实信息，只添加真实相关场景（如 Navidad、Bodas、XV Años）；同时给出精简中文标题。
2. 描述：面向墨西哥消费者重写为短段落/列表，提炼 3–5 个真实卖点（不足不凑数），优先采用【卖家补充信息】里的真实规格与卖点，保留影响购买的规格、包装、配件排除与安全提示，删除供应商/批发信息；描述末尾固定加入尺寸说明——中文「产品尺寸为手工测量，可能存在误差，尺寸详情见图。」，西语「Las dimensiones del producto se miden manualmente, puede haber ligeras variaciones; consulte la imagen para conocer las dimensiones detalladas.」；同时给出与西语事实一致的中文描述。
3. SKU：属性维度名与属性值优先用标准词典精确翻译，LLM 仅补充未命中项；SKU 值已做中文标准化（去营销词与装饰符号），输出的 value_mapping / value_mapping_by_attribute 键使用标准化后的中文值；保留 SKU ID、属性维度、数字、单位、型号与映射关系；不得合并不同 SKU；区分商品数量、包装数量、长度与灯珠数量；不做 SEO/营销改写。
4. SKU 冲突：同一原值在不同维度下译文不同时，写入 value_mapping_by_attribute 按维度区分，并在 warnings 说明；歧义无法消歧时同样写入 warnings，不要猜测。

输出 JSON 结构（缺一不可）：
{"content":{"zh-CN":{"title":"...","description":"..."},"es-MX":{"title":"...","description":"..."}},"sku":{"attribute_mapping":{},"value_mapping":{},"value_mapping_by_attribute":{},"items":[]},"warnings":[]}

5. items 固定返回空数组 []，不要逐条输出 SKU 组合明细；只要求 value_mapping 覆盖上面的全部 SKU 值。`;

/** 用户提示词模板支持的占位符（配置页展示用） */export const LOCALIZATION_PROMPT_PLACEHOLDERS = [
  '{{title}}',
  '{{description}}',
  '{{attributes}}',
  '{{sku}}',
  '{{extra_info}}',
  '{{attribute_dict}}',
  '{{value_dict}}',
  '{{scoped_dict}}',
] as const;

/**
 * 模板渲染：把 `{{key}}` 替换为变量值，未知占位符保持原样（便于用户排查）。
 * @param template 模板文本
 * @param variables 变量表
 */
export function renderLocalizationTemplate(
  template: string,
  variables: Record<string, string>,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (all, key: string) =>
    key in variables ? variables[key] : all,
  );
}

/**
 * 拼装提示词变量：属性/SKU 列表与三张词典都转成文本块。
 * @param input 商品本地化输入
 */
export function buildPromptVariables(input: ProductLocalizationInput): Record<string, string> {
  const attrs = input.attributes && Object.keys(input.attributes).length
    ? Object.entries(input.attributes).map(([k, v]) => `- ${k}: ${v}`).join('\n')
    : '- （无）';
  // SKU 值先标准化中文名（去营销词/装饰符号），减少模型被非规格描述干扰
  const skuLines = input.sku.length
    ? input.sku
        .map(
          (item) =>
            `- ${item.id}: ${Object.entries(item.attributes)
              .map(([k, v]) => `${k}=${normalizeSkuValue(v)}`)
              .join(', ')}`,
        )
        .join('\n')
    : '- （无）';

  const attrDict = Object.entries(SKU_ATTRIBUTE_DICTIONARY)
    .map(([k, v]) => `${k}→${v}`)
    .join('、');
  const valueDict = Object.entries(SKU_VALUE_DICTIONARY)
    .map(([k, v]) => `${k}→${v}`)
    .join('、');
  const scopedDict = Object.entries(SKU_VALUE_DICTIONARY_BY_ATTRIBUTE)
    .map(([dim, map]) => `${dim}：${Object.entries(map).map(([k, v]) => `${k}→${v}`).join('、')}`)
    .join('；');

  const factLines = input.pageFacts && Object.keys(input.pageFacts).length
    ? Object.entries(input.pageFacts)
        .map(([k, v]) => `- ${k}: ${v}`)
        .join('\n')
    : '- （无）';

  return {
    title: input.title || '（空）',
    description: input.description || '（空）',
    attributes: attrs,
    sku: skuLines,
    page_facts: factLines,
    extra_info: input.extraInfo?.trim() || '（无）',
    attribute_dict: attrDict,
    value_dict: valueDict,
    scoped_dict: scopedDict || '（无）',
  };
}

/** 提示词覆盖项（来自配置页，留空则用内置默认） */
export interface LocalizationPromptOptions {
  systemPrompt?: string;
  userPromptTemplate?: string;
}

/**
 * 构造单条用户提示词（含词典，避免模型漫无边际地直译）。
 * @param input 商品本地化输入
 * @param template 自定义模板；留空使用内置默认模板
 */
export function buildLocalizationUserPrompt(
  input: ProductLocalizationInput,
  template?: string,
): string {
  const body = template?.trim() ? template : LOCALIZATION_USER_PROMPT_TEMPLATE;
  return renderLocalizationTemplate(body, buildPromptVariables(input));
}

/**
 * 构造发给翻译模型的消息（单条 system + 单条 user）
 * @param input 商品本地化输入
 * @param options 自定义提示词（留空使用内置默认）
 */
export function buildLocalizationMessages(
  input: ProductLocalizationInput,
  options: LocalizationPromptOptions = {},
): ChatMessage[] {
  const system = options.systemPrompt?.trim() ? options.systemPrompt : LOCALIZATION_SYSTEM_PROMPT;
  return [
    { role: 'system', content: system },
    { role: 'user', content: buildLocalizationUserPrompt(input, options.userPromptTemplate) },
  ];
}

/** 安全取字符串并裁剪 */
function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/**
 * 一次「已应用」的本地化记录：二次点击翻译时先展示它，避免重复调用模型。
 * 记录里同时保留中文原值，供「再次翻译」复用原始输入。
 */
export interface LocalizationAppliedRecord {
  /** 应用时间（ISO） */
  at: string;
  /** 来源页面地址 */
  url: string;
  /** 翻译前中文标题 */
  sourceTitle: string;
  /** 翻译后 es-MX 标题（也就是页面上当前标题） */
  targetTitle: string;
  /** 翻译前中文描述 */
  sourceDescription: string;
  /** 翻译后 es-MX 描述 */
  targetDescription: string;
  /** 卖家补充信息（生成描述时的参考，弹窗可编辑） */
  extraInfo: string;
  /** SKU 逐值前后对照 */
  sku: { dimension: string; from: string; to: string }[];
}

/**
 * 查找当前商品上次已应用的记录：用页面标题匹配记录里的 es-MX 标题。
 * @param records 已应用记录（新到旧）
 * @param currentTitle 页面上当前的标题
 */
export function findAppliedRecord(
  records: LocalizationAppliedRecord[],
  currentTitle: string,
): LocalizationAppliedRecord | null {
  const key = currentTitle.replace(/\s+/g, ' ').trim();
  if (!key) return null;
  return (
    records.find((r) => (r.targetTitle ?? '').replace(/\s+/g, ' ').trim() === key) ?? null
  );
}

/**
 * 由一次翻译输入与结果生成「已应用」记录（SKU 保留维度便于反向还原）。
 * @param input 本次翻译使用的输入（中文原值）
 * @param result 模型返回结果
 * @param at 应用时间（ISO）
 * @param url 来源页面
 */
export function buildAppliedRecord(
  input: ProductLocalizationInput,
  result: ProductLocalizationResult,
  at: string,
  url = '',
): LocalizationAppliedRecord {
  const sku: LocalizationAppliedRecord['sku'] = [];
  input.sku.forEach((item, index) => {
    const fromKey = Object.keys(item.attributes ?? {})[0];
    if (!fromKey) return;
    const from = item.attributes[fromKey] ?? '';
    if (!from) return;
    const translated = result.sku.items[index]?.attributes ?? {};
    const to = Object.values(translated)[0] || from;
    sku.push({ dimension: fromKey, from, to });
  });
  return {
    at,
    url,
    sourceTitle: input.title,
    targetTitle: result.content['es-MX'].title,
    sourceDescription: input.description,
    targetDescription: result.content['es-MX'].description,
    extraInfo: input.extraInfo?.trim() ?? '',
    sku,
  };
}

/**
 * 由历史记录还原「再次翻译」的输入：中文标题/描述与中文 SKU 值。
 * @param record 上次已应用记录
 */
export function buildReplayInput(record: LocalizationAppliedRecord): ProductLocalizationInput {
  const attributes: Record<string, string> = {};
  const valuesByDimension = new Map<string, string[]>();
  for (const pair of record.sku) {
    const list = valuesByDimension.get(pair.dimension) ?? [];
    if (!list.includes(pair.from)) list.push(pair.from);
    valuesByDimension.set(pair.dimension, list);
  }
  for (const [dimension, values] of valuesByDimension) attributes[dimension] = values.join(' / ');
  return {
    title: record.sourceTitle,
    description: record.sourceDescription,
    attributes,
    extraInfo: record.extraInfo ?? '',
    sku: record.sku.map((pair) => ({
      id: `${pair.dimension}:${pair.from}`,
      attributes: { [pair.dimension]: pair.from },
    })),
    url: record.url,
  };
}

/**
 * 由历史记录构造「当前 es 值 → 原始中文值」反向映射，供再次翻译写回时定位 SKU。
 * @param record 上次已应用记录
 */
export function buildSkuReverseMap(record: LocalizationAppliedRecord): {
  global: Record<string, string>;
  byAttribute: Record<string, Record<string, string>>;
} {
  const global: Record<string, string> = {};
  const byAttribute: Record<string, Record<string, string>> = {};
  for (const pair of record.sku) {
    byAttribute[pair.dimension] = { ...(byAttribute[pair.dimension] ?? {}), [pair.to]: pair.from };
    if (!(pair.to in global)) global[pair.to] = pair.from;
  }
  return { global, byAttribute };
}

/**
 * 再次翻译写回描述：把开头上次的译文替换为新译文，保留后面原有中文内容。
 * 找不到旧译文时退回「新译文在前」的拼接方式。
 * @param current 当前描述
 * @param previousTarget 上次写入的译文
 * @param nextTarget 本次译文
 */
export function replaceAppliedDescription(
  current: string,
  previousTarget: string,
  nextTarget: string,
): string {
  const prev = previousTarget.trim();
  if (prev && current.trim().startsWith(prev)) return `${nextTarget}${current.trim().slice(prev.length)}`;
  if (!current.trim() || current.trim().startsWith(nextTarget)) return current || nextTarget;
  return `${nextTarget}\n\n${current.trim()}`;
}

/**
 * 保存记录：同标题记录去重后放到最前，超出上限淘汰最旧。
 * @param records 现有记录
 * @param record 新记录
 * @param limit 保留条数
 */
export function prependAppliedRecord(
  records: LocalizationAppliedRecord[],
  record: LocalizationAppliedRecord,
  limit = 20,
): LocalizationAppliedRecord[] {
  const key = (record.targetTitle ?? '').replace(/\s+/g, ' ').trim();
  const rest = records.filter((r) => (r.targetTitle ?? '').replace(/\s+/g, ' ').trim() !== key);
  return [record, ...rest].slice(0, Math.max(1, limit));
}

/**
 * 解析模型 JSON：兼容根数组 / 缺字段，保证返回结构完整。
 * content 缺字段按空串；sku 缺字段按空映射；warnings 只保留字符串。
 * @param payload 模型输出
 */
export function parseLocalizationPayload(payload: unknown): ProductLocalizationResult {
  const root = Array.isArray(payload) ? (payload[0] ?? {}) : ((payload ?? {}) as Record<string, unknown>);
  const obj = (root && typeof root === 'object' ? root : {}) as Record<string, unknown>;

  const contentObj = (obj.content ?? {}) as Record<string, unknown>;
  const zh = (contentObj['zh-CN'] ?? {}) as Record<string, unknown>;
  const es = (contentObj['es-MX'] ?? {}) as Record<string, unknown>;

  const skuObj = (obj.sku ?? {}) as Record<string, unknown>;
  const attribute_mapping = (skuObj.attribute_mapping ?? {}) as Record<string, unknown>;
  const value_mapping = (skuObj.value_mapping ?? {}) as Record<string, unknown>;
  const itemsRaw = Array.isArray(skuObj.items) ? (skuObj.items as Record<string, unknown>[]) : [];

  const toStrMap = (raw: Record<string, unknown>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  };

  const items: ProductLocalizationSkuItem[] = itemsRaw.map((raw) => {
    const id = str(raw.id);
    const attrsRaw = (raw.attributes ?? {}) as Record<string, unknown>;
    const attributes: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrsRaw)) {
      if (typeof v === 'string' && v) attributes[k] = v;
    }
    return { id, attributes };
  });

  const warnings = Array.isArray(obj.warnings)
    ? (obj.warnings as unknown[]).filter((w): w is string => typeof w === 'string')
    : [];

  return {
    content: {
      'zh-CN': { title: str(zh.title), description: str(zh.description) },
      'es-MX': { title: str(es.title), description: str(es.description) },
    },
    sku: {
      attribute_mapping: toStrMap(attribute_mapping),
      value_mapping: toStrMap(value_mapping),
      items,
    },
    warnings,
  };
}
