"""客户端业务数据接口测试：业务配置、店铺同步状态、提报台账。"""

from tests.conftest import register_client


def test_client_data_requires_auth(client):
    """未认证时所有业务数据接口返回 401。"""
    assert client.get("/v1/shop-sync-states").status_code == 401
    assert client.get("/v1/opportunity/submissions").status_code == 401
    assert client.get("/v1/client-settings/opportunity_config").status_code == 401


def test_client_setting_roundtrip_and_key_whitelist(client):
    """业务配置可读写；不在白名单的键被拒绝。"""
    ctx = register_client(client)
    resp = client.get("/v1/client-settings/opportunity_config", headers=ctx["headers"])
    assert resp.status_code == 200
    assert resp.json()["data"]["item"] is None

    put = client.put(
        "/v1/client-settings/opportunity_config",
        json={"value": {"site": "MX", "dryRun": True}},
        headers=ctx["headers"],
    )
    assert put.status_code == 200, put.text

    got = client.get("/v1/client-settings/opportunity_config", headers=ctx["headers"]).json()[
        "data"
    ]["item"]
    assert got["value"] == {"site": "MX", "dryRun": True}

    # 未在白名单的键不允许读写
    assert (
        client.put(
            "/v1/client-settings/random_key", json={"value": {"a": 1}}, headers=ctx["headers"]
        ).status_code
        == 422
    )


def test_client_setting_isolated_by_client(client):
    """不同客户端的业务配置互不可见。"""
    ctx_a = register_client(client, install_id="install-cd-a")
    ctx_b = register_client(client, install_id="install-cd-b")
    client.put(
        "/v1/client-settings/opportunity_config",
        json={"value": {"site": "US"}},
        headers=ctx_a["headers"],
    )
    got_b = client.get("/v1/client-settings/opportunity_config", headers=ctx_b["headers"]).json()[
        "data"
    ]["item"]
    assert got_b is None


def test_shop_sync_states_batch_and_list(client):
    """店铺同步状态批量写入后可按账号读取，重复写入幂等。"""
    ctx = register_client(client)
    body = {
        "items": [
            {"shop_id": "10001", "last_sync_at": 1764000000000, "total": 12, "status_counts": {"onsale": 10, "deleted": 2}},
            {"shop_id": "10002", "last_sync_at": None, "total": 0, "status_counts": {}},
        ]
    }
    assert (
        client.post("/v1/shop-sync-states/batch", json=body, headers=ctx["headers"]).json()["data"][
            "upserted"
        ]
        == 2
    )
    # 重复写入不新增记录
    client.post("/v1/shop-sync-states/batch", json=body, headers=ctx["headers"])

    items = client.get("/v1/shop-sync-states", headers=ctx["headers"]).json()["data"]["items"]
    assert {item["shop_id"] for item in items} == {"10001", "10002"}
    row = next(item for item in items if item["shop_id"] == "10001")
    assert row["total"] == 12
    assert row["status_counts"] == {"onsale": 10, "deleted": 2}


def test_opportunity_submissions_batch_idempotent_and_ordered(client):
    """提报台账批量写入按 submission_id 幂等，按时间倒序返回。"""
    ctx = register_client(client)
    items = [
        {
            "submission_id": "op1:item1:10001",
            "opportunity_id": "op1",
            "platform_item_id": "item1",
            "shop_id": 10001,
            "status": "PENDING",
            "score": 88,
            "title": "商品 1",
            "at": 1764000000000,
        },
        {
            "submission_id": "op2:item2:10002",
            "opportunity_id": "op2",
            "platform_item_id": "item2",
            "shop_id": 10002,
            "status": "APPROVED",
            "score": 76,
            "title": "商品 2",
            "at": 1764000001000,
        },
    ]
    client.post(
        "/v1/opportunity/submissions/batch", json={"items": items}, headers=ctx["headers"]
    )
    # 重复写入（状态更新）不新增
    items[0]["status"] = "REJECTED"
    client.post(
        "/v1/opportunity/submissions/batch", json={"items": items}, headers=ctx["headers"]
    )

    listed = client.get("/v1/opportunity/submissions", headers=ctx["headers"]).json()["data"][
        "items"
    ]
    assert len(listed) == 2
    assert listed[0]["submission_id"] == "op2:item2:10002"
    assert listed[1]["status"] == "REJECTED"
