# 妙手商品图片 AI 重绘 —— 服务端批量队列方案

- 日期：2026-12-02
- 面向：服务端项目（建议落地在 `AI_Creative_Product_Factory`）
- 目标：把当前「浏览器扩展逐张点击」的 AI 重绘，改造成**服务端批量排队生成 + 自动回写**，一次处理多商品、多图源，无需逐一点击。

---

## 1. 背景与目标

### 1.1 现状（扩展已验证，作为参考实现）

浏览器扩展 `miaoshou-image-ai.content.ts` 已实现并跑通单商品、单图的重绘全链路，覆盖三类图源：

| 图源 | 妙手编辑页位置 | 采集 | 回写（已验证的 DOM 链路） |
|---|---|---|---|
| 主图（产品图片） | `.product-picture-list` | `.product-picture-item` 内 `<img>` | 点 `.shopee-icon-shangchuantupian` → `.picture-selector-list` 隐藏 `input[type=file]` → `DataTransfer` 注入 → 等新图回写 |
| SKU 图 | `.sku-picture-list` | 同上，另取 `.product-picture-item-name` 作 SKU 名 | 与主图共用同一上传链路 |
| 描述图（详情图） | TinyMCE 富文本 iframe（`.tox-edit-area iframe`） | 解析 iframe 内 `<body>` 的 `<img>` | 光标定位到原图后 → 工具栏「图片上传」→ `.jx-popper` 内 `input.jx-upload__input` 注入 → 删除原图 |

已接入的**三种生成渠道**（均为本地 HTTP 服务）：

| 渠道 | base_url | 协议 | 鉴权 | 图生图 |
|---|---|---|---|---|
| Sub2API | `http://127.0.0.1:8090/v1` | OpenAI Images | `Authorization: Bearer sk-…` | 支持 `/images/edits` |
| GPTChart2API（chatgpt2api v1.8.0） | `http://127.0.0.1:8000/v1` | OpenAI Images | `Authorization: Bearer <密钥>` | 支持 `/images/edits` |
| Google Flow 桥接 | `http://127.0.0.1:8001/api/v1` | 自定义桥接 | `X-Flow-Token` | 支持 `/flow/image` |

> 结论：生成侧本质是**纯 HTTP API**，天然适合服务端化、队列化；真正的难点在「采集」与「回写」必须穿透妙手这个 Web ERP。

### 1.2 目标

1. 服务端批量入队：一次提交 N 个商品 × 三类图源的全部/部分图片。
2. 队列化生成：并发可控、失败重试、僵死回收、渠道可切、速率限制。
3. 自动回写妙手：生成完成后按图源类型写回对应位置，全程无需人工点击。
4. 可观测：每张图有独立状态（排队/生成/成功/失败/已回写），可重跑、可回溯。

---

## 2. 核心架构：生成与回写彻底解耦

```
                     ┌──────────────────────── 生成侧（无状态，可并行） ────────────────────────┐
[商品/图片采集] ──▶ [任务队列] ──▶ [生成 Worker] ──▶ 渠道 API ──▶ [对象存储(新图)]
                     └────────────────────────────────────────────────────────────────────────┘
                                                              │ 新图 URL / 字节
                                                              ▼
                     ┌──────────────────────── 回写侧（有状态，依赖妙手登录态） ────────────────┐
                     [回写 Worker] ──▶ 妙手 OpenAPI 或 浏览器自动化 ──▶ 妙手商品（主图/SKU/描述）
                     └────────────────────────────────────────────────────────────────────────┘
```

**为什么拆两段**：

- 生成 worker 只依赖渠道 API，无状态、可水平扩展、可整段重试。
- 回写 worker 依赖妙手登录态/限流，必须串行或限速，且需要幂等（同一张图重复回写应安全）。
- 两段之间用「新图」这个持久化产物解耦：生成成功后图已落盘，即使回写失败，也只需重试回写、不必重新生成。

---

## 3. 数据模型

### 3.1 图片槽位（采集产物，也是任务与回写的最小单位）

```jsonc
{
  "slot_id": "spu123|main|3",        // 全局唯一：商品 + 图源 + 序号
  "product_id": "spu123",
  "kind": "main",                    // main | sku | desc
  "index": 3,                        // 图源内序号（0 起）
  "label": "主图 3",                 // 展示名；SKU 用「SKU·颜色」；desc 用「描述图 N」
  "original_url": "https://cbu01.alicdn.com/...",
  "prompt": "...",                   // 生成文案（默认模板可由服务端拼装）
  "extra": "...",                    // 补充信息（可选，追加到 prompt）
  "aspect_ratio": "1:1",
  "context": {                       // 回写时定位所需上下文，见 §6
    // main / sku：
    "sku_name": "哑黑-约10*8*6cm-1个",   // 仅 sku
    // desc：
    "desc_html": "<p><img src=\"...\">…</p>", // 该图所在的描述 HTML 片段
    "anchor_selector": "..."          // 定位锚点
  }
}
```

### 3.2 生成任务状态机

```
queued ──▶ running ──▶ done ──▶ writeback_done（终态）
   │           │
   │           ├──▶ failed（终态，记录 error + 可重试标记）
   │           └──▶ queued（超时/可重试错误回收）
   └──▶ cancelled（用户放弃）
```

任务字段建议：`id`、`slot_id`、`channel`、`model`、`prompt`、`aspect_ratio`、`ref_url`、`status`、`attempts`、`error`、`created_at`、`updated_at`、`result_ref`（对象存储引用）。

### 3.3 渠道配置

```jsonc
{
  "channel": "sub2api",              // sub2api | gpt-chart | flow-web
  "base_url": "http://127.0.0.1:8090/v1",
  "api_key": "sk-…",
  "model": "gpt-image-1",
  "timeout_ms": 120000
}
```

渠道配置独立于任务，可后台切换，任务运行时快照一份（避免生成中途被改）。

---

## 4. 三类图片的采集

采集是回写的前提：**必须先能把图「读出来 + 定位回去」**，才能批量处理。

### 4.1 主图（有序列表）

- 数据：商品的主图是一组**有序 URL 列表**（`main_images: string[]`）。
- 来源（二选一）：
  1. 妙手 OpenAPI：采集箱详情 `POST /open/v1/product/collect_box/tiktok/collect_box/search_collect_box_detail_list`（若有主图字段）；
  2. 内部接口 + 登录态：`POST /api/platform/tiktok/move/collect_box/...` 读取采集箱详情。
- 回写：把新 URL 按原 `index` 放回列表，整体提交。

### 4.2 SKU 图

- 数据：每个 SKU 关联一张图。必须保留 **SKU 属性（颜色/尺寸等）与图的对应关系**，否则回写会串图。
- 结构：`sku_images: [{ sku_id, sku_name, image_url }]`。
- 回写：按 `sku_id` 精确定位该 SKU 的图替换，不能按序号盲写（SKU 顺序可能变化）。

### 4.3 描述图（详情图，嵌在富文本 HTML）

- 数据：描述是 TinyMCE 富文本 HTML，图以 `<img src>` 内嵌。
- 采集：解析描述 HTML，提取所有 `<img>`，并**保留每张图的锚点**（如 `data-mce-src`、前置文本、序号）。
- 回写：生成后替换 HTML 中对应 `<img src>`，再整体提交描述 HTML（不能只替换图，因为图是 HTML 的一部分）。

> 注意：描述图与主图/SKU 图的回写机制差异最大，务必单独处理，见 §6.3。

---

## 5. 生成队列设计

### 5.1 并发

| 渠道 | 建议并发 | 原因 |
|---|---|---|
| sub2api / gpt-chart | 2~4 | 纯 HTTP，网关侧可承受 |
| flow-web | **1** | 桥接是浏览器自动化，单会话，并发会互相抢页面 |

### 5.2 超时与僵死

- 单任务超时：sub2api/gpt-chart 用 `timeout_ms`（如 120s）；flow-web 放宽到 **≥300s**（网页出图慢）。
- 僵死回收：`running` 状态超过阈值未更新 → 放回 `queued`，`attempts + 1`；超过 `MAX_ATTEMPTS`（如 3）→ `failed`。

### 5.3 重试与错误分类

- **可重试**：网络抖动、5xx、超时 → 放回队列。
- **不可重试（直接 failed）**：鉴权失败、额度不足、文案为空、渠道未配置、上游明确拒绝。
- 错误信息落库并透出给前端，避免只显示 HTTP 码。

### 5.4 幂等与去重

- 同一 `slot_id` 只保留最新一次排队，旧的置为 `cancelled`（与扩展现有逻辑一致）。
- 回写阶段按 `slot_id` 幂等：重复回写同一张新图应安全。

### 5.5 优先级

建议支持简单优先级：`main > sku > desc`，或按商品提交顺序 FIFO。大规模时可按商品维度串行、图维度并行，控制单商品内写冲突。

---

## 6. 回写方案（核心难点）

回写必须穿透妙手。三条候选路线，按推荐度排序：

### 路线 A：妙手开放平台 OpenAPI（首选，最干净）

- 读：`search_collect_box_detail_list` 拿商品完整详情（主图列表、SKU 图、描述 HTML）。
- 传图：优先用妙手图片上传接口（若有）把生成图传到妙手/其 OSS，拿回 URL；否则服务端自己传 CDN/OSS。
- 写：`save_site_collect_item_info` / `save_shop_collect_item_info` 把新主图列表 + 新 SKU 图 + 新描述 HTML 整体提交。

**实施前必须验证**（这是关键未知项）：

1. `search_collect_box_detail_list` 是否返回**主图列表、SKU 图、描述 HTML** 三个字段；
2. `save_site_collect_item_info` 是否接受**图片 URL 列表 + 描述 HTML** 的完整覆盖写入；
3. 是否有独立图片上传接口（或上传后返回的 URL 规则）。

> 参考：`docs/adapters/miaoshou-api-mapping.md` 已记录开放平台有图片翻译接口 `translate_image`，但**没有**「图片重绘替换」专用接口；采集箱保存接口是否含图片字段需实测确认。

### 路线 B：浏览器自动化（兜底，已被扩展验证）

服务端用 Playwright（或复用 Ego/ego-lite）登录妙手，打开商品编辑弹窗，复用已验证的 DOM 上传链路：

- 主图/SKU 图：点 `.shopee-icon-shangchuantupian` → 隐藏 `input[type=file]` 注入生成图 → 等页面回写。
- 描述图：TinyMCE 光标定位到原图后 → 工具栏「图片上传」→ `.jx-upload__input` 注入 → 删除原图。

优点：不需要妙手图片写入 API。缺点：依赖登录态、慢、需处理验证码/二次验证（可用 `handOff()` 交还人工）。

### 路线 C：内部 ERP 接口（登录态 Cookie）

扩展目前通过页面桥调用妙手内部 `/api/...` 接口。若抓到「商品编辑保存」的内部接口，服务端可携带 Cookie 直接调用（类似扩展 `erp-bridge.ts` 的页面桥思路）。同样需先逆向出保存接口的字段结构。

### 三类图片回写差异小结

| 图源 | 回写粒度 | 定位方式 | 风险 |
|---|---|---|---|
| 主图 | 整体列表覆盖 | `index` | 低，有序列表 |
| SKU 图 | 单 SKU 定位 | `sku_id` / `sku_name` | 中，需保证 SKU 对应关系 |
| 描述图 | HTML 内嵌 `<img>` | `src` / 锚点 | 高，需整体替换描述 HTML |

---

## 7. 端到端流程（时序）

```
1. 采集：读妙手商品 → 生成 slot 列表（main/sku/desc）
2. 入队：为每个 slot 生成任务（prompt 可批量套模板，也可逐张覆盖）
3. 生成 Worker：
     a. 取 queued 任务 → running
     b. 下载原图 → base64 参考图
     c. 调渠道 API（文生图 / 图生图）
     d. 新图落对象存储 → 任务 done（记录 result_ref）
4. 回写 Worker：
     a. 取 done 任务
     b. 按 slot.kind 选回写路线（OpenAPI / 浏览器自动化）
     c. 回写成功 → writeback_done；失败 → 记录 error 可重试
5. 结果：前端轮询任务状态，展示原图/新图对比、回写状态
```

---

## 8. 失败处理与可观测

- **分段可重试**：生成失败重跑生成，回写失败重跑回写，二者互不影响（图已落盘）。
- **幂等**：按 `slot_id` 去重；回写接口需幂等或记录已回写状态。
- **状态透明**：每张图一个状态徽标（排队/生成/成功/失败/已回写），前端列表可看。
- **审计**：保留原图 URL、新图引用、渠道、耗时、错误，便于回溯与对账。
- **限流**：妙手 OpenAPI 有 QPS 限制（见 mapping 文档错误码），回写 worker 需限速 + 退避。

---

## 9. 技术选型建议

| 层 | 建议 |
|---|---|
| 语言/框架 | 复用 `AI_Creative_Product_Factory`（Python FastAPI）；队列用 Redis + RQ/Celery，或 DB 轮询队列（低吞吐可先用 DB 表 + 定时 pump） |
| 对象存储 | 本地 MinIO / 云 OSS，存新图 base64 或文件，任务只存引用 |
| 回写 | 首选 OpenAPI（§6 路线 A），浏览器自动化（§6 路线 B）兜底 |
| 生成 | 直连三种渠道 API（sub2api/gpt-chart 用 OpenAI Images 协议，flow 用既有桥接） |
| 可观测 | 任务表 + 状态机 + 日志；前端一个任务面板展示对比与状态 |

---

## 10. 实施里程碑

1. **M1 生成侧打通**：任务表 + 队列 + 三种渠道适配器 + 对象存储（此阶段不碰妙手，可用本地测试图）。
2. **M2 采集打通**：服务端能读妙手商品的三类图片（OpenAPI 或浏览器自动化），产出 slot 列表。
3. **M3 回写打通**：先跑通主图回写（最简单），再 SKU 图，最后描述图（最复杂）。
4. **M4 批量与容错**：并发/重试/僵死/幂等/限流 + 前端状态面板。
5. **M5 灰度**：小批量真实商品试跑，核对回写正确性（尤其 SKU 串图、描述图 HTML 完整性）。

---

## 11. 待确认清单（实施前）

- [ ] 妙手采集箱详情接口是否返回主图列表 / SKU 图 / 描述 HTML；
- [ ] 采集箱保存接口是否支持图片 URL + 描述 HTML 覆盖写入；
- [ ] 妙手是否有独立图片上传接口（或上传后 URL 规则）；
- [ ] Sub2API 图片模型名（默认 `gpt-image-1` 是否可用）；
- [ ] GPTChart2API 的 API Key 来源（登录号池管理后台后获取）。
