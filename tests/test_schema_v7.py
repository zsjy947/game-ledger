"""schema v7 迁移专项：price 拆分回填、v5/v6 双起点、备份、可重入、索引、
中断现场（W1/W2）恢复与迁移事务化同构。

回填口径（设计 §2.2）：price>0 → purchase_price（v6 语义里 price 就是购入花费）；
price=0 → NULL（旧「未填」哨兵）；lowest_price 置空、purchased_at 留空、
item_type='game'、account=''。price_history 零迁移。
"""

import shutil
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


# ── 中断现场恢复与事务化（迁移改为 BEGIN IMMEDIATE…COMMIT 单事务） ──────────

# 修复前的 executescript 体（无事务包裹）。SQL 文本会原样存进 sqlite_master，
# 这里必须与 database.py 脚本体逐字节同文案——缩进不同都会让 schema 存储
# 与 iterdump 不同构，故保持顶格排版。
_OLD_V7_SCRIPT = """
CREATE TABLE cartridges_v7 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            category TEXT NOT NULL,
            name TEXT NOT NULL,
            purchase_price REAL,
            lowest_price REAL,
            purchased_at TEXT NOT NULL DEFAULT '',
            item_type TEXT NOT NULL DEFAULT 'game',
            account TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            source TEXT NOT NULL DEFAULT '',
            cover TEXT NOT NULL DEFAULT '',
            intro TEXT NOT NULL DEFAULT '',
            alias TEXT NOT NULL DEFAULT ''
        );
        INSERT INTO cartridges_v7 (id, category, name, purchase_price, lowest_price,
                                   purchased_at, item_type, account, notes,
                                   created_at, updated_at, source, cover, intro, alias)
            SELECT id, category, name,
                   CASE WHEN price > 0 THEN price ELSE NULL END,
                   NULL, '', 'game', '',
                   notes, created_at, updated_at, source, cover, intro, alias
            FROM cartridges;
        DROP TABLE cartridges;
        ALTER TABLE cartridges_v7 RENAME TO cartridges;
"""

_INDEX_SQLS = (
    "CREATE INDEX IF NOT EXISTS idx_cartridges_name ON cartridges(name)",
    "CREATE INDEX IF NOT EXISTS idx_cartridges_category ON cartridges(category)",
    "CREATE INDEX IF NOT EXISTS idx_cartridges_updated_at ON cartridges(updated_at)",
    "CREATE INDEX IF NOT EXISTS idx_cartridges_source ON cartridges(source)",
)


def _apply_old_v7(monkeypatch, db_path, *, write_version: bool) -> None:
    """按修复前实现复刻 v7 迁移：逐语句自动提交（无事务包裹）。

    同样走 database.connect()（WAL、外键 PRAGMA 等连接环境与旧代码一致），
    只复刻语句序列本身——用于构造 W2 现场和同构比对基线。
    """
    monkeypatch.setattr(database, "DB_PATH", db_path)
    with database.connect() as conn:
        conn.execute("PRAGMA foreign_keys = OFF")
        conn.execute("DROP TABLE IF EXISTS cartridges_v7")
        conn.executescript(_OLD_V7_SCRIPT)
        conn.execute("PRAGMA foreign_keys = ON")
        for sql in _INDEX_SQLS + ("PRAGMA foreign_key_check",):
            conn.execute(sql)
        if write_version:
            conn.execute("PRAGMA user_version = 7")


def _strip_commit_counters(data: bytes) -> bytes:
    """挖掉 SQLite 头部两处提交计数：offset 24（file change counter）与
    92（version-valid-for），各 4 字节。二者随写事务次数递增——迁移事务化
    恰恰是把多次提交合成一次，计数变小正是修复的预期效果；除此之外
    两个文件必须逐字节相同（schema cookie、页布局与全部数据）。"""
    masked = bytearray(data)
    masked[24:28] = b"\x00\x00\x00\x00"
    masked[92:96] = b"\x00\x00\x00\x00"
    return bytes(masked)


def test_normal_migration_isomorphic_to_old_path(tmp_path, monkeypatch):
    """正常 v6→v7 迁移：事务化后的库文件与修复前逐语句路径逐字节同构
    （除两处提交计数字段），iterdump 文本也一致。"""
    db_old = tmp_path / "old-style.db"
    db_new = tmp_path / "new-style.db"
    _make_v6_db(db_old)
    shutil.copy2(db_old, db_new)  # 同一秒内复制的同源起点，排除时间戳噪声

    _apply_old_v7(monkeypatch, db_old, write_version=True)
    monkeypatch.setattr(database, "DB_PATH", db_new)
    database.init_db()

    b_old = db_old.read_bytes()
    b_new = db_new.read_bytes()
    assert len(b_old) == len(b_new)
    assert _strip_commit_counters(b_old) == _strip_commit_counters(b_new)

    dump_old = list(sqlite3.connect(db_old).iterdump())
    dump_new = list(sqlite3.connect(db_new).iterdump())
    assert dump_old == dump_new


def test_w1_scene_renamed_back_and_keeps_data(tmp_path, monkeypatch):
    """W1 现场（旧实现 DROP 已提交而 RENAME 未及，只剩搬完数据的
    cartridges_v7）：启动后改名恢复，数据保留且迁移完成。"""
    db_path = tmp_path / "prices.db"
    _make_v6_db(db_path)
    conn = sqlite3.connect(db_path)
    # 复刻中断现场：搬运完成、cartridges 已不在，user_version 仍是 6
    conn.executescript(_OLD_V7_SCRIPT)
    conn.commit()
    conn.close()

    conn = _migrate(monkeypatch, db_path)
    conn.row_factory = sqlite3.Row
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 7
        names = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert "cartridges_v7" not in names
        rows = conn.execute(
            "SELECT name, purchase_price, lowest_price, item_type FROM cartridges ORDER BY id"
        ).fetchall()
        assert rows[0]["name"] == "v6有价记录"
        assert rows[0]["purchase_price"] == 389.0
        assert rows[1]["name"] == "v6零价记录"
        assert rows[1]["purchase_price"] is None
        for row in rows:
            assert row["lowest_price"] is None
            assert row["item_type"] == "game"
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        conn.close()


def test_w2_scene_only_corrects_user_version(tmp_path, monkeypatch):
    """W2 现场（结构已 v7、user_version 仍是 6）：启动后只校正版本号，
    不重跑迁移——除 user_version 与两处提交计数字段外，库文件逐字节未动。"""
    db_path = tmp_path / "prices.db"
    _make_v6_db(db_path)
    _apply_old_v7(monkeypatch, db_path, write_version=False)
    before = db_path.read_bytes()

    monkeypatch.setattr(database, "DB_PATH", db_path)
    database.init_db()

    conn = sqlite3.connect(db_path)
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == 7
        rows = conn.execute(
            "SELECT name, purchase_price FROM cartridges ORDER BY id"
        ).fetchall()
        assert rows == [("v6有价记录", 389.0), ("v6零价记录", None)]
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
    finally:
        conn.close()
    # 仅校正版本号：除 user_version（offset 60）与两处提交计数（offset 24/92，
    # user_version 的写入本身是一次提交）外，逐字节相同
    after = db_path.read_bytes()
    masked = bytearray(after)
    for start, end in ((24, 28), (60, 64), (92, 96)):
        masked[start:end] = before[start:end]
    assert bytes(masked) == before
    # 未发生迁移即无需迁移前备份
    assert not (tmp_path / "prices.backup-v6.db").exists()
