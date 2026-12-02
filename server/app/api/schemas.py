"""API 请求/响应模型（Pydantic v2）与 ORM 序列化辅助。"""

from datetime import datetime, timezone
from typing import Annotated

from pydantic import AfterValidator, BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import ALLOWED_SOURCE_PLATFORMS, DEFAULT_SOURCE_PLATFORM
from app.models import (
    CandidateProduct,
    Category,
    CollectedImage,
    CollectionAttempt,
    CollectionBatch,
    CollectionTask,
    CollectorClient,
    ClientSetting,
    CrossCategoryCandidate,
    MarketHighPotentialItem,
    MarketHotProductItem,
    MarketKeywordItem,
    MarketSnapshot,
    OpportunitySubmission,
    Product,
    ProductSignal,
    RankEntry,
    RankingPreset,
    RankSnapshot,
    ShopLibrary,
    ShopSyncStateRecord,
    TaskEvent,
    WatchlistShop,
)


def dt(value: datetime | None) -> str | None:
    """序列化 UTC 时间为带时区标记的 ISO8601 字符串。

    数据库统一存 naive UTC，这里补上 +00:00，避免浏览器把 UTC 时间
    当成本地时间解析，导致管理台时间少 8 小时。
    """
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _validate_source_platform(value: str) -> str:
    """校验榜单数据来源平台白名单（ECHOTIK / FASTMOSS），非法值返回 422。"""
    normalized = value.strip().upper()
    if normalized not in ALLOWED_SOURCE_PLATFORMS:
        raise ValueError(
            f"source_platform 仅支持 {sorted(ALLOWED_SOURCE_PLATFORMS)}，收到 {value!r}"
        )
    return normalized


# 榜单数据来源平台类型（区别于 Product.platform 的电商平台字段）
SourcePlatform = Annotated[str, AfterValidator(_validate_source_platform)]


# ---------- 请求模型 ----------


class RegisterRequest(BaseModel):
    """客户端注册请求。"""

    install_id: str = Field(min_length=1, max_length=64)
    display_name: str = Field(default="", max_length=128)
    extension_version: str = Field(default="", max_length=32)


class HeartbeatRequest(BaseModel):
    """客户端心跳请求。"""

    browser_state: str | None = None
    active_batch_id: str | None = None
    active_task_id: str | None = None
    sync_pending_count: int = 0


class AuthLoginRequest(BaseModel):
    """设备登录请求：device_id 为浏览器扩展安装实例标识（单设备登录校验）。"""

    device_id: str = Field(min_length=1, max_length=64)


class SnapshotCreateRequest(BaseModel):
    """榜单快照创建请求（request_id 幂等）。"""

    request_id: str = Field(min_length=1, max_length=64)
    source_platform: SourcePlatform = Field(default=DEFAULT_SOURCE_PLATFORM, max_length=16)
    region: str = Field(min_length=1, max_length=16)
    ranking_type: str = Field(min_length=1, max_length=32)
    ranking_variant: str | None = None
    category_id: str | None = None
    period_start: str | None = None
    period_end: str | None = None
    filter_json: dict | None = None
    # 类目驱动采集口径：FastMoss 二级 cid + 三级名称过滤
    date_type: int = -1
    d_type: int = 28
    l1_cid: str | None = Field(default=None, max_length=64)
    l2_cid: str | None = Field(default=None, max_length=64)
    category_level: int | None = Field(default=None, ge=1, le=3)
    category_name: str = Field(default="", max_length=256)


class RankingPresetUpsertRequest(BaseModel):
    """创建或按名称覆盖账号及渠道隔离的榜单筛选预设。"""

    name: str = Field(min_length=1, max_length=128)
    source_platform: SourcePlatform = Field(default=DEFAULT_SOURCE_PLATFORM, max_length=16)
    query_json: dict


class EntryItem(BaseModel):
    """榜单明细条目。"""

    external_product_id: str | None = None
    platform: str | None = None
    region: str | None = None
    title: str | None = None
    shop_id: str | None = None
    shop_name: str | None = None
    image_url: str | None = None
    detail_url: str | None = None
    rank_position: int | None = None
    sales: int | None = None
    gmv: float | None = None
    metrics_json: dict | None = None
    raw_excerpt: dict | None = None


class EntriesUpsertRequest(BaseModel):
    """榜单明细批量上传（每批 ≤200 条）。"""

    entries: list[EntryItem] = Field(max_length=200)


class FinishSnapshotRequest(BaseModel):
    """快照完成标记：COMPLETED / PARTIAL / FAILED。"""

    status: str


class BatchCreateRequest(BaseModel):
    """采集批次创建请求（idempotency_key 幂等）。"""

    idempotency_key: str = Field(min_length=1, max_length=64)
    # 无快照时使用；带 snapshot_id 时以快照的 source_platform 为准
    source_platform: SourcePlatform = Field(default=DEFAULT_SOURCE_PLATFORM, max_length=16)
    snapshot_id: str | None = None
    product_ids: list[str] | None = None
    exclude_already_successful: bool = False
    interval_seconds: dict | None = None
    config: dict | None = None
    force: bool = False
    # 强制重抓：批次任务跳过「已采集去重」（用于单商品手动测试 ERP 采集）
    recollect: bool = False


class RetryFailedRequest(BaseModel):
    """失败补采批次创建请求。"""

    idempotency_key: str = Field(min_length=1, max_length=64)
    statuses: list[str] | None = None
    force: bool = False


class ClaimRequest(BaseModel):
    """任务领取请求（request_id 幂等）。"""

    batch_id: str
    request_id: str = Field(min_length=1, max_length=64)
    client_id: str | None = None


class TaskHeartbeatRequest(BaseModel):
    """任务租约心跳请求。"""

    lease_token: str
    stage: str | None = None


class TaskEventRequest(BaseModel):
    """任务事件上报（event_id 幂等）。"""

    event_id: str = Field(min_length=1, max_length=64)
    batch_id: str
    task_id: str | None = None
    event_type: str = Field(min_length=1, max_length=64)
    payload: dict | None = None
    occurred_at: datetime | None = None


class ResultSubmitRequest(BaseModel):
    """任务最终结果提交（attempt_id 幂等）。"""

    attempt_id: str
    lease_token: str | None = None
    result: str
    error_code: str | None = None
    evidence: dict | None = None
    elapsed_ms: int | None = None


class CrossBorderPricingRequest(BaseModel):
    """MX POP 跨境直邮正向定价参数。百分比字段均使用 0–100 的输入口径。"""

    product_cost_rmb: float = Field(ge=0, description="单件商品成本，人民币")
    domestic_extra_cost_rmb: float = Field(default=2, ge=0, description="单件境内附加成本，人民币")
    mxn_per_rmb: float = Field(default=2.78, gt=0, description="汇率：1 RMB 对应多少 MXN")
    quantity: int = Field(default=1, ge=1, le=100, description="每单商品件数")
    unit_chargeable_weight_kg: float = Field(gt=0, le=30, description="单件计费重量，kg")
    target_net_margin_pct: float = Field(default=20, ge=0, lt=90, description="目标净利率，百分比")
    merchant_discount_pct: float = Field(default=50, ge=0, lt=90, description="商家折扣率，百分比")
    new_customer_discount_pct: float = Field(default=0, ge=0, lt=90, description="新客折扣率，百分比")
    affiliate_commission_pct: float = Field(default=0, ge=0, lt=90, description="达人佣金率，百分比")
    advertising_pct: float = Field(default=0, ge=0, lt=90, description="预计广告投入率，百分比")
    buyer_shipping_paid_per_item_mxn: float = Field(default=50, ge=0, description="买家预计多付运费，用于上新原价参考")
    gift_weight_kg: float = Field(default=0, ge=0, le=30, description="赠品总重量，kg；0 表示无赠品，仅计入物流重量")
    gift_cost_rmb: float = Field(default=0, ge=0, description="赠品采购成本合计（RMB，整单），仅计入固定成本")


class ReverseCostRequest(BaseModel):
    """已知折后售价时，反推可承受商品成本。"""

    sale_price_mxn: float = Field(gt=0)
    quantity: int = Field(default=1, ge=1, le=100)
    unit_chargeable_weight_kg: float = Field(gt=0, le=30)
    target_net_margin_pct: float = Field(default=10, ge=0, lt=90)
    merchant_discount_pct: float = Field(default=50, ge=0, lt=90)
    new_customer_discount_pct: float = Field(default=0, ge=0, lt=90)
    affiliate_commission_pct: float = Field(default=10, ge=0, lt=90)
    advertising_pct: float = Field(default=0, ge=0, lt=90)
    mxn_per_rmb: float = Field(default=2.78, gt=0)


class ChargeableWeightRequest(BaseModel):
    length_cm: float = Field(ge=0)
    width_cm: float = Field(ge=0)
    height_cm: float = Field(ge=0)
    actual_weight_kg: float = Field(gt=0)


class CollectedImageCreateRequest(BaseModel):
    """插件图片收集请求：图片字节以 base64 上传（不含 data URI 前缀）。"""

    content_base64: str = Field(min_length=1)
    source_url: str = Field(default="", max_length=4096)
    product_id: str | None = Field(default=None, max_length=64)
    title: str = Field(default="", max_length=512)
    region: str = Field(default="", max_length=16)
    source_platform: SourcePlatform = Field(default=DEFAULT_SOURCE_PLATFORM, max_length=16)


class WatchlistShopCreateRequest(BaseModel):
    """对标/目标店铺创建请求。"""

    fastmoss_shop_id: str = Field(min_length=1, max_length=128)
    shop_name: str = Field(default="", max_length=256)
    shop_type: str = Field(default="BENCHMARK", pattern="^(BENCHMARK|TARGET)$")
    region: str = Field(default="", max_length=16)
    seller_type: int = Field(default=2, ge=1, le=2)


class ShopLibraryItemIn(BaseModel):
    """店铺库单条写入（扩展本地缓存同步到服务端）。"""

    shop_id: str = Field(min_length=1, max_length=128)
    shop_name: str = Field(default="", max_length=256)
    shop_avatar: str = Field(default="", max_length=1024)
    region: str = Field(default="", max_length=16)
    seller_type: int = Field(default=0, ge=0, le=3)
    source: str = Field(default="fastmoss", pattern="^(fastmoss|watchlist)$")


class ShopLibraryBatchRequest(BaseModel):
    """店铺库批量 upsert 请求（单批上限 500 条）。"""

    items: list[ShopLibraryItemIn] = Field(default_factory=list, max_length=500)


class OpportunitySubmissionIn(BaseModel):
    """商机提报台账单条写入。"""

    submission_id: str = Field(min_length=1, max_length=256)
    opportunity_id: str = Field(default="", max_length=128)
    platform_item_id: str = Field(default="", max_length=128)
    shop_id: int = 0
    status: str = Field(default="", max_length=32)
    reason: str = ""
    score: float = 0
    title: str = ""
    at: int = 0
    dry_run: bool = False


class OpportunitySubmissionBatchRequest(BaseModel):
    """提报台账批量 upsert（单批上限 500 条）。"""

    items: list[OpportunitySubmissionIn] = Field(default_factory=list, max_length=500)


class ShopSyncStateIn(BaseModel):
    """店铺商品同步状态写入。"""

    shop_id: str = Field(min_length=1, max_length=64)
    last_sync_at: int | None = None
    total: int = 0
    status_counts: dict[str, int] = Field(default_factory=dict)


class ShopSyncStateBatchRequest(BaseModel):
    """店铺同步状态批量 upsert（单批上限 1000 条）。"""

    items: list[ShopSyncStateIn] = Field(default_factory=list, max_length=1000)


class ClientSettingPutRequest(BaseModel):
    """客户端业务配置/运行状态写入（JSON 值，null 表示清空）。"""

    value: dict | None = None


class SignalUpsertRequest(BaseModel):
    """商品深度验证信号入库请求（详情页抓取上报）。"""

    external_product_id: str = Field(min_length=1, max_length=64)
    region: str = Field(min_length=1, max_length=16)
    platform: str = Field(default="tiktok", max_length=16)
    seven_day_sales: float | str | None = None
    product_card_share: float | str | None = None
    sold_count_inc_rate: float | str | None = None
    author_count: int | None = None
    top1_author_share: float | str | None = None
    top3_author_share: float | str | None = None
    comment_growth: float | str | None = None
    author_adoption_growth: float | str | None = None
    sales_series: list[float] | None = None
    raw_excerpt: dict | None = None


class QueueGenerateRequest(BaseModel):
    """每日队列生成请求。"""

    queue_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    p0_limit: int | None = Field(default=None, ge=1, le=100)


# ---------- 跨类目选品池 ----------


class CrossCategoryPoolItemIn(BaseModel):
    """跨类目池单条入池数据（LLM 判定通过的轻小件）。"""

    external_product_id: str = Field(min_length=1, max_length=64)
    region: str = Field(default="MX", max_length=16)
    title: str = Field(default="", max_length=512)
    shop_id: str = Field(default="", max_length=64)
    shop_name: str = Field(default="", max_length=256)
    image_url: str = Field(default="", max_length=1024)
    detail_url: str = Field(default="", max_length=1024)
    source_category_id: str = Field(default="", max_length=64)
    source_category_name: str = Field(default="", max_length=128)
    product_category: str = Field(default="", max_length=512)
    scenes: list[str] = Field(default_factory=list, max_length=7)
    light_small: bool = True
    score: int = Field(default=0, ge=0, le=100)
    reason: str = Field(default="", max_length=256)
    price: float | None = None
    sales: int | None = None
    rank_position: int | None = None
    snapshot_id: str | None = Field(default=None, max_length=64)


class CrossCategoryPoolUpsertRequest(BaseModel):
    """跨类目池批量入池（单批上限 200 条）。"""

    items: list[CrossCategoryPoolItemIn] = Field(default_factory=list, max_length=200)


# ---------- 商机中心（热词 / 高潜力商品 / 热销商品） ----------


class MarketKeywordItemIn(BaseModel):
    """商机中心热词条目上报（opportunity_type=201）。"""

    lead_id: str = Field(min_length=1, max_length=128)
    keyword: str = Field(default="", max_length=512)
    list_kind: str = Field(default="hot", pattern="^(hot|undiscovered)$")
    search_volume: int | float | str | None = None
    search_volume_display: str = Field(default="", max_length=32)
    search_volume_ring_ratio: str | None = Field(default=None, max_length=32)
    online_products: int | float | str | None = None
    online_products_display: str = Field(default="", max_length=32)
    level1_cate_name: str = Field(default="", max_length=256)
    level2_cate_name: str = Field(default="", max_length=256)
    level3_cate_name: str = Field(default="", max_length=256)
    lead_source: str = Field(default="", max_length=64)
    is_new_product: bool = False
    rank_position: int | None = Field(default=None, ge=0)
    heat_precision: str = Field(default="exact", max_length=16)
    raw_excerpt: dict | None = None


class MarketHighPotentialItemIn(BaseModel):
    """商机中心高潜力商品条目上报（opportunity_type=3）。"""

    lead_id: str = Field(min_length=1, max_length=128)
    external_product_id: str | None = Field(default=None, max_length=128)
    title: str = Field(default="", max_length=1024)
    image_url: str = Field(default="", max_length=4096)
    shop_name: str = Field(default="", max_length=256)
    price_low: float | str | None = None
    price_high: float | str | None = None
    display_price: str = Field(default="", max_length=64)
    l30d_sales_volume: int | float | str | None = None
    l30d_sales_volume_display: str = Field(default="", max_length=32)
    search_volume: int | float | str | None = None
    online_products: int | float | str | None = None
    potential_score: float | str | None = None
    gmv: float | str | None = None
    level1_cate_name: str = Field(default="", max_length=256)
    level2_cate_name: str = Field(default="", max_length=256)
    level3_cate_name: str = Field(default="", max_length=256)
    rank_position: int | None = Field(default=None, ge=0)
    raw_excerpt: dict | None = None


class MarketHotProductItemIn(BaseModel):
    """商机中心热销商品卡片上报（opportunity_type=202）。"""

    lead_id: str = Field(min_length=1, max_length=128)
    external_product_id: str | None = Field(default=None, max_length=128)
    title: str = Field(default="", max_length=1024)
    image_url: str = Field(default="", max_length=4096)
    shop_name: str = Field(default="", max_length=256)
    price: float | str | None = None
    display_price: str = Field(default="", max_length=64)
    sales: int | float | str | None = None
    sales_display: str = Field(default="", max_length=32)
    search_volume: int | float | str | None = None
    online_products: int | float | str | None = None
    level1_cate_name: str = Field(default="", max_length=256)
    level2_cate_name: str = Field(default="", max_length=256)
    level3_cate_name: str = Field(default="", max_length=256)
    keyword: str = Field(default="", max_length=512)
    lead_source: str = Field(default="", max_length=64)
    rank_position: int | None = Field(default=None, ge=0)
    raw_excerpt: dict | None = None


class MarketSnapshotCreateRequest(BaseModel):
    """商机中心一次同步上报：热词 + 高潜力商品 + 热销商品共用一份快照。"""

    request_id: str | None = Field(default=None, max_length=64)
    region: str = Field(default="MX", min_length=1, max_length=16)
    source_url: str = Field(default="", max_length=4096)
    captured_at: datetime | None = None
    is_complete: bool = True
    warnings: list[str] = Field(default_factory=list)
    keywords: list[MarketKeywordItemIn] = Field(default_factory=list)
    high_potential: list[MarketHighPotentialItemIn] = Field(default_factory=list)
    hot_products: list[MarketHotProductItemIn] = Field(default_factory=list)


# ---------- 类目映射 / 榜单选品 v3 ----------


class FastMossCategoryItemIn(BaseModel):
    """FastMoss 类目树条目（接口只有一级/二级 c_code）。"""

    c_code: str = Field(min_length=1, max_length=64)
    c_name: str = Field(min_length=1, max_length=256)
    parent_cid: str | None = Field(default=None, max_length=64)
    level: int | None = Field(default=None, ge=1, le=3)


class FastMossCategorySyncRequest(BaseModel):
    """同步某站点 FastMoss 类目树。"""

    region: str = Field(default="MX", min_length=1, max_length=16)
    categories: list[FastMossCategoryItemIn] = Field(max_length=1000)


class TkCategoryGroupIn(BaseModel):
    """TK 三级类目分组（用于映射与采集计划）。"""

    level1_cate_name: str = Field(default="", max_length=256)
    level2_cate_name: str = Field(default="", max_length=256)
    level3_cate_name: str = Field(default="", max_length=256)


class CategoryMappingBuildRequest(BaseModel):
    """批量生成 TK → FastMoss 映射；不传 groups 时从最新商机中心快照推导。"""

    region: str = Field(default="MX", min_length=1, max_length=16)
    top_n: int = Field(default=15, ge=1, le=50)
    groups: list[TkCategoryGroupIn] | None = None


class CategoryManualMappingRequest(BaseModel):
    """人工指定映射（优先级高于自动匹配）。"""

    region: str = Field(default="MX", min_length=1, max_length=16)
    level1_cate_name: str = Field(default="", max_length=256)
    level2_cate_name: str = Field(default="", max_length=256)
    level3_cate_name: str = Field(default="", max_length=256)
    fastmoss_l1_cid: str | None = Field(default=None, max_length=64)
    fastmoss_l2_cid: str | None = Field(default=None, max_length=64)


class RankCategoryPlanRequest(BaseModel):
    """榜单类目采集计划请求。"""

    region: str = Field(default="MX", min_length=1, max_length=16)
    top_n: int = Field(default=15, ge=1, le=50)


class RankQueueGenerateRequest(BaseModel):
    """榜单选品表生成请求（v3）。"""

    queue_date: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")
    region: str = Field(default="MX", min_length=1, max_length=16)
    top_n: int = Field(default=15, ge=1, le=50)
    p0_limit: int = Field(default=15, ge=1, le=50)
    p0_min: int = Field(default=5, ge=0, le=50)
    force: bool = False


# ---------- 序列化 ----------


def client_out(c: CollectorClient, include_token: bool = False) -> dict:
    """序列化客户端信息；token 仅在注册响应中下发。"""
    data = {
        "client_id": c.client_id,
        "display_name": c.display_name,
        "install_id": c.install_id,
        "status": c.status,
        "registered_at": dt(c.registered_at),
        "last_seen_at": dt(c.last_seen_at),
        "extension_version": c.extension_version,
    }
    if include_token:
        data["client_token"] = c.client_token
    return data


def product_out(p: Product) -> dict:
    """序列化商品主数据。"""
    return {
        "id": p.id,
        "platform": p.platform,
        "region": p.region,
        "external_product_id": p.external_product_id,
        "title": p.title,
        "shop_id": p.shop_id,
        "shop_name": p.shop_name,
        "seller_type": p.seller_type,
        "image_url": p.image_url,
        "detail_url": p.detail_url,
        "first_seen_at": dt(p.first_seen_at),
        "last_seen_at": dt(p.last_seen_at),
        "raw_excerpt": p.raw_excerpt,
    }


def _resolve_top_category_name(db: Session, source: str, region: str, external_id: str | None) -> str | None:
    """递归向上找一级分类名（level=1 或 parent_id 为空）。找不到返回 None。"""
    if not external_id:
        return None
    current_external = external_id
    while True:
        node = db.execute(
            select(Category).where(
                Category.source == source.lower(),
                Category.region == region,
                Category.external_category_id == current_external,
            )
        ).scalar_one_or_none()
        if node is None:
            return None
        if not node.parent_id or node.level == 1:
            return node.name or node.external_category_id
        current_external = node.parent_id


def _category_name_from_filters(s: RankSnapshot) -> str | None:
    """读取插件创建快照时写入 filter_json 的一级分类名称（旧版快照没有该字段）。"""
    filters = s.filter_json or {}
    label = filters.get("categoryLabel") or filters.get("category_label")
    return label.strip() if isinstance(label, str) and label.strip() else None


def _category_name_from_entries(db: Session, s: RankSnapshot) -> str | None:
    """兜底：从快照内任一明细的 raw_excerpt.category 取一级分类名称。

    榜单接口（热销/热推/新品）返回的 category 就是一级类目名，可直接展示；
    商品库接口返回的是末级类目名，混进“一级分类”列会造成误导，故跳过。
    """
    if s.ranking_variant == "products":
        return None
    row = db.execute(
        select(RankEntry.raw_excerpt)
        .where(RankEntry.snapshot_id == s.snapshot_id, RankEntry.raw_excerpt.is_not(None))
        .limit(1)
    ).first()
    if not row or not isinstance(row[0], dict):
        return None
    name = row[0].get("category")
    if not isinstance(name, str) or not name.strip():
        return None
    # FastMoss 的 category 是“一级 / 二级 / 三级”全路径，EchoTik 直接给一级类目名
    return name.split("/")[0].strip() or None


def snapshot_out(s: RankSnapshot, db: Session | None = None) -> dict:
    """序列化榜单快照；传 db 时顺便把 category_name（一级分类名）一并解析出来。"""
    data = {
        "snapshot_id": s.snapshot_id,
        "client_id": s.client_id,
        "source_platform": s.source_platform,
        "region": s.region,
        "ranking_type": s.ranking_type,
        "ranking_variant": s.ranking_variant,
        "category_id": s.category_id,
        "date_type": s.date_type,
        "d_type": s.d_type,
        "l1_cid": s.l1_cid,
        "l2_cid": s.l2_cid,
        "category_level": s.category_level,
        "period_start": s.period_start,
        "period_end": s.period_end,
        "capture_started_at": dt(s.capture_started_at),
        "capture_finished_at": dt(s.capture_finished_at),
        "status": s.status,
        "filter_json": s.filter_json,
        "total_entries": s.total_entries,
        "request_id": s.request_id,
    }
    if db is not None:
        # 依次尝试：快照显式类目名 → 分类表 → 插件写入的筛选标签 → 快照明细里的一级类目名。
        data["category_name"] = (
            s.category_name
            or _resolve_top_category_name(db, s.source_platform, s.region, s.category_id)
            or _category_name_from_filters(s)
            or _category_name_from_entries(db, s)
        )
    else:
        data["category_name"] = s.category_name or None
    return data


def rank_entry_out(e: RankEntry, snapshot: RankSnapshot | None = None, db: Session | None = None) -> dict:
    """序列化榜单明细（可选携带快照信息；传 db 时快照里会带 category_name）。"""
    data = {
        "id": e.id,
        "snapshot_id": e.snapshot_id,
        "product_id": e.product_id,
        "rank_position": e.rank_position,
        "sales": e.sales,
        "gmv": e.gmv,
        "metrics_json": e.metrics_json,
        "observed_at": dt(e.observed_at),
    }
    if snapshot is not None:
        data["snapshot"] = snapshot_out(snapshot, db)
    return data


def batch_out(
    b: CollectionBatch,
    summary: dict | None = None,
    snapshot: "RankSnapshot | None" = None,
    db: Session | None = None,
) -> dict:
    """序列化采集批次（可选携带聚合进度与来源榜单快照信息；传 db 时快照里会带 category_name）。"""
    data = {
        "batch_id": b.batch_id,
        "client_id": b.client_id,
        "source_platform": b.source_platform,
        "source_snapshot_id": b.source_snapshot_id,
        "parent_batch_id": b.parent_batch_id,
        "status": b.status,
        "created_at": dt(b.created_at),
        "started_at": dt(b.started_at),
        "finished_at": dt(b.finished_at),
        "config_json": b.config_json,
        "summary_json": b.summary_json,
        "idempotency_key": b.idempotency_key,
    }
    if summary is not None:
        data["summary"] = summary
    if snapshot is not None:
        data["snapshot"] = snapshot_out(snapshot, db)
    return data


def task_out(t: CollectionTask, product: Product | None = None) -> dict:
    """序列化采集任务（可选携带商品信息）。"""
    data = {
        "task_id": t.task_id,
        "batch_id": t.batch_id,
        "product_id": t.product_id,
        "status": t.status,
        "attempt_count": t.attempt_count,
        "claimed_by_client_id": t.claimed_by_client_id,
        "lease_expires_at": dt(t.lease_expires_at),
        "last_error_code": t.last_error_code,
        "created_at": dt(t.created_at),
        "updated_at": dt(t.updated_at),
    }
    if product is not None:
        data["product"] = product_out(product)
    return data


def attempt_out(a: CollectionAttempt) -> dict:
    """序列化采集尝试记录。"""
    return {
        "attempt_id": a.attempt_id,
        "task_id": a.task_id,
        "client_id": a.client_id,
        "started_at": dt(a.started_at),
        "finished_at": dt(a.finished_at),
        "stage": a.stage,
        "result": a.result,
        "evidence_json": a.evidence_json,
        "error_code": a.error_code,
        "elapsed_ms": a.elapsed_ms,
    }


def event_out(e: TaskEvent) -> dict:
    """序列化任务事件。"""
    return {
        "event_id": e.event_id,
        "task_id": e.task_id,
        "batch_id": e.batch_id,
        "client_id": e.client_id,
        "event_type": e.event_type,
        "payload_json": e.payload_json,
        "occurred_at": dt(e.occurred_at),
        "received_at": dt(e.received_at),
    }


def collected_image_out(image: CollectedImage, client_display_name: str = "") -> dict:
    """序列化已收集图片元数据（storage_path 为服务端内部路径，不对外暴露）。"""
    return {
        "image_id": image.image_id,
        "client_id": image.client_id,
        "client_display_name": client_display_name,
        "product_id": image.product_id,
        "source_url": image.source_url,
        "mime_type": image.mime_type,
        "file_size": image.file_size,
        "sha256": image.sha256,
        "title": image.title,
        "region": image.region,
        "source_platform": image.source_platform,
        "status": image.status,
        "created_at": dt(image.created_at),
    }


def watchlist_shop_out(s: WatchlistShop) -> dict:
    """序列化对标/目标店铺。"""
    return {
        "shop_id": s.shop_id,
        "client_id": s.client_id,
        "shop_type": s.shop_type,
        "fastmoss_shop_id": s.fastmoss_shop_id,
        "shop_name": s.shop_name,
        "region": s.region,
        "seller_type": s.seller_type,
        "created_at": dt(s.created_at),
    }


def opportunity_submission_out(s: OpportunitySubmission) -> dict:
    """序列化提报台账记录。"""
    return {
        "submission_id": s.submission_id,
        "opportunity_id": s.opportunity_id,
        "platform_item_id": s.platform_item_id,
        "shop_id": s.shop_id,
        "status": s.status,
        "reason": s.reason,
        "score": s.score,
        "title": s.title,
        "at": s.happened_at,
        "dry_run": s.dry_run,
    }


def shop_sync_state_out(s: ShopSyncStateRecord) -> dict:
    """序列化店铺同步状态。"""
    return {
        "shop_id": s.shop_id,
        "last_sync_at": s.last_sync_at,
        "total": s.total,
        "status_counts": s.status_counts or {},
    }


def client_setting_out(s: ClientSetting) -> dict:
    """序列化客户端业务配置。"""
    return {"key": s.setting_key, "value": s.value, "updated_at": dt(s.updated_at)}


def shop_library_out(s: ShopLibrary) -> dict:
    """序列化店铺库条目。"""
    return {
        "shop_id": s.shop_id,
        "client_id": s.client_id,
        "shop_name": s.shop_name or "",
        "shop_avatar": s.shop_avatar or "",
        "region": s.region or "",
        "seller_type": s.seller_type,
        "source": s.source,
        "created_at": dt(s.created_at),
        "updated_at": dt(s.updated_at),
    }


def product_shop_map_out(p: Product) -> dict:
    """序列化商品→店铺类型映射（供扩展预热商品店铺缓存）。"""
    return {
        "product_id": p.external_product_id,
        "shop_id": p.shop_id,
        "shop_name": p.shop_name or "",
        "region": p.region,
        "seller_type": p.seller_type,
    }


def signal_out(s: ProductSignal) -> dict:
    """序列化商品深度验证信号。"""
    return {
        "signal_id": s.signal_id,
        "client_id": s.client_id,
        "product_id": s.product_id,
        "observed_at": dt(s.observed_at),
        "sold_count_inc_rate": s.sold_count_inc_rate,
        "author_count": s.author_count,
        "top1_author_share": s.top1_author_share,
        "top3_author_share": s.top3_author_share,
        "comment_growth": s.comment_growth,
        "author_adoption_growth": s.author_adoption_growth,
        "sales_series_json": s.sales_series_json,
        "raw_excerpt": s.raw_excerpt,
    }


def candidate_out(c: CandidateProduct, product: Product | None = None) -> dict:
    """序列化候选池/队列条目（可选携带商品信息）。"""
    data = {
        "candidate_id": c.candidate_id,
        "client_id": c.client_id,
        "product_id": c.product_id,
        "source": c.source,
        "queue_date": c.queue_date,
        "tier": c.tier,
        "hard_filter": c.hard_filter_json,
        "score": c.score_json,
        "category_path": c.category_path,
        "category_match_level": c.category_match_level,
        "market_match": c.market_match_json,
        "coarse_score": c.coarse_score,
        "final_score": c.final_score,
        "backfilled": bool(c.backfilled),
        "entered_at": dt(c.entered_at),
    }
    if product is not None:
        data["product"] = product_out(product)
    return data


# ---------- 跨类目选品池序列化 ----------


def cross_category_out(c: CrossCategoryCandidate, product: Product | None = None) -> dict:
    """序列化跨类目池条目（可选携带商品信息）。"""
    data = {
        "pool_id": c.pool_id,
        "client_id": c.client_id,
        "product_id": c.product_id,
        "source_category_id": c.source_category_id,
        "source_category_name": c.source_category_name,
        "product_category": c.product_category,
        "scenes": c.scenes_json or [],
        "light_small": bool(c.light_small),
        "score": c.score,
        "reason": c.reason,
        "price": c.price,
        "sales": c.sales,
        "rank_position": c.rank_position,
        "snapshot_id": c.snapshot_id,
        "judged_at": dt(c.judged_at),
        "created_at": dt(c.created_at),
        "updated_at": dt(c.updated_at),
    }
    if product is not None:
        data["product"] = product_out(product)
    return data


# ---------- 商机中心序列化 ----------


def market_snapshot_out(s: MarketSnapshot) -> dict:
    """序列化商机中心快照元数据。"""
    return {
        "snapshot_id": s.snapshot_id,
        "client_id": s.client_id,
        "region": s.region,
        "source_url": s.source_url,
        "captured_at": dt(s.captured_at),
        "status": s.status,
        "is_complete": bool(s.is_complete),
        "keyword_count": s.keyword_count,
        "hot_keyword_count": s.hot_keyword_count,
        "undiscovered_keyword_count": s.undiscovered_keyword_count,
        "high_potential_count": s.high_potential_count,
        "hot_product_count": s.hot_product_count,
        "warnings": s.warnings_json or [],
        "request_id": s.request_id,
    }


def market_keyword_out(item: MarketKeywordItem) -> dict:
    """序列化商机中心热词条目。"""
    return {
        "id": item.id,
        "snapshot_id": item.snapshot_id,
        "lead_id": item.lead_id,
        "keyword": item.keyword,
        "keyword_norm": item.keyword_norm,
        "list_kind": item.list_kind,
        "search_volume": item.search_volume,
        "search_volume_display": item.search_volume_display,
        "search_volume_ring_ratio": item.search_volume_ring_ratio,
        "online_products": item.online_products,
        "online_products_display": item.online_products_display,
        "level1_cate_name": item.level1_cate_name,
        "level2_cate_name": item.level2_cate_name,
        "level3_cate_name": item.level3_cate_name,
        "lead_source": item.lead_source,
        "is_new_product": bool(item.is_new_product),
        "rank_position": item.rank_position,
        "heat_precision": item.heat_precision,
    }


def market_high_potential_out(item: MarketHighPotentialItem) -> dict:
    """序列化商机中心高潜力商品条目。"""
    return {
        "id": item.id,
        "snapshot_id": item.snapshot_id,
        "lead_id": item.lead_id,
        "external_product_id": item.external_product_id,
        "id_missing": bool(item.id_missing),
        "title": item.title,
        "title_norm": item.title_norm,
        "image_url": item.image_url,
        "shop_name": item.shop_name,
        "price_low": item.price_low,
        "price_high": item.price_high,
        "display_price": item.display_price,
        "l30d_sales_volume": item.l30d_sales_volume,
        "l30d_sales_volume_display": item.l30d_sales_volume_display,
        "search_volume": item.search_volume,
        "online_products": item.online_products,
        "potential_score": item.potential_score,
        "gmv": item.gmv,
        "level1_cate_name": item.level1_cate_name,
        "level2_cate_name": item.level2_cate_name,
        "level3_cate_name": item.level3_cate_name,
        "category_key": item.category_key,
        "category_level": item.category_level,
        "rank_position": item.rank_position,
    }


def market_hot_product_out(item: MarketHotProductItem) -> dict:
    """序列化商机中心热销商品卡片。"""
    return {
        "id": item.id,
        "snapshot_id": item.snapshot_id,
        "lead_id": item.lead_id,
        "external_product_id": item.external_product_id,
        "title": item.title,
        "title_norm": item.title_norm,
        "image_url": item.image_url,
        "shop_name": item.shop_name,
        "price": item.price,
        "display_price": item.display_price,
        "sales": item.sales,
        "sales_display": item.sales_display,
        "search_volume": item.search_volume,
        "online_products": item.online_products,
        "level1_cate_name": item.level1_cate_name,
        "level2_cate_name": item.level2_cate_name,
        "level3_cate_name": item.level3_cate_name,
        "keyword": item.keyword,
        "lead_source": item.lead_source,
        "rank_position": item.rank_position,
    }


def category_mapping_out(mapping) -> dict:
    """序列化 TK → FastMoss 类目映射。"""
    return {
        "id": mapping.id,
        "region": mapping.region,
        "tk_category_key": mapping.tk_category_key,
        "tk_l1_name": mapping.tk_l1_name,
        "tk_l2_name": mapping.tk_l2_name,
        "tk_l3_name": mapping.tk_l3_name,
        "fastmoss_l1_cid": mapping.fastmoss_l1_cid,
        "fastmoss_l2_cid": mapping.fastmoss_l2_cid,
        "match_level": mapping.match_level,
        "confidence": mapping.confidence,
        "status": mapping.status,
        "updated_at": dt(mapping.updated_at),
    }
