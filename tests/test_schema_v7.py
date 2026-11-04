"""schema v7 迁移专项：price 拆分回填、v5/v6 双起点、备份、可重入、索引。

回填口径（设计 §2.2）：price>0 → purchase_price（v6 语义里 price 就是购入花费）；
price=0 → NULL（旧「未填」哨兵）；lowest_price 置空、purchased_at 留空、
item_type='game'、account=''。price_history 零迁移。
"""

import sqlite3

from game_ledger import database

_PRICE_HISTORY_DDL = """
CREATE TABLE price_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cartridge_id INTEGER NOT NULL REFERENCES cartridges(id) ON DELETE CASCADE,
    price REAL NOT NULL,
    changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
"""


def _make_v5_db(db_path) -> None:
    """v5 旧库：含 CHECK 约束、price>0 与 price=0（未填哨兵）两行 + 价格历史。"""
    conn = sqlite3.connect(db_path)
    conn.executescript(
        f"""
        CREATE TABLE cartridges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL CHECK (category IN ('NS', 'NS2')),
            name TEXT NOT NULL,
            price REAL NOT NULL DEFAULT 0,
            notes TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            source TEXT NOT NULL DEFAULT '',
            cover TEXT NOT NULL DEFAULT '',
            intro TEXT NOT NULL DEFAULT '',
            alias TEXT NOT NULL DEFAULT ''
        );
        {_PRICE_HISTORY_DDL}
        INSERT INTO cartridges (category, name, price, alias)
            VALUES ('NS', '有价卡带', 185.5, '野炊'),
                   ('NS2', '零价卡带', 0, '');
        INSERT INTO price_history (cartridge_id, price, changed_at)
            VALUES (1, 185.5, '2026-01-01 00:00:00'), (1, 159.0, '2026-02-01 00:00:00');
        PRAGMA user_version = 5;
        """
    )
    conn.commit()
    conn.close()


def _make_v6_db(db_path) -> None:
    """v6 库：无 CHECK 约束、price 列（dev 库已到 v6 的路径）。"""
    conn = sqlite3.connect(db_path)
    conn.executescript(
        f"""
        CREATE TABLE cartridges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL,
            name TEXT NOT NULL,
            price REAL NOT NULL DEFAULT 0,
            notes TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            source TEXT NOT NULL DEFAULT '',
            cover TEXT NOT NULL DEFAULT '',
            intro TEXT NOT NULL DEFAULT '',
            alias TEXT NOT NULL DEFAULT ''
        );
        {_PRICE_HISTORY_DDL}
        INSERT INTO cartridges (category, name, price)
            VALUES ('PS5', 'v6有价记录', 389.0),
                   ('NS', 'v6零价记录', 0);
        PRAGMA user_version = 6;
        """
    )
    conn.commit()
    conn.close()


def _migrate(monkeypatch, db_path):
    monkeypatch.setattr(database, "DB_PATH", db_path)
    database.init_db()
    return sqlite3.connect(db_path)


def test_v5_to_v7_chained_migration(tmp_path, monkeypatch):
    """v5 库首启连跑 v6+v7：0 哨兵回填为 NULL，其余行值与新列默认值到位。"""
    db_path = tmp_path / "prices.db"
    _make_v5_db(db_path)
    conn = _migrate(monkeypatch, db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 7
        rows = conn.execute("SELECT * FROM cartridges ORDER BY id").fetchall()
        assert rows[0]["name"] == "有价卡带"
        assert rows[0]["purchase_price"] == 185.5  # price>0 原值回填
        assert rows[1]["name"] == "零价卡带"
        assert rows[1]["purchase_price"] is None  # 旧 0 哨兵 → NULL（未填）
        for row in rows:
            assert row["lowest_price"] is None  # 史低置空待补录
            assert row["purchased_at"] == ""  # 不从 created_at 猜测回填
            assert row["item_type"] == "game"
            assert row["account"] == ""
        # price_history 零迁移：行数与内容不变
        history = conn.execute(
            "SELECT cartridge_id, price FROM price_history ORDER BY id"
        ).fetchall()
        assert [(h["cartridge_id"], h["price"]) for h in history] == [(1, 185.5), (1, 159.0)]
    finally:
        conn.close()


def test_v6_to_v7_migration(tmp_path, monkeypatch):
    """v6 库直迁 v7（覆盖「dev 库已到 v6」路径），回填断言同 v5 链。"""
    db_path = tmp_path / "prices.db"
    _make_v6_db(db_path)
    conn = _migrate(monkeypatch, db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 7
        rows = conn.execute("SELECT * FROM cartridges ORDER BY id").fetchall()
        assert rows[0]["category"] == "PS5"  # v6 起无 CHECK，非 NS/NS2 值保留
        assert rows[0]["purchase_price"] == 389.0
        assert rows[1]["purchase_price"] is None
        for row in rows:
            assert row["lowest_price"] is None
            assert row["purchased_at"] == ""
            assert row["item_type"] == "game"
            assert row["account"] == ""
    finally:
        conn.close()


def test_v7_backup_created_with_old_version(tmp_path, monkeypatch):
    """迁移前备份旧库，备份文件名带起点版本号（v5/v6 两个起点各验一次）。"""
    db_path = tmp_path / "prices.db"
    _make_v5_db(db_path)
    _migrate(monkeypatch, db_path)
    assert (tmp_path / "prices.backup-v5.db").exists()

    db_path2 = tmp_path / "v6.db"
    _make_v6_db(db_path2)
    _migrate(monkeypatch, db_path2)
    assert (tmp_path / "prices.backup-v6.db").exists()


def test_v7_migration_reentrant(tmp_path, monkeypatch):
    """中断残留的 cartridges_v7 半成品先清理再重建，重跑迁移不炸。"""
    db_path = tmp_path / "prices.db"
    _make_v6_db(db_path)
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE cartridges_v7 (id INTEGER PRIMARY KEY, junk TEXT)")
    conn.execute("INSERT INTO cartridges_v7 VALUES (999, '半成品')")
    conn.commit()
    conn.close()

    conn = _migrate(monkeypatch, db_path)
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 7
        names = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "cartridges_v7" not in names  # 半成品已清理，正式表名是 cartridges
        rows = conn.execute(
            "SELECT name, purchase_price FROM cartridges ORDER BY id"
        ).fetchall()
        assert rows == [("v6有价记录", 389.0), ("v6零价记录", None)]
    finally:
        conn.close()


def test_v7_indexes_recreated(tmp_path, monkeypatch):
    """四个原索引随整表重建恢复，外键引用完整（foreign_key_check 为空）。"""
    db_path = tmp_path / "prices.db"
    _make_v5_db(db_path)
    conn = _migrate(monkeypatch, db_path)
    try:
        indexes = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='cartridges'"
            )
        }
        assert {
            "idx_cartridges_name",
            "idx_cartridges_category",
            "idx_cartridges_updated_at",
            "idx_cartridges_source",
        } <= indexes
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        conn.close()
