# 妙手内部接口 Web 客户端：实现计划

依据：`docs/superpowers/specs/2026-11-30-miaoshou-web-client-design.md`

## 一、现状（已核实）

| 文件 | 现状 |
|---|---|
| `modules/miaoshou/opportunity-api.ts`（838 行） | 8 个接口 + `parseEnvelope` / `extractList` / `extractTotal` / `encodeForm`；`miaoshouApi` 自带 fetch、超时、50001 判定，无重试/限速/审计 |
| `modules/miaoshou/erp-bridge.ts`（131 行） | `assertErpPath`、`fetchInErpPage`、`createErpFetch`、登录重定向合成 50001 |
| `modules/miaoshou/erp-ops.ts`（173 行） | `runErpOp` 分发表，依赖 `fetchDeps` |
| `entrypoints/background.ts` | `erpFetchViaTab` 注入执行；`miaoshou.erp` 处理器构造 deps；台账批量已通过 `getApi().upsertOpportunitySubmissionsBatch` 上报 |
| `modules/storage/index.ts` | IndexedDB v4，store 无 `submission_outbox`；台账在 `chrome.storage.local.opportunity_submissions`（500 条） |
| `modules/opportunity/library.ts` | 台账追加/读取、商机词缓存 |
| `opportunity-runner.ts`（651 行） | 拉商机 → 聚类 → 打分 → 逐条 submit，已有试运行/断点/去重；提交循环在 `processOpportunity` 内 |
| `manager/pages/Opportunity.vue` | `erpCall('submit')` 驱动；配置项 `dryRun` 布尔开关 |

服务端 `/v1/opportunity/submissions/batch` 已存在（spec 里的 `/v1/client-data/...` 为旧路径，按现有 API 客户端调用）。

## 二、新增：`extension/src/modules/miaoshou/web/`

### 1. `errors.ts`
- `WebErrorCode = 'AUTH_EXPIRED' | 'ENVELOPE_FAIL' | 'NETWORK' | 'TIMEOUT' | 'RATE_LIMITED' | 'BAD_JSON' | 'VERIFICATION_REQUIRED' | 'HTTP_ERROR' | 'ABORTED'`
- `class WebError extends Error { code, status?, reason?, retriable }`
- `classifyHttpError(status, text)`、`isAuthError / isRateLimited / isVerification`、`detectVerification(text)`

### 2. `transport.ts`
- `WebTransport.request({ path, method, query?, json?, form?, headers?, timeoutMs? }) => { status, ok, text, url }`
- `assertWebPath(path)`：只允许 `/api/` 开头、同源相对路径（复用 `assertErpPath`，并补 `/api/` 前缀判断）
- `buildQuery`：复用 `URLSearchParams`；form 编码复用 `encodeForm`
- `ContentScriptTransport`：页面 `fetch(credentials:'include')`，AbortController 超时 → `TIMEOUT`
- `BackgroundBridgeTransport`：包装 `ErpBridgeResult` 发送函数（background 用 `erpFetchViaTab`），登录重定向原样返回 `url` 供客户端判定
- `EgoPageTransport`：`page.fetch`，相对路径补全 origin
- 传输层不加业务头；只按需加 `content-type`

### 3. `rate-limit.ts`
- `RateLimiter`：串行调度，`1000/qps` 最小间隔 + 0–250ms 抖动；`now/sleep/random` 可注入（单测不真等）
- `CLAIM_TTL_MS = 5min`
- `ClaimStore` 接口 + `createMemoryClaimStore()` + `createStorageClaimStore(storage)`（适配 `browser.storage.local`）
- `SubmissionClaims`：`k(opp,item,shop)`、`claim(k)` 已存在未过期返回 false、`release(k)`

### 4. `header-policy.ts`
- `HeaderPolicy`：`mode: 'none' | 'replay'`
  - 读取：不加任何头（content-type 由传输层加）
  - 写入 `none`：不加头
  - 写入 `replay`：`x-referer` / `x-timestamp`（当前秒）/ `x-front-version` / `bx-v` / `x-app-hippo`（32 hex 随机占位）
- 构建号与 bx-v 常量为可覆盖的默认值（仓库无真实录制值，常量为空时跳过该头，并在注释标明需按真实录制更新）

### 5. `client.ts`
`MiaoshouWebClient`，组合 `opportunity-api` 的 `parseEnvelope/extractList/extractTotal/encodeForm/MIAOSHOU_ENDPOINTS`，不复制信封逻辑。

- `call()`：路径校验 → 限速 → header 策略 → 传输 → 审计 → 分类 → JSON/信封解析
  - 读取失败重试 2 次（1s、3s）；`submit` 永不重试
  - 429 退避 5s，连续 3 次抛 `RATE_LIMITED` 停轮
  - 50001 / 401 / 登录 URL → `AUTH_EXPIRED`；风控/验证码文案 → `VERIFICATION_REQUIRED`
  - 审计环形缓冲 500：`{ at, path, method, status, ms, ok, errorCode, reason?, attempt }`，不含 Cookie/标题；`getAudit()` 导出
- 方法：`shops / opportunityPage / iterateOpportunities / detail / items / ownItems / itemStatusCounts / records / submit`
  - `opportunityPage`：`total >= 1000` 且仍有下一页 → `truncated=true`，并记审计
  - `items` 分页拉全（沿用现有 3 页上限）；`ownItems` 用 form（`pageNo/pageSize`），列表取顶层 `itemList`
  - `submit` 返回 `SubmitOutcome { status: 'APPROVED'|'PENDING'|'REJECTED'|'UNKNOWN', rejectionReason, submissionId, at }`；网络/超时/BAD_JSON → `UNKNOWN`，**不重试**；`AUTH_EXPIRED/RATE_LIMITED/VERIFICATION_REQUIRED` 上抛
- `toMetric(raw)`：`"< 10"` → `{ raw, value: 10 }`，仅供排序使用

### 6. `policy.ts`
- `SubmitMode = 'off' | 'dry-run' | 'live'`
- `DEFAULT_DAILY_QUOTA = { PRODUCT: 5, KEYWORD: 10 }`、`REJECTION_COOLDOWN_DAYS = 7`、`shanghaiDayKey(ts)`
- `shouldSkipLedger(record, now)`：APPROVED 永久 / PENDING / REJECTED 7 天内 / UNKNOWN 未对账
- `countSubmittedToday(ledger, {opportunityId, shopId, now})`、`submitLimitFor(type, quota)`
- `planSubmissions({ candidates, ledger, ... })`：分数阈值 → 跳过 → 配额 → 按分降序截断，输出 `submit | hold | skip` 决策与原因（纯函数，单测覆盖边界）
- `OpportunitySubmitter`：`submitOne()`，`mode=off` 不提交、`dry-run` 返回 `DRY_RUN`、`live` 调 client + 台账写入 + 结果归一

### 7. `outbox.ts`
- `SubmissionOutboxItem`（`submission_id = opp:item:shop`，含 `dry_run`）
- `OutboxStore`：`enqueue / pending / ack`
- `createIndexedDbOutboxStore()`：新增 store `submission_outbox`（IndexedDB v5）
- `SubmissionOutbox`：`record(items)` 入队 + 尽力 flush；`flush()` 失败按 1s/5s/30s 退避重试，返回 `{ synced, remaining }`，失败不阻塞提报

## 三、改造

| 文件 | 改动 |
|---|---|
| `erp-ops.ts` | `ErpOpsDeps` 增加 `client: MiaoshouWebClient`、`claims?: SubmissionClaims`、`outbox?: SubmissionOutbox`；`shops / opportunities / opportunityDetail / opportunityItems / submit / submissionRecords / itemStatusCounts` 改走 client；`submit` 前 claim，冲突返回 `status:'SKIPPED'`，结果写 outbox；商品库同步保留 `productFetchDeps` |
| `background.ts` | `miaoshou.erp` 构造 `BackgroundBridgeTransport(erpFetchViaTab)` + `MiaoshouWebClient` + claims（chrome.storage.local）+ outbox；`submit` 前校验 `opportunity_config.submitMode === 'live'`；`onStartup` / 定时 tick 补发 outbox；`outbox.flush` 消息同时 flush 提报 outbox |
| `shared/types/opportunity.ts` | `OpportunityConfig` 增加 `submitMode?: SubmitMode`、`headerPolicy?: 'none'\|'replay'`、`dailyQuota?`；`DEFAULT_OPPORTUNITY_CONFIG` 默认 `submitMode:'dry-run'`、`headerPolicy:'none'` |
| `opportunity-runner.ts` | `isLive = config.submitMode === 'live'`（缺省回退 `!dryRun`）；提交循环改用 `policy.planSubmissions` 的跳过/配额判定，`status:'SKIPPED'` 计入 skipped；其余流程（聚类、断点、词缓存）不动 |
| `manager/pages/Opportunity.vue` | `dryRun` 复选框改为 `off / dry-run / live` 三选；`live` 开始前 `confirm` 展示将提交条数与店铺；`persistConfig` 保存 `submitMode` |

## 四、测试（Vitest，注入假 transport）

- `tests/miaoshou-web-client.test.ts`：50001 立即停不重试；网络错误读取重试 2 次；`submit` 网络失败只发一次且状态 UNKNOWN；1 QPS 间隔；429 连续 3 次停轮；`truncated` 识别；`total` 缺失时按列表长度分页；`submission.status` 三态与 UNKNOWN
- `tests/miaoshou-web-policy.test.ts`：APPROVED 永久 / REJECTED 7 天边界 / PENDING / 配额到顶 / 分数阈值 / 东八区自然日
- `tests/miaoshou-web-outbox.test.ts`：入队幂等、失败退避后重试、成功后 ack
- `tests/miaoshou-web-rate-limit.test.ts`：串行间隔、jitter、claim 冲突
- 更新 `tests/miaoshou-erp-ops.test.ts`：改用假 transport 构造 client

## 五、验收

1. `cd extension && npm test`
2. `npm run typecheck`
3. `npm run build`（wxt build）
4. 真实链路留给人工：`headerPolicy:'none'` 提报一条，核对台账 / 妙手记录页 / outbox 一致

## 六、需要你确认的两点

1. **`submitMode` 三态**：是否接受把现有 `dryRun` 复选框升级为 `off / dry-run / live` 三选（`live` 每轮开始前弹确认）？还是保留 `dryRun` 不引入三态？
2. **`headerPolicy` 默认值**：`x-front-version` / `bx-v` 仓库里没有真实录制值，计划先留空跳过这两个头（`none` 模式本来不加头），真实提报失败再按录制补齐。是否接受？

## 七、不做

- 1–5 搜索词派生、DOM 点击式提报、`saveSubmissionConfig`、服务端新表、AppKey 链路
- 不改动妙手 DOM 注入逻辑
