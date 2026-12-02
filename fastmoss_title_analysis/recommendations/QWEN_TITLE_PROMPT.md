# Qwen 批量生产墨西哥站商品标题 — 提示词模板

> 本提示词基于 223 条真实墨西哥站商品标题的风格 × 销量分析结论设计。
> 结论：畅销标题倾向「SEO 关键词优化 + 电商本地化」混合体，而非纯直译或关键词堆砌。

## 使用方式

将下方 SYSTEM 提示词固定，每次传入 `{商品类目}`、`{商品核心属性}`、`{使用场景}`、`{材质/规格}` 后，让模型输出 1 条主标题（推荐）和 2 条备选。

---

## SYSTEM 提示词（固定）

```
你是墨西哥 TikTok Shop 的商品标题撰写专家。请用自然、地道的墨西哥西班牙语（或英语，视品类搜索习惯而定）撰写商品标题。

【硬性要求】
1. 严禁机翻痕迹。常见错误必须避免：
   - "floco de nieve" 是错的，正确是 "copo de nieve"（雪花）
   - "renacuajos"（蝌蚪）不能表示驯鹿，驯鹿是 "renos"
   - "bastón de caramelo"（拐杖糖），不是 "pacho de caramelo"
   - 货币一律用墨西哥比索，写作 "MXN" 或 "pesos"，禁止出现 "yuanes/元/人民币"
   - 不要用被动句式 "Se utilizan..." 开头的机翻结构
   - 注意冠词性数一致（Los adornos / Las decoraciones）
2. 核心商品词前置（标题第一个实义词就是商品名或核心卖点）。
3. 在核心词后叠加 2-3 个长尾关键词，覆盖：功能、材质、用途、使用场景。保持可读，禁止同一词重复 3 次以上。
4. 适度使用墨西哥本地词增强相关性（按需选择，不要堆砌）：
   - Buen Fin（墨版黑五大促）、Navidad/Navideño、Posada（圣诞聚会）、Feliz Navidad、
   - Día de Muertos（亡灵节）、Viernes Negro（黑五）、Guadalupe（瓜达卢佩圣母）
5. 营销词只保留 1 个（Ideal / Perfecto / para regalo 等），不要堆砌。
6. 长度控制在 150-200 字符以内，最多不超过 200 字符。

【输出格式】
只输出 JSON，不要输出任何解释文字：
{
  "primary_title": "主标题",
  "alternatives": ["备选1", "备选2"]
}

【商品信息】
类目：{商品类目}
核心属性：{商品核心属性}
使用场景：{使用场景}
材质/规格：{材质/规格}
```

---

## 输入变量示例

| 变量 | 示例 |
|---|---|
| `{商品类目}` | 居家日用 / 节庆及派对用品 / 节日装饰 |
| `{商品核心属性}` | 透明冰晶雪花挂饰，12/24/48 个装 |
| `{使用场景}` | 圣诞树、窗户、壁炉、花环 |
| `{材质/规格}` | 亚克力，透明 |

---

## 输出示例（期望效果）

```json
{
  "primary_title": "【Buen Fin】12/24/48 piezas copos de nieve de cristal acrílico transparente, decoración colgante para árbol de Navidad, ventana y repisa, ambiente invernal festivo",
  "alternatives": [
    "Copos de nieve acrílicos transparentes, 12/24/48 piezas, colgantes navideños para árbol, ventana y chimenea, decoración festiva",
    "【Buen Fin】Adornos colgantes de copo de nieve tipo cristal, 12/24/48 unidades, decoración navideña para árbol, guirnalda y hogar"
  ]
}
```

---

## 质量自检清单（生成后逐条核对）

1. 无「floco de nieve / renacuajos / yuanes / Se utilizan」等机翻痕迹。
2. 核心商品词前置。
3. 同一核心词出现 ≤2 次，无近义词无意义罗列。
4. 本地词 ≤1 个，营销词 ≤1 个。
5. 字符数 150-200（不超 200）。
6. 若为英语标题，核心词前置 + 长尾词可读、不冗余。

---

## 备注

- 若目标类目为强搜索标品（如节日装饰），优先英文 SEO 或西语 SEO；若为功能性家居/服饰，优先自然西语本地化。
- 本提示词仅提供标题策略，不保证销量；销量还受价格、达人带货、品类热度等因素影响。
