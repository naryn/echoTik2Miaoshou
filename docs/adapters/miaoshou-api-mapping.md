# 妙手操作 API 对照（开放平台 AppKey + 内部接口）

- 日期：2026-11-29
- 范围：本仓库所有妙手相关操作（商机提报、店铺商品库、市场数据、采集箱/翻译）
- 结论：妙手开放平台的应用 API Key 已在妙手后台配置，但**当前开放接口清单（196 个）不包含商机中心、TikTok 在线商品、TikTok 热销榜**；这些能力仍使用登录态内部接口。其余可迁移的接口见第 2 节映射表。

## 一、两种接入方式

### 1.1 开放平台 OpenAPI（AppKey / AppSecret）

- 正式域名：`https://openapi-erp.91miaoshou.com`
- 完整地址：`域名 + 接口路径`，例如 `https://openapi-erp.91miaoshou.com/open/v1/product/shop/shop/get_shop_list`
- 鉴权头：

| 请求头 | 必填 | 说明 |
|---|---|---|
| `x-app-key` | 是 | 应用 AppKey |
| `x-timestamp` | 是 | 秒级 Unix 时间戳，允许与服务器相差 300 秒 |
| `x-sign` | 是 | HmacSHA256 签名，hex 小写 |
| `Content-Type` | POST 时 | `application/json` |

- 签名公式：

```text
sign = lower_hex( HmacSHA256( appSecret, appSecret + path + timestamp + appKey + bodyJson + appSecret ) )
```

拼接规则：

1. 以 `appSecret` 开头；
2. 拼接接口路径（**只传 `/open/v1/...`，不带域名、不带 query**）；
3. 拼接秒级时间戳；
4. 拼接 `appKey`；
5. 拼接请求 Body 的 JSON 字符串（无 body 传空字符串，压缩格式需与实际发送的 body 完全一致）；
6. 以 `appSecret` 结尾。

- 成功响应：`{ "result": "success", "code": "success", "message": "success", "data": {...} }`
- 失败响应：`{ "result": "fail", "code": "signInvalid", "message": "签名验证不通过", "data": null }`
- 常见错误码：

| code | 含义 | 处理 |
|---|---|---|
| `appNotFound` | 应用不存在/禁用 | 检查 AppKey、应用审核状态 |
| `signMissing` / `signExpired` / `signInvalid` | 签名缺失/过期/不通过 | 检查时间戳秒级、路径不带域名、body 一致 |
| `appNoPermission` | 应用无该接口权限 | 在妙手开放平台申请对应权限 |
| `ipNotInWhitelist` | IP 不在白名单 | 后台配置账户级 IP 白名单 |
| `accountQpsRateLimit` / `appQpsRateLimit` / `apiQpsRateLimit` | 限流 | 降频或申请提额 |
| `routeNotFound` | 路径错误 | 检查 `/open/v1` 路径拼接 |
| `upstreamError` / `systemError` | 下游异常 | 重试或联系妙手 |

> 当前实现（2026-11-29）：AppKey/AppSecret 保存在**本机扩展设置**（`chrome.storage.local` 的 `miaoshou_openapi_config`），由 background 直接签名调用 OpenAPI；有开放接口的操作优先走 OpenAPI，失败再回落登录态页面桥。
> AppSecret 不要提交到仓库、不要写进代码、不要截图分享；如果后续多人共用或部署到共享环境，建议迁到服务端环境变量 + 服务端签名代理。

### 1.2 内部 ERP 接口（登录态 Cookie）

商机、在线商品、热销榜等未开放能力继续使用页面同源接口：

- 基址：`https://erp.91miaoshou.com/api`
- 鉴权：浏览器登录态 Cookie + 可选 `X-Breadcrumb` 追踪头，无请求签名
- 登录失效：`{ "result": "fail", "code": 50001, "reason": "您的授权已经过期，请重新登录" }`
- 扩展侧调用方式：`miaoshou/erp-bridge.ts` 通过页面桥注入同源 `fetch`（`chrome.scripting.executeScript`），复用登录态，不做浏览器自动化。

## 二、本仓库妙手操作与 OpenAPI 对照

| # | 功能 | 当前实现 | 当前接口 | 开放平台对应 | 结论 |
|---|---|---|---|---|---|
| 1 | 可提报店铺列表 | `opportunity-api.ts` | `GET /platform/tiktok/item/opportunity/getSupportSubmitShopList` | `POST /open/v1/product/shop/shop/get_shop_list` | **已接入**：优先 OpenAPI，失败回落页面桥 |
| 2 | TK 类目树 | `opportunity-api.ts` | `POST /platform/tiktok/move/collect_box/getCategoryTreeBySite` | `POST /open/v1/product/collect_box/tiktok/collect_box/get_category_tree_by_site` | **已接入**：优先 OpenAPI，失败回落页面桥 |
| 3 | 商机列表 | `opportunity-api.ts` | `POST /platform/tiktok/item/opportunity/searchOpportunityList` | 无 | 保留内部接口 |
| 4 | 商机详情 | `opportunity-api.ts` | `GET /platform/tiktok/item/opportunity/getOpportunityDetail` | 无 | 保留内部接口 |
| 5 | 商机候选池 | `opportunity-api.ts` | `POST /platform/tiktok/item/opportunity/searchOpportunityItemList` | 无 | 保留内部接口 |
| 6 | 单条提报 | `opportunity-api.ts` | `POST /platform/tiktok/item/opportunity/submitOpportunityItem` | 无 | 保留内部接口 |
| 7 | 提报记录 | `opportunity-api.ts` | `POST /platform/tiktok/item/opportunity/searchSubmissionRecordList` | 无 | 保留内部接口 |
| 8 | 店铺在线商品列表 | `shop-products.ts` | `POST /platform/tiktok/item/item/searchItemList` | 无（开放平台只有 Shopee 全球在线产品） | 保留内部接口 |
| 9 | 商品状态计数 | `shop-products.ts` | `POST /platform/tiktok/item/item/getItemStatusCntInfo` | 无 | 保留内部接口 |
| 10 | TikTok 热销榜 | `market/miaoshou-source.ts` | `POST /common/tiktok_hot_sale/searchProductTopList` | 无 | 保留内部接口 |
| 11 | 采集箱按标题搜索/采集 | `miaoshou/adapter.ts`（DOM） | 页面操作 | `POST /open/v1/product/common_collect_box/common_collect_box/fetch_item`、`POST /open/v1/product/collect_box/tiktok/collect_box/search_collect_box_detail_list` | 可迁移（需字段映射） |
| 12 | 商品翻译 | `miaoshou/product-localization.ts`（DOM + 本地 LLM） | 页面操作 | `POST /open/v1/product/collect_box/tiktok/collect_box/translate_collect_item_info`；图片翻译 `POST /open/v1/product/common/translate/translate_image` | 部分可迁移（SKU 改名仍需保存采集箱详情） |
| 13 | 采集箱保存/发布 | 未接入 | — | `save_site_collect_item_info` / `save_shop_collect_item_info` / `save_move_collect_task` / `search_move_collect_list` | 可按需接入 |

开放平台其余目录（包裹、仓储、采购、财务、AI 润色等）本项目暂未使用，不在本文范围。

## 三、为什么商机提报还不能走 AppKey

已核对妙手开放平台当前接口清单（196 个，按 `folder` 统计）：

- `开放平台/商品/*`：店铺、公共采集箱、TK/TEMU/Shopee/OZON/Mercadolibre 采集箱与发布；
- `开放平台/仓储/*`、`开放平台/包裹/*`、`开放平台/采购/*`、`开放平台/货源账号`；
- **没有** `商机`、`opportunity`、`提报` 相关路径。

妙手帮助中心的《TikTok 商机中心功能说明》也只描述 ERP 页面操作，未提供开放 API。
因此：

1. 商机列表、商机详情、候选池、提报、提报记录这 5 个操作，当前只能走 `/api/platform/tiktok/item/opportunity/*` 登录态内部接口；
2. 如果妙手已经为应用开通了商机相关开放接口，需要拿到**确切的 `/open/v1/...` 路径和参数文档**，再加入 `MIAOSHOU_ENDPOINTS` 并补签名调用；
3. 在拿到开放路径前，不要假设内部接口可以用 `x-app-key` 直接调用，二者鉴权体系不同。

## 四、当前接入架构

```text
Chrome 扩展（运行时）
  ├─ 开放平台接口（店铺/类目）
  │    └─ background 直接签名 fetch → openapi-erp.91miaoshou.com/open/v1/...
  │         └─ AppKey/AppSecret 来自设置页（chrome.storage.local）
  └─ 内部接口（商机/在线商品/热销榜）
       └─ 妙手页面桥 fetch（登录态 Cookie，同源）

智能体（核验/补采/一次性操作）
  ├─ 有开放接口 → 直接调 OpenAPI
  └─ 无开放接口 → Ego 浏览器 UI 自动化
```

- 有开放接口：优先 OpenAPI；返回错误/无权限时自动回落页面桥，保证功能不中断。
- 无开放接口：扩展运行时继续走页面桥（同源 fetch，不做浏览器自动化）。
- 设置入口：管理台 → 设置 → 妙手开放平台（AppKey）→ 填 AppKey/AppSecret/站点 → 「测试店铺接口」。
- 安全：AppSecret 仅本机存储；不要提交仓库、不要截图分享。共享/生产环境建议改为服务端环境变量 + 签名代理，扩展只调自家服务端。

### 4.1 无开放接口时的操作规范

| 场景 | 方式 |
|---|---|
| 扩展运行时（商机/在线商品/热销榜） | 妙手页面桥同源 fetch（`chrome.scripting.executeScript`），复用登录态 |
| 智能体核验、补采、一次性操作 | **Ego 浏览器**（智能体侧）做 UI 自动化；首次需在 Ego 内登录妙手 |

说明：

- 页面桥只是在已登录的妙手标签页里执行同源 `fetch`，不接管浏览器。
- Ego 是智能体侧工具，扩展运行时无法调用；扩展在无 API 时只能用页面桥。
- Ego 使用自己的浏览器会话，妙手登录需在 Ego 内完成，不能直接复用 Chrome/紫鸟的登录态。
- 前提：本机已安装 `ego-browser`（ego lite）。
- 需要登录、验证码或二次验证时，智能体通过 `task.handOff()` 交还控制权，由用户在 Ego 内完成后继续。
- 历史脚本（`/tmp/dbg-*.mjs`、`proto-live.mjs` 等）仅作历史参考，不再使用。

### 4.2 服务端方案（可选）

如果后续切换到服务端方案，使用以下环境变量（不进仓库）：

```bash
MIAOSHOU_APP_KEY=ak_xxxxxxxx
MIAOSHOU_APP_SECRET=as_xxxxxxxx
MIAOSHOU_OPENAPI_BASE=https://openapi-erp.91miaoshou.com
```

## 五、签名示例

### 5.1 Python

```python
import hashlib
import hmac
import json
import time
import urllib.request

BASE = "https://openapi-erp.91miaoshou.com"
APP_KEY = "ak_xxxxxxxx"
APP_SECRET = "as_xxxxxxxx"


def sign(path: str, body_json: str = "") -> tuple[str, str]:
    ts = str(int(time.time()))
    content = APP_SECRET + path + ts + APP_KEY + body_json + APP_SECRET
    sig = hmac.new(APP_SECRET.encode(), content.encode(), hashlib.sha256).hexdigest()
    return ts, sig


def post(path: str, payload: dict) -> dict:
    body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    ts, sig = sign(path, body)
    req = urllib.request.Request(
        BASE + path,
        data=body.encode(),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-app-key": APP_KEY,
            "x-timestamp": ts,
            "x-sign": sig,
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())
```

### 5.2 curl

```bash
BASE="https://openapi-erp.91miaoshou.com"
PATH="/open/v1/product/shop/shop/get_shop_list"
BODY='{"platform":"tiktok","site":"MX"}'
TS=$(date +%s)
SIGN=$(printf '%s' "${APP_SECRET}${PATH}${TS}${APP_KEY}${BODY}${APP_SECRET}" \
  | openssl dgst -sha256 -hmac "$APP_SECRET" -hex | awk '{print $2}')

curl -X POST "${BASE}${PATH}" \
  -H "Content-Type: application/json" \
  -H "x-app-key: ${APP_KEY}" \
  -H "x-timestamp: ${TS}" \
  -H "x-sign: ${SIGN}" \
  -d "${BODY}"
```

## 六、当前内部接口契约（商机链路）

基址 `https://erp.91miaoshou.com/api`，Cookie 鉴权。

| 用途 | 方法 | 路径 | 关键参数 |
|---|---|---|---|
| 可提报店铺 | GET | `/platform/tiktok/item/opportunity/getSupportSubmitShopList` | 无 |
| 类目树 | POST | `/platform/tiktok/move/collect_box/getCategoryTreeBySite` | form-urlencoded `site=MX` |
| 商机列表 | POST | `/platform/tiktok/item/opportunity/searchOpportunityList` | JSON `{filter:{shopIds,opportunityType,opportunityStatus},pagination}` |
| 商机详情 | GET | `/platform/tiktok/item/opportunity/getOpportunityDetail` | query `platformOpportunityId`、`shopId` |
| 候选池 | POST | `/platform/tiktok/item/opportunity/searchOpportunityItemList` | JSON `{filter:{platformOpportunityId,site,shopIds},pagination}` |
| 单条提报 | POST | `/platform/tiktok/item/opportunity/submitOpportunityItem` | JSON `{platformOpportunityId,platformItemId,shopId}` |
| 提报记录 | POST | `/platform/tiktok/item/opportunity/searchSubmissionRecordList` | JSON `{filter:{shopIds},pagination}` |
| 在线商品 | POST | `/platform/tiktok/item/item/searchItemList` | form-urlencoded `publishShopStatus=published`、`shopId[0]`、`pageNo`、`pageSize` |
| 状态计数 | POST | `/platform/tiktok/item/item/getItemStatusCntInfo` | form-urlencoded `shopId[0]` |
| 热销榜 | POST | `/common/tiktok_hot_sale/searchProductTopList` | 见 `miaoshou-source.ts` |

提报返回的 `result:'success'` 只代表接口成功；是否获批看 `data.submission.status`（`APPROVED` / `PENDING` / `REJECTED`）。

## 七、迁移优先级

1. **P0（已完成）**：店铺列表、类目树优先 OpenAPI，失败回落页面桥；
2. **P1**：采集箱搜索/采集、商品翻译迁移到 OpenAPI，替代 DOM 操作；
3. **P2（被阻塞）**：商机列表/详情/候选池/提报/提报记录、TikTok 在线商品、热销榜，等妙手开放对应接口后再迁；
4. 迁移期间保留 `MIAOSHOU_ENDPOINTS` 作为唯一入口，内部接口与 OpenAPI 用两个 adapter，不要混用鉴权。

## 八、排错

| 现象 | 排查 |
|---|---|
| `signInvalid` | body 是否与签名时完全一致；路径是否误带域名/query；时间戳是否毫秒 |
| `signExpired` | 本机时间是否准确；是否用了缓存的时间戳 |
| `appNoPermission` | 妙手后台是否给该应用申请了对应接口权限 |
| `ipNotInWhitelist` | 账户级 IP 白名单是否包含服务器出口 IP |
| 内部接口 `50001` | 妙手登录失效，重新登录；扩展侧应停止并保留断点 |
| 提报 `result:'success'` 但业务失败 | 看 `data.submission.status` 与 `rejectionReason` |
| 需要无 API 的妙手核验 | 用 Ego 浏览器操作妙手 UI（首次需在 Ego 内登录妙手） |

## 九、参考

- 妙手开放平台快速接入（公开镜像，含签名规则与错误码）：<https://xu50m955w1.apifox.cn/>
- 妙手开放平台官网：<https://erp.91miaoshou.com/open_platform.html>
- 开放平台接口清单（本地快照）：`AI_Creative_Product_Factory/docs/miaoshou_doc`
- 商机提报设计文档：[2026-11-26-miaoshou-opportunity-submit-design.md](../superpowers/specs/2026-11-26-miaoshou-opportunity-submit-design.md)
