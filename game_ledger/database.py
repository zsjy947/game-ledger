"""SQLite 数据访问层。

设计要点：
- 所有 SQL 集中在本模块，路由层只调用函数、不接触 SQL；
- 连接统一通过 connect() 上下文管理器获取，自动提交/回滚，异常时也保证关闭；
- 使用 PRAGMA user_version 做轻量迁移：以后改表只需把 SCHEMA_VERSION 加 1，
  并在 MIGRATIONS 中追加对应版本的语句；
- 全部查询使用参数绑定，杜绝 SQL 注入。
"""

import shutil
import sqlite3
from contextlib import contextmanager

from .config import DB_PATH

def _add_source_column(conn) -> None:
    """v1 → v2：新增来源字段（先检查列是否存在，保证可重入）。"""
    columns = [row["name"] for row in conn.execute("PRAGMA table_info(cartridges)")]
    if "source" not in columns:
        conn.execute("ALTER TABLE cartridges ADD COLUMN source TEXT NOT NULL DEFAULT ''")


def _add_cover_intro_columns(conn) -> None:
    """v2 → v3：新增游戏库关联字段（封面 ID 与游戏介绍）。"""
    columns = [row["name"] for row in conn.execute("PRAGMA table_info(cartridges)")]
    if "cover" not in columns:
        conn.execute("ALTER TABLE cartridges ADD COLUMN cover TEXT NOT NULL DEFAULT ''")
    if "intro" not in columns:
        conn.execute("ALTER TABLE cartridges ADD COLUMN intro TEXT NOT NULL DEFAULT ''")


def _add_price_history_table(conn) -> None:
    """v3 → v4：新增价格历史表，并为存量记录播种当前价格作为起点。

    ON DELETE CASCADE + connect() 里的 foreign_keys=ON，删卡带时历史自动清理。
    播种用 updated_at 近似该价格的实际设置时间。
    """
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS price_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cartridge_id INTEGER NOT NULL REFERENCES cartridges(id) ON DELETE CASCADE,
            price REAL NOT NULL,
            changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_price_history_cartridge
            ON price_history(cartridge_id);
        INSERT INTO price_history (cartridge_id, price, changed_at)
            SELECT id, price, updated_at FROM cartridges WHERE price > 0;
        """
    )


def _add_alias_column(conn) -> None:
    """v4 → v5：新增用户自定义别名字段（用于搜索联想，如「野炊」）。"""
    columns = [row["name"] for row in conn.execute("PRAGMA table_info(cartridges)")]
    if "alias" not in columns:
        conn.execute("ALTER TABLE cartridges ADD COLUMN alias TEXT NOT NULL DEFAULT ''")


def _recreate_cartridge_indexes(conn) -> None:
    """整表重建（v6/v7 的 DROP+RENAME 模式）后恢复索引并复核外键。

    DROP TABLE 连带删除了旧索引，四个查询索引全部重建（IF NOT EXISTS 幂等）；
    v6/v7 两处共用，改索引清单只动这里。
    """
    for sql in (
        "CREATE INDEX IF NOT EXISTS idx_cartridges_name ON cartridges(name)",
        "CREATE INDEX IF NOT EXISTS idx_cartridges_category ON cartridges(category)",
        "CREATE INDEX IF NOT EXISTS idx_cartridges_updated_at ON cartridges(updated_at)",
        "CREATE INDEX IF NOT EXISTS idx_cartridges_source ON cartridges(source)",
        "PRAGMA foreign_key_check",
    ):
        conn.execute(sql)


def _relax_category_constraint(conn) -> None:
    """v5 → v6：重建 cartridges 去掉 CHECK (category IN ('NS','NS2'))。

    SQLite 无法 ALTER 约束，只能建新表搬运；分类合法性从 v6 起由
    records.VALID_CATEGORIES 在写入前校验（DB 层不再关心，新增平台无需迁移）。
    搬运保留 id 与全部列，price_history 经外键继续有效；连接上先关外键，
    避免 DROP 父表触发约束（executescript 前无打开的事务，PRAGMA 生效）。
    先清掉可能残留的半成品 cartridges_v6（上次迁移中断留下的），保证
    可重入——对齐安卓侧 StorageBridge 的同款修法；极端情况下 cartridges
    主表若已不存在，下方 INSERT...SELECT 会失败，属可接受（迁移窗口极窄，
    且迁移前已有 backup-v5 兜底）。
    """
    conn.execute("PRAGMA foreign_keys = OFF")
    # 防半成品：清掉上次中断迁移可能残留的 cartridges_v6 再重建
    conn.execute("DROP TABLE IF EXISTS cartridges_v6")
    conn.executescript(
        """
        CREATE TABLE cartridges_v6 (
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
        INSERT INTO cartridges_v6 (id, category, name, price, notes, created_at,
                                   updated_at, source, cover, intro, alias)
            SELECT id, category, name, price, notes, created_at,
                   updated_at, source, cover, intro, alias
            FROM cartridges;
        DROP TABLE cartridges;
        ALTER TABLE cartridges_v6 RENAME TO cartridges;
        """
    )
    conn.execute("PRAGMA foreign_keys = ON")
    _recreate_cartridge_indexes(conn)


def _split_price_into_purchase_and_lowest(conn) -> None:
    """v6 → v7：price 拆为 purchase_price/lowest_price，新增 purchased_at/item_type/account。

    需要值变换（0 哨兵→NULL）而 ALTER TABLE 做不到，沿用 v6 的建新表搬运模式：
    先 PRAGMA foreign_keys=OFF 再 DROP 父表，防级联清空 price_history（该 PRAGMA
    在事务内是空操作，须在事务外先行）。搬运整体包在 BEGIN IMMEDIATE…COMMIT 里
    （executescript 可执行事务语句），消除「逐语句自动提交」留下的两个中断窗口：
    DROP 已提交而 RENAME 未及（数据只剩 v7 表）、RENAME 已提交而版本号未写回
    （重跑会因 price 列不存在而炸库，后者由 init_db 的结构判定兜住）。
    残留 cartridges_v7 的处置（对齐安卓侧同款语义）：
    - cartridges 在而 v7 表残留（CREATE 后中断）→ 清掉重建，可重入；
    - cartridges 不在而 v7 表在（旧实现的 W1 现场）→ v7 表已是搬运完成的
      完整数据，改回正名即迁移事实上已完成，不再重跑搬运。
    回填规则：price>0 → purchase_price（v6 语义里 price 就是购入花费）；
    price=0 → NULL（旧「未填」哨兵，按未填迁移才保住「只统计有购入金额」口径）；
    lowest_price 置空待补录、purchased_at 留空（读时回退 created_at）、
    item_type='game'、account=''（均为 v7 新维度，不猜测）。
    price_history 零迁移：历史行记录的本来就是「当时的购入金额」，语义原样承接。
    """
    conn.execute("PRAGMA foreign_keys = OFF")
    tables = {
        row["name"]
        for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
    }
    if "cartridges" not in tables and "cartridges_v7" in tables:
        # W1 恢复：改回正名后表已是 v7 形态，迁移事实上已完成
        conn.execute("ALTER TABLE cartridges_v7 RENAME TO cartridges")
        conn.execute("PRAGMA foreign_keys = ON")
        _recreate_cartridge_indexes(conn)
        return
    # 防半成品：清掉上次中断迁移可能残留的 cartridges_v7 再重建
    conn.execute("DROP TABLE IF EXISTS cartridges_v7")
    conn.executescript(
        """
        BEGIN IMMEDIATE;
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
        COMMIT;
        """
    )
    conn.execute("PRAGMA foreign_keys = ON")
    # 不为 account/item_type 建索引——个人账本量级（精确匹配全表扫描）足够，
    # 拒绝过度设计
    _recreate_cartridge_indexes(conn)


# 当前 schema 版本
SCHEMA_VERSION = 7

_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS cartridges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL CHECK (category IN ('NS', 'NS2')),
    name TEXT NOT NULL,
    price REAL NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
)
"""

# 每个版本的迁移步骤：SQL 字符串（要求幂等）或接受连接对象的函数
MIGRATIONS: dict[int, list] = {
    1: [
        _TABLE_SQL,
        "CREATE INDEX IF NOT EXISTS idx_cartridges_name ON cartridges(name)",
        "CREATE INDEX IF NOT EXISTS idx_cartridges_category ON cartridges(category)",
        "CREATE INDEX IF NOT EXISTS idx_cartridges_updated_at ON cartridges(updated_at)",
    ],
    2: [
        _add_source_column,
        "CREATE INDEX IF NOT EXISTS idx_cartridges_source ON cartridges(source)",
    ],
    3: [
        _add_cover_intro_columns,
    ],
    4: [
        _add_price_history_table,
    ],
    5: [
        _add_alias_column,
    ],
    6: [
        _relax_category_constraint,
    ],
    7: [
        _split_price_into_purchase_and_lowest,
    ],
}


@contextmanager
def connect():
    """获取数据库连接：退出时自动提交，异常时回滚，最终一定关闭。"""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=5)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    """建表、建索引并执行未应用的迁移；已有数据不受影响。

    迁移前会先把旧库备份为 data/prices.backup-v<旧版本>.db。
    """
    with connect() as conn:
        (version,) = conn.execute("PRAGMA user_version").fetchone()
        if version >= SCHEMA_VERSION:
            return

        # 结构判定（对齐安卓侧 hasColumn 语义）：cartridges 已是 v7 形态而版本号
        # 未写回（W2 现场：迁移提交后、版本号写回前中断）——迁移事实上已完成，
        # 重跑反而会因 price 列不存在而炸库，这里只补索引与版本号（无数据变更，
        # 不走迁移前备份）
        columns = [row["name"] for row in conn.execute("PRAGMA table_info(cartridges)")]
        if "purchase_price" in columns:
            _recreate_cartridge_indexes(conn)
            conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            return

        # 迁移前备份旧库，保证数据安全（全新空库没有任何用户表，无需备份）
        has_tables = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1"
        ).fetchone() is not None
        if has_tables:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            backup = DB_PATH.with_name(f"prices.backup-v{version}.db")
            if not backup.exists():
                shutil.copy2(DB_PATH, backup)

        for v in range(version + 1, SCHEMA_VERSION + 1):
            for step in MIGRATIONS[v]:
                if callable(step):
                    step(conn)
                else:
                    conn.executescript(step)
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")


def _to_dict(row) -> dict | None:
    return dict(row) if row is not None else None


# ── 查询 ────────────────────────────────────────────────────────────────────

def _escape_like(term: str) -> str:
    r"""转义 LIKE 通配符：用户输入的 % _ \ 按字面匹配，不当通配符。"""
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def get_all(
    search: str | None = None,
    category: str | None = None,
    source: str | None = None,
    item_type: str | None = None,
    account: str | None = None,
) -> list[dict]:
    """获取全部卡带，支持名称模糊搜索与分类/来源/类型/账号筛选，按更新时间倒序。"""
    query = "SELECT * FROM cartridges WHERE 1=1"
    params: list = []
    if search:
        like = f"%{_escape_like(search)}%"
        query += " AND (name LIKE ? ESCAPE '\\' OR alias LIKE ? ESCAPE '\\')"
        params.extend([like, like])
    if category:
        query += " AND category = ?"
        params.append(category)
    if source:
        query += " AND source = ?"
        params.append(source)
    if item_type:
        query += " AND item_type = ?"
        params.append(item_type)
    if account:
        query += " AND account = ?"
        params.append(account)
    query += " ORDER BY updated_at DESC, id DESC"

    with connect() as conn:
        rows = conn.execute(query, params).fetchall()
    return [dict(row) for row in rows]


def get_by_id(cartridge_id: int) -> dict | None:
    """按 ID 获取单条记录，不存在时返回 None。"""
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM cartridges WHERE id = ?", (cartridge_id,)
        ).fetchone()
    return _to_dict(row)


def search_suggest(name: str) -> list[dict]:
    """输入联想：名称/别名精确匹配优先，其余模糊匹配，最多返回 5 条。"""
    with connect() as conn:
        exact = conn.execute(
            "SELECT * FROM cartridges WHERE name = ? OR alias = ?", (name, name)
        ).fetchall()
        exclude_ids = [row["id"] for row in exact]
        like = f"%{_escape_like(name)}%"
        fuzzy_sql = (
            "SELECT * FROM cartridges WHERE (name LIKE ? ESCAPE '\\' OR alias LIKE ? ESCAPE '\\')"
        )
        params: list = [like, like]
        if exclude_ids:
            fuzzy_sql += f" AND id NOT IN ({','.join('?' * len(exclude_ids))})"
            params += exclude_ids
        fuzzy = conn.execute(fuzzy_sql + " LIMIT 5", params).fetchall()
    results = [dict(row) for row in exact]
    results += [dict(row) for row in fuzzy[: max(0, 5 - len(results))]]
    return results


# ── 写入 ────────────────────────────────────────────────────────────────────

def _record_price(conn, cartridge_id: int, price: float | None, changed_at: str | None = None) -> None:
    """写入一条价格历史（跟踪购入金额的变化轨迹）。

    v7 起条件为「非 NULL 即写」：0 是真实零元（免费/兑换）照写入库，
    NULL=未填不产生轨迹。changed_at 用于 CSV 导入保真（沿用记录的原始
    时间），默认当前时间。
    """
    if price is None:
        return
    if changed_at:
        conn.execute(
            "INSERT INTO price_history (cartridge_id, price, changed_at) VALUES (?, ?, ?)",
            (cartridge_id, price, changed_at),
        )
    else:
        conn.execute(
            "INSERT INTO price_history (cartridge_id, price) VALUES (?, ?)",
            (cartridge_id, price),
        )


def add(
    category: str,
    name: str,
    purchase_price: float | None,
    notes: str = "",
    source: str = "",
    cover: str = "",
    intro: str = "",
    alias: str = "",
    *,
    lowest_price: float | None = None,
    purchased_at: str = "",
    item_type: str = "game",
    account: str = "",
    created_at: str | None = None,
    updated_at: str | None = None,
) -> dict:
    """新增一条记录，返回完整的新记录。

    purchase_price：购入金额，None=未填、0=真实零元；非 NULL 时播种一条
    价格历史作为起点（史低 lowest_price 是申报口径，不入历史）。
    created_at/updated_at：可选的显式时间戳（CSV 导入保真，需已通过
    records.parse_payload 的格式校验），缺省由数据库取当前时间。
    """
    columns = [
        "category", "name", "purchase_price", "lowest_price", "purchased_at",
        "item_type", "account", "notes", "source", "cover", "intro", "alias",
    ]
    values: list = [
        category, name, purchase_price, lowest_price, purchased_at,
        item_type, account, notes, source, cover, intro, alias,
    ]
    for key, value in (("created_at", created_at), ("updated_at", updated_at)):
        if value:
            columns.append(key)
            values.append(value)
    with connect() as conn:
        cursor = conn.execute(
            f"INSERT INTO cartridges ({', '.join(columns)})"
            f" VALUES ({', '.join('?' * len(columns))})",
            values,
        )
        _record_price(conn, cursor.lastrowid, purchase_price, changed_at=updated_at or created_at)
        row = conn.execute(
            "SELECT * FROM cartridges WHERE id = ?", (cursor.lastrowid,)
        ).fetchone()
    return dict(row)


def update(
    cartridge_id: int,
    category: str,
    name: str,
    purchase_price: float | None,
    notes: str = "",
    source: str = "",
    cover: str = "",
    intro: str = "",
    alias: str = "",
    *,
    lowest_price: float | None = None,
    purchased_at: str = "",
    item_type: str = "game",
    account: str = "",
) -> dict | None:
    """更新指定记录并返回更新后的数据；记录不存在时返回 None。

    购入金额变化时自动追加历史：NULL→数值、数值→数值（差值超阈值）都记；
    数值→NULL 不记——历史是既有事实，不因清空而抹除，走势图最后一点即
    最后一次填过的价。
    """
    with connect() as conn:
        old = conn.execute(
            "SELECT purchase_price FROM cartridges WHERE id = ?", (cartridge_id,)
        ).fetchone()
        if old is None:
            return None
        cursor = conn.execute(
            """UPDATE cartridges
               SET category = ?, name = ?, purchase_price = ?, lowest_price = ?,
                   purchased_at = ?, item_type = ?, account = ?,
                   notes = ?, source = ?, cover = ?, intro = ?, alias = ?,
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = ?""",
            (category, name, purchase_price, lowest_price, purchased_at,
             item_type, account, notes, source, cover, intro, alias, cartridge_id),
        )
        if cursor.rowcount == 0:
            return None
        old_price = old["purchase_price"]
        if purchase_price is not None and (
            old_price is None or abs(purchase_price - old_price) > 1e-9
        ):
            _record_price(conn, cartridge_id, purchase_price)
        row = conn.execute(
            "SELECT * FROM cartridges WHERE id = ?", (cartridge_id,)
        ).fetchone()
    return _to_dict(row)


def delete(cartridge_id: int) -> bool:
    """删除指定记录，返回是否确实删除了一条（价格历史级联清理）。"""
    with connect() as conn:
        cursor = conn.execute("DELETE FROM cartridges WHERE id = ?", (cartridge_id,))
        return cursor.rowcount > 0


# ── 价格历史 ────────────────────────────────────────────────────────────────

def get_price_history(cartridge_id: int) -> list[dict]:
    """按时间正序返回某条卡带的价格变化记录。"""
    with connect() as conn:
        rows = conn.execute(
            "SELECT price, changed_at FROM price_history"
            " WHERE cartridge_id = ? ORDER BY changed_at ASC, id ASC",
            (cartridge_id,),
        ).fetchall()
    return [dict(row) for row in rows]


def get_min_prices(cartridge_ids: list[int]) -> dict[int, float | None]:
    """批量取历史最低价（联想接口用）；无历史记录的 id 不在返回里。"""
    if not cartridge_ids:
        return {}
    placeholders = ",".join("?" * len(cartridge_ids))
    with connect() as conn:
        rows = conn.execute(
            f"SELECT cartridge_id, MIN(price) AS min_price FROM price_history"
            f" WHERE cartridge_id IN ({placeholders}) GROUP BY cartridge_id",
            cartridge_ids,
        ).fetchall()
    return {row["cartridge_id"]: row["min_price"] for row in rows}
