"""v1.2 新字段（purchase_price/lowest_price/purchased_at/item_type/account）校验与 API。

口径根基（设计 §1.1）：「只统计有购入金额」的判定是 purchase_price IS NOT NULL——
NULL（未填）与 0（真实零元/免费）语义必须可分。日租按设计决策 #7 只在前端
app.js 读时计算、不进 REST 响应，后端无此逻辑（边界用例由 smoke 覆盖）。
"""

import io

import pytest

from game_ledger import database, records


def _post_csv(client, text: str):
    return client.post(
        "/api/import/csv",
        data={"file": (io.BytesIO(text.encode("utf-8")), "test.csv")},
        content_type="multipart/form-data",
    )


def _make_record(client, **overrides):
    payload = {"category": "NS", "name": "测试记录", "purchase_price": 100}
    payload.update(overrides)
    resp = client.post("/api/cartridges", json=payload)
    assert resp.status_code == 201
    return resp.get_json()["data"]


# ── 可空金额：NULL=未填，0=真实零元 ─────────────────────────────────────────

@pytest.mark.parametrize("bad", [-1, -0.01, True, False, float("nan"), float("inf"), float("-inf")])
@pytest.mark.parametrize("key,message", [("purchase_price", "购入金额"), ("lowest_price", "史低")])
def test_money_rejects_bad_values(client, key, message, bad):
    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", key: bad})
    assert resp.status_code == 400, f"{key}={bad!r} 应返回 400"
    assert message in resp.get_json()["message"]


@pytest.mark.parametrize("key", ["purchase_price", "lowest_price"])
def test_money_accepts_null_empty_zero_and_strings(client, key):
    rid = _make_record(client)["id"]
    # 显式 null 与空白串 → NULL（清空）
    for clearing in (None, "", "   "):
        resp = client.put(f"/api/cartridges/{rid}", json={key: clearing})
        assert resp.status_code == 200
        assert resp.get_json()["data"][key] is None
    # 0 = 真实零元，不是未填
    resp = client.put(f"/api/cartridges/{rid}", json={key: 0})
    assert resp.get_json()["data"][key] == 0.0
    # 字符串数字
    resp = client.put(f"/api/cartridges/{rid}", json={key: "129.9"})
    assert resp.get_json()["data"][key] == 129.9


def test_money_missing_key_falls_back_to_existing(client):
    """PUT 缺键 = 保留原值（新建时缺省 → NULL，见 test_add_defaults）。"""
    rid = _make_record(client, purchase_price=250, lowest_price=199)["id"]
    resp = client.put(f"/api/cartridges/{rid}", json={"name": "只改名字"})
    data = resp.get_json()["data"]
    assert data["purchase_price"] == 250.0
    assert data["lowest_price"] == 199.0


def test_cross_field_comparison_not_enforced(client):
    """史低（全渠道商店价）与购入（二手/券后）任意大小关系都合法（设计决策 #12）。"""
    resp = client.post(
        "/api/cartridges",
        json={"category": "NS", "name": "x", "purchase_price": 350, "lowest_price": 199},
    )
    assert resp.status_code == 201
    resp = client.post(
        "/api/cartridges",
        json={"category": "NS", "name": "y", "purchase_price": 120, "lowest_price": 199},
    )
    assert resp.status_code == 201


# ── 花费统计口径的根基：NULL 与 0 全链路可分 ────────────────────────────────

def test_null_and_zero_purchase_survive_roundtrip(client):
    """统计口径只算有购入金额：NULL（不计）与 0（计入、贡献 0）不得互相污染。"""
    free = _make_record(client, name="免费游戏", purchase_price=0)
    unfilled = _make_record(client, name="未填价格", purchase_price=None)
    assert free["purchase_price"] == 0.0
    assert unfilled["purchase_price"] is None

    export = client.get("/api/export/csv").get_data(as_text=True)
    for rec in (free, unfilled):
        client.delete(f"/api/cartridges/{rec['id']}")
    body = _post_csv(client, export).get_json()
    assert body["data"]["imported"] == 2
    rows = {r["name"]: r for r in database.get_all()}
    assert rows["免费游戏"]["purchase_price"] == 0.0
    assert rows["未填价格"]["purchase_price"] is None


# ── 购入日期 ────────────────────────────────────────────────────────────────

def test_purchased_at_accepts_valid_date(client):
    data = _make_record(client, purchased_at="2026-08-01")
    assert data["purchased_at"] == "2026-08-01"
    # 未来日期（预购）合法，计算端钳制
    data = _make_record(client, name="预购", purchased_at="2030-01-01")
    assert data["purchased_at"] == "2030-01-01"


@pytest.mark.parametrize("bad", ["2026-02-30", "2026-1-1", "2026/08/01", "2026-13-01", "昨天", "20260801"])
def test_purchased_at_rejects_malformed(client, bad):
    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", "purchased_at": bad})
    assert resp.status_code == 400, bad
    assert "购入日期" in resp.get_json()["message"]


def test_purchased_at_clear_and_keep(client):
    rid = _make_record(client, purchased_at="2026-08-01")["id"]
    # 空串清空
    resp = client.put(f"/api/cartridges/{rid}", json={"purchased_at": ""})
    assert resp.get_json()["data"]["purchased_at"] == ""
    # 缺键保留
    client.put(f"/api/cartridges/{rid}", json={"purchased_at": "2026-09-15"})
    resp = client.put(f"/api/cartridges/{rid}", json={"name": "改名"})
    assert resp.get_json()["data"]["purchased_at"] == "2026-09-15"


# ── 藏品类型 ────────────────────────────────────────────────────────────────

def test_item_type_all_values_accepted(client):
    for t in records.VALID_ITEM_TYPES:
        data = _make_record(client, name=f"类型-{t}", item_type=t)
        assert data["item_type"] == t


def test_item_type_invalid_rejected(client):
    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", "item_type": "cartridge"})
    assert resp.status_code == 400
    assert "类型必须为" in resp.get_json()["message"]


def test_item_type_missing_key_keeps_existing(client):
    rid = _make_record(client, item_type="digital")["id"]
    resp = client.put(f"/api/cartridges/{rid}", json={"name": "改名"})
    assert resp.get_json()["data"]["item_type"] == "digital"


# ── 账号 ────────────────────────────────────────────────────────────────────

def test_account_length_and_strip(client):
    data = _make_record(client, account="  港服主号  ")
    assert data["account"] == "港服主号"  # 录入即去空白

    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", "account": "a" * 50})
    assert resp.status_code == 201
    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", "account": "a" * 51})
    assert resp.status_code == 400
    assert "账号" in resp.get_json()["message"]


def test_account_clear_and_keep(client):
    rid = _make_record(client, account="日服")["id"]
    resp = client.put(f"/api/cartridges/{rid}", json={"account": ""})
    assert resp.get_json()["data"]["account"] == ""  # 空串 = 未指定（清空）
    client.put(f"/api/cartridges/{rid}", json={"account": "美服"})
    resp = client.put(f"/api/cartridges/{rid}", json={"name": "改名"})
    assert resp.get_json()["data"]["account"] == "美服"  # 缺键保留


# ── 非字符串标量：purchased_at/account 拒绝为 400（三端同步口径）────────────
# 范围注意：仅这两个字段对非字符串标量两端同判 400（模拟桥亦已对齐）。
# category/name/item_type 收到 bool/数字时两端仍分歧——桌面 falsy 回退
# （PUT 命中 existing → 200，records.parse_payload 的 or 链），安卓经
# optString 字符串化后校验失败 → 400（Parsed.fallbackText / item_type 分支）。
# 勿据此节为这三个字段写「两端/三端均 400」的断言。

@pytest.mark.parametrize("bad", [False, True, 0, 1, 20260801])
def test_purchased_at_rejects_non_string(client, bad):
    """bool/数字不是合法日期载荷：与安卓桥（optString 后不匹配日期正则）同为 400。"""
    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", "purchased_at": bad})
    assert resp.status_code == 400, bad
    assert "购入日期格式" in resp.get_json()["message"]


@pytest.mark.parametrize("bad", [False, True, 0, 1])
def test_account_rejects_non_string(client, bad):
    """bool/数字不是合法账号载荷：桌面端不再吞成清空、安卓端不再写入 "false"。"""
    resp = client.post("/api/cartridges", json={"category": "NS", "name": "x", "account": bad})
    assert resp.status_code == 400, bad
    assert resp.get_json()["message"] == "账号格式不正确"


def test_account_non_string_rejected_on_put(client):
    rid = _make_record(client, account="日服")["id"]
    resp = client.put(f"/api/cartridges/{rid}", json={"account": False})
    assert resp.status_code == 400
    # 显式 null 仍是合法清空载荷（两步式 null 判定不受影响）
    resp = client.put(f"/api/cartridges/{rid}", json={"account": None})
    assert resp.status_code == 200
    assert resp.get_json()["data"]["account"] == ""


def test_account_and_item_type_filters(client):
    """?account=/?item_type= 精确筛选，可与 category/search 组合（设计 §5/§7.1.3）。"""
    _make_record(client, name="港服数字版", item_type="digital", account="港服主号")
    _make_record(client, name="日服实体", item_type="game", account="日服")
    _make_record(client, name="无账号手柄", item_type="controller")

    resp = client.get("/api/cartridges?account=港服主号")
    assert [r["name"] for r in resp.get_json()["data"]] == ["港服数字版"]
    resp = client.get("/api/cartridges?item_type=controller")
    assert [r["name"] for r in resp.get_json()["data"]] == ["无账号手柄"]
    # 组合筛选
    resp = client.get("/api/cartridges?account=港服主号&item_type=game")
    assert resp.get_json()["data"] == []
    resp = client.get("/api/cartridges?item_type=digital&category=NS&search=港服")
    assert [r["name"] for r in resp.get_json()["data"]] == ["港服数字版"]


# ── suggest 与响应形状 ──────────────────────────────────────────────────────

def test_suggest_response_keeps_min_price_and_new_fields(client):
    rec = database.add("NS", "塞尔达传说", 100.0, lowest_price=88.0, account="港服主号")
    # update 是全列覆盖：新字段需显式透传（漏传即重置，与 scripts/link_existing.py 同一陷阱）
    database.update(rec["id"], "NS", "塞尔达传说", 60.0, lowest_price=88.0, account="港服主号")
    resp = client.get("/api/cartridges/suggest?q=塞尔达")
    data = resp.get_json()["data"]
    assert data and data[0]["min_price"] == 60.0  # 系统口径不变（设计 §1.4）
    assert data[0]["purchase_price"] == 60.0
    assert data[0]["lowest_price"] == 88.0
    assert data[0]["account"] == "港服主号"


def test_get_by_id_response_shape(client):
    """记录对象键形状：price 删除、新键齐全（三端同步契约）。"""
    data = _make_record(client)
    for key in ("purchase_price", "lowest_price", "purchased_at", "item_type", "account"):
        assert key in data
    assert "price" not in data


# ── parse_payload 单元层补充 ────────────────────────────────────────────────

def test_parse_payload_bool_beats_float_check():
    """布尔在 float 之前拦截（True 会被 float() 吃成 1.0）。"""
    fields, error = records.parse_payload({"category": "NS", "name": "x", "purchase_price": True})
    assert fields is None and "购入金额" in error
    fields, error = records.parse_payload({"category": "NS", "name": "x", "lowest_price": False})
    assert fields is None and "史低" in error


def test_parse_payload_item_type_empty_falls_back():
    """item_type 空串视同未提供：回退 existing / 默认 game（与 category 同构）。"""
    fields, error = records.parse_payload({"category": "NS", "name": "x", "item_type": ""})
    assert error is None and fields["item_type"] == "game"
    fields, error = records.parse_payload(
        {"category": "NS", "name": "x", "item_type": ""},
        existing={"item_type": "membership"},
    )
    assert error is None and fields["item_type"] == "membership"
