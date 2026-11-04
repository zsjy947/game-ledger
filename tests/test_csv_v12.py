"""v1.2 CSV 契约：15 列新序、旧 price 列浮点层映射、往返保真、三元组去重。"""

import io

from game_ledger import database


def _post_csv(client, text: str, filename: str = "test.csv"):
    return client.post(
        "/api/import/csv",
        data={"file": (io.BytesIO(text.encode("utf-8")), filename)},
        content_type="multipart/form-data",
    )


def test_export_headers_15_columns(client):
    """列序契约：purchase_price 原位替换 price（前 11 列与 v1.1.0 导出物理一致），
    4 个新列追加尾部（设计 §6.1）。"""
    resp = client.get("/api/export/csv")
    body = resp.get_data(as_text=True)
    header = body.lstrip("\ufeff").splitlines()[0]
    assert header == ",".join(
        [
            "id", "category", "name", "alias", "purchase_price", "source", "cover",
            "intro", "notes", "created_at", "updated_at", "lowest_price",
            "purchased_at", "item_type", "account",
        ]
    )


def test_export_null_money_is_empty_cell(client):
    """可空数值 NULL → 空单元格（不是 "0"、不是 "None"）；0 照写 0.0。"""
    database.add("NS", "未填记录", None)
    database.add("NS", "免费记录", 0)
    body = client.get("/api/export/csv").get_data(as_text=True)
    unfilled = next(line for line in body.splitlines() if "未填记录" in line)
    free = next(line for line in body.splitlines() if "免费记录" in line)
    # 精确断言：按新列序 purchase_price 是第 5 列（索引 4）
    assert unfilled.split(",")[4] == ""
    assert free.split(",")[4] == "0.0"
    assert "None" not in unfilled


def test_legacy_price_column_mapping(client):
    """旧 v1.1.0 导出（price 列）导入：浮点层映射，0 哨兵（"0.0" 与手填 "0"）→ NULL。"""
    text = (
        "category,name,price\n"
        "NS,有价游戏,185.5\n"
        "NS,导出器零,0.0\n"  # v1.1.0 csv.writer 对 0.0 的真实写法
        "NS,手填零,0\n"  # 手填写法
        "NS,负价游戏,-5\n"
        "NS,坏价游戏,abc\n"
    )
    resp = _post_csv(client, text)
    body = resp.get_json()
    assert body["success"] is True
    assert body["data"]["imported"] == 3
    assert body["data"]["failed"] == 2  # 负数与非法串照旧行级报错，不因映射放宽
    rows = {r["name"]: r for r in database.get_all()}
    assert rows["有价游戏"]["purchase_price"] == 185.5
    assert rows["导出器零"]["purchase_price"] is None
    assert rows["手填零"]["purchase_price"] is None


def test_legacy_price_ignored_when_purchase_price_present(client):
    """两列并存时 purchase_price 优先，旧 price 忽略（设计 §6.2）。"""
    text = (
        "category,name,purchase_price,price\n"
        "NS,双列游戏,111,999\n"
    )
    resp = _post_csv(client, text)
    assert resp.get_json()["data"]["imported"] == 1
    row = database.get_all(search="双列游戏")[0]
    assert row["purchase_price"] == 111.0


def test_new_format_roundtrip_full_fidelity(client):
    """新格式 15 列往返：purchase/lowest/purchased_at/item_type/account 全保真；
    NULL → 空单元格 → NULL。"""
    full = database.add(
        "PS5", "PS+ 二档 12 个月", 388.0,
        lowest_price=299.0, purchased_at="2026-11-01",
        item_type="membership", account="港服主号",
        source="支付宝刷券", notes="券后价",
    )
    empty = database.add("NS", "只记史低", None, lowest_price=199.0)
    export = client.get("/api/export/csv").get_data(as_text=True)
    for rec in (full, empty):
        assert database.delete(rec["id"])

    body = _post_csv(client, export).get_json()
    assert body["success"] is True
    assert body["data"]["imported"] == 2

    rows = {r["name"]: r for r in database.get_all()}
    restored = rows["PS+ 二档 12 个月"]
    assert restored["purchase_price"] == 388.0
    assert restored["lowest_price"] == 299.0
    assert restored["purchased_at"] == "2026-11-01"
    assert restored["item_type"] == "membership"
    assert restored["account"] == "港服主号"
    assert restored["source"] == "支付宝刷券"
    assert restored["notes"] == "券后价"
    restored_empty = rows["只记史低"]
    assert restored_empty["purchase_price"] is None
    assert restored_empty["lowest_price"] == 199.0


def test_triple_dedup_key(client):
    """去重键 (category, item_type, name)：同游戏实体+数字版各一条都导入，同三元组跳过。"""
    text = (
        "category,name,item_type,purchase_price\n"
        "NS,塞尔达传说,game,199\n"
        "NS,塞尔达传说,digital,99\n"
    )
    body = _post_csv(client, text).get_json()
    assert body["data"]["imported"] == 2

    # 再次导入同三元组 → 全部跳过
    body = _post_csv(client, text).get_json()
    assert body["data"]["imported"] == 0
    assert body["data"]["skipped"] == 2

    # 与库里二元组相同但类型不同的旧行为对比：旧键会把第二条跳掉，新键不会
    rows = database.get_all(search="塞尔达传说")
    assert {(r["item_type"], r["purchase_price"]) for r in rows} == {
        ("game", 199.0), ("digital", 99.0)
    }


def test_legacy_row_defaults_for_new_columns(client):
    """旧文件缺新列 → 走缺省分支（NULL/''/'game'/''），不报错。"""
    body = _post_csv(client, "category,name,price\nNS,旧格式行,50\n").get_json()
    assert body["data"]["imported"] == 1
    row = database.get_all(search="旧格式行")[0]
    assert row["purchase_price"] == 50.0
    assert row["lowest_price"] is None
    assert row["purchased_at"] == ""
    assert row["item_type"] == "game"
    assert row["account"] == ""
