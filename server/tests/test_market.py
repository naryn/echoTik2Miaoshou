"""商机中心快照上报与最新数据查询测试。"""

from app.services.market_service import normalize_market_text, parse_market_int, parse_market_number
from tests.conftest import register_client


def _payload(request_id: str = "mkt-req-1") -> dict:
    """构造一次商机中心同步上报（热词 + 高潜力 + 热销）。"""
    return {
        "request_id": request_id,
        "region": "MX",
        "source_url": "https://example.com/opportunity",
        "is_complete": True,
        "warnings": [],
        "keywords": [
            {
                "lead_id": "k1",
                "keyword": "Funda Para Celular",
                "list_kind": "hot",
                "search_volume": "7,569",
                "search_volume_display": "7.5k+",
                "online_products": "1,234",
                "level1_cate_name": "Celulares",
                "level2_cate_name": "Accesorios",
                "level3_cate_name": "Fundas",
            },
            {
                "lead_id": "k2",
                "keyword": "organizador de cocina",
                "list_kind": "undiscovered",
                "search_volume": "3.8k+",
                "online_products": "12",
                "level1_cate_name": "Hogar",
                "level2_cate_name": "Cocina",
                "level3_cate_name": "Organizadores",
            },
        ],
        "high_potential": [
            {
                "lead_id": "hp1",
                "external_product_id": "1729000000000000001",
                "title": "Funda Silicona Transparente",
                "price_low": "12.50",
                "l30d_sales_volume": "8,278",
                "level1_cate_name": "Celulares",
                "level2_cate_name": "Accesorios",
                "level3_cate_name": "Fundas",
            },
            {
                "lead_id": "hp2",
                "external_product_id": "0",
                "title": "Organizador Multiusos",
                "level1_cate_name": "Hogar",
                "level2_cate_name": "Cocina",
                "level3_cate_name": "Organizadores",
            },
        ],
        "hot_products": [
            {
                "lead_id": "hot1",
                "external_product_id": "0",
                "title": "Funda Transparente",
                "price": "15.90",
                "sales": "1.2万",
                "level1_cate_name": "Celulares",
                "level2_cate_name": "Accesorios",
                "level3_cate_name": "Fundas",
                "keyword": "funda para celular",
            }
        ],
    }


def test_market_snapshot_upload_and_latest(client):
    account = register_client(client)
    headers = account["headers"]

    resp = client.post("/v1/market/keywords/snapshots", json=_payload(), headers=headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["created"] is True
    assert data["keyword_count"] == 2
    assert data["hot_keyword_count"] == 1
    assert data["undiscovered_keyword_count"] == 1
    assert data["high_potential_count"] == 2
    assert data["hot_product_count"] == 1

    resp = client.get("/v1/market/keywords/latest", headers=headers)
    assert resp.status_code == 200, resp.text
    body = resp.json()["data"]
    assert body["snapshot"]["snapshot_id"] == data["snapshot_id"]
    keywords = {item["lead_id"]: item for item in body["items"]}
    assert keywords["k1"]["search_volume"] == 7569
    assert keywords["k1"]["keyword_norm"] == "funda para celular"
    assert keywords["k1"]["online_products"] == 1234
    assert keywords["k2"]["search_volume"] == 3800
    assert keywords["k2"]["list_kind"] == "undiscovered"

    resp = client.get("/v1/market/high-potential/latest", headers=headers)
    items = {item["lead_id"]: item for item in resp.json()["data"]["items"]}
    assert items["hp1"]["external_product_id"] == "1729000000000000001"
    assert items["hp1"]["l30d_sales_volume"] == 8278
    assert items["hp1"]["category_key"] == "fundas"
    assert items["hp1"]["category_level"] == 3
    assert items["hp2"]["id_missing"] is True

    resp = client.get("/v1/market/hot-products/latest", headers=headers)
    hot = resp.json()["data"]["items"][0]
    assert hot["sales"] == 12000
    assert hot["keyword"] == "funda para celular"
    assert hot["price"] == 15.9


def test_hot_products_keep_same_title_when_id_present(client):
    """热销榜带 TikTok 商品 ID 时，同名不同商品不能按标题去重。"""
    headers = register_client(client)["headers"]
    payload = _payload()
    payload["hot_products"] = [
        {
            "lead_id": "7300000000000000001",
            "external_product_id": "7300000000000000001",
            "title": "Organizador de cocina",
            "level1_cate_name": "居家日用",
            "rank_position": 1,
        },
        {
            "lead_id": "7300000000000000002",
            "external_product_id": "7300000000000000002",
            "title": "Organizador de cocina",
            "level1_cate_name": "居家日用",
            "rank_position": 2,
        },
        {
            # 无商品 ID 的来源（202 卡片）仍按标题去重
            "lead_id": "hot-no-id",
            "external_product_id": "0",
            "title": "Organizador de cocina",
            "level1_cate_name": "居家日用",
            "rank_position": 3,
        },
    ]
    resp = client.post("/v1/market/keywords/snapshots", json=payload, headers=headers)
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["hot_product_count"] == 2


def test_market_snapshot_request_id_is_idempotent(client):
    headers = register_client(client)["headers"]

    first = client.post("/v1/market/keywords/snapshots", json=_payload(), headers=headers).json()["data"]
    second = client.post("/v1/market/keywords/snapshots", json=_payload(), headers=headers).json()["data"]

    assert second["created"] is False
    assert second["snapshot_id"] == first["snapshot_id"]


def test_market_latest_is_isolated_per_client(client):
    owner = register_client(client, install_id="install-owner")
    other = register_client(client, install_id="install-other")
    client.post("/v1/market/keywords/snapshots", json=_payload(), headers=owner["headers"])

    resp = client.get("/v1/market/keywords/latest", headers=other["headers"])
    assert resp.status_code == 200, resp.text
    assert resp.json()["data"]["snapshot"] is None
    assert resp.json()["data"]["items"] == []


def test_rank_snapshot_records_capture_params(client):
    headers = register_client(client)["headers"]
    resp = client.post(
        "/v1/rank-snapshots",
        json={"request_id": "rank-req-1", "region": "MX", "ranking_type": "NEW"},
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()["data"]
    assert data["date_type"] == -1
    assert data["d_type"] == 28


def test_market_number_parsing():
    assert parse_market_number("7.5k+") == 7500
    assert parse_market_number("1.2万") == 12000
    assert parse_market_number("$1,234.50") == 1234.5
    assert parse_market_int("12") == 12
    assert parse_market_number("暂无") is None
    assert normalize_market_text("  Funda   Para-Celular! ") == "funda para celular"
