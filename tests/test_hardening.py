"""审查加固项：LIKE 转义、封面路由防路径穿越、CSV 时间戳保真。"""

import io

from game_ledger import database


def _post_csv(client, text: str):
    return client.post(
        "/api/import/csv",
        data={"file": (io.BytesIO(text.encode("utf-8")), "test.csv")},
        content_type="multipart/form-data",
    )


# ── LIKE 通配符按字面匹配 ────────────────────────────────────────────────────

def test_search_escapes_percent_wildcard(client):
    database.add("NS", "100%酒馆", 10.0)
    database.add("NS", "普通游戏", 20.0)
    # 旧实现里 % 是通配符，搜「%」会命中全部记录
    hits = database.get_all(search="%")
    assert len(hits) == 1
    assert hits[0]["name"] == "100%酒馆"


def test_search_escapes_underscore_wildcard(client):
    database.add("NS", "x_y游戏", 10.0)
    database.add("NS", "xyy游戏", 20.0)
    # 旧实现里 _ 是通配符，搜「x_y」会同时命中「xyy游戏」
    hits = database.get_all(search="x_y")
    assert len(hits) == 1
    assert hits[0]["name"] == "x_y游戏"


def test_suggest_escapes_like_wildcards(client):
    database.add("NS", "50%off游戏", 10.0)
    database.add("NS", "另一个游戏", 20.0)
    hits = database.search_suggest("%")
    assert len(hits) == 1
    assert hits[0]["name"] == "50%off游戏"


# ── 封面路由防路径穿越 ───────────────────────────────────────────────────────

def test_cover_route_rejects_traversal(client):
    for bad in ["..%5C..%5Cprices", "..", "a/b", r"..\\x"]:
        resp = client.get(f"/cover/{bad}")
        assert resp.status_code == 404, bad


def test_cover_route_valid_but_unknown_id(client):
    # 合法格式的未知 ID：不触网直接 404
    assert client.get("/cover/99999999999999").status_code == 404


# ── CSV 导入时间戳保真 ───────────────────────────────────────────────────────

def test_import_preserves_timestamps(client):
    database.add("NS", "老游戏", 50.0)
    original = database.get_all(search="老游戏")[0]
    export = client.get("/api/export/csv").get_data(as_text=True)
    database.delete(original["id"])

    body = _post_csv(client, export).get_json()
    assert body["data"]["imported"] == 1
    restored = database.get_all(search="老游戏")[0]
    assert restored["created_at"] == original["created_at"]
    assert restored["updated_at"] == original["updated_at"]
    # 价格历史沿用记录的原始时间
    hist = database.get_price_history(restored["id"])
    assert hist and hist[0]["changed_at"] == original["updated_at"]


def test_import_rejects_malformed_timestamp(client):
    body = _post_csv(
        client, "category,name,price,created_at\nNS,坏时间,1,2026/01/01\n"
    ).get_json()
    assert body["data"]["failed"] == 1
    assert "时间格式" in body["data"]["errors"][0]


# ── Host / Origin 本机来源校验（窗口模式与固定端口模式共用本工厂） ───────────

_CSV_BODY = "category,name,purchase_price\nNS,来源探针,1\n"


def _post_csv_with_origin(client, origin: str):
    return client.post(
        "/api/import/csv",
        data={"file": (io.BytesIO(_CSV_BODY.encode("utf-8")), "probe.csv")},
        content_type="multipart/form-data",
        headers={"Origin": origin},
    )


def test_import_rejects_foreign_origin(client):
    """写类请求带站外 Origin（其它网页跨站 POST 的特征）→ 403，不入库。"""
    resp = _post_csv_with_origin(client, "https://evil.example")
    assert resp.status_code == 403
    assert resp.get_json()["success"] is False
    assert database.get_all(search="来源探针") == []


def test_import_allows_loopback_origin(client):
    """本机 Origin（页面同源发出的导入）→ 正常导入。"""
    resp = _post_csv_with_origin(client, "http://127.0.0.1:5000")
    assert resp.status_code == 200
    body = resp.get_json()
    assert body["success"] is True and body["data"]["imported"] == 1
    assert len(database.get_all(search="来源探针")) == 1


def test_import_allows_missing_origin(client):
    """无 Origin 的客户端（curl、桌面壳）不受写校验影响。"""
    resp = _post_csv(client, _CSV_BODY)
    assert resp.status_code == 200
    assert resp.get_json()["data"]["imported"] == 1


def test_rejects_foreign_host(client):
    """Host 为站外域名（DNS rebinding 把恶意域解析到 127.0.0.1）→ 403。"""
    resp = client.get("/api/cartridges", headers={"Host": "evil.example"})
    assert resp.status_code == 403
    assert resp.get_json()["success"] is False


def test_allows_loopback_host_regardless_of_port(client):
    """Host 判定只看主机名：回环名的任意端口都放行（SWPT_PORT 可改、
    窗口模式端口被占时回退随机端口，钉死 5000 会误伤）。"""
    resp = client.get("/api/cartridges", headers={"Host": "localhost:8600"})
    assert resp.status_code == 200
    assert resp.get_json()["success"] is True
