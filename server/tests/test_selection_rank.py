"""榜单选品 v3：类目映射、评分重归一化、P0 门槛与类目驱动候选生成。"""

from datetime import datetime, timedelta, timezone

from app.services import category_service, rank_selection_service
from app.services.selection_service import CandidateSignal
from tests.conftest import register_client


def _iso(minutes_ago: int = 0) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).replace(tzinfo=None).isoformat()


def _seed_fastmoss_tree(db) -> None:
    category_service.sync_categories(
        db,
        "MX",
        [
            {"c_code": "100", "c_name": "手机与数码", "level": 1},
            {"c_code": "200", "c_name": "手机配件", "parent_cid": "100", "level": 2},
            {"c_code": "300", "c_name": "充电器", "parent_cid": "100", "level": 2},
        ],
    )


def _market_payload() -> dict:
    return {
        "region": "MX",
        "captured_at": _iso(),
        "is_complete": True,
        "keywords": [
            {
                "lead_id": f"kw-{i}",
                "keyword": keyword,
                "search_volume": volume,
                "online_products": online,
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "手机壳",
                "rank_position": i + 1,
            }
            for i, (keyword, volume, online) in enumerate(
                [
                    ("透明手机壳", 9000, 800),
                    ("硅胶手机壳", 7000, 500),
                    ("防摔手机壳", 5000, 300),
                    ("磁吸手机壳", 4000, 200),
                    ("超薄手机壳", 3000, 100),
                ]
            )
        ],
        "high_potential": [
            {
                "lead_id": "hp-1",
                "external_product_id": "111",
                "title": "透明手机壳 防摔",
                "l30d_sales_volume": "8,000",
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "手机壳",
                "rank_position": 1,
            },
            {
                "lead_id": "hp-2",
                "external_product_id": "222",
                "title": "硅胶手机壳 全包",
                "l30d_sales_volume": "3,000",
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "手机壳",
                "rank_position": 2,
            },
        ],
        "hot_products": [
            {
                "lead_id": "hot-1",
                "title": "透明手机壳 防摔",
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "手机壳",
                "rank_position": 1,
            }
        ],
    }


def test_percentile_and_weight_renormalization():
    scores = rank_selection_service._percentile_scores([10, 20, 20, None])
    assert scores[0] == 0.0
    assert scores[1] == scores[2] == 100.0
    assert scores[3] is None

    combined = rank_selection_service.combine_scores(
        {"score": 80.0},
        None,
        {"score": 60.0},
        None,
    )
    # 只剩商品力 0.35 + 高潜力 0.25，按 0.60 重归一化
    assert combined["total"] == round((0.35 * 80 + 0.25 * 60) / 0.6, 2)
    assert combined["denominator"] == 0.6
    assert combined["data_completeness"] == 60.0


def test_p0_gate_requires_market_verification():
    assert (
        rank_selection_service.classify_tier(
            80,
            emerging=True,
            high_potential_snapshot=True,
            high_potential_matched=True,
            keyword_top=True,
            hot_listed=False,
        )
        == rank_selection_service.TIER_P0
    )
    # 快照存在但未匹配高潜力商品 → 不能进 P0
    assert (
        rank_selection_service.classify_tier(
            90,
            emerging=True,
            high_potential_snapshot=True,
            high_potential_matched=False,
            keyword_top=True,
            hot_listed=True,
        )
        == rank_selection_service.TIER_P1
    )
    # 没有高潜力快照时不做该门槛
    assert (
        rank_selection_service.classify_tier(
            75,
            emerging=True,
            high_potential_snapshot=False,
            high_potential_matched=False,
            keyword_top=False,
            hot_listed=True,
        )
        == rank_selection_service.TIER_P0
    )
    # 没有市场验证 → 不能进 P0
    assert (
        rank_selection_service.classify_tier(
            95,
            emerging=True,
            high_potential_snapshot=True,
            high_potential_matched=True,
            keyword_top=False,
            hot_listed=False,
        )
        == rank_selection_service.TIER_P1
    )


def test_group_market_categories_uses_l3():
    hp = [
        type(
            "Item",
            (),
            {
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "手机壳",
                "search_volume": None,
                "l30d_sales_volume": "10",
            },
        )(),
    ]
    kw = [
        type(
            "Item",
            (),
            {
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "手机壳",
                "search_volume": "1000",
            },
        )(),
        type(
            "Item",
            (),
            {
                "level1_cate_name": "手机与数码",
                "level2_cate_name": "手机配件",
                "level3_cate_name": "充电器",
                "search_volume": "500",
            },
        )(),
    ]
    groups = rank_selection_service.group_market_categories(hp, kw, limit=10)
    assert len(groups) == 2
    assert groups[0]["tk_l3_name"] == "手机壳"
    assert groups[0]["high_potential_count"] == 1
    assert groups[0]["keyword_count"] == 1


def test_category_mapping_exact_and_unmatched(db_session):
    _seed_fastmoss_tree(db_session)
    exact = category_service.resolve_mapping(
        db_session, "MX", l1_name="手机与数码", l2_name="手机配件"
    )
    assert exact["fastmoss_l1_cid"] == "100"
    assert exact["fastmoss_l2_cid"] == "200"
    assert exact["match_level"] == "2"

    unmatched = category_service.resolve_mapping(
        db_session, "MX", l1_name="美妆", l2_name="美妆工具"
    )
    assert unmatched["match_level"] == "unmatched"

    # 构建映射写入 category_mappings，并保留人工映射优先级
    mapped = category_service.build_mappings(
        db_session, "MX", [{"level1_cate_name": "手机与数码", "level2_cate_name": "手机配件"}]
    )
    assert mapped[0]["fastmoss_l2_cid"] == "200"


def test_category_mapping_name_alias(db_session):
    """TikTok 与 FastMoss 命名差异通过别名表对齐，仍可命中二级映射。"""
    category_service.sync_categories(
        db_session,
        "MX",
        [
            {"c_code": "10", "c_name": "居家日用", "level": 1},
            {"c_code": "851848", "c_name": "家居收纳", "parent_cid": "10", "level": 2},
            {"c_code": "852104", "c_name": "装饰", "parent_cid": "10", "level": 2},
            {"c_code": "852488", "c_name": "节庆及派对用品", "parent_cid": "10", "level": 2},
        ],
    )
    cases = [
        ("家居用品", "节日和派对用品", "852488"),
        ("家居用品", "家居收纳用品", "851848"),
        ("家居用品", "家装", "852104"),
    ]
    for l1_name, l2_name, expected_l2 in cases:
        resolved = category_service.resolve_mapping(
            db_session, "MX", l1_name=l1_name, l2_name=l2_name
        )
        assert resolved["match_level"] == "2", (l1_name, l2_name, resolved)
        assert resolved["fastmoss_l1_cid"] == "10"
        assert resolved["fastmoss_l2_cid"] == expected_l2


def _create_rank_snapshot(client, headers, request_id: str) -> str:
    resp = client.post(
        "/v1/rank-snapshots",
        json={
            "request_id": request_id,
            "region": "MX",
            "ranking_type": "DAILY",
            "ranking_variant": "sale",
            "source_platform": "FASTMOSS",
            "l1_cid": "100",
            "l2_cid": "200",
            "category_level": 2,
            "category_name": "手机与数码/手机配件",
            "date_type": -1,
            "d_type": 28,
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]["snapshot_id"]


def _upsert_entries(client, headers, snapshot_id: str, entries: list[dict]) -> None:
    resp = client.post(
        f"/v1/rank-snapshots/{snapshot_id}/entries:upsert",
        json={"entries": entries},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    resp = client.post(
        f"/v1/rank-snapshots/{snapshot_id}/finish",
        json={"status": "COMPLETED"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text


def test_rank_pipeline_generates_candidates(client, db_session):
    _seed_fastmoss_tree(db_session)
    account = register_client(client)
    headers = account["headers"]

    resp = client.post("/v1/market/keywords/snapshots", json=_market_payload(), headers=headers)
    assert resp.status_code == 200, resp.text

    resp = client.post(
        "/v1/selection/rank/plan", json={"region": "MX", "top_n": 10}, headers=headers
    )
    assert resp.status_code == 200, resp.text
    plan = resp.json()["data"]
    assert plan["snapshot"] is not None
    assert plan["collection_plan"], plan
    target = plan["collection_plan"][0]
    assert target["fastmoss_l2_cid"] == "200"
    assert target["tk_l3_name"] == "手机壳"

    snapshot_id = _create_rank_snapshot(client, headers, "req-rank-1")
    _upsert_entries(
        client,
        headers,
        snapshot_id,
        [
            {
                "external_product_id": "111",
                "title": "透明手机壳 防摔",
                "rank_position": 1,
                "sales": 900,
                "metrics_json": {
                    "all_category_name": ["手机与数码", "手机配件", "手机壳"],
                    "sold_count": 900,
                    "sold_count_inc_rate": 85,
                    "launch_time": _iso(60 * 24 * 3),
                },
            },
            {
                "external_product_id": "222",
                "title": "硅胶手机壳 全包",
                "rank_position": 2,
                "sales": 500,
                "metrics_json": {
                    "all_category_name": ["手机与数码", "手机配件", "手机壳"],
                    "sold_count": 500,
                    "sold_count_inc_rate": 40,
                    "launch_time": _iso(60 * 24 * 20),
                },
            },
            {
                # 三级类目不一致 → 应被三级过滤剔除
                "external_product_id": "333",
                "title": "氮化镓充电器",
                "rank_position": 3,
                "sales": 300,
                "metrics_json": {
                    "all_category_name": ["手机与数码", "手机配件", "充电器"],
                    "sold_count": 300,
                },
            },
        ],
    )

    resp = client.post(
        "/v1/selection/rank/queue/generate", json={"region": "MX"}, headers=headers
    )
    assert resp.status_code == 200, resp.text
    result = resp.json()["data"]
    assert result["candidate_count"] == 2, result
    assert result["skipped"] is False

    resp = client.get(
        "/v1/selection/queue", params={"table": "rank"}, headers=headers
    )
    assert resp.status_code == 200, resp.text
    items = resp.json()["data"]["items"]
    assert len(items) == 2
    by_id = {item["product"]["external_product_id"]: item for item in items}
    assert by_id["111"]["category_match_level"] == "3"
    assert by_id["111"]["final_score"] >= by_id["222"]["final_score"]
    assert by_id["111"]["market_match"]["category"]["path"] == "手机与数码/手机配件/手机壳"
    assert by_id["111"]["market_match"]["high_potential"]["matched"] is True
    assert by_id["111"]["market_match"]["hot_product"]["listed"] is True
    assert by_id["222"]["market_match"]["hot_product"]["listed"] is False


def test_hot_product_matched_across_category(client, db_session):
    """热销榜是全站榜单（仅一级类目），不能按商机三级类目分组过滤。"""
    _seed_fastmoss_tree(db_session)
    account = register_client(client)
    headers = account["headers"]

    payload = _market_payload()
    payload["hot_products"] = [
        {
            "lead_id": "hot-2",
            "title": "硅胶手机壳 全包",
            # 与商机中心的三级类目完全不同，仍应按标题跨类目匹配
            "level1_cate_name": "居家日用",
            "rank_position": 1,
        }
    ]
    resp = client.post("/v1/market/keywords/snapshots", json=payload, headers=headers)
    assert resp.status_code == 200, resp.text

    resp = client.post(
        "/v1/selection/rank/plan", json={"region": "MX", "top_n": 10}, headers=headers
    )
    assert resp.status_code == 200, resp.text

    snapshot_id = _create_rank_snapshot(client, headers, "req-rank-hot")
    _upsert_entries(
        client,
        headers,
        snapshot_id,
        [
            {
                "external_product_id": "222",
                "title": "硅胶手机壳 全包",
                "rank_position": 1,
                "sales": 500,
                "metrics_json": {
                    "all_category_name": ["手机与数码", "手机配件", "手机壳"],
                    "sold_count": 500,
                    "sold_count_inc_rate": 40,
                    "launch_time": _iso(60 * 24 * 20),
                },
            }
        ],
    )

    resp = client.post(
        "/v1/selection/rank/queue/generate", json={"region": "MX"}, headers=headers
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["candidate_count"] == 1

    resp = client.get("/v1/selection/queue", params={"table": "rank"}, headers=headers)
    items = resp.json()["data"]["items"]
    assert items[0]["product"]["external_product_id"] == "222"
    assert items[0]["market_match"]["hot_product"]["listed"] is True


def test_rank_pipeline_skips_stale_snapshot(client, db_session):
    _seed_fastmoss_tree(db_session)
    account = register_client(client)
    headers = account["headers"]

    payload = _market_payload()
    payload["captured_at"] = _iso(minutes_ago=120)
    resp = client.post("/v1/market/keywords/snapshots", json=payload, headers=headers)
    assert resp.status_code == 200, resp.text

    resp = client.post(
        "/v1/selection/rank/queue/generate", json={"region": "MX"}, headers=headers
    )
    assert resp.status_code == 200, resp.text
    result = resp.json()["data"]
    assert result["skipped"] is True
    assert result["reason"] == "MARKET_SNAPSHOT_STALE"

    resp = client.post(
        "/v1/selection/rank/queue/generate",
        json={"region": "MX", "force": True},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["skipped"] is False


def test_match_keyword_supports_reordered_tokens():
    stats = {
        "santa claus navidad": {
            "keyword": "santa claus navidad",
            "heat": 90.0,
            "competition": 50.0,
        }
    }
    match = rank_selection_service._match_keyword("navidad santa claus decoracion", stats)
    assert match is not None
    assert match["keyword"] == "santa claus navidad"


def test_match_keyword_requires_all_tokens():
    stats = {
        "santa claus navidad": {
            "keyword": "santa claus navidad",
            "heat": 90.0,
            "competition": 50.0,
        }
    }
    assert rank_selection_service._match_keyword("santa claus decoracion", stats) is None
