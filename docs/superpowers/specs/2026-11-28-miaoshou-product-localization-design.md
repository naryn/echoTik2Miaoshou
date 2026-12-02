# 妙手商品本地化（标题 / 描述 / SKU 翻译）设计方案

- 日期：2026-11-28
- 状态：已实现，编辑页联调通过（翻译链路已实测；写回待验证）
- 范围：在妙手 ERP 商品编辑区底部工具栏注入「本地化翻译」入口，一键提取标题/描述/SKU → 调本地 27B 模型 → 弹窗预览中文/墨西哥西语对照 → 应用写回
- 不在范围：图片本地化、类目/属性模板翻译、多语言批量提交、翻译结果持久化到服务端
- 参考：`product-localization-v1.md`（本地化 Skill 规则）、[妙手 SKU 名称批量替换设计方案](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/docs/superpowers/specs/2026-11-26-miaoshou-sku-rename-design.md)（页面定位与写回流程）

## 一、核心决策

| 项目 | 方案 |
|---|---|
| 入口位置 | 商品编辑区底部工具栏 `.collect-box-editor-footer` 内，「一键翻译」按钮右侧插入同款描边按钮「本地化翻译」 |
| 交互载体 | 新增独立 content script，`Shadow DOM` 隔离弹窗样式，复用 `sendMsg` 走 background |
| 模型调用 | 复用既有 `llm_config` + `chatJson`，优先本地 27B（`chooseCrossCategoryModel`），未安装回退配置模型 |
| 语言方向 | 源 `zh-CN` → 目标 `es-MX`；同时返回中文标题/描述用于对照 |
| SKU 翻译 | 词典优先：维度名/属性值先命中标准词典，LLM 只补未命中项；保留 SKU ID、数字、单位、型号 |
| 输出约束 | 结构化 JSON（`content` / `sku` / `warnings`），解析层做容错，缺字段回退为空值 |
| 写回范围 | es-MX 标题 → 标题框、es-MX 描述 → 描述框、`value_mapping` → 各规格值输入框；未命中原值不动 |
| 幂等注入 | `data-etm-product-localize` 标记 + `MutationObserver`（300ms 节流）+ `visibilitychange` 补注入，规避 Vue 重渲染冲掉按钮 |
| 失败兜底 | 编辑区存在但找不到锚点时才记 `dlog`（10s 节流）；提取为空不弹窗；LLM 失败在弹窗内显示错误；模型列表读取失败静默回退 |

## 二、交互流程

```text
采集箱列表点行内「编辑」→ 打开商品编辑区（.collect-box-editor）
  → 底部工具栏渲染出「取消 | 一键翻译 | 保存并发布/保存修改」
  → 在「一键翻译」后插入「本地化翻译」按钮（已在则不重复注入）
  → 点击 → 提取标题/描述/属性/SKU 值 → 弹窗打开并显示「正在提取并翻译…」
  → background：选模型 → chatJson → 解析 → 词典优先合并
  → 弹窗渲染：标题（中/西）、描述（中/西）、SKU 值映射表、warnings
  → 点「应用翻译」→ 逐项写回并回显「已应用 N 处翻译」
  → 关闭：✕ / 底部关闭 / 点击遮罩 / ESC
```

弹窗结构：

```text
┌ 商品本地化翻译（标题 / 描述 / SKU） ──────────── ✕ ┐
│ 翻译完成，请确认后点「应用翻译」。                  │
│ 标题                                               │
│ ┌──────────────────────────────────────────────┐ │
│ │ 中文原文（灰）                                │ │
│ │ Título es-MX（蓝底高亮）                      │ │
│ └──────────────────────────────────────────────┘ │
│ 描述（同上：中文灰 + 西语高亮）                     │
│ SKU 值翻译                                         │
│ ┌原始──────────┬es-MX──────────────────────────┐ │
│ │ 暖白色        │ Blanco cálido                  │ │
│ └──────────────┴───────────────────────────────┘ │
│ ⚠ 冲突/歧义提示（有则显示）                        │
│                        [应用翻译] [关闭]           │
└───────────────────────────────────────────────────┘
```

## 三、技术方案

### 3.1 入口注入（编辑区工具栏）

新增 content script，`matches: ['https://erp.91miaoshou.com/*']`、`allFrames: true`，与 `miaoshou.content.ts`、`miaoshou-sku-rename.content.ts` 同域不同职责。

锚点定位：

1. `document.querySelector('.collect-box-editor-footer')` 取编辑区底部工具栏；
2. 工具栏内优先 `button.J_editDialogTranslate`，退化到文案含「一键翻译」的 `<button>`；
3. 「一键翻译」被 `.jx-dropdown` 包裹，因此插到 `(anchor.closest('.jx-dropdown') ?? anchor)` 之后，保证与它同排紧邻；
4. 按钮复刻锚点样式 `jx-button jx-button--primary jx-button--default is-plain pro-button`，文案「本地化翻译」+ 内联 SVG，不引入框架。

注入与清理：

- 工具栏/锚点不存在（未打开编辑区）时移除已注入按钮，不误留在列表页；
- 编辑区存在但找不到锚点时才 `dlog`（10s 节流，记录工具栏按钮文案），便于页面改版后回补选择器；
- `MutationObserver` 监听 `documentElement`（300ms 节流）重跑 `ensureIcon()`，并监听 `visibilitychange`，覆盖编辑区开关与 Vue 重渲染；
- 同一锚点旁已有 `[data-etm-product-localize]` 时直接复用，不重复插入。

> 联调记录：早先的右上角浮动按钮方案在编辑页未出现，根因是编辑区是在列表页内切换的 `.collect-box-editor`，浮层判定与实际 DOM 不匹配。改为工具栏锚点后按钮稳定出现，「一键翻译」右侧即为「本地化翻译」。

### 3.2 内容提取

```ts
interface ProductLocalizationInput {
  title: string;
  description: string;
  attributes?: Record<string, string>;
  sku: { id: string; attributes: Record<string, string> }[];
}
```

- **字段定位**：收集可见叶子节点文案 → 正则匹配标签 → 向上找最近表单项容器（`.jx-form-item` / `.el-form-item` / `[class*="form-item"]`）→ 逐层向上最多 7 层取第一个可编辑控件；控件优先 `input/textarea`（排除 password / readonly / disabled / 不可见），否则取 `[contenteditable="true"]`。
- **SKU 行识别**：规格行标签 → 向上 4 层找包含下拉控件（`.jx-select` / `.el-select` / `[role="combobox"]` / `[aria-haspopup="listbox"]`）的行，且该行需位于「销售属性/SKU信息」面板内。
- **维度名**：取行内下拉的展示文本（优先 `__placeholder` / `__selected-item`，退化到内部 input value / 文本截断 40 字）。
- **规格值输入框**：行内可见、非只读、非禁用、且不在下拉控件内的 `input`；优先保留带 `n/m` 字数计数的强信号，退化到 `maxLength > 0 && !== 524288`；行内取不到时沿后续兄弟节点找第一组（遇到下一个规格行标签停止），兼容「表头与值网格为兄弟节点」的布局。
- **SKU 组装**：每个规格值生成 `{ id: '<维度>:<值>', attributes: { <维度>: <值> } }`；同时把该行的全部值以 `a / b` 形式写入 `attributes`。

### 3.3 后台调用与模型选择

新增消息 `productLocalize.run`（`req: { input }` → `res: ProductLocalizationResult`），由 background 处理：

```text
storageGet('llm_config') → base
  → listOllamaModels(base.base_url) → chooseCrossCategoryModel(models, base.model)
  → 失败则沿用 base.model（不阻断）
  → chatJson({...base, model}, messages, 2200)
  → parseLocalizationPayload(raw)
  → applySkuDictionary(input.sku) 与 parsed.sku 合并（词典覆盖）
  → translateSkuItems(input.sku, merged) 生成最终 SKU 项
```

- 标题为空直接抛错（`缺少商品标题`），不做无意义调用；
- 请求体走 background，页面侧不接触 Ollama 地址与密钥；DNR 规则（`background.ts` 中 `installOllamaOriginBypass`）已移除发往 `127.0.0.1:11434` / `localhost:11434` 的 `Origin`/`Referer` 头。

### 3.4 提示词设计

系统提示词固定角色：墨西哥 TikTok Shop 本地化专家，只输出 JSON。

用户提示词包含：

1. 市场/源语言/目标语言（MX、`zh-CN` → `es-MX`）；
2. 原始标题、描述、商品属性、SKU 明细；
3. SKU 标准词典（维度名 + 属性值），要求优先使用、仅补未命中；
4. 硬约束：不得补造材质/尺寸/数量/功效/认证/品牌，不加活动前缀（Buen Fin、Black Friday、NEW）；标题约 200 字符、核心词前置；描述提炼 3–5 个真实卖点并保留规格/包装/配件排除/安全提示，删除供应商批发信息；SKU 保留 ID/数字/单位/型号映射，不做营销改写；
5. 输出 JSON 结构契约（`content.zh-CN` / `content.es-MX` / `sku.attribute_mapping` / `sku.value_mapping` / `sku.items` / `warnings`）。

### 3.5 解析与词典优先合并

- `parseLocalizationPayload`：兼容根为数组（取首元素）、字段缺失（回退空串/空对象/空数组）、非字符串值过滤；`warnings` 只保留字符串。
- `SKU_ATTRIBUTE_DICTIONARY`：颜色 / 尺寸 / 数量 / 款式 / 型号 / 材质 / 长度 / 规格。
- `SKU_VALUE_DICTIONARY`：常见颜色（红色、酒红色、粉色、紫色、浅紫色、暖白、冷白、彩色、混合颜色、随机颜色）、数量（1件/2件/3件套）、配置（不含枕芯、电池款、USB款）、灯串规格（1米10灯、2米20灯）。
- `mergeSkuMappings(dict, llm)`：`{ ...llm, ...dict }`，词典命中项优先，LLM 结果仅补未覆盖项。
- `translateSkuItems`：按最终映射翻译维度名与值，未命中原样保留。

### 3.6 写回

- 标题/描述：`Object.getOwnPropertyDescriptor(HTMLInputElement/HTMLTextAreaElement.prototype, 'value').set` 写值 → 派发 `input` + `change`（bubbles）；`contenteditable` 直接写 `textContent` 并派发 `InputEvent('input')` + `change`。
- SKU：按 `value_mapping` 对 `el.value.trim()` 精确匹配替换，未命中不动。
- 应用后统计并回显「已应用 N 处翻译」，按钮禁用防重复；同步 `dlog('miaoshou', '商品本地化已应用', {...})`。

## 四、文件改动

| 文件 | 改动 |
|---|---|
| [product-localization.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/src/modules/miaoshou/product-localization.ts) | 新增：输入/结果类型、SKU 标准词典、系统/用户提示词、JSON 解析、词典优先合并与 SKU 翻译（纯函数，无 DOM/网络） |
| [messages.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/src/shared/types/messages.ts) | 新增 `productLocalize.run` 消息协议 |
| [background.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/src/entrypoints/background.ts) | 新增 `productLocalize.run` 处理器：模型选择 + `chatJson` + 解析 + 词典合并 |
| [miaoshou-product-localize.content.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/src/entrypoints/miaoshou-product-localize.content.ts) | 新增：工具栏按钮注入（一键翻译旁）、内容提取、弹窗预览、写回 |
| [product-localization.test.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/tests/product-localization.test.ts) | 新增 10 个用例：词典命中、合并优先级、SKU 翻译、解析容错（缺字段/根数组/非字符串）、提示词拼装 |

`manifest` 由 WXT 自动生成，产物为 `content-scripts/miaoshou-product-localize.js`，注册于 `https://erp.91miaoshou.com/*`；无需新增权限。

## 五、验收标准

1. 打开商品编辑区后，底部工具栏「一键翻译」右侧出现「本地化翻译」按钮；关闭编辑区回到列表时按钮消失；反复开关、Vue 重渲染后不重复、不丢失（已实测）。
2. 点击后 1 次请求完成，弹窗同时展示中文与 es-MX 标题/描述，SKU 表列出所有命中映射。
3. 词典命中项（如 `暖白色 → Blanco cálido`）结果与词典一致，不被模型改写。
4. 点「应用翻译」后：标题框为 es-MX 标题、描述框为 es-MX 描述、对应规格值输入框按映射更新，未命中的值保持原样。
5. 标题为空时后台直接报错，不发起模型请求。
6. 模型未拉取 27B 时回退 `llm_config.model`，功能仍可用。
7. 模型返回缺字段/根数组/非法类型时不崩溃，页面显示安全空值。
8. `npm test`、`npm run typecheck`、`npm run build` 通过。

## 六、联调结果与剩余项

已在 ego lite（妙手 ERP 已登录）实测通过：

| 项目 | 结论 |
|---|---|
| 脚本注入 | `erp.91miaoshou.com` 下 content script 正常执行，编辑区打开后按钮出现 |
| 工具栏锚点 | `.collect-box-editor-footer` 内 `button.J_editDialogTranslate`（一键翻译）稳定存在 |
| 按钮位置 | 「取消 \| 一键翻译 \| **本地化翻译** \| 保存并发布 \| 保存修改」，与一键翻译同排、间距 10px |
| 弹窗与翻译 | 点击后弹窗展示中/西标题、西语描述；实测输出 `Bolsa de snacks para mascotas de silicona portátil…` |
| 单规格商品 | `sku.items` 为空时不渲染 SKU 表，仅展示标题/描述 |

仍需核对：

| 待确认项 | 影响 |
|---|---|
| 点「应用翻译」后标题/描述框是否更新、保存是否落库 | 描述写回已验证（见下），保存落库待点「保存修改」确认 |
| 描述富文本编辑器适配 | **已确认是 TinyMCE**（`.tinymce-container` + `iframe.tox-edit-area__iframe`）。可编辑区在 iframe 的 `body`，主文档内 `textarea` 为 `display:none`。写回改为向 iframe body 开头 `insertBefore` 节点（节点与事件均用 iframe 文档创建），并同步回隐藏 textarea |
| 多规格商品的规格值写回 | 需在含「规格一/规格二」的商品上验证 `value_mapping` 命中 |

已实测（ego lite，硅胶宠物零食袋）：

| 验证项 | 结果 |
|---|---|
| 描述写回 | 应用后 TinyMCE body 开头为西语译文，原图片与文本完整保留（HTML 长度 3176 → 3470） |
| 隐藏 textarea 同步 | 应用前 0 字符，应用后 3528 字符，避免保存时读 textarea 丢内容 |
| 标题污染 | 修复前描述误写入标题（超 300 字符）；已按字段类型隔离，实测标题 137 字符、无描述内容 |
| 规格值输入框是否带 `n/m` 计数 | 无计数时退化 `maxLength` 候选集，可能需按表单项标签再收敛 |
| 本地 Ollama 27B 可用性 | 未拉取时回退 `llm_config.model`，功能仍可用但质量下降 |

调试兜底：编辑区存在但找不到锚点时 `dlog('miaoshou', '商品本地化：未找到一键翻译按钮', { buttons })`；提取为空时不弹窗，仅记录 `url`；翻译失败记录 `error + url`，可在管理台「日志」页按来源 `miaoshou` 定位。
