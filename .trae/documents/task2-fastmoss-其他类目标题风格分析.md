# 任务二：FastMoss 其他类目销量榜采集 + 标题风格分析

## Context（背景与目标）

任务一已完成：复用插件"商品列表"库 223 条 MX 跨境店商品标题，做了 6 风格盲评式标题分析（产出在 `fastmoss_title_analysis/`）。但该库类目高度集中于"居家日用/圣诞装饰"，其他类目样本极少。

任务二（本次）：用 FastMoss 采集**其他类目**的销量榜真实数据，保存后用同一套标题风格分析方法继续分析，补齐类目覆盖。约束：

- 不访问商品详情页（只采榜单列表页）
- 不手动调 API / page.fetch（已触发过 `MSG_SAFE_0001` 风控，导致榜单接口全局 "No data"）
- 用 **UI 翻页 + 读 DOM** 采集

用户已确认：时间口径 = **月榜（近30天，date_type=3）**；每类目 **Top 100（约10页）**。

目标类目（实测 FastMoss l1_cid 映射，勿与项目内 `FAST_MOSS_L1_CATEGORIES` 混淆）：

| 类目 | l1_cid |
|---|---|
| 女装 Womenswear | 2 |
| 鞋靴 Shoes | 6 |
| 厨房 Kitchenware | 11 |
| 宠物 Pet Supplies | 17 |
| 玩具 Toys & Hobbies | 19 |

## 技术方案

### 1. 采集工具与机制（已实测验证）

- 用 `ego-browser nodejs`（heredoc JS）控制浏览器；FastMoss 登录态在浏览器 profile 内持久化。
- 复用任务空间：`listTaskSpaces()` 找到上一轮 FastMoss 任务空间（或新建后沿用），站点已切 MX（localStorage `__g_region=MX`）。
- 翻页 URL：`https://www.fastmoss.com/e-commerce/saleslist?date_type=3&date_value=2026-11&l1_cid={cid}&page={n}`（每页 10 条）。
- 表格结构：`table tbody tr`，rows[0] 为空行，rows[1..10] 为数据行。已验证提取代码（字段见下）。

### 2. 先排查"月榜 No data"（关键前置）

上一轮 `date_type=3&date_value=2026-11&l1_cid=6` 返回 "No data"（rowCount=1）。三种可能：临时风控 / 参数格式 / 该类目月榜真空。排查顺序：

1. 先 `goto` 日榜 `date_type=1&date_value=2026-11-27&l1_cid=6&page=1`，若 rowCount=11 → 风控已解除，接口正常。
2. 再 `goto` 月榜 `date_type=3&date_value=2026-11&l1_cid=2&page=1`（女装，必有数据），若 rowCount=11 → 月榜参数格式正确，可全量跑。
3. 若月榜仍 "No data"，尝试月榜 `date_value=2026-11-27`（具体日期）替代 `2026-11`；仍不行则记录原因并回退日榜（告知用户）。

### 3. 采集脚本（新增）

新增 `fastmoss_title_analysis/scripts/collect_fastmoss_categories.js`（ego-browser nodejs 脚本），逻辑：

- 对 `cid ∈ {2,6,11,17,19}` × `page ∈ 1..10` 循环：
  - `goto(url)` → `waitForLoadState()` → `waitForTimeout(800~1200ms)`（延迟防风控）
  - `page.evaluate` 提取 10 行（复用已验证代码）：
    `rank / title / productId / shop / category(三级类目名) / unitsSold / gmv / totalUnits / totalGmv`
  - 追加写入 `fastmoss_title_analysis/raw/fastmoss_categories.jsonl`，每条含 `category_l1_id / date_type / date_value / page / collected_at`
  - 若某页 rowCount<=1 说明该页之后无数据，提前结束该类目翻页
- 每类目完成后追加一行 `collection_log.jsonl` 记录。
- 采集完成后 `finish()` 关闭空间（不 keep 页面）。

数据落盘（UTF-8，标题保留西语/英语原文）：
- `raw/fastmoss_categories.jsonl`
- `processed/fastmoss_categories.csv`（UTF-8 BOM，字段对齐任务一 `processed/products.csv` 风格：internal_id/product_id/title/sales/gmv/category_l1/l2/l3/shop 等）
- `raw/collection_log.jsonl` 追加任务二事件

### 4. 分析与报告（复用任务一脚本）

- 复用 `scripts/analyze_titles.py` 的客观特征逻辑（字符数/词数/语言/关键词重复率等），对新标题计算特征 → `processed/fastmoss_title_features.jsonl`。
- LLM 盲评分类（由我执行，同任务一）：只给 ID+标题，6 风格评分 + 主/次风格 + 置信度 → `processed/fastmoss_categories_title_style.jsonl`。
- 复用/扩展 `scripts/generate_report.py` 做：风格分布（按类目）、销量关联（中位数）、长度分析、跨类目对比。
- 产出报告到 `reports/`（新增 `FASTMOSS_CATEGORIES_ANALYSIS.md` 或扩展 SUMMARY），`recommendations/` 如需更新标题生成规则则一并更新。

## 关键文件

- 新增采集脚本：`fastmoss_title_analysis/scripts/collect_fastmoss_categories.js`
- 复用分析脚本：`fastmoss_title_analysis/scripts/analyze_titles.py`、`generate_report.py`、`keyword_quality_check.py`
- 数据：`fastmoss_title_analysis/raw/fastmoss_categories.jsonl`、`processed/fastmoss_categories.csv`
- 报告：`fastmoss_title_analysis/reports/`

## 验证

1. 采集脚本单类目试跑（l1_cid=2 前 2 页），确认 rowCount=11、字段完整、标题非空。
2. 全量跑 5 类目，检查 jsonl 条数接近 500、无重复 productId（或按类目去重）。
3. `generate_report.py` 跑通，报告能正确统计各风格占比与销量中位数。
4. 抽检 ≥20 条新标题的 LLM 分类一致性（同任务一质量抽检口径）。

## 风险与回退

- 月榜 "No data" 无法解决 → 回退日榜（date_type=1），数据口径在报告中注明。
- 中途再次触发风控 → 停止翻页，等待数分钟，从断点续采（jsonl 按 page/cid 幂等可重跑）。
- 某类目不足 100 条 → 采到 rowCount<=1 即止，报告注明实际条数。
