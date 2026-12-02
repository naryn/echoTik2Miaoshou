"""跨类目选品池接口测试：幂等入池、场景过滤、删除归属。"""

from tests.conftest import register_client


def _item(external_id: str = "1729000001", **overrides) -> dict:
    """构造一条入池数据，默认是 LLM 判定通过的浴室收纳件。"""
    base = {
        "external_product_id": external_id,
        "region": "MX",
        "title": "Organizador de ducha adhesivo",
        "shop_id": "shop-1",
        "shop_name": "Hogar MX",
        "image_url": "https://cdn.example.com/1.jpg",
        "detail_url": "https://www.fastmoss.com/e-commerce/detail/1729000001",
        "source_category_id": "10",
        "source_category_name": "美妆个护",
        "product_category": "Belleza > Accesorios",
        "scenes": ["浴室用品", "家居收纳"],
        "light_small": True,
        "score": 78,
        "reason": "小件塑料收纳，可挂浴室场景",
        "price": 129.0,
        "sales": 3200,
        "rank_position": 6,
        "snapshot_id": "snap-1",
    }
    base.update(overrides)
    return base


def _upsert(client, headers, items):
    resp = client.post("/v1/cross-category/pool", json={"items": items}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def _list(client, headers, **params):
    resp = client.get("/v1/cross-category/pool", params=params, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def _ids(client, headers, **params):
    resp = client.get("/v1/cross-category/pool/ids", params=params, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def test_upsert_is_idempotent_and_updates_verdict(client):
    headers = register_client(client)["headers"]

    first = _upsert(client, headers, [_item()])
    assert (first["created"], first["updated"], first["upserted"]) == (1, 0, 1)

    data = _list(client, headers)
    assert data["total"] == 1
    row = data["items"][0]
    assert row["scenes"] == ["浴室用品", "家居收纳"]
    assert row["score"] == 78
    assert row["product"]["external_product_id"] == "1729000001"
    assert row["product"]["title"] == "Organizador de ducha adhesivo"

    second = _upsert(client, headers, [_item(score=91, reason="复审通过")])
    assert (second["created"], second["updated"], second["upserted"]) == (0, 1, 1)

    data = _list(client, headers)
    assert data["total"] == 1
    assert data["items"][0]["score"] == 91
    assert data["items"][0]["reason"] == "复审通过"


def test_upsert_drops_unknown_scenes_and_dedupes_batch(client):
    headers = register_client(client)["headers"]

    result = _upsert(
        client,
        headers,
        [
            _item(scenes=["浴室用品", "不存在的场景"]),
            _item(scenes=["装饰"]),
        ],
    )
    assert result["upserted"] == 1
    assert result["errors"] == []

    row = _list(client, headers)["items"][0]
    assert row["scenes"] == ["浴室用品"]


def test_upsert_rejects_missing_product_id(client):
    headers = register_client(client)["headers"]
    resp = client.post(
        "/v1/cross-category/pool",
        json={"items": [{"title": "缺少商品 ID"}]},
        headers=headers,
    )
    assert resp.status_code == 422


def test_list_filters_by_scene_source_category_score_and_keyword(client):
    headers = register_client(client)["headers"]
    _upsert(
        client,
        headers,
        [
            _item("1729000001", scenes=["浴室用品"], score=88, title="Dispensador de jabón"),
            _item(
                "1729000002",
                scenes=["节庆及派对用品"],
                score=66,
                source_category_id="23",
                source_category_name="宠物用品",
                title="Guirnalda de cumpleaños",
            ),
        ],
    )

    bathroom = _list(client, headers, scene="浴室用品")
    assert bathroom["total"] == 1
    assert bathroom["items"][0]["product"]["external_product_id"] == "1729000001"

    party = _list(client, headers, source_category="宠物用品")
    assert party["total"] == 1
    assert party["items"][0]["product"]["external_product_id"] == "1729000002"

    high = _list(client, headers, min_score=70)
    assert high["total"] == 1

    by_keyword = _list(client, headers, keyword="cumplea")
    assert by_keyword["total"] == 1
    assert by_keyword["items"][0]["product"]["external_product_id"] == "1729000002"

    by_region = _list(client, headers, region="us")
    assert by_region["total"] == 0


def test_delete_only_own_pool_rows(client):
    owner = register_client(client, install_id="owner-001")
    other = register_client(client, install_id="other-001")
    _upsert(client, owner["headers"], [_item()])
    pool_id = _list(client, owner["headers"])["items"][0]["pool_id"]

    # 其他账号既看不到，也不能删除
    assert _list(client, other["headers"])["total"] == 0
    resp = client.delete(f"/v1/cross-category/pool/{pool_id}", headers=other["headers"])
    assert resp.status_code == 403
    assert _list(client, owner["headers"])["total"] == 1

    resp = client.delete(f"/v1/cross-category/pool/{pool_id}", headers=owner["headers"])
    assert resp.status_code == 200, resp.text
    assert _list(client, owner["headers"])["total"] == 0

    resp = client.delete(f"/v1/cross-category/pool/{pool_id}", headers=owner["headers"])
    assert resp.status_code == 404


def test_list_only_returns_cross_border_shops(client, db_session):
    """跨类目池只展示跨境店（seller_type=3）：入池回填未知类型，列表过滤本土店。"""
    from sqlalchemy import select

    from app.models import Product

    headers = register_client(client)["headers"]
    _upsert(
        client,
        headers,
        [
            _item("1729000001", title="跨境收纳件"),
            _item("1729000002", title="待核实店铺类型件"),
        ],
    )

    # 入池时 seller_type 未知（0）会被回填为跨境（3），并随商品信息返回
    listed = _list(client, headers)
    assert listed["total"] == 2
    for row in listed["items"]:
        assert row["product"]["seller_type"] == 3

    # 把其中一条改成本土店（seller_type=2），列表应将其过滤掉
    target = db_session.execute(
        select(Product).where(Product.external_product_id == "1729000002")
    ).scalar_one()
    target.seller_type = 2
    db_session.commit()

    listed = _list(client, headers)
    assert listed["total"] == 1
    assert listed["items"][0]["product"]["external_product_id"] == "1729000001"
    assert listed["items"][0]["product"]["seller_type"] == 3


def test_pool_ids_returns_all_matching_items(client):
    """「勾选全部」用的 ID 接口：不受分页限制，且与列表筛选口径一致。"""
    headers = register_client(client)["headers"]
    _upsert(
        client,
        headers,
        [
            _item("1729000011", score=91, scenes=["浴室用品"]),
            _item("1729000012", score=80, scenes=["装饰"]),
            _item("1729000013", score=62, scenes=["家居日用"]),
        ],
    )

    # 不传 per_page 也能拿到全部 3 条，而列表默认每页 50 条同样只有 3 条
    data = _ids(client, headers)
    assert data["total"] == 3
    assert len(data["product_ids"]) == 3
    assert len(set(data["product_ids"])) == 3
    listed = _list(client, headers)
    assert set(data["product_ids"]) == {row["product_id"] for row in listed["items"]}

    # 分页只取 2 条时，ID 接口仍返回全部
    paged = _list(client, headers, per_page=2)
    assert len(paged["items"]) == 2
    assert _ids(client, headers)["total"] == 3

    # 筛选条件同步生效
    assert _ids(client, headers, min_score=80)["total"] == 2
    assert _ids(client, headers, scene="装饰")["total"] == 1
    assert _ids(client, headers, keyword="1729000013")["total"] == 1


def test_scenes_endpoint_lists_seven_scenarios(client):
    resp = client.get("/v1/cross-category/scenes")
    assert resp.status_code == 200, resp.text
    items = resp.json()["data"]["items"]
    assert len(items) == 7
    assert "家居收纳" in items and "节庆及派对用品" in items