# 妙手商机提报自动化（页面覆层工具）设计方案

- 日期：2026-11-26
- 状态：待评审
- 范围：在 `https://erp.91miaoshou.com/tiktok/item/opportunity/index` 注入覆层工具，按店铺商机自动覆盖全部三级类目拉取商机词，先聚类成「方向簇」并按高搜索、低在售、趋势排序，再用本地店铺商品库 + 本地 LLM 为每个商机选出 1–5 个同类型商品并完成提报
- 不在本期范围：1688 搜同款 / 批量采集 / 批量收藏；「按产品自动找商机」的一键提报（`OneClickSubmitDialog`）；LLM 训练或微调；服务端新增业务表

## 一、调研结论：模拟页面操作 vs 直接请求接口

**结论：主链路直接请求妙手 ERP 内部接口；DOM 自动化只保留覆层注入与必要的兜底，不做点击式主流程。**

调研证据：

| 项 | 结论 |
|---|---|
| 开放平台文档 | 妙手开放平台应用 API Key 已在后台配置（AppKey/AppSecret + HmacSHA256 签名，基址 `https://openapi-erp.91miaoshou.com`）；但 [接口清单](file:///Volumes/StudioData/code/source/github/AI_Creative_Product_Factory/docs/miaoshou_doc/index.md) 的 196 个接口只覆盖商品/采集箱/包裹/仓储/采购，**没有任何商机提报接口**，商机链路仍只能走内部接口。完整对照见 [miaoshou-api-mapping.md](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/docs/adapters/miaoshou-api-mapping.md) |
| 页面形态 | Vue 2 SPA，页面自身通过 axios 调 JSON 接口；接口基址为 `https://erp.91miaoshou.com/api` |
| 接口鉴权 | 仅依赖登录态 Cookie + 可选 `X-Breadcrumb` 追踪头，**没有请求签名**（阿里 securesdk 用于登录/风控，不在普通接口签名链路上） |
| 可达性实测 | 未登录直接 POST `/api/platform/tiktok/item/opportunity/searchOpportunityList` 返回 `{"result":"fail","code":50001,"reason":"您的授权已经过期，请重新登录"}`，说明路径正确、网关可用，只差登录态 |
| 批量提报实现 | 页面「批量提报」本身就是在客户端按 1 条一批循环调用 `submitOpportunityItem`，并非独立批量接口 |

因此接口方案可行且明显优于 DOM：

- 商机列表、类目筛选、商品搜索、提报全是数据操作，DOM 要处理级联选择器、虚拟滚动表格、勾选状态、弹窗重渲染，极易被前端版本更新打断；
- 接口方案可以精确控制「先校验再提交」，天然可做幂等、断点续跑和逐条结果记录；
- 页面接口返回的 `hasSubmitOpportunity` 等字段能直接用于去重，DOM 方案拿不到可靠状态。

风险对冲：所有接口调用集中在独立模块 `modules/miaoshou/opportunity-api.ts`，一旦内部接口改版，只需改该模块；若某个接口失效，可在同一覆层里回退为「打开抽屉 + 填产品 ID + 勾选 + 提交」的 DOM 兜底（本期不实现，仅预留接口边界）。

## 二、核心决策

| 项目 | 方案 |
|---|---|
| 交互载体 | 新增 content script，仅在 `/tiktok/item/opportunity/index` 注入 Shadow DOM 覆层 |
| 商机列表 | `searchOpportunityList`，按 `shopIds` 分页拉取**全部类目**商机（不配置 `categoryIds`，自动覆盖商机所属子类目） |
| 类目对齐 | 商机行自带 `categoryIdLevel3`；候选优先取本店 `cid` 一致的商品，类目 ID 对不上时按远端池兜底 |
| 候选池 | 本地店铺商品库（`status=onsale`，几十条）与 `searchOpportunityItemList` 的权威集合取交集（实测 6–96 条） |
| 商品库 | **必选**：按店铺同步在线商品（标题/状态/价格/库存/类目）到扩展 IndexedDB，本地维护 `onsale/deleted` 状态 |
| 商品同步 | `searchItemList`（pageNo/pageSize 分页）+ `getItemStatusCntInfo` 状态计数变更检测；打开覆层 >6h 自动同步，也可手动触发 |
| 商机聚类 | 按 `title + queryWords` 用 bge-m3 向量聚类（如“帽子”类词归为一簇），输出方向/主题簇 |
| 优先级 | 簇与簇内商机按「高搜索量 + 低在售商品数 + 趋势信号」排序：`heat = searchVolume / competitorProductCount`，叠加 `recomInfo`、`videoViewPv`、上架/过期时间 |
| 匹配 | 同类型即可，不追求完全相同：LLM 分档（90 同一产品 / 60-89 同类型 / <30 不同产品），`>=60` 即可提报，`>=80` 高置信；按分数从高到低优先提报 |
| LLM | Ollama `/api/chat`，默认本机已安装的 27B（当前为 `qwen3.8:27b-mlx`，运行时会自动挑选），`format=json`、`think=false`、`temperature=0`，单批 20 条 |
| 候选合法性 | 本地状态 `onsale` + 远端 `hasSubmitOpportunity` 双重过滤；远端接口为最终权威 |
| 提交 | 逐条调用 `submitOpportunityItem`（与页面批量提报一致），限速 + 逐条记录 |
| 默认模式 | 首次运行默认「试运行（dry-run）」：只出匹配与校验结果，不真正提交 |
| 幂等 | 三重校验：预取近 30 天提报记录 + 本地台账（`platformOpportunityId + platformItemId + shopId`）+ 商品行 `hasSubmitOpportunity` |
| 断点续跑 | 运行检查点写入 `chrome.storage.local`，页面刷新/中断后可继续 |
| LLM 调用位置 | background service worker（有 host_permissions，不受页面 CORS 限制），Ollama 原生协议 |

## 三、端到端流程

```text
[前置] 同步店铺在线商品（本地状态维护，必选）
  1. getSupportSubmitShopList → 店铺列表
  2. 每个店铺 searchItemList(publishShopStatus=published, pageNo/pageSize，不传 status) 分页
     → itemList[] 写入 IndexedDB(shop_products)；本次未返回的旧商品标记 deleted
  3. getItemStatusCntInfo 对比各状态计数，一致则跳过全量；不一致或超过 6h 则重同步

[运行] 覆层「开始」
  1. 读取配置：站点、默认店铺、每簇最多商机数、每商机提报数 N=5、试运行开关（不配置类目）
  2. getSupportSubmitShopList → 店铺/站点映射，确定本次使用的 shopId
  2.5 searchSubmissionRecordList 预取近 30 天记录，已提报的 (商机, 商品) 直接跳过
  3. 不预设类目：直接分页调用 searchOpportunityList(shopIds, pageSize=96)，自动覆盖本店商机所属全部三级类目
       → 每个商机：platformOpportunityId / title / queryWords / searchVolume /
         competitorProductCount / videoViewPv / recomInfo / 创建与过期时间 / categoryIdLevel3
  3.5 匹配候选：优先取本店同三级类目商品（cid 一致），ID 对不上时按远端池兜底
  4.5 商机聚类 + 优先级（见 5.6）：
       a. bge-m3 对 title+queryWords 向量化，按相似度聚成「方向簇」（如帽子簇、灯串簇）
       b. 簇指标：商机数、搜索量合计/均值、在售商品数均值、缺货/热门标签、视频曝光
       c. 优先级 = 需求热度（高搜索、低在售）+ 趋势信号 + 新鲜度
       d. 按优先级从高到低处理簇，簇内商机也按优先级排序
  5. 对每个商机：
       a. getOpportunityDetail 取提报要求（productCategory / keywords / productStatus / brand）
       b. 本地 shop_products 取该店铺全部 onsale 商品；再调 searchOpportunityItemList 取权威集合
          取交集并过滤 hasSubmitOpportunity=true；本地为空时直接回退到远端集合
       c. LLM 分批打分（每批 20 条，同类型≥60 即可，90 为同一产品）
       d. 去重后按分数取最多 5 条（≥60）；≥80 高置信，60–79 普通
       e. dry-run：只记录；否则逐条 submitOpportunityItem（限速 1.5s）
       f. 按 `data.submission.status` 记录；REJECTED 保存平台拒绝原因，不自动换商品重试
  6. 写入本地台账 + 运行结果表 → 下一个商机
```

## 四、接口契约（2026-11-26 历史实测确认）

> 鉴权方式与开放平台 AppKey 的统一说明见 [miaoshou-api-mapping.md](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/docs/adapters/miaoshou-api-mapping.md)。本文以下均为**登录态内部接口**：开放平台当前没有商机相关 `/open/v1/...` 接口，AppKey 不能用于本链路。
>
> 2026-11-29 起：妙手操作优先走开放平台 AppKey；无开放接口的核验/自动化统一使用 **Ego 浏览器**。

基址：`https://erp.91miaoshou.com/api`，同源 fetch，`credentials: 'include'`。
响应信封两种形态并存：`{result:'success', data:...}` 与 `{result:'fail', reason:'...'}`；登录失效为 `{result:'fail', code:50001, reason:'您的授权已经过期，请重新登录'}`。

| 用途 | 方法 | 路径（相对 `/api`） | 实际请求 | 实测结果 |
|---|---|---|---|---|
| 可提报店铺 | GET | `/platform/tiktok/item/opportunity/getSupportSubmitShopList` | 无参 | `data.supportSubmitShopList[].{shopId,shopName,site,siteName}` |
| 类目树 | POST | `/platform/tiktok/move/collect_box/getCategoryTreeBySite` | **form-urlencoded：`site=MX`**（不是 JSON） | `cateTree` 以 cid 为键的嵌套树 |
| 商机列表 | POST | `/platform/tiktok/item/opportunity/searchOpportunityList` | JSON `{filter,pagination}` | `data.{total,list}`，单店全类目 688 条 |
| 商机详情 | GET | `/platform/tiktok/item/opportunity/getOpportunityDetail` | query `platformOpportunityId + shopId` | `listingCriteria.{productCategory,productStatus,keywords,productBrand}`、`actionType=LIST_SIMILAR` |
| 店铺商品列表 | POST | `/platform/tiktok/item/item/searchItemList` | form-urlencoded `publishShopStatus=published&titleType=multi&skuNumRp=eq&shopId[0]=..&pageNo=1&pageSize=50`（不传 status） | **顶层** `itemList[]` + `total`；Hogalia 87 条 |
| 商品状态计数 | POST | `/platform/tiktok/item/item/getItemStatusCntInfo` | form-urlencoded `shopId[0]=..` | `itemStatusCntMap{onsale,forsale,draft,suspendSales,deleted}` |
| 商机商品列表 | POST | `/platform/tiktok/item/opportunity/searchOpportunityItemList` | JSON `{filter,pagination}` | `data.{total,list}`，单商机单店 52 条 |
| 单条提报 | POST | `/platform/tiktok/item/opportunity/submitOpportunityItem` | JSON `{platformOpportunityId,platformItemId,shopId}` | 返回 `result:'success'` + `data.submission.status`（实测一次被平台判定 `REJECTED`） |
| 提报记录 | POST | `/platform/tiktok/item/opportunity/searchSubmissionRecordList` | JSON `{filter:{shopIds,...},pagination}` | `data.total=288`，记录含 `status(APPROVED/PENDING/REJECTED)`、`gmtSubmit`、`rejectionReason` |

已确认的关键约束：

- `searchOpportunityList` 的 `shopIds` **必填**，不传返回空；`categoryIds` 传三级类目 cid 数组有效（节日装饰 670 条 vs 全类目 688 条）。
- `searchOpportunityItemList.filter.platformItemId` **支持逗号分隔多值**：传 2 个 ID 返回 2 条，空格分隔返回 0 条。因此 5 个候选可一次查询完成。
- 商机的 `site` 在行上（`row.site`），店铺列表里**没有** site；`shopList[]` 只有 `shopId/platformShopId/shopName`。
- 金额/销量类字段是字符串（如 `"<100"`、`"195"`），落库或排序前需归一化。
- 店铺商品列表接口的分页参数是 **`pageNo` + `pageSize`**（传 `page` 无效，会一直返回第一页）；列表在**顶层 `itemList`**，不是 `data.list`。
- 商品同步不传 `status` 可一次拉回全部状态（实测 87 条 = 82 onsale + 5 deleted）；**可提报判定以行内 `status==='onsale'` 为准**。`getItemStatusCntInfo` 的计数存在轻微延迟，仅用于判断是否触发重新同步。

提报返回（实测，2026-11-26 真实提交 1 条）：

```json
{
  "result": "success",
  "code": 0,
  "data": {
    "submission": {
      "id": "7712179475240486664",
      "opportunityId": "7553018477654525707",
      "productId": "1738763841124009117",
      "status": "REJECTED",
      "rejectionReason": "The submitted product does not match the opportunity",
      "submitTime": 0
    }
  },
  "message": "Success",
  "requestId": "..."
}
```

**关键：`result:'success'` 只代表接口调用成功，不代表提报通过。** 平台会立即做匹配校验并返回 `data.submission.status`：

| status | 含义 | 处理 |
|---|---|---|
| `APPROVED` | 审核通过 | 计成功 |
| `PENDING` | 待审核 | 计已提交，后续用提报记录复核 |
| `REJECTED` | 平台判定不匹配 | 计失败，记录 `rejectionReason`，不重试同一商品 |

实测中词法打分最高的一条（得分 0.5）仍被平台拒绝（「提交的产品与该机会不匹配」），说明标题相关性必须靠 LLM 重排提升，不能只靠关键词重叠。

商机列表行（实测字段）：

```ts
interface OpportunityRow {
  platformOpportunityId: string;   // 提报用商机 ID
  tiktokOpportunityId: number;     // 平台自增 ID（收藏用，不用作提报）
  title: string;                   // 商机标题
  queryWords: string;              // 商机关键词，逗号分隔（如 "Luces,LED,Gotas,Doradas"）
  site: string;                    // "MX"
  categoryIdLevel1: string;
  categoryIdLevel2: string;
  categoryIdLevel3: string;
  categoryNameLevel1: string;      // 中文："家居用品"
  categoryNameLevel2: string;      // "节日和派对用品"
  categoryNameLevel3: string;      // "节日装饰"
  opportunityType: string;         // KEYWORD / PRODUCT
  opportunityStatus: string;       // ACTIVE
  referenceImages: string[];
  shopList: { shopId: number; platformShopId: string; shopName: string }[];
  estMarketSalesVolume?: string;
  estMarketGmv?: string;
  searchVolume?: string;
  competitorProductCount?: string;
  gmtOpportunityCreate?: string;
  isCollected?: number;
}
```

商机商品行（实测字段）：`platformItemId`、`shopId`、`shopName`、`title`、`picUrl`、`priceIncludeVat`、`currency`、`stock`、`gmtPlatformCreate`、`hasSubmitOpportunity`（已提报为 `true`）。

类目树节点（实测）：

```ts
interface CateNode {
  cid: string;
  name: string;         // 站点语言，如 "Productos para el hogar"
  nameChinese: string;  // "家居用品" —— 配置与匹配一律用中文名
  isLastLevel: '0' | '1';
  children?: Record<string, CateNode>;
}
```

请求/响应统一走 `miaoshouApi<T>(path, payload)` 封装：同源 fetch、超时、`50001` 判定、信封校验、错误上抛。响应解析用容错提取（参考 [opportunity.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/src/modules/market/opportunity.ts) 的 `extractLeadPage` 思路），不要硬编码单层 `data.list`。

## 五、匹配引擎设计

### 5.1 本地店铺商品库（可提报商品状态维护）

业务定义：**可提报商品 = 该店铺已发布且在售的在线商品**（`status=onsale` 且 `publishShopStatus=published`）。本地必须维护每个店铺的商品标题与状态，避免匹配到已下架商品。

数据源（2026-11-26 实测）：

- 商品列表：`POST /api/platform/tiktok/item/item/searchItemList`，form-urlencoded
  `publishShopStatus=published&titleType=multi&skuNumRp=eq&shopId[0]=20060318&pageNo=1&pageSize=50`（**不传 status，一次拉回全部状态**）
- 返回 `{result, itemList[], total}`（列表在**顶层 `itemList`**，不是 `data.list`）；实测 Hogalia 87 条（82 onsale + 5 deleted）、Casalumi 16 条
- 状态计数：`POST /api/platform/tiktok/item/item/getItemStatusCntInfo` → `itemStatusCntMap{onsale, forsale, draft, suspendSales, deleted}`

存储 `shop_products`（IndexedDB），主键 `shopId + platformItemId`：

```ts
interface ShopProduct {
  shop_id: number;
  platform_item_id: string;   // 提报用的 TikTok 商品 ID
  item_id: string;            // 妙手内部商品 ID
  site: string;               // MX
  title: string;
  title_norm: string;
  status: 'onsale' | 'forsale' | 'draft' | 'suspendSales' | 'deleted';
  platform_status: string;    // 实测 "4"
  cid: string;                // 三级类目 ID（实测 600009）
  breadcrumb: string;         // 类目路径
  price: string;              // priceIncludeVat
  stock: string;
  pic_url: string;
  sku_count: string;
  has_submit_opportunity: boolean;
  gmt_platform_modified: string;
  synced_at: number;
}
```

同步与状态维护：

- 全量：按店铺分页拉取（**不传 status**，覆盖 onsale/deleted/suspend 等全部状态，实测 87 条量级），覆层打开若距上次同步 > 6h 自动执行；提供手动「同步店铺商品」按钮。
- 可提报判定：以商品行的 `status === 'onsale'` 为准；`status` 计数存在轻微延迟，只用于判断是否需要重新同步，不直接作为状态来源。
- 变更检测：先调 `getItemStatusCntInfo` 对比本地各状态计数，不一致再全量重同步该店铺（数据量小，比逐条 diff 简单可靠）。
- 失效处理：本次未返回的旧商品标记 `deleted`，从候选池剔除但不物理删除，保留与历史提报记录的关联。
- 执行位置：content script 带登录态调接口，结果通过消息交给 background 写 IndexedDB。

候选池口径：

1. 本地取 `shop_id = 本次店铺 && status = 'onsale'` 的全部商品（仅几十条），**不按类目硬过滤**，`cid` 只用于排序加分，避免类目映射差异导致漏候选；
2. 用远端 `searchOpportunityItemList`（`platformOpportunityId + shopIds + site`）取该商机的**权威**可提报集合（实测 6–96 条），与本地池按 `platformItemId` 取交集，并过滤 `hasSubmitOpportunity=true`；
3. 交集内商品进入 LLM 打分；若本地未同步导致交集为空，直接回退到远端集合。

即：本地维护标题与状态用于匹配和展示，最终可提报性仍以妙手实时接口为准，双重保证。

### 5.2 候选打分（本地 LLM 为主）

候选池本身只有 6–96 条，采用「向量召回 + LLM 精排」两段式（2026-11-26 校准后定稿）：

- 召回：bge-m3（`/api/embed`）对 `title + keywords + 类目` 与候选标题算余弦，取 top-12 送 LLM；单次 embedding 约 0.3–0.8s，实测把每商机 52 条压到 12 条。
- 精排：LLM 分批打分，**单批 8 条**（不是 20）。实测批越大越容易漏项/放宽标准；12 条 = 2 批。
- 召回只负责「不漏」，不负责排序：向量相似度在长西班牙语标题上区分度不足（会把万圣节蜡烛排进 top-12），排序一律以 LLM 分为准。
- 单商机端到端耗时实测：召回 ~1s + 打分 2×8s + 复核 2s ≈ 17–21s。
- LLM 不可用：降级为「标题 token 交集 + 类目一致」词法分，并在结果里标注「降级」。
- 同一商机可能挂两个可提报店铺（如 Hogalia + Casalumi），匹配前先按「默认店铺」选定 shopId，避免同一商品在两个店铺重复提报。

### 5.3 本地 LLM 打分（严格同品类提示词）

- 协议：Ollama 原生 `/api/chat`，`stream:false`、`format:'json'`、`think:false`、`temperature:0`；默认模型 `qwen3.8:27b-mlx`（本机已安装的 27B，页面加载时会自动挑选并写回 `llm_config`），设置页可改。
- 运行在 background（有 `<all_urls>` host 权限，不受 Ollama 默认 CORS 限制）。
- Prompt 输入：商机 `title`、`keywords`、三级类目、`listingCriteria.{productCategory,productBrand}` + 每批 8 条候选标题 + 4 组 few-shot（取自真实提报记录）。
- **强制四步结构（校准后定稿，缺一步准确率明显下降）**：
  1. 先让模型写出 `requiredType`（商机要求的产品类型：取标题里的产品名词，如 mesas dulces / piñata / luces LED；没有名词时归为「decoración temática」）和 `requiredAttrs`（节庆、材质、数量/尺寸、功能）；
  2. 逐条给 `sameType` / `festivalOk` / `attrsOk` 三个布尔；
  3. 按硬规则落分：`sameType=false → ≤29`，`festivalOk=false 或 attrsOk=false → ≤55`；
  4. 逐条给 `evidence`：从商品标题里**原文摘录** 2–6 个词作为依据，摘不出来就必须 ≤55。
- 代码侧再叠加两道确定性校验：`evidence` 必须能在标题中字面命中；命中节庆词典（Halloween/Navidad/Día de Muertos/San Valentín/baby shower）时商品标题必须出现该节庆词。
- 二段复核：只对 ≥60 的候选再发一次「类型 + 属性」严格二分类请求，`ok=false` 直接压到 55，防止一批里混入「同主题不同类」的误判。
- 输出：`{"requiredType","requiredAttrs","scores":[{"i","sameType","festivalOk","attrsOk","score","evidence","reason"}]}`，要求覆盖全部索引。
- 约束：单批 8、超时 30s、失败重试 1 次；解析时剥离 ```json 围栏、score 截断 0–100、缺项按 0 分。
- 连接测试：覆层提供「测试 LLM」，失败时明确提示降级为词法。

> 说明：以下为定稿时的 14B/30B 对比结论；2026-11-29 起默认模型已切换为运行环境中的 27B（当前 `qwen3.8:27b-mlx`），历史数据保留供参考。

**模型选择：14b 够用。** 同一真值集对比（419 条历史提报记录中的 150 对，含 45 条平台 APPROVED）：

| 模型 | 准确率 | 精确率（≥60） | 召回率 | 单商机耗时 |
|---|---|---|---|---|
| `qwen3:14b` | 96.0% | 0.88 | 1.00 | 15–21s |
| `qwen3:30b` | 92.2% | 0.84 | 0.95 | 相近或更慢（长上下文明显变慢） |

14b 精度更好、占用内存更低，定稿时作为默认；30b 可配置但不推荐。后续按需求切换为 27B。生产环境固定 prompt、固定批大小（8）并缓存分数。

### 5.4 提交门槛（同类型即可，覆盖优先）

| LLM 分 | 判定 | 处理 |
|---|---|---|
| 90–100 | 同一产品 | 提交，最高优先级 |
| 60–89 | 同类型，款式/材质差异 | 提交，按分数排序 |
| 30–59 | 同季节/主题但产品不同 | 跳过 |
| 0–29 | 无关 | 跳过 |

- 提交门槛：`llmScore >= 60`；60–79 为「普通」，80+ 为「高置信」。不再用 80 一刀切，避免把同类型商品全部挡掉。
- 校准后的门槛实测：以 419 条平台提报记录为真值集，阈值 60 时精确率 0.88、召回率 1.00（漏掉的 0 条，误报 6 条，且多为「10pz 数量不符」「同款不同变体」这类标题无法区分的情况）。
- 历史 65 分被拒的那条是「Cempasúchil 花环商机 × 圣诞灯串」，属于**跨节庆**误配；现在由节庆硬校验直接压到 ≤55，不会再提交。
- **没有最少数量要求**：≥60 的候选按分数从高到低取最多 5 条，1–5 条都提报；0 条则跳过并记录「无匹配」。
- 排序：LLM 分降序；同分时优先类目完全一致、关键词命中更多的商品。
- 多样性：与已选标题相似度 > 0.85 的候选跳过。
- 候选与已选商品重复时按 `platformItemId` 去重。

### 5.5 缓存与降级

- 以 `sha1(opportunityTitle + '\u0000' + product_id)` 为键缓存 LLM 分数（IndexedDB `llm_score_cache`，TTL 7 天）。
- LLM 连续 2 次失败：本次运行整体降级为纯词法，结果表标红「LLM 降级」，不中断提报。

### 5.6 商机词聚类与方向优先级

目标：把几百个商机词收敛成若干「方向」，优先做**高搜索、低在售、有趋势信号**的方向，先上品再报词抢市场。

**聚类**

- 文本：`title + ' ' + queryWords`（如帽子簇会包含 Sombrero / Gorro / Cap / Beanie 等词）。
- 向量：bge-m3（本地已安装），L2 归一化后余弦相似度。
- 算法：**k-means（余弦）**，`K = clamp(round(n / 12), 12, 60)`，迭代 20 次或收敛。
- 实测：288 条商机取 K=25，能干净分出「圣诞窗帘、树裙、LED 灯串、充气灯、糖果盒、驯鹿庭院灯、铜线灯」等方向；贪心阈值聚类会把 226/288 链式并成一个巨簇，已弃用。
- 簇命名：取簇内搜索量最高商机的 `title` 作为代表词，并附 3–5 个高频 `queryWords`。

**簇指标**

| 指标 | 来源 | 说明 |
|---|---|---|
| `opportunityCount` | 簇内商机数 | 方向厚度 |
| `searchVolumeSum/Avg` | `searchVolume` | 归一化 `<100`、`< 10` 等字符串 |
| `searchVolumeDelta7d` | 本地 `opportunity_snapshots` | 与 7 天前搜索量对比的增长率；首次运行无值 |
| `competitorAvg/Min` | `competitorProductCount` | 在售商品数，越低越好；实测该字段常是 `< 10` 粗桶 |
| `sellerCount` | 详情 `competitorSellerCount` | 卖家数，越低越好 |
| `hotSignal` | `recomInfo` 含「热门」「缺货」「趋势」 | 平台给出的强信号 |
| `videoPv` | `videoViewPv` / `contentData.shoppableVideoSearchPv` | 内容侧热度 |
| `freshness` | `gmtOpportunityCreate` / `gmtOpportunityExpire` | 新增、临期都可作为节奏信号 |

**优先级公式**（0–100）

```text
demand   = normalize(log(1 + searchVolumeSum))
scarcity = 1 - normalize(log(1 + competitorAvg))
trend    = 0.4*hotSignal + 0.3*normalize(delta7d) + 0.2*normalize(log(1 + videoPv)) + 0.1*freshness
priority = 0.45*demand + 0.30*scarcity + 0.25*trend
```

- `normalize` 在本次运行的所有簇内做 min-max；`delta7d` 缺失时该项按 0 计，权重并入 `freshness`。
- 实测 288 条商机的 `competitorProductCount` 全部是 `< 10`（零方差），此时 `scarcity` 自动失效，把 0.30 权重按 50/50 分给 `demand` 与 `trend`，避免所有簇同分。
- 趋势主要靠「7 日搜索量增量」：每次运行把 `(opportunityId, searchVolume, competitorProductCount, snapshot_date)` 写入 `opportunity_snapshots`，第二次运行起即可算真实趋势，不再只靠 `recomInfo`。
- 结果表按 `priority` 降序展示：方向、代表词、商机数、搜索量、平均在售数、热门/缺货标签、优先级。
- 运行顺序：先跑高优先级簇；每簇默认取前 N 个商机（可配，默认 10），避免一个方向刷满配额。
- 「趋势」说明：妙手不直接给时间序列，但每次运行都会落 `opportunity_snapshots`，第二次运行起用 7 日搜索量增量作为主趋势信号；首次运行用 `recomInfo`、视频曝光、上新/临期时间兜底。

**与商人流程的衔接**

- 工具负责「发现方向 + 找同类型商品 + 报词」；「去上这些品」仍是人工/外部动作。
- 结果表按方向输出「建议上品清单」：簇代表词、搜索量、竞品数、本店已有哪些同类型商品；没有同类型商品时标记「需上新」，指导选品。

## 六、覆层工具 UI

只在商机页注入，Shadow DOM 隔离；右下角悬浮按钮（复用 [floating-widget.content.ts](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/extension/src/entrypoints/floating-widget.content.ts) 的交互与样式思路，但独立组件，避免与 EchoTik 站点 Widget 耦合）。

```text
┌ 妙手商机提报助手 ───────────────────────── ✕ ┐
│ 站点 [US ▾]   店铺 [默认店铺 ▾]              │
│ 类目：自动覆盖商机所属全部三级类目（无需配置） │
│ 每商机提报 [5] 个  每簇商机 [10]  □ 试运行    │
│ 店铺商品 Hogalia 87 · Casalumi 16 · 2h前同步 [同步] │
│ 可提报 onsale 82 / 16                               │
│ LLM qwen3.8:27b-mlx  ● 已连接   [测试]        │
│ 簇 24 个 · 已处理 6 · 已提交 12  [开始]      │
├──────────────────────────────────────────────┤
│ 方向簇（按优先级）  搜索量  Δ7d   在售  信号  优先级│
│ 圣诞灯串            12.4k  +32%   38   热门缺货 92 │
│ 圣诞帽子            8.1k   +12%   12   上新     85 │
│ …                                            │
├──────────────────────────────────────────────┤
│ 商机              匹配商品(得分)        状态   │
│ LED 灯串 USB       G0xxx(95) G0yyy(88) 已通过 │
│ …                                            │
│ 需上新：2 个方向  失败/跳过：3 条  [导出 CSV] │
└──────────────────────────────────────────────┘
```

- 状态色：待机灰 / 运行蓝 / 试运行橙 / 失败红；`aria-label` 双通道。
- 运行时每步都可见：`解析类目 → 拉取商机 → 匹配 → 提交`，支持暂停/继续/停止。
- 兜底：接口返回 `50001` 时停止并提示「妙手登录已失效，请重新登录后继续」，保留断点。

## 七、技术架构与文件改动

职责切分：content script 负责「妙手同源接口（含店铺商品同步）+ 覆层 UI + 运行循环」；background 负责「IndexedDB 商品库落库与状态维护 + LLM 调用 + 匹配打分」，避免把大索引放进页面环境。

| 文件 | 改动 |
|---|---|
| `extension/src/modules/miaoshou/opportunity-api.ts` | 新增：`miaoshouApi` 封装（JSON 与 form-urlencoded 两种体）、类目树解析（`nameChinese`→cid）、商机列表分页、商机详情、商品多 ID 校验、单条提报、店铺列表；纯 TS，不含 DOM。**不调用返回 accessToken 的 `getShopList`** |
| `extension/src/modules/miaoshou/shop-products.ts` | 新增：`searchItemList` 分页同步、`getItemStatusCntInfo` 状态计数、字段归一化、失效标记；纯 TS |
| `extension/src/modules/miaoshou/opportunity-match.ts` | 新增：标题归一化、词法重叠兜底分、多样性过滤（纯函数） |
| `extension/src/modules/miaoshou/opportunity-cluster.ts` | 新增：bge-m3 向量调用、贪心聚类、簇命名、簇指标聚合（纯函数 + 可注入 embedder） |
| `extension/src/modules/miaoshou/opportunity-priority.ts` | 新增：搜索量/在售数归一化、热度与趋势分、簇/商机优先级排序（纯函数） |
| `extension/src/modules/llm/client.ts` | 新增：Ollama `/api/chat` 客户端（format=json / think=false）、Prompt 构造、JSON 解析、连接测试（纯逻辑可单测） |
| `extension/src/modules/opportunity/library.ts` | 新增（background）：`shop_products` 读写与整店替换、LLM 分数缓存、候选池交集 |
| `extension/src/entrypoints/miaoshou-opportunity.content.ts` | 新增：仅匹配商机页，挂载覆层、商品同步、运行状态机、接口编排、台账与断点 |
| `extension/src/entrypoints/background.ts` | 新增消息处理：`shopProducts.sync` / `shopProducts.stats` / `opportunity.matchCandidates` / `opportunity.llmTest` |
| `extension/src/shared/types/messages.ts` | 新增上述消息的请求/响应类型 |
| `extension/src/modules/storage/index.ts` | IndexedDB 升到 v4：新增 `shop_products`、`llm_score_cache`、`opportunity_snapshots`；`STORAGE_DEFAULTS` 新增 `opportunity_config`、`opportunity_run_state`、`opportunity_submissions`、`shop_sync_state`、`llm_config` |
| `extension/src/entrypoints/manager/pages/Settings.vue` | 新增 LLM 配置（base URL / model / api_key）与连接测试 |
| `extension/tests/opportunity-match.test.ts` | 标题归一化、词法兜底分、多样性、空池 |
| `extension/tests/opportunity-cluster.test.ts` | 聚类阈值、簇命名、簇指标聚合、空输入 |
| `extension/tests/opportunity-priority.test.ts` | `<100` 归一化、热度/稀缺/趋势权重、排序稳定性 |
| `extension/tests/miaoshou-opportunity-api.test.ts` | 信封解析、50001、分页终止、名称→类目 ID 解析 |
| `extension/tests/shop-products.test.ts` | `pageNo` 分页终止、顶层 `itemList` 解析、状态计数变更、失效标记 |
| `extension/tests/llm-client.test.ts` | JSON 围栏剥离、非法分数、缺项、超时降级、60 分门槛 |
| `extension/wxt.config.ts` | 无需新增权限（`<all_urls>` 已覆盖 Ollama 与妙手），content script 由 WXT 自动生成 |

## 八、运行状态机与幂等

```text
IDLE → SYNCING(店铺商品) → RESOLVING(类目) → LISTING(商机分页)
     → CLUSTERING(聚类) → RANKING(方向优先级) → MATCHING → SUBMITTING → DONE
                                              ↘ PAUSED / FAILED / DEGRADED(仅词法)
```

- 同步检查点：`shop_sync_state` 记录每个店铺的 `last_sync_at`、`status_counts`、`total`；同步中断时按 `pageNo` 续传。
- 状态变更：每次运行前比对 `getItemStatusCntInfo`，计数一致且未超过 6h 则跳过同步。

- 检查点：`{run_id, started_at, category_ids, shop_id, cursor, done_opportunity_ids[], stats}` 写 `chrome.storage.local`；恢复时跳过已完成商机。
- 台账：`opportunity_submissions` 记录 `opportunity_id/item_id/shop_id/status/reason/ts`，24h 内同一三元组不重复提交。
- 提交限速：默认每条间隔 1.5s，连续 3 条失败自动暂停并提示，避免触发风控。
- 结果分级：按 `data.submission.status` 记 `APPROVED / PENDING / REJECTED`；`REJECTED` 必须保存 `rejectionReason`，并统计拒绝率作为匹配质量指标。
- 结果可导出 CSV（商机、商品 ID、LLM 分、词法分、status、拒绝原因）。

## 九、风控与安全

- 不绕过任何验证码/人机校验；遇到风控直接暂停并提示人工处理。
- 默认 dry-run，必须显式关闭才会真正提交；单次运行提交数上限可配（默认 200）。
- 商机链路只复用浏览器既有登录态，不读取、不存储妙手 Cookie / Token。
- 无开放接口的妙手操作/核验（智能体侧）统一使用 **Ego 浏览器**做 UI 自动化；扩展运行时仍走页面桥。
- 开放平台能力（店铺/类目）使用 AppKey + HmacSHA256 签名；当前单机版 AppSecret 保存在本机扩展存储（设置页），由 background 直接调用；共享/生产环境建议改为服务端环境变量 + 签名代理，详见 [miaoshou-api-mapping.md](file:///Volumes/StudioData/code/source/github/echoTik2Miaoshou/docs/adapters/miaoshou-api-mapping.md)。
- 不新增服务端业务表；商品库直接来自妙手在线商品接口，避免扩大权限面。
- 日志继续走 `dlog`，不打印完整 Cookie / 请求头 / `x-sign`。

## 十、验收标准

1. 进入商机页出现悬浮按钮，展开后能看到店铺、类目、N、试运行、商品库与 LLM 状态。
2. 首次打开自动同步店铺商品：Hogalia 87 条（82 onsale + 5 deleted）、Casalumi 16 条，标题/状态/价格/库存/类目齐全。
3. 手动将某商品下架后重新同步，本地状态变为 `deleted`，不再进入候选池；`getItemStatusCntInfo` 计数一致时跳过全量同步。
4. 不配置类目即可拉回本店全部商机（688 条上限内），日志显示覆盖的三级类目数量；每个商机优先匹配本店同三级类目商品。
5. 商机列表分页完整；同一商机重复运行不会重复提交（提报记录 + 本地台账 + `hasSubmitOpportunity` 三重校验）。
6. 每个商机输出至多 5 个 ≥60 分候选（1–5 条都提报，0 条记录「无匹配」），80+ 标记高置信；无近似同款重复。
7. 商机词能聚成方向簇（如帽子簇、灯串簇），簇按「高搜索 + 低在售 + 趋势」排序；第二次运行能算出 7 日搜索增量并影响排序。
8. LLM 关闭/不可用时仍能出结果，并标注「降级」。
9. 候选商品在妙手不可提报时被跳过并记录原因，不会误提交。
10. dry-run 不产生任何提报；关闭后每条提交按 `data.submission.status` 记录，`REJECTED` 展示平台拒绝原因。
11. 中途刷新页面后可「继续」，已完成商机不重复处理。
12. 登录失效（50001）时停止并提示，不继续打接口。
13. `llmScore < 60` 不下发提报；60–79 普通、80+ 高置信；一次真实提报的 `submission.status` 与提报记录中的状态一致。
14. `npm test`、`npm run typecheck`、`npm run build` 通过，并在真实妙手账号下完成一次端到端实测。

## 十一、实测结论与剩余待确认

2026-11-26 已完成只读验证（历史记录）：

| 项目 | 结果 |
|---|---|
| 登录态与接口可达 | 通过（`getSupportSubmitShopList` 返回 Hogalia / Casalumi 两个 MX 店铺） |
| 商机列表分页 | 通过（`data.total=688`，`page/pageSize` 生效，`categoryIds` 过滤生效） |
| `shopIds` 必填 | 通过（不传返回空） |
| 多 ID 商品校验 | 通过（逗号分隔 2 个 ID 返回 2 条；空格分隔返回 0） |
| 类目树 | 通过（form-urlencoded `site=MX`，返回 cid 树，含 `nameChinese`） |
| 店铺商品同步 | 通过（`searchItemList` 顶层 `itemList`，Hogalia 87 条 = 82 onsale + 5 deleted；`pageNo/pageSize` 生效，`page` 无效） |
| 商品状态计数 | 通过（`getItemStatusCntInfo` → `{onsale:83, forsale:0, draft:0, suspendSales:1, deleted:3}`，与列表状态有轻微延迟） |
| 提报接口存在性与校验 | 通过（缺 `shopId` 返回 `shopId 必填`） |
| 真实提报（3 条） | 通过：1 条 `APPROVED`、2 条 `REJECTED`，提报记录均同步出现 |

端到端已跑通：**商机「Guirnalda LED USB Navideña」+ 商品 `1738632262200493213`（Guirnalda de Nochebuena con Luces LED USB）→ `llmScore=90` → `status=APPROVED`**（提报记录 2026-11-26 02:57:36）。

3 条真实提报的校准结果：

| 商机 | 商品 | LLM 分 | 结果 |
|---|---|---|---|
| Guirnalda LED USB Navideña | 圣诞 LED USB 灯串 | 90 | APPROVED |
| Guirnalda Luces LED Flores Cempaschil | 圣诞 LED 灯串（不同花型） | 65 | REJECTED |
| Luces LED Gotas Doradas | 圣诞 LED 帽子（词法误选） | ≤35 | REJECTED |

结论：65 分（同类型但不同主题）会被平台拒绝，90 分（同一产品）可通过。按最新策略改为「同类型即可提报」（≥60），用分数排序和真实通过率反馈控制节奏，不再用 80 分一刀切。

商机聚类已用真实数据验证：288 条商机、K=25，能分出窗帘、树裙、LED 灯串、充气灯、糖果盒、驯鹿庭院灯等方向；但该批 288 条的 `competitorProductCount` 全部是 `< 10`（零方差），说明该字段是粗桶，优先级主要靠搜索量与 7 日增量，`scarcity` 需做零方差降权。

模型对比（同一 Cempasúchil 候选池 52 条）：`qwen3:14b` 的 ≥80 分为 0 条，正确保持保守；`qwen3:30b` 有 4 条 80–85 分，均为通用铜线灯串，属于误判。14b 更稳、更省内存，作为默认模型。

`hasSubmitOpportunity` 语义已确认是 **per（商机 + 商品）**：同一商品在 A 商机 APPROVED 后，在 B 商机仍为 `false`，可正常提报；REJECTED 不会置为 true。

### 2026-11-26 夜间：LLM 匹配链路校准（已完成）

用店铺历史提报记录做真值集，把「同类型即可」的判定标准压到可复现：

| 项目 | 结果 |
|---|---|
| 真值集 | `searchSubmissionRecordList` 全量 419 条（200 APPROVED / 217 REJECTED / 2 PENDING），138 个商机、69 个商品；同一 (商机, 商品) 对结果唯一，无翻转 |
| 数据洞察 | 驳回不是「商品被拉黑」：同一商品在多商机有 A 有 R。真正决定因素是**产品类型 + 节庆 + 材质/数量**是否与商机标题一致；「同主题不同类」（帽子/蜡烛/窗帘 vs 灯串）必拒 |
| 提示词迭代 | v1 词法 → v5 结构化三布尔 → v6 加 evidence 原文引用 → v7 加节庆词典；真值集准确率 86.9% → 95.3% → 96.0% |
| 真实提报验证 | 对 4 个**新商机**（LED Warm Light Party Decoration / LED Control Remoto Estrella / Guirnalda Luminosa Flor Nochebuena / Guirnalda LED Luces USB）提交 9 条，平台记录 **9/9 APPROVED** |
| 反例验证 | 跨节庆商机「Guirnalda Luces LED Flores Cempaschil」自动 0 推荐（历史上该商机 0/11）；同款圣诞灯串曾在该商机被平台拒 |
| 速度 | 单商机 52 条候选：召回 ~1s + 2 批打分 ~16s + 复核 ~2s ≈ 17–21s |

历史原型脚本（临时目录，不入库，依赖当时已登录的妙手会话 + 本机 Ollama；核验改用 Ego 浏览器）：

```bash
node /tmp/dbg-gather.mjs --opps=6        # 拉商机/详情/候选池 + 提报记录
node /tmp/dbg-enrich.mjs                 # 生成 /tmp/dbg-dataset.json 真值集
node /tmp/dbg-eval.mjs --limit=26        # 在真值集上评估准确率/精确率/召回率
node /tmp/dbg-scan.mjs                   # 扫描活商机候选余量（排除已提报）
node /tmp/proto-live.mjs --opps=5        # 端到端 dry-run（召回→打分→复核→选 topN）
node /tmp/proto-live.mjs --opps=5 --submit   # 真实提报
node /tmp/submit-from.mjs /tmp/live-v8b.json --match="商机标题片段" --max=3  # 复用打分结果提报
```

剩余待确认仅 2 项：

| 待确认项 | 影响 | 处理 |
|---|---|---|
| 提报接口的风控阈值 | 限速参数 | 从 1.5s/条起步，出现验证码/429 立即暂停（本次 9 条连续提交无限速报错） |
| 大批量下的通过率衰减 | 覆盖与风险的平衡 | 本轮 9/9 仅覆盖 4 个新商机；真实批跑后按方向簇统计 APPROVED/REJECTED，某簇拒绝率高时收缩该簇的 N |

业务前提：能提报的商品必须是该店铺已发布的在线商品。本地通过 `searchItemList` 维护每个店铺 `onsale` 商品（标题/状态/价格/库存/类目），匹配时取本地 onsale 池与 `searchOpportunityItemList` 的实时结果取交集，并过滤 `hasSubmitOpportunity`，兼顾速度与准确性。
