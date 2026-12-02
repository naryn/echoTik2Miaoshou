# EchoTik → TikTok → 妙手 ERP Chrome 插件采集系统

Chrome MV3 扩展（WXT + Vue3）负责浏览器内采集与 ERP 页面增强：EchoTik / FastMoss 榜单与店铺抓取、TikTok 页面妙手采集、选品与商机提报，以及妙手编辑页注入工具（SKU 批量替换、商品本地化翻译）。远程 FastAPI 服务负责任务、数据持久化与跨账号查询。**当前远程端使用 SQLite**（MVP 阶段，后续可平滑迁移 PostgreSQL）。

当前版本：插件 `0.3.0`，服务端 API `1.0.0`。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [MVP 实施规范](docs/EchoTik_Miaoshou_Chrome_Extension_MVP_Implementation.md) | 端到端场景、数据模型与验收矩阵（早期 Side Panel 形态，管理台现状以本 README 为准） |
| [EchoTik 接口映射](docs/adapters/echotik-mapping.md) | 接口文档 → 适配器字段与代码 |
| [妙手 API 对照](docs/adapters/miaoshou-api-mapping.md) | 开放平台 AppKey 签名 + 登录态内部接口映射 |
| [选品双表设计](docs/superpowers/specs/2026-11-24-selection-two-tables-design.md) | 候选商品与深度验证信号 |
| [商机提报设计](docs/superpowers/specs/2026-11-26-miaoshou-opportunity-submit-design.md) | 商机聚类、商品匹配与提报 |
| [SKU 批量替换设计](docs/superpowers/specs/2026-11-26-miaoshou-sku-rename-design.md) | 妙手编辑页注入映射替换 |
| [商品本地化设计](docs/superpowers/specs/2026-11-28-miaoshou-product-localization-design.md) | 标题 / 描述 / SKU 中西翻译与写回 |
| [部署流程](deploy/README.md) | 生产环境发布、配置与回滚 |

## 目录结构

```text
├── extension/                  # Chrome MV3 扩展（WXT + TypeScript + Vue3）
│   ├── src/entrypoints/        # background / 管理台 manager / popup / 各站点 content scripts
│   │   └── manager/pages/      # 14 个管理台页面（概览/选品/商机提报/榜单/店铺/定价/…）
│   ├── src/modules/            # api、storage、echotik、fastmoss、ranking、market、miaoshou、
│   │                           # opportunity、llm、runner、challenge、tiktok、pricing、debug
│   ├── src/shared/             # 合约类型、消息协议、常量
│   └── tests/                  # Vitest 单测（34 个文件）
├── server/                     # 远程 REST API（FastAPI + SQLAlchemy + SQLite）
│   ├── app/                    # api / models / services
│   ├── scripts/                # init_db / seed_demo
│   └── tests/                  # pytest（129 用例）
├── docs/
│   ├── echoTik_interface/      # EchoTik 接口文档（契约来源，勿改）
│   ├── fastmoss_interface/     # FastMoss 榜单/详情接口记录
│   ├── examples/               # 接口真实响应示例
│   ├── adapters/               # 接口 → 代码映射
│   └── superpowers/specs/      # 各模块设计方案
└── deploy/                     # 生产发布脚本与 systemd 配置
```

## 快速启动

### 1. 远程服务（默认 SQLite，端口 8000）

```bash
cd server
uv venv .venv && uv pip install --python .venv/bin/python -r requirements.txt
.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000
# 可选演示数据：.venv/bin/python scripts/seed_demo.py
```

测试：`.venv/bin/python -m pytest`（129 passed）

启动时自动建表（幂等），并按 `SELECTION_QUEUE_HOUR`（默认 8 点）/ `SELECTION_QUEUE_TZ`（默认 `Asia/Shanghai`）为活跃客户端生成当日选品队列。

### 2. Chrome 扩展

```bash
cd extension
npm install
npm run build        # 产出 .output/chrome-mv3
```

Chrome → `chrome://extensions` → 开发者模式 → 加载已解压的扩展程序 → 选择 `extension/.output/chrome-mv3`。
点击工具栏图标打开「管理台」独立窗口；「设置 → 远程地址」默认 `http://localhost:8000`。

测试：`npm test`（Vitest）｜类型检查：`npm run typecheck`

## 功能地图

状态说明：✅ 已完成并有自动化验证 ｜ 🟡 已实现，待真实站点/真实账号校准 ｜ ⛔ 未开始

### 管理台（独立窗口，14 页）

| 页面 | 能力 | 状态 |
| --- | --- | --- |
| 概览 | KPI（今日发现/新增/待 ERP/成功/失败/同步队列）、当前执行、页面环境探测、快捷操作、异常条 | ✅ |
| 选品（管理员） | 一键全流程：商机中心同步 → 活跃类目计划 → FastMoss 四榜采集 → 详情深度验证 → 当日队列；对标店铺并入候选池，P0/P1/P2 查看 | ✅ |
| 跨类目选品（管理员） | 按 FastMoss 一级类目抓近 7 天跨境新品 → 价格/大件硬门槛 → 本地 LLM 判断轻小件与 7 类家居场景 → 写入跨类目池（场景/类目/分数/关键词筛选）；可勾选池内商品批量创建 ERP 抓取任务 | ✅ |
| 商机提报（管理员） | 妙手商机 → 方向簇聚类与优先级 → 本店在线商品匹配 → LLM 打分 → 逐条提报；支持试运行、断点续跑、结果导出 | ✅ |
| 榜单采集 | EchoTik / FastMoss 榜单抓取、类目级联、站点同步、快照上传 | ✅ / 🟡 |
| 店铺抓取 | FastMoss 店铺商品全量抓取（销售额/销量/上架时间排序），快照可查看、重抓、建 ERP 批次 | ✅ |
| 店铺库 | FastMoss 店铺类型（跨境/本土/全托管）本地缓存 + 服务端持久化，支持手动补充与商品→店铺映射 | ✅ |
| 历史榜单 | 快照筛选、跨客户端查看（管理员）、多快照合并建批 | ✅ |
| 商品列表 | 服务端商品数据筛选（关键词/渠道/站点/入库时间/批次）+ 排序分页 + CSV 导出 + 单件采集 | ✅ |
| 定价 | MX POP 计费重量校验、跨境直邮正/逆向报价、本地发货报价（插件内置计算，服务端提供同公式 API 与网页） | ✅ |
| SKU 词库 | 沉淀编辑页翻译产生的「维度 / 原值 / 译文」，支持搜索与 TS 词典导出 | ✅ |
| 任务 | 批次列表与详情、勾选多个批次排队依次执行、暂停/停止/重试、失败证据 | ✅ |
| 日志 | attempt 证据筛选与展开 | ✅ |
| 设置 | 客户端信息、EchoTik/TikTok/妙手环境、执行参数、妙手开放平台配置、商机中心同步、缓存清理与诊断导出 | ✅ |

选品、跨类目选品、商机提报仅管理员可见；普通账号只能读取自身数据。

### 榜单与批次

| 能力 | 状态 | 位置 |
| --- | --- | --- |
| 三榜单（热销/热推/新品）+ 商品库抓取、类目三级级联、排序维度按变体收敛 | ✅ | [adapter.ts](extension/src/modules/echotik/adapter.ts)、[RankingCollector.vue](extension/src/entrypoints/manager/pages/RankingCollector.vue) |
| 分页抓取 + 每页随机 2–5 秒限速 + 取消 | ✅ | [adapter.ts](extension/src/modules/echotik/adapter.ts) |
| 会员/访客权限限制识别，保留已抓数据并以 `PERMISSION_LIMIT` 结束（PARTIAL） | ✅ | [adapter.ts](extension/src/modules/echotik/adapter.ts)、[echotik-main.content.ts](extension/src/entrypoints/echotik-main.content.ts) |
| 快照明细上传、快照历史/筛选、按来源隔离的预设 | ✅ | [background.ts](extension/src/entrypoints/background.ts)、[RankingCollector.vue](extension/src/entrypoints/manager/pages/RankingCollector.vue) |
| 国家/站点以 FastMoss 或 EchoTik 页面顶部选择器为唯一真值；进入、切源及采集前自动同步 | ✅ | [RankingCollector.vue](extension/src/entrypoints/manager/pages/RankingCollector.vue)、对应 content script |
| FastMoss 销量/热推/新品/带货视频榜（页面请求模板回放）、店铺全量抓取、相似商品补采 | 🟡 | [fastmoss](extension/src/modules/fastmoss)、真实站点会话校准 |
| 从快照/商品列表建批、幂等键、单客户端单活跃批次约束 | ✅ | [batch_service.py](server/app/services/batch_service.py) |
| 启动/暂停/停止/失败重试，**CANCELLED 可重新开始** | ✅ | [batch_service.py](server/app/services/batch_service.py)、[BatchTasks.vue](extension/src/entrypoints/manager/pages/BatchTasks.vue) |
| 租约领取（lease_token/幂等键）、批量跳过重复、`maybe_finalize_batch` 收敛 | ✅ | [lease_service.py](server/app/services/lease_service.py) |
| 去重：已采集商品不再开 TikTok 页，任务标 `SKIPPED` +「重复抓取」，支持单条重新抓取 | ✅ | [lease_service.py](server/app/services/lease_service.py)、[BatchTasks.vue](extension/src/entrypoints/manager/pages/BatchTasks.vue) |
| 多批次排队执行（关闭管理台仍继续）、批次详情跳商品列表 | ✅ | [BatchTasks.vue](extension/src/entrypoints/manager/pages/BatchTasks.vue) |
| 管理员跨账号只读：批次、商品、历史榜单显示所属客户端 | ✅ | [routes_admin.py](server/app/api/routes_admin.py) |

### 页面注入（content scripts / 注入脚本）

| 页面 | 能力 | 状态 |
| --- | --- | --- |
| TikTok 商品页 | 妙手「采集此商品」按钮适配、单商品状态机、地区不可用自动暂停 | ✅ |
| TikTok 商品页 | 验证/访问限制识别与人工介入恢复 | 🟡 |
| 妙手 ERP 商品编辑页 | SKU 批量替换：JSON 映射、命中预览、撤销 | ✅ |
| 妙手 ERP 商品编辑页 | 本地化翻译：标题/描述/SKU 中文 ↔ es-MX，预览后写回 | 🟡 翻译已实测，写回待验证 |
| 任意网页（管理员） | 图片右上角角标：FastMoss 图搜 / 1688 以图搜图 | ✅ |
| EchoTik / TikTok | 浮动快捷入口（扇形菜单、进度环、拖拽吸附、悬停收起） | ✅ |
| 妙手 ERP | 同源请求桥：background 注入页面执行 fetch，复用登录 Cookie | ✅ |

妙手采集成功确认仍保持 `UNKNOWN`：点击成功不等于 ERP 入库成功，不做无人值守的批量导入声明。

### 服务端能力

| 能力 | 状态 | 位置 |
| --- | --- | --- |
| 客户端注册、激活码认证、单设备会话 | ✅ | [routes_auth.py](server/app/api/routes_auth.py)、[auth_service.py](server/app/services/auth_service.py) |
| 榜单快照 / 批次 / 任务 / attempt、租约与幂等 | ✅ | [routes_batches.py](server/app/api/routes_batches.py)、[lease_service.py](server/app/services/lease_service.py) |
| 选品队列生成 + 每日定时调度 | ✅ | [selection_service.py](server/app/services/selection_service.py)、[scheduler.py](server/app/services/scheduler.py) |
| 跨类目选品池（入池/筛选/移出） | ✅ | [routes_cross_category.py](server/app/api/routes_cross_category.py) |
| 店铺库持久化与商品→店铺类型映射 | ✅ | [routes_shop_library.py](server/app/api/routes_shop_library.py) |
| 商机提报台账、店铺同步状态、业务配置服务端化 | ✅ | [routes_client_data.py](server/app/api/routes_client_data.py) |
| 商机中心快照（热词/高潜力/热销）上报与查询 | ✅ | [routes_market.py](server/app/api/routes_market.py)、[market_service.py](server/app/services/market_service.py) |
| 图片归档与预览页 | ✅ | [routes_images.py](server/app/api/routes_images.py) |
| MX POP 定价 API、`/pricing` 网页与静态资源 | ✅ | [routes_pricing.py](server/app/api/routes_pricing.py)、[pricing_service.py](server/app/services/pricing_service.py) |
| 插件版本门禁（`X-Client-Version` → 426）与 `/v1/plugin-update` | ✅ | [main.py](server/app/main.py) |
| 打包发布 / PostgreSQL 迁移 / 多客户端压测 | ⛔ | 见 [deploy/README.md](deploy/README.md) |

### 本地 LLM（Ollama）

| 能力 | 状态 |
| --- | --- |
| 原生协议 `/api/chat`、`/api/embed`（默认 `bge-m3`），支持模型自动选择 | ✅ |
| 跨类目选品：硬门槛 + 单提示词判断轻小件与场景挂靠 | ✅ |
| 商机匹配：向量召回 + 分批打分 + 二段复核（v7 提示词，419 条真实提报记录校准） | ✅ |
| 默认本机 27B（`qwen3.8:27b-mlx`），未安装时回退配置模型 | ✅ |

### 工程与验证

| 项 | 现状 |
| --- | --- |
| 服务端 | FastAPI + SQLAlchemy + SQLite，pytest 129 项通过 |
| 扩展 | WXT + Vue3 + TS，Vitest 340 项 / 34 文件通过，`tsc --noEmit`、`wxt build` |
| 发布 | [deploy/update.sh](deploy/update.sh) 先跑服务端测试与插件类型检查，再构建同步并验证健康检查 |
| SW 重启后 reconcile 检查点恢复 | 🟡 逻辑已实现，待真机长跑验证 |

## 已知限制与待办

### P0（阻塞端到端验收）

- **妙手最终成功确认**：点击「采集此商品」成功不等于 ERP 入库成功，无授权回执时结果保持 `UNKNOWN`，需补回执核对或人工确认入口。
- **持续兼容妙手页面改版**：采集按钮、编辑页工具栏、SKU 面板均为 DOM 锚点注入，选择器失效时按调试日志回补。
- **验证 challenge 误判**：隐藏 captcha 容器已按可见性过滤（写入 `last_probe_evidence`），需真机确认 `runner_stage` 能进入 `PAGE_READY/SUBMITTING`。

### P1

- 商品本地化「应用翻译」写回真机验证（提取与翻译链路已实测）。
- 商机提报真实账号长跑校准，沉淀平台拒绝原因与匹配阈值。
- FastMoss 站点会话与接口漂移跟踪（榜单请求模板、店铺详情、图搜）。
- 任务详情 UI 展示 attempt `evidence`（当前仅落库）。
- `WAITING_VERIFICATION` 人工完成后的自动继续真机验证。

### P2

- 扩展打包上架（CRX/商店）、多客户端并发压测、PostgreSQL 迁移。
- 图片本地化、批量翻译与类目/属性模板翻译。

## 开发提示

- 修改扩展后必须在 `chrome://extensions` 点「重新加载」，解包扩展不会自动热更新。
- 提交前跑：`cd server && .venv/bin/python -m pytest`；`cd extension && npm test && npm run typecheck`。
- 生产发布走 `./deploy/update.sh`（跳过本地测试用 `--skip-tests`），数据库不随代码同步。
- 通过 SSH 推送仓库：`git@github.com:naryn/echoTik2Miaoshou.git`。
