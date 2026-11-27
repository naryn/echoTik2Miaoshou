"""店铺库接口测试：批量 upsert 幂等、过滤、隔离、删除与商品店铺映射。"""

from app.models import Product
from tests.conftest import register_client


def _batch(client, headers, items):
    """调用店铺库批量 upsert 并断言成功。"""
    resp = client.post("/v1/shop-library/batch", json={"items": items}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def test_shop_library_requires_auth(client):
    """未携带认证信息时拒绝访问。"""
    assert client.get("/v1/shop-library").status_code == 401


def test_shop_library_batch_upsert_is_idempotent(client):
    """批量写入同一条目两次只保留一条，字段按非空补全。"""
    ctx = register_client(client)
    first = _batch(
        client,
        ctx["headers"],
        [{"shop_id": "8648709367591569325", "shop_name": "Favorite House", "seller_type": 3}],
    )
    assert first["upserted"] == 1

    second = _batch(
        client,
        ctx["headers"],
        [
            {
                "shop_id": "8648709367591569325",
                "shop_avatar": "https://img.example/a.png",
                "seller_type": 3,
            }
        ],
    )
    # 仅补全头像算一次更新；店铺总数仍为 1
    assert second["upserted"] == 1

    listed = client.get("/v1/shop-library", headers=ctx["headers"]).json()["data"]
    assert listed["total"] == 1
    item = listed["items"][0]
    assert item["shop_name"] == "Favorite House"
    assert item["shop_avatar"] == "https://img.example/a.png"


def test_shop_library_filters_by_keyword_and_type(client):
    """关键字与类型过滤生效。"""
    ctx = register_client(client)
    _batch(
        client,
        ctx["headers"],
        [
            {"shop_id": "11111111", "shop_name": "Alpha Cross", "seller_type": 3},
            {"shop_id": "22222222", "shop_name": "Beta Local", "seller_type": 2},
        ],
    )
    by_keyword = client.get(
        "/v1/shop-library", params={"keyword": "Alpha"}, headers=ctx["headers"]
    ).json()["data"]["items"]
    assert [row["shop_id"] for row in by_keyword] == ["11111111"]

    by_type = client.get(
        "/v1/shop-library", params={"seller_type": 2}, headers=ctx["headers"]
    ).json()["data"]["items"]
    assert [row["shop_id"] for row in by_type] == ["22222222"]


def test_shop_library_is_isolated_by_client(client):
    """不同客户端之间店铺库互不可见，删除他人条目返回 404。"""
    ctx_a = register_client(client, install_id="install-shop-a")
    ctx_b = register_client(client, install_id="install-shop-b")
    _batch(client, ctx_a["headers"], [{"shop_id": "33333333", "seller_type": 3}])

    listed_b = client.get("/v1/shop-library", headers=ctx_b["headers"]).json()["data"]
    assert listed_b["total"] == 0
    assert client.delete("/v1/shop-library/33333333", headers=ctx_b["headers"]).status_code == 404
    assert client.delete("/v1/shop-library/33333333", headers=ctx_a["headers"]).status_code == 200


def test_product_shop_map_only_returns_known_types(client, db_session):
    """商品店铺映射只返回 seller_type 1/2/3 且 shop_id 非空的商品。"""
    ctx = register_client(client)
    db_session.add_all(
        [
            Product(
                platform="tiktok",
                region="MX",
                external_product_id="40000001",
                shop_id="9001",
                shop_name="跨境店",
                seller_type=3,
            ),
            Product(
                platform="tiktok",
                region="MX",
                external_product_id="40000002",
                shop_id="9002",
                shop_name="本土店",
                seller_type=2,
            ),
            Product(
                platform="tiktok",
                region="MX",
                external_product_id="40000003",
                shop_id="",
                shop_name="无店铺",
                seller_type=3,
            ),
            Product(
                platform="tiktok",
                region="MX",
                external_product_id="40000004",
                shop_id="9004",
                shop_name="未知类型",
                seller_type=0,
            ),
        ]
    )
    db_session.commit()

    items = client.get("/v1/shop-library/product-map", headers=ctx["headers"]).json()["data"][
        "items"
    ]
    ids = {row["product_id"] for row in items}
    assert ids == {"40000001", "40000002"}

    limited = client.get(
        "/v1/shop-library/product-map", params={"limit": 1}, headers=ctx["headers"]
    ).json()["data"]["items"]
    assert len(limited) == 1
