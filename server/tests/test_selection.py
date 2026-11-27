"""选品核心纯逻辑单元测试：硬过滤 / emerging / 打分 / 队列分档。"""

from datetime import datetime, timedelta, timezone

from app.services.selection_service import (
    HARD_PASS,
    HARD_REJECT,
    HARD_WEAK,
    TIER_P0,
    TIER_P1,
    TIER_P2,
    TIER_REJECTED,
    CandidateSignal,
    build_daily_queue,
    classify_tier,
    hard_filter,
    is_emerging,
    score_signal,
)
from tests.conftest import register_client
from app.models import CandidateProduct, Product


def _now() -> datetime:
    """固定「现在」，避免上架时间随真实日期漂移影响断言。"""
    return datetime(2026, 11, 13, 12, 0, 0, tzinfo=timezone.utc).replace(tzinfo=None)


def _signal(**overrides) -> CandidateSignal:
    """构造一个「全部落在保留区间」的基准信号。"""
    base = dict(
        seven_day_sales=80.0,
        product_card_share=75.0,
        sold_count_inc_rate=80.0,
        top1_author_share=30.0,
        top3_author_share=55.0,
        launch_time="2026-11-01 00:00:00",
        sales_series=[10.0, 20.0, 35.0, 50.0],
        comment_growth=5.0,
        author_adoption_growth=2.0,
        source="rank",
    )
    base.update(overrides)
    return CandidateSignal(**base)


# ---------- 硬过滤：增速 ----------


def test_seven_day_sales_below_30_is_rejected():
    assert hard_filter(_signal(seven_day_sales=29.0), _now())["status"] == HARD_REJECT


def test_product_card_share_below_60_is_rejected():
    assert hard_filter(_signal(product_card_share=59.99), _now())["status"] == HARD_REJECT


def test_detail_thresholds_at_boundary_pass():
    result = hard_filter(_signal(seven_day_sales=30.0, product_card_share=60.0), _now())
    assert result["status"] == HARD_PASS
    assert result["metrics"] == {"seven_day_sales": 30.0, "product_card_share": 60.0}


def test_growth_stale_is_rejected():
    assert hard_filter(_signal(sold_count_inc_rate=-5.0), _now())["status"] == HARD_REJECT


def test_growth_fraud_is_rejected():
    assert hard_filter(_signal(sold_count_inc_rate=600.0), _now())["status"] == HARD_REJECT


def test_growth_in_retain_range_is_pass():
    assert hard_filter(_signal(sold_count_inc_rate=80.0), _now())["status"] == HARD_PASS


def test_growth_low_band_is_weak():
    assert hard_filter(_signal(sold_count_inc_rate=5.0), _now())["status"] == HARD_WEAK


def test_growth_high_band_is_weak():
    assert hard_filter(_signal(sold_count_inc_rate=300.0), _now())["status"] == HARD_WEAK


def test_growth_missing_is_weak():
    assert hard_filter(_signal(sold_count_inc_rate=None), _now())["status"] == HARD_WEAK


# ---------- 硬过滤：TOP1 达人占比 ----------


def test_top1_share_at_limit_is_rejected():
    assert hard_filter(_signal(top1_author_share=60.0), _now())["status"] == HARD_REJECT


def test_top1_share_below_limit_is_pass():
    assert hard_filter(_signal(top1_author_share=30.0), _now())["status"] == HARD_PASS


# ---------- 硬过滤：上架时间 ----------


def test_old_listing_is_rejected():
    assert hard_filter(_signal(launch_time="2025-01-01 00:00:00"), _now())["status"] == HARD_REJECT


def test_recent_listing_is_pass():
    assert hard_filter(_signal(launch_time="2026-11-10 00:00:00"), _now())["status"] == HARD_PASS


def test_missing_launch_time_is_weak():
    assert hard_filter(_signal(launch_time=None), _now())["status"] == HARD_WEAK


# ---------- emerging 第二层校验 ----------


def test_emerging_requires_three_points_and_independent_signal():
    assert is_emerging(_signal(sales_series=[10, 20, 35], comment_growth=5.0)) is True


def test_emerging_false_without_independent_signal():
    assert is_emerging(_signal(sales_series=[10, 20, 35], comment_growth=0.0, author_adoption_growth=0.0)) is False


def test_emerging_false_with_less_than_three_points():
    assert is_emerging(_signal(sales_series=[10, 20], comment_growth=5.0)) is False


def test_emerging_false_on_non_monotonic_series():
    assert is_emerging(_signal(sales_series=[10, 30, 20], comment_growth=5.0)) is False


# ---------- 打分 ----------


def test_monotonic_growth_scores_higher_than_single_day_jump():
    steady = _signal(sales_series=[10.0, 20.0, 35.0, 50.0])
    jumpy = _signal(sales_series=[1.0, 1.0, 1.0, 60.0])  # 平铺后单日跳涨
    assert score_signal(steady, _now())["growth_quality"] > score_signal(jumpy, _now())["growth_quality"]


def test_lower_top3_share_scores_higher_dispersion():
    dispersed = _signal(top3_author_share=30.0)
    concentrated = _signal(top3_author_share=80.0)
    assert (
        score_signal(dispersed, _now())["author_dispersion"]
        > score_signal(concentrated, _now())["author_dispersion"]
    )


# ---------- 队列分档 ----------


def test_all_pass_high_score_is_p0():
    signal = _signal()
    hard = hard_filter(signal, _now())
    score = score_signal(signal, _now())
    assert classify_tier(signal, hard, score) == TIER_P0


def test_non_emerging_cannot_be_p0():
    """总分达标但缺少独立增长信号（未 emerging）时只能进 P1。"""
    signal = _signal(comment_growth=0.0, author_adoption_growth=0.0)
    hard = hard_filter(signal, _now())
    score = score_signal(signal, _now())
    assert hard["status"] == HARD_PASS
    assert score["total"] >= 70.0
    assert is_emerging(signal) is False
    assert classify_tier(signal, hard, score) == TIER_P1


def test_weak_is_p1():
    signal = _signal(sold_count_inc_rate=5.0)
    hard = hard_filter(signal, _now())
    score = score_signal(signal, _now())
    assert classify_tier(signal, hard, score) == TIER_P1


def test_reject_from_shop_is_p2():
    signal = _signal(sold_count_inc_rate=-5.0, source="shop")
    hard = hard_filter(signal, _now())
    score = score_signal(signal, _now())
    assert classify_tier(signal, hard, score) == TIER_P2


def test_reject_from_video_rank_is_p2():
    signal = _signal(sold_count_inc_rate=-5.0, source="video-rank")
    hard = hard_filter(signal, _now())
    score = score_signal(signal, _now())
    assert classify_tier(signal, hard, score) == TIER_P2


def test_reject_from_rank_is_rejected():
    signal = _signal(sold_count_inc_rate=-5.0, source="rank")
    hard = hard_filter(signal, _now())
    score = score_signal(signal, _now())
    assert classify_tier(signal, hard, score) == TIER_REJECTED


def test_build_daily_queue_caps_p0():
    signals = [_signal(launch_time=f"2026-11-{10 - i:02d} 00:00:00") for i in range(20)]
    result = build_daily_queue(signals, now=_now(), p0_limit=10)
    p0 = [r for r in result["queue"] if r["tier"] == TIER_P0]
    assert len(p0) == 10
    assert result["p0_count"] == 10
    assert all(r["backfilled"] is False for r in p0)


def test_build_daily_queue_backfills_p0_from_pass_p1():
    """P0 不足下限时，从硬指标全 PASS 的 P1 补足并标记 backfilled。"""
    emerging = [_signal(), _signal()]
    non_emerging = [
        _signal(comment_growth=0.0, author_adoption_growth=0.0, launch_time=f"2026-11-{i:02d} 00:00:00")
        for i in range(1, 6)
    ]
    result = build_daily_queue(emerging + non_emerging, now=_now(), p0_min=5)
    p0 = [r for r in result["queue"] if r["tier"] == TIER_P0]
    assert result["p0_count"] == 5
    assert len(p0) == 5
    assert len([r for r in p0 if r["backfilled"]]) == 3
    # 补位项均未通过 is_emerging
    assert all(is_emerging(r["signal"]) is False for r in p0 if r["backfilled"])


def test_build_daily_queue_never_backfills_weak_p1():
    """HARD_WEAK 的 P1 不能用于补足 P0。"""
    emerging = [_signal(), _signal()]
    weak = [_signal(sold_count_inc_rate=5.0) for _ in range(5)]
    result = build_daily_queue(emerging + weak, now=_now(), p0_min=5)
    assert result["p0_count"] == 2
    assert all(r["backfilled"] is False for r in result["queue"])


# ---------- API 集成：信号入库 / 队列生成 / 对标店铺 ----------


def _recent_date(days_ago: int) -> str:
    return (datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=days_ago)).strftime(
        "%Y-%m-%d %H:%M:%S"
    )


def _good_signal() -> dict:
    return {
        "external_product_id": "900001",
        "region": "US",
        "seven_day_sales": 80.0,
        "product_card_share": 75.0,
        "sold_count_inc_rate": 80.0,
        "author_count": 50,
        "top1_author_share": 30.0,
        "top3_author_share": 55.0,
        "comment_growth": 5.0,
        "author_adoption_growth": 2.0,
        "sales_series": [10.0, 20.0, 35.0, 50.0],
        "raw_excerpt": {"launch_time": _recent_date(5)},
    }


def test_watchlist_shop_crud_and_isolation(client):
    ctx_a = register_client(client, "install-a")
    ctx_b = register_client(client, "install-b")

    created = client.post(
        "/v1/watchlist-shops",
        json={"fastmoss_shop_id": "shop-1", "shop_name": "对标A", "shop_type": "BENCHMARK", "region": "US"},
        headers=ctx_a["headers"],
    )
    assert created.status_code == 200, created.text
    assert created.json()["data"]["seller_type"] == 2
    shop_id = created.json()["data"]["shop_id"]

    listed = client.get("/v1/watchlist-shops", headers=ctx_a["headers"]).json()["data"]["items"]
    assert len(listed) == 1 and listed[0]["fastmoss_shop_id"] == "shop-1"
    assert listed[0]["seller_type"] == 2

    # 账号隔离：B 看不到 A 的店铺，也不能删除
    assert client.get("/v1/watchlist-shops", headers=ctx_b["headers"]).json()["data"]["items"] == []
    assert client.delete(f"/v1/watchlist-shops/{shop_id}", headers=ctx_b["headers"]).status_code == 403

    assert client.delete(f"/v1/watchlist-shops/{shop_id}", headers=ctx_a["headers"]).status_code == 200


def test_signal_ingest_generate_and_list_queue(client):
    ctx = register_client(client)
    _create_rank_entry(
        client,
        ctx["headers"],
        external_product_id="900001",
        rank_position=1,
    )

    resp = client.post("/v1/selection/signals", json=_good_signal(), headers=ctx["headers"])
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["sold_count_inc_rate"] == 80.0

    gen = client.post("/v1/selection/queue/generate", json={}, headers=ctx["headers"])
    assert gen.status_code == 200, gen.text
    assert gen.json()["data"]["candidate_count"] == 1

    items = client.get("/v1/selection/queue", headers=ctx["headers"]).json()["data"]["items"]
    assert len(items) == 1
    assert items[0]["tier"] == TIER_P0
    assert items[0]["product"]["external_product_id"] == "900001"
    assert items[0]["product"]["shop_name"] == "对标店"
    assert items[0]["hard_filter"]["metrics"] == {
        "seven_day_sales": 80.0,
        "product_card_share": 75.0,
    }


def test_queue_generate_is_idempotent(client):
    ctx = register_client(client)
    client.post("/v1/selection/signals", json=_good_signal(), headers=ctx["headers"])

    first = client.post("/v1/selection/queue/generate", json={}, headers=ctx["headers"]).json()["data"]
    second = client.post("/v1/selection/queue/generate", json={}, headers=ctx["headers"]).json()["data"]
    assert first["candidate_count"] == second["candidate_count"] == 1

    items = client.get("/v1/selection/queue", headers=ctx["headers"]).json()["data"]["items"]
    assert len(items) == 1  # 重跑覆盖旧队列，不产生重复


def _create_rank_entry(
    client,
    headers: dict,
    *,
    external_product_id: str,
    rank_position: int,
    shop_id: str | None = None,
    ranking_type: str = "sale",
) -> None:
    """建一个快照并写入单条榜单明细（测试候选池/深度验证用）。"""
    import uuid

    snapshot = client.post(
        "/v1/rank-snapshots",
        json={
            "request_id": str(uuid.uuid4()),
            "region": "US",
            "ranking_type": ranking_type,
            "ranking_variant": "top-sold",
        },
        headers=headers,
    )
    assert snapshot.status_code == 200, snapshot.text
    snapshot_id = snapshot.json()["data"]["snapshot_id"]
    entry = {
        "external_product_id": external_product_id,
        "region": "US",
        "title": f"商品 {external_product_id}",
        "shop_id": shop_id,
        "shop_name": "对标店",
        "rank_position": rank_position,
        "metrics_json": {
            "sold_count_inc_rate": "80%",
            "author_count": 40,
            "launch_time": _recent_date(3),
        },
    }
    resp = client.post(
        f"/v1/rank-snapshots/{snapshot_id}/entries:upsert",
        json={"entries": [entry]},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text


def test_deep_verify_tasks_only_skip_complete_fresh_signals(client):
    ctx = register_client(client)
    _create_rank_entry(
        client, ctx["headers"], external_product_id="700001", rank_position=1
    )
    _create_rank_entry(
        client, ctx["headers"], external_product_id="700002", rank_position=2
    )

    tasks = client.get(
        "/v1/selection/deep-verify-tasks", headers=ctx["headers"]
    ).json()["data"]["items"]
    assert {t["external_product_id"] for t in tasks} == {"700001", "700002"}
    assert {t["external_product_id"]: t["best_rank"] for t in tasks} == {
        "700001": 1,
        "700002": 2,
    }

    # 只有旧评分字段、缺少两项硬指标的部分信号仍须重新验证。
    partial_signal = _good_signal()
    partial_signal["external_product_id"] = "700001"
    partial_signal.pop("seven_day_sales")
    partial_signal.pop("product_card_share")
    client.post("/v1/selection/signals", json=partial_signal, headers=ctx["headers"])
    tasks = client.get(
        "/v1/selection/deep-verify-tasks", headers=ctx["headers"]
    ).json()["data"]["items"]
    assert {t["external_product_id"] for t in tasks} == {"700001", "700002"}

    # 两项硬指标均已采集的完整新鲜信号才不再作为任务返回。
    signal = _good_signal()
    signal["external_product_id"] = "700001"
    client.post("/v1/selection/signals", json=signal, headers=ctx["headers"])

    tasks = client.get(
        "/v1/selection/deep-verify-tasks", headers=ctx["headers"]
    ).json()["data"]["items"]
    assert [t["external_product_id"] for t in tasks] == ["700002"]


def test_watchlist_shop_products_join_candidate_pool(client):
    ctx_a = register_client(client, "install-watch-a")
    ctx_b = register_client(client, "install-watch-b")

    # B 采集了店铺 shop-watch 的商品，A 尚未采集
    _create_rank_entry(
        client,
        ctx_b["headers"],
        external_product_id="710001",
        rank_position=1,
        shop_id="shop-watch",
    )
    assert client.post(
        "/v1/selection/queue/generate", json={}, headers=ctx_a["headers"]
    ).json()["data"]["candidate_count"] == 0

    # A 监控该对标店铺后，其商品并入 A 的候选池
    created = client.post(
        "/v1/watchlist-shops",
        json={
            "fastmoss_shop_id": "shop-watch",
            "shop_name": "对标 watch",
            "shop_type": "BENCHMARK",
            "region": "US",
        },
        headers=ctx_a["headers"],
    )
    assert created.status_code == 200, created.text

    gen = client.post(
        "/v1/selection/queue/generate", json={}, headers=ctx_a["headers"]
    ).json()["data"]
    assert gen["candidate_count"] == 1

    shops = client.get("/v1/watchlist-shops", headers=ctx_a["headers"]).json()["data"]["items"]
    assert shops[0]["product_count"] == 1


def test_queue_excludes_rejected_by_default(client):
    """默认队列不返回 REJECTED，仅在显式指定档位时可查询。"""
    ctx = register_client(client)
    bad = _good_signal()
    bad["external_product_id"] = "900002"
    bad["sold_count_inc_rate"] = -5.0  # 增速 <0 直接剔除
    client.post("/v1/selection/signals", json=bad, headers=ctx["headers"])
    client.post("/v1/selection/signals", json=_good_signal(), headers=ctx["headers"])
    client.post("/v1/selection/queue/generate", json={}, headers=ctx["headers"])

    items = client.get("/v1/selection/queue", headers=ctx["headers"]).json()["data"]["items"]
    assert {i["product"]["external_product_id"] for i in items} == {"900001"}

    rejected = client.get(
        "/v1/selection/queue", params={"tier": TIER_REJECTED}, headers=ctx["headers"]
    ).json()["data"]["items"]
    assert {i["product"]["external_product_id"] for i in rejected} == {"900002"}


def test_queue_defaults_to_latest_date_and_loads_more_than_sqlite_variable_limit(
    client, db_session
):
    """默认只读最新队列，且 1000+ 商品不会触发 SQLite too many SQL variables。"""
    ctx = register_client(client, "install-large-selection")
    products = [
        Product(platform="tiktok", region="MX", external_product_id=f"large-{i}")
        for i in range(1100)
    ]
    db_session.add_all(products)
    db_session.flush()
    db_session.add_all(
        [
            CandidateProduct(
                client_id=ctx["client_id"],
                product_id=product.id,
                queue_date="2026-11-16",
                tier=TIER_P1,
            )
            for product in products
        ]
    )
    old_product = Product(platform="tiktok", region="MX", external_product_id="old-day")
    db_session.add(old_product)
    db_session.flush()
    db_session.add(
        CandidateProduct(
            client_id=ctx["client_id"],
            product_id=old_product.id,
            queue_date="2026-11-15",
            tier=TIER_P1,
        )
    )
    db_session.commit()

    response = client.get("/v1/selection/queue", headers=ctx["headers"])
    assert response.status_code == 200, response.text
    items = response.json()["data"]["items"]
    assert len(items) == 1100
    assert {item["queue_date"] for item in items} == {"2026-11-16"}
    assert all(item.get("product") for item in items)

