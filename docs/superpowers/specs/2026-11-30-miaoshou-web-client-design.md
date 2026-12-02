# 妙手内部接口 Web 客户端（MiaoshouWebClient）设计方案

- 日期：2026-11-30
- 状态：待评审
- 范围：把妙手 ERP 商机链路的内部接口调用收敛为一个有状态客户端，并在其之上实现「遍历商机 → 选最合适商品 → 提报 → 状态回传本地 API」的每日流水线
- 不在本期范围：1–5 个搜索词派生、DOM 点击式提报、关键词回填（`saveSubmissionConfig`）、服务端新增业务表、妙手开放平台 AppKey 链路

## 一、背景与实测依据

现有实现已具备：`modules/miaoshou/opportunity-api.ts`（8 个内部接口 + 信封解析）、`erp-bridge.ts`（background 注入妙手页面同源 fetch）、`opportunity-runner.ts`（试运行、检查点、去重、限流）、服务端 `/v1/client-data/opportunity/submissions/batch` 台账。

本期变化来自两条实测结论：

| 项 | 实测 | 影响 |
|---|---|---|
| 会话凭据 | 妙手会话 Cookie 为 HttpOnly，ego CDP `Network.getAllCookies` 返回 `Reading cookies is not allowed`；服务端无法持有会话 | 所有请求必须在浏览器侧发起，客户端不读取也不导出 Cookie |
| 页面内请求 | 在妙手页面内 `page.fetch` 调 `searchOpportunityList` 返回 200 与真实数据；仅带 `content-type`，未带 `x-app-hippo` 等前端追踪头 | 读取接口不校验前端签名头；写入接口仍需在实现期验证 |
| 提报请求体 | 真实 UI 提交录制为 `POST submitOpportunityItem`，body 仅 `{platformOpportunityId, platformItemId, shopId}`；headers 含 `x-referer`、`x-timestamp`、`x-front-version`、`x-app-hippo`（每次 32 位 hex）、`bx-v` | `x-app-hippo` 生成算法未知，按可降级的 header 策略处理 |
| 提报返回 | `result:'success'` 只代表调用成功，真实结果为 `data.submission.status`（APPROVED / PENDING / REJECTED） | 提交结果必须以 `submission.status` 落台账 |
| 列表上限 | `searchOpportunityList`（`shopIds=[20060318]`）返回 `total: 1000` | 分页需识别截断，不能假设已拉全 |
| 单次上限 | 前端常量 `OPPORTUNITY_TYPE_LIST`：PRODUCT `submitLimit:5`、KEYWORD `submitLimit:10` | 作为每商机每轮默认提报条数 |

## 二、目标与边界

**目标**

1. 一个客户端对象承担妙手内部接口的全部请求：统一路径校验、信封解析、错误分类、限速、重试、审计。
2. 三种运行位置共用同一套代码：妙手页面 content script、管理台经 background 注入、ego 页面。
3. 上层流水线只依赖客户端与台账，不再直接拼 URL、判断 `result` 字段或自行限速。

**边界**

- 客户端不判断"该提报谁"，也不做标题匹配打分；这些属于 `OpportunitySubmitter`。
- 客户端不读取 Cookie、不落盘凭据、不构造登录流程；登录失效即整轮停止。
- 客户端不做静默重试提交，提交失败一律进入对账。

**默认关闭写入**：模式 `off | dry-run | live`，安装后默认 `dry-run`；`live` 需在设置页显式开启，且每轮开始前展示"将提交的条数与店铺"确认。

## 三、架构与数据流

分层结构（实线为请求路径，虚线为诊断/停止路径）：

```mermaid
flowchart TB
  subgraph T["① 触发层"]
    U1["管理台（独立窗口）"]
    U2["妙手商机页覆层（content script）"]
    U3["ego 页面脚本"]
  end

  subgraph P["② 编排层 OpportunitySubmitter · policy.ts"]
    P1["遍历商机<br/>PRODUCT + KEYWORD"]
    P2["候选池<br/>items() ∩ 本地 onsale"]
    P3["跳过规则<br/>已通过 / 待审 / 7 天内被拒 / 当日额度"]
    P4["LLM 排序（≥60）<br/>商品 5 · 关键词 10"]
    P5["逐条提交"]
    P1 --> P2 --> P3 --> P4 --> P5
  end

  subgraph C["③ 客户端 MiaoshouWebClient · client.ts"]
    C1["1 QPS + 抖动"]
    C2["跨标签页 claim<br/>storage.local · TTL 5min"]
    C3["HeaderPolicy<br/>none → replay → 停"]
    C4["错误分类 + 读取重试"]
    C5["审计环形日志 500 条"]
    C1 --> C2 --> C3 --> C4 --> C5
  end

  subgraph X["④ 传输层 WebTransport"]
    X1["ContentScriptTransport<br/>同源 fetch"]
    X2["BackgroundBridgeTransport<br/>erp-bridge 注入"]
    X3["EgoPageTransport<br/>page.fetch"]
  end

  subgraph M["⑤ 妙手内部接口 erp.91miaoshou.com/api"]
    M0["商机 · 商品 · 提报记录 · 提交<br/>8 个内部接口"]
  end

  subgraph S["⑥ 本地状态"]
    S1["提报台账（IndexedDB）"]
    S2["运行检查点<br/>opportunity_run_state"]
    S3["回传 outbox"]
  end

  subgraph V["⑦ 本地 API · FastAPI"]
    V1["POST opportunity/submissions/batch"]
    V2[("SQLite opportunity_submissions")]
    V1 --> V2
  end

  L["本地 Ollama 27B<br/>向量召回 + 精排"]
  STOP["AUTH_EXPIRED<br/>整轮停止 · NEED_LOGIN"]

  U1 --> P1
  U2 --> P1
  U3 --> P1
  P4 -.打分.-> L
  P1 --> C1
  P5 --> C1
  C5 --> X1
  C5 --> X2
  C5 --> X3
  X1 --> M0
  X2 --> M0
  X3 --> M0
  P1 <--> S1
  P5 --> S1
  S1 --> S3
  S3 --> V1
  C4 -.-> STOP
```

两条边界：触发层没有任何直连妙手的路径，所有请求必须经过客户端；客户端不决定提报谁，也不做匹配，只负责节奏、错误和证据。妙手接口改版只动 `client.ts`，选品策略调整只动 `policy.ts`。

## 四、传输层

```ts
export interface WebTransport {
  request(req: {
    /** 仅允许 /api/ 开头的同源相对路径（EgoPageTransport 自行补全 origin） */
    path: string;
    method: 'GET' | 'POST';
    query?: Record<string, string | number>;
    json?: unknown;
    form?: Record<string, string | number>;
    timeoutMs?: number;
  }): Promise<{ status: number; ok: boolean; text: string; url: string }>;
}
```

| 实现 | 使用位置 | 底层 |
|---|---|---|
| `ContentScriptTransport` | 妙手页面覆层、content script | 页面 `fetch(credentials:'include')` |
| `BackgroundBridgeTransport` | 管理台、后台任务 | 现有 `erp-bridge.ts` 的 `fetchInErpPage` + `assertErpPath` |
| `EgoPageTransport` | ego 页面内运行同一客户端 | `page.fetch`，path 补全为绝对 URL |

约束：

- `method` 与 `json`/`form` 二选一；`form` 用于 `searchItemList`、`getItemStatusCntInfo`、`getCategoryTreeBySite` 这类实测为 urlencoded 的接口。
- 传输层只返回原文与状态；JSON 解析与信封判定在客户端完成。
- 传输层不添加任何业务 header；header 由 `HeaderPolicy` 统一注入。

## 五、会话与请求头

| 场景 | 策略 |
|---|---|
| 读取 | 仅 `content-type`，不附加签名头（实测 200） |
| 写入 | `headerPolicy` 默认 `none`；实现期用一条真实提报验证 |
| 写入降级 | 若 `none` 失败，切 `replay`：附 `x-referer`（商机页 URL）、`x-timestamp`（当前秒）、`x-front-version`（录制的构建号常量）、`bx-v`（录制常量）、`x-app-hippo`（临时随机 32 hex 占位） |
| 仍失败 | 抛 `VERIFICATION_REQUIRED`，整轮停止并提示人工在页面操作，不尝试绕过 |

禁止事项：读取 Cookie、导出 Cookie、把会话写入 IndexedDB/服务端、在非妙手源页面发起这些请求。

## 六、客户端接口

```ts
export class MiaoshouWebClient {
  constructor(opts: {
    transport: WebTransport;
    qps?: number;                       // 默认 1
    jitterMs?: number;                  // 默认 0–250
    readRetry?: number;                 // 默认 2
    headerPolicy?: 'none' | 'replay';   // 默认 none
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    audit?: (entry: AuditEntry) => void;
    signal?: AbortSignal;
  });

  shops(): Promise<MiaoshouShop[]>;
  opportunityPage(q: {
    shopIds: number[];
    types?: ('PRODUCT' | 'KEYWORD')[];
    categoryIds?: string[];
    page: number;
    pageSize?: number;                  // 默认 96
  }): Promise<{ total: number; rows: OpportunityRow[]; truncated: boolean }>;
  iterateOpportunities(q): AsyncGenerator<OpportunityRow>;
  detail(opportunityId: string, shopId: number): Promise<OpportunityBrief>;
  items(q: { opportunityId: string; site: string; shopIds: number[] }): Promise<OpportunityItem[]>;
  ownItems(shopId: number, pageNo: number, pageSize?: number): Promise<{ rows: ShopItemRow[]; total: number }>;
  itemStatusCounts(shopId: number): Promise<Record<string, number>>;
  records(q: { shopIds: number[]; sinceDays?: number; status?: string }): Promise<SubmissionRecord[]>;
  submit(p: { opportunityId: string; itemId: string; shopId: number }): Promise<SubmitOutcome>;
}
```

### 6.1 接口契约（沿用 2026-11-26 实测）

| 方法 | 接口 | 请求形态 |
|---|---|---|
| `shops` | `getSupportSubmitShopList` | GET |
| `opportunityPage` | `searchOpportunityList` | JSON `{filter, pagination}`，`filter.shopIds` 必填 |
| `detail` | `getOpportunityDetail` | GET `platformOpportunityId + shopId` |
| `items` | `searchOpportunityItemList` | JSON `{filter:{platformOpportunityId, site, shopIds}, pagination}` |
| `ownItems` | `searchItemList` | form `publishShopStatus=published&titleType=multi&skuNumRp=eq&shopId[0]=..&pageNo=..&pageSize=..`，列表在顶层 `itemList` |
| `itemStatusCounts` | `getItemStatusCntInfo` | form `shopId[0]=..` |
| `records` | `searchSubmissionRecordList` | JSON `{filter:{shopIds, ...}, pagination}` |
| `submit` | `submitOpportunityItem` | JSON `{platformOpportunityId, platformItemId, shopId}` |

### 6.2 归一化

- 金额/销量/竞品数是字符串（`"195"`、`"<100"`、`"< 10"`），客户端统一转 `{ raw, value: number | null }`，排序只读 `value`。
- `total` 缺失或为 0 但返回了非空列表时，以列表长度推进分页；`total` 达到 1000 且仍有下一页时置 `truncated=true` 并记录审计，不静默截断。
- 列表提取复用现有 `extractList` / `extractTotal`，不硬编码单层 `data.list`。

## 七、限速、重试与错误

- 单实例串行，默认 1 QPS，每请求前抖动 0–250ms。
- 提交前跨标签页互斥：`chrome.storage.local` 写 `claim:${opportunityId}:${itemId}:${shopId}`，TTL 5 分钟；claim 失败直接跳过并记录"他处正在提交"。

| 错误码 | 判定 | 处理 |
|---|---|---|
| `AUTH_EXPIRED` | `code=50001` / 401 / 跳登录页 | 整轮停止，状态 `NEED_LOGIN`，不重试 |
| `ENVELOPE_FAIL` | `result:'fail'` 且非登录 | 上抛 `reason`，不重试 |
| `NETWORK` / `TIMEOUT` | fetch 异常 / 超时 | 读取重试 2 次（1s、3s）；提交不重试 |
| `RATE_LIMITED` | 429 或风控文案 | 退避 5s；连续 3 次整轮暂停 |
| `BAD_JSON` | 解析失败 | 不重试，审计保留前 500 字符 |
| `VERIFICATION_REQUIRED` | 验证码/风控页 | 停轮，提示人工完成 |

审计条目：`{ at, path, method, status, ms, ok, errorCode, reason?, attempt }`；环形缓冲 500 条，随诊断导出，不包含 Cookie 与完整商品标题。

## 八、提报状态机、幂等与对账

提交状态流转（含冷却与对账）：

```mermaid
flowchart LR
  R["可提报"] -->|claim 成功| S["提交中"]
  S -->|APPROVED| A["已通过<br/>永久跳过"]
  S -->|PENDING| P["待审核<br/>跳过"]
  S -->|REJECTED| J["被拒<br/>7 天冷却"]
  S -->|网络 / 超时| U["UNKNOWN<br/>先对账"]
  U -->|记录未落地| R
  U -->|记录已提报| P
  J -->|冷却结束| R
  P -->|records 复核| A
  P -->|records 复核| J
```

`result:'success'` 只代表调用成功，真实结果以 `data.submission.status` 为准；`REJECTED` 需保存 `rejectionReason`，冷却期内同一（商机, 商品, 店铺）不再提报。

对账规则：`UNKNOWN` 先用 `items()` 读 `hasSubmitOpportunity`，再用 `records()` 按商机+商品匹配；确认未落地才恢复为可提报。**任何情况下不对同一（商机,商品,店铺）盲重提交。**

远端记录参与跳过的状态口径：`APPROVED` / `PENDING` 永久跳过；`REJECTED` 只在其提报时间距今 7 天内跳过，超期恢复可提报；缺少 `gmtSubmit` 无法判断冷却，保守跳过。

每轮对账把远端状态并入本地台账（`reconcileSubmissionRecords`）：补齐远端独有的（商机, 商品）记录，`PENDING → APPROVED / REJECTED` 按远端结论更新；只覆盖状态与驳回原因，保留本地标题、匹配分数与原始提报时间。对账结果**不回写 outbox**——服务端 batch 是整行覆盖，用远端信息回传会覆盖服务端已有的标题/分数/时间。

三层去重继续保留：远端 `hasSubmitOpportunity`、台账（IndexedDB + 服务端）、本轮 `usedPairs`。

## 九、选品遍历与跳过策略（policy.ts）

1. 店铺：`shops()` 取可提报店铺，按配置选默认店铺（同一商机可能挂两个店铺，按店铺分组遍历，不并发）。
2. 商机：`iterateOpportunities({ shopIds, types: ['PRODUCT','KEYWORD'] })`，分页拉全类目；`truncated` 时记录审计。
3. 排序：沿用现有 `opportunity-priority`（搜索量 / 竞品数 / 标签 / 新鲜度），可选向量聚类；本期不派生搜索词。聚类按「商机类型 + 三级类目」分组：商品商机搜索量常为 0，与关键词同簇会互相稀释指标；簇按优先级排序后按「关键词 / 商品」交错处理，避免商品簇被搜索量优先级挤到队尾。商品商机的标题不参与商机词缓存。
4. 候选：`items()` 权威集合 ∩ 本地 `onsale`；本地为空直接回退远端集合；过滤 `hasSubmitOpportunity`。
5. 跳过：`APPROVED` 永久；`PENDING` 直到复核；`REJECTED` 7 天；`UNKNOWN` 未对账前跳过。
6. 配额：按「商机 × 店铺 × 自然日」计，PRODUCT 上限 5、KEYWORD 上限 10，均可在设置页改；计数直接查台账当日记录，不新建表。时区默认 `Asia/Shanghai`，与选品队列一致。
7. 打分：复用 `opportunity-match`（向量召回 + 27B 精排 + 二段复核），`submitMinScore` 默认 60；只提报 `>= submitMinScore`，按分数降序取到上限。LLM 降级（`score.degraded`）时分数不可信，本轮只标记待复核、不自动提交。
8. `dry-run` 只输出"将提交"清单与条数，不写台账的 APPROVED/PENDING 状态，但记录 `dry_run=true` 行用于对比。

## 十、状态回传

- 端点沿用 `/v1/client-data/opportunity/submissions/batch`，`submission_id = ${opportunityId}:${itemId}:${shopId}`，按 `client_id + submission_id` 幂等 upsert。
- 字段：`opportunity_id / platform_item_id / shop_id / status / reason / score / title / at / dry_run`。
- 写入路径：提交结果 → IndexedDB `submission_outbox` → 每个商机处理完刷一次 → 失败指数退避重试（1s/5s/30s）；API 不可用不阻塞提报，下次启动补发。
- 运行检查点继续写 `opportunity_run_state`：当前店铺、`done_opportunity_ids`、统计、模式、开始时间。

## 十一、文件落点与改造范围

```text
extension/src/modules/miaoshou/web/
  transport.ts     # 三种 Transport + 路径校验
  client.ts        # MiaoshouWebClient
  errors.ts        # WebError + 错误码
  rate-limit.ts    # 1 QPS、抖动、跨标签页 claim
  header-policy.ts # none / replay
  policy.ts        # 遍历、跳过、配额、排序接线（OpportunitySubmitter）
  outbox.ts        # 状态回传队列
```

改造：

- `opportunity-api.ts` 保留为纯请求/解析底层，`client.ts` 组合它，不复制信封逻辑。
- `RunnerErp` 由 `MiaoshouWebClient` 实现，`opportunity-runner.ts` 的提交循环替换为 `policy.ts`。
- `erp-ops.ts` / 覆层 / 管理台的调用点改走 client；DOM 注入逻辑零改动。
- 服务端不改表；仅确认 batch 接口字段够用。

## 十二、测试与验收

单元（Vitest，注入假 transport）：

- 50001 立即停、不重试；网络错误读取重试 2 次。
- 提交网络失败只产生一次请求，状态为 `UNKNOWN`，不触发第二次提交。
- 1 QPS 间隔可测；claim 冲突时跳过。
- 跳过规则：APPROVED 永久、REJECTED 7 天边界、PENDING 跳过、配额到顶停止。
- 分页：`truncated` 识别；`pageNo` 与 `total` 缺失两种响应都能推进。
- `submission.status` 三态与 UNKNOWN 对账。

真实链路（人工一次）：选一个低价值商机 + 一条商品，`headerPolicy:none` 提交，核对 `submission.status` 与妙手提报记录页；失败则切 `replay` 再验一次；两次都失败即记录为 `VERIFICATION_REQUIRED`，不放开批量。

验收口径：`npm test`、`npm run typecheck`、`wxt build` 通过；真实提报一次后，台账、妙手记录页、本地 outbox 三处状态一致。

## 十三、已知未验证项

1. `x-app-hippo` 等写入头是否强校验——未用真实商品验证（避免重复提报污染账号）。
2. `searchOpportunityList` 的 `total=1000` 是平台上限还是店铺真实总量——按截断处理，后续用类目切分验证。
3. KEYWORD 商机的 `submitOpportunityItem` 是否与 PRODUCT 完全同构——录制里只见到 PRODUCT 场景，实现期用一条关键词商机验证。
4. `searchSubmissionRecordList` 是否支持按 `platformItemId` 过滤——对账优先用 `hasSubmitOpportunity`，记录查询作为补充。

## 十四、决策记录

| 决策 | 结论 |
|---|---|
| 每商机提报条数 | PRODUCT 5 / KEYWORD 10（前端 `submitLimit`），按商机×店铺×自然日计，可配置 |
| 拒绝冷却 | 同一（商机+商品+店铺）7 天后允许重试 |
| 关键词回填配置 | 不调用 `saveSubmissionConfig`，沿用账号现有配置（录制为 `isFillKeyword:0`） |
| 写入开关 | 默认 `dry-run`，`live` 需显式开启 |
| 定时任务权限 | 页面托管 + 只跑 dry-run；`live` 始终人工逐轮确认 |
| 多店铺 | 顺序逐店执行；每店独立配额/断点，单次上限跨店共享 |
| UNKNOWN | 24 小时内跳过，超时允许重试；不占用商机词缓存 |
| 会话获取 | 浏览器侧请求，不导出 Cookie |

## 十五、定时试运行（管理台页面托管）

决策：定时任务只跑 dry-run；真实提报仍由人工在页面逐轮确认。

- 配置：`chrome.storage.local opportunity_schedule = { enabled, intervalMinutes(30–10080), last_triggered_at?, last_result? }`。
- 调度：background 使用周期 alarm `opportunity-auto-run`；开启/修改间隔时重建，关闭时清理；SW 启动与安装更新后按存储恢复，不立即触发。
- 触发判定（任一命中即跳过）：开关关闭；已有活跃运行（`INIT/LISTING/CLUSTERING/MATCHING` 且检查点 20 分钟内有更新）；5 分钟内刚触发过。通过后记录 `last_triggered_at` 并打开/刷新 `manager.html?autorun=1`（不抢焦点）。
- 页面：`manager/main.ts` 读 `autorun=1` 路由到商机页；`Opportunity.vue` 初始化完成后先同步商品库，再以 `submitMode=dry-run, dryRun=true` 直接开跑，跳过 live 确认，并把结果写回 `last_result`。用户保存的 live 配置不被覆盖。
- 文件：`modules/miaoshou/opportunity-schedule.ts`（归一化、进行中判定、触发决策）、background alarm 与 `opportunity.schedule` 消息、管理台入口与商机页。

## 十六、P1 补齐（多店铺 / 同步 / UNKNOWN）

- 多店铺：配置 `runAllShops`（默认关闭）。开启后按店铺列表顺序逐店执行；每店有独立配额、台账与断点，单次上限是跨店共享总预算，用尽即跳过剩余店铺；任一店铺 PAUSED/FAILED 立即中止后续店铺（登录失效/人机验证不会被放大到所有店）。试运行不消耗预算。
- 开始前同步：每次运行（含定时）在每店开跑前先 `syncShopProducts`；同步失败直接阻断该店并终止本轮，避免用陈旧/空库匹配。页面挂载时的自动同步只用于展示统计。
- UNKNOWN 兜底：提交网络失败记 UNKNOWN，24 小时内跳过；超时仍无远端记录则允许重试（远端 `hasSubmitOpportunity` 与提报记录对账兜底）。UNKNOWN 不写入商机词缓存，避免继续冻结关键词。
- 文件：`modules/miaoshou/opportunity-shops.ts`、`web/policy.ts`、`opportunity-runner.ts`、商机页。

## 十七、真实链路核验清单（人工）

按顺序执行，任一步不符即停，不放开批量 live：

1. 真实 dry-run：`submitMode=dry-run`，确认商机分页/类目覆盖、方向簇、候选池命中与「试运行」清单；导出 CSV 抽查 5 条。
2. 单条 live（低价值商机 + 一条在售商品，`maxSubmissions=1`）：确认 `submission.status` 与妙手提报记录页一致。
3. 若第 2 步返回 NETWORK/TIMEOUT（UNKNOWN）：等待 24 小时后重试一次，确认台账对账与「不写词缓存」。
4. 若请求被拒（50001/人机验证/403）：按 `headerPolicy: none → replay` 切换再验一次；两次都失败记录 `VERIFICATION_REQUIRED`，保持 dry-run。
5. 多店铺：先在 dry-run 下开启「全部店铺顺序跑」，核对每店结果分隔与预算扣减，再考虑 live。
