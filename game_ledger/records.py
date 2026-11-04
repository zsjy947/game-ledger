"""卡带记录的领域逻辑：字段校验、CSV 导入/导出解析。

路由层只做 HTTP（解析请求、构造响应），校验与 CSV 解析集中在本模块，
所有 SQL 仍集中在 database.py——「records 校验 → database 落库」构成领域层。
"""

import csv
import io
import math
import re
from datetime import datetime

# 收藏分类与大平台配置：单一数据源——校验、模板注入、前端下拉/配色/统计卡
# 全部由此驱动。新增平台只需在此追加（数据库层面 v6 起已无 CHECK 约束）。
# platform 指向 PLATFORMS[].value，用于顶端统计卡按大平台汇总。
PLATFORMS = (
    {"value": "nintendo", "label": "任天堂", "class": "nintendo"},
    {"value": "playstation", "label": "PlayStation", "class": "playstation"},
)
CATEGORIES = (
    {"value": "NS", "label": "NS", "class": "ns", "platform": "nintendo"},
    {"value": "NS2", "label": "NS2", "class": "ns2", "platform": "nintendo"},
    {"value": "PS4", "label": "PS4", "class": "ps4", "platform": "playstation"},
    {"value": "PS5", "label": "PS5", "class": "ps5", "platform": "playstation"},
)
VALID_CATEGORIES = tuple(c["value"] for c in CATEGORIES)

# 藏品类型：与分类正交的第二维度（v7 新增）——分类表达「挂在哪个平台生态」，
# 类型表达「物品形态」。class 统一 type- 前缀，7 值共享中性色、不逐值配色。
ITEM_TYPES = (
    {"value": "game",       "label": "实体游戏", "class": "type-game"},
    {"value": "digital",    "label": "数字版",   "class": "type-digital"},
    {"value": "console",    "label": "主机",     "class": "type-console"},
    {"value": "controller", "label": "手柄",     "class": "type-controller"},
    {"value": "storage",    "label": "存储",     "class": "type-storage"},
    {"value": "accessory",  "label": "周边配件", "class": "type-accessory"},
    {"value": "membership", "label": "会员",     "class": "type-membership"},
)
VALID_ITEM_TYPES = tuple(t["value"] for t in ITEM_TYPES)
ITEM_TYPE_LABELS = tuple(t["label"] for t in ITEM_TYPES)
DEFAULT_ITEM_TYPE = "game"

# 来源预设选项（前端下拉框以此为准，选择「其他」时可自由填写）
SOURCE_PRESETS = ("拼多多福袋", "拼多多V3", "支付宝刷券")

MAX_SOURCE_LENGTH = 50
MAX_ACCOUNT_LENGTH = 50
MAX_INTRO_LENGTH = 6000
MAX_COVER_LENGTH = 64
MAX_ALIAS_LENGTH = 100

# SQLite CURRENT_TIMESTAMP 的格式（CSV 往返时校验时间戳列）
TIMESTAMP_RE = re.compile(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}")
# 购入日期：日粒度 YYYY-MM-DD；先正则后 strptime，拒绝 2026-02-30 / 2026-1-1
PURCHASED_AT_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

# CSV 列序：purchase_price 原位替换旧 price（前 11 列与 v1.1.0 导出物理位置
# 一致），4 个 v7 新列追加在尾部；导入按表头名解析，列序只为人工 diff 友好。
CSV_FIELDS = (
    "id", "category", "name", "alias", "purchase_price", "source", "cover", "intro",
    "notes", "created_at", "updated_at", "lowest_price", "purchased_at", "item_type", "account",
)
CSV_REQUIRED = ("category", "name")


def _parse_money(
    body: dict, src: dict, key: str, error: str
) -> tuple[float | None, str | None]:
    """解析可空金额字段（v7 语义：NULL=未填，0=真实零元）。

    缺键→回退 existing（新建为 NULL）；键存在且值为 null/空白串→NULL（清空）；
    bool/NaN/±Inf/负数/非法字符串→error；其余解析为 float。
    """
    if key not in body:
        return src.get(key), None
    raw = body[key]
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, None
    if isinstance(raw, bool):
        return None, error
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None, error
    # NaN/Infinity 能通过转换却无法按预期写库（SQLite 存为 NULL）
    if not math.isfinite(value) or value < 0:
        return None, error
    return value, None


def _parse_purchased_at(body: dict, src: dict) -> tuple[str | None, str | None]:
    """解析购入日期：空=未填('')；必须是真实存在的 YYYY-MM-DD（允许未来日期）。

    显式 null 视为清空；非字符串标量（bool/数字）按格式错误拒绝——
    安卓桥经 optString 字符串化后同样匹配不上日期格式（"false"/"0"），
    两端同为 400，不因 falsy 吞值产生「桌面清空 / 安卓报错」的分歧。
    """
    raw = body.get("purchased_at") if "purchased_at" in body else src.get("purchased_at")
    if raw is None:
        return "", None
    if not isinstance(raw, str):
        return None, "购入日期格式需为 YYYY-MM-DD"
    value = raw.strip()
    if not value:
        return "", None
    if not PURCHASED_AT_RE.fullmatch(value):
        return None, "购入日期格式需为 YYYY-MM-DD"
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError:
        return None, "购入日期格式需为 YYYY-MM-DD"
    return value, None


def parse_payload(body: dict, existing: dict | None = None) -> tuple[dict | None, str | None]:
    """解析并校验记录字段，返回 (字段字典, None) 或 (None, 错误消息)。

    更新场景传入 existing，未提供的字段回退到已有记录的值；
    created_at/updated_at 仅在调用方显式提供且格式合法时包含在结果里
    （CSV 导入保真用；普通 API 不传，由数据库取当前时间）。
    旧 `price` 键不再被读取（v7 干净切换，旧数据兼容只做在 CSV 导入）。
    """
    src = existing or {}
    category = str(body.get("category") or src.get("category") or "").strip()
    name = str(body.get("name") or src.get("name") or "").strip()
    # 文本字段「键出现（哪怕空值/null）= 覆盖」：显式 null 视为清空，不落成 "None" 串
    notes = str((body.get("notes") if "notes" in body else src.get("notes")) or "").strip()
    source = str((body.get("source") if "source" in body else src.get("source")) or "").strip()
    cover = str((body.get("cover") if "cover" in body else src.get("cover")) or "").strip()
    intro = str((body.get("intro") if "intro" in body else src.get("intro")) or "").strip()
    alias = str((body.get("alias") if "alias" in body else src.get("alias")) or "").strip()

    if category not in VALID_CATEGORIES:
        return None, "分类必须为 " + "/".join(VALID_CATEGORIES)
    if not name:
        return None, "名称不能为空"
    if len(source) > MAX_SOURCE_LENGTH:
        return None, f"来源不能超过 {MAX_SOURCE_LENGTH} 个字符"
    if len(cover) > MAX_COVER_LENGTH:
        return None, "封面引用无效"
    if len(intro) > MAX_INTRO_LENGTH:
        return None, f"介绍不能超过 {MAX_INTRO_LENGTH} 个字符"
    if len(alias) > MAX_ALIAS_LENGTH:
        return None, f"别名不能超过 {MAX_ALIAS_LENGTH} 个字符"

    purchase_price, error = _parse_money(body, src, "purchase_price", "购入金额格式不正确")
    if error:
        return None, error
    lowest_price, error = _parse_money(body, src, "lowest_price", "史低格式不正确")
    if error:
        return None, error
    purchased_at, error = _parse_purchased_at(body, src)
    if error:
        return None, error

    # 空串视同未提供：回退 existing（新建为默认 game），与 category 的 falsy 回退同构
    raw_type = body.get("item_type") if "item_type" in body else src.get("item_type")
    item_type = (
        str(raw_type or "").strip()
        or str(src.get("item_type") or "").strip()
        or DEFAULT_ITEM_TYPE
    )
    if item_type not in VALID_ITEM_TYPES:
        return None, "类型必须为 " + "/".join(ITEM_TYPE_LABELS)

    raw_account = body.get("account") if "account" in body else src.get("account")
    if raw_account is None:
        account = ""
    elif not isinstance(raw_account, str):
        # 非字符串标量（bool/数字）按格式错误拒绝，与安卓桥同步（不得吞成清空）
        return None, "账号格式不正确"
    else:
        account = raw_account.strip()
    if len(account) > MAX_ACCOUNT_LENGTH:
        return None, f"账号不能超过 {MAX_ACCOUNT_LENGTH} 个字符"

    fields = {
        "category": category,
        "name": name,
        "purchase_price": purchase_price,
        "lowest_price": lowest_price,
        "purchased_at": purchased_at,
        "item_type": item_type,
        "account": account,
        "notes": notes,
        "source": source,
        "cover": cover,
        "intro": intro,
        "alias": alias,
    }
    for key in ("created_at", "updated_at"):
        value = str(body.get(key) or "").strip()
        if not value:
            continue
        if not TIMESTAMP_RE.fullmatch(value):
            return None, "时间格式需为 YYYY-MM-DD HH:MM:SS"
        fields[key] = value
    return fields, None


def _legacy_price_cell(cell):
    """旧 CSV `price` 列 → purchase_price 的浮点层映射（v1.2 兼容规则）。

    旧版用 0 当「未填」哨兵，规则钉死在浮点层：解析为 float 后 >0 保留原值、
    ==0 → NULL；禁止字符串层等值判断（v1.1.0 导出器把 0.0 写成 "0.0"，手填
    可能是 "0"，浮点归一两者通吃）。解析失败/负数/非有限的原样返回，交由
    parse_payload 报行级错误（不因映射放宽校验）。
    """
    if cell is None or not str(cell).strip():
        return None
    try:
        value = float(cell)
    except (TypeError, ValueError):
        return cell
    if not math.isfinite(value) or value < 0:
        return cell
    return value if value > 0 else None


def build_export_csv(records: list[dict]) -> str:
    """把记录列表构建为 CSV 文本（UTF-8 带 BOM，Excel 打开中文不乱码）。

    可空数值 NULL 由 csv.writer 写成空单元格（不是 "0" 也不是 "None"）。
    """
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(CSV_FIELDS)
    for record in records:
        writer.writerow([record.get(field, "") for field in CSV_FIELDS])
    return "\ufeff" + buf.getvalue()


def parse_import_csv(text: str) -> tuple[list[dict], str | None]:
    """解析导入的 CSV 文本，返回 (行条目, 表头错误)。

    条目为 {"line_no", "fields": dict|None, "error": str|None}：
    校验失败的行 fields 为 None、error 给出原因（含行号），不中断整体解析。
    行字典的键由 CSV_FIELDS 驱动（与导出同一份列清单，新增列不再两处维护），
    缺失/空单元格原样交给 parse_payload 的缺省分支归一（NULL/''/'game' 等）。
    兼容旧格式：表头无 purchase_price 列时回退旧 price 列（浮点层映射）；
    两列并存时 purchase_price 优先（旧 price 忽略）。
    """
    reader = csv.DictReader(io.StringIO(text))
    header = reader.fieldnames or []
    missing = [f for f in CSV_REQUIRED if f not in header]
    if missing:
        return [], f"CSV 缺少必需列：{'、'.join(missing)}"
    has_purchase_column = "purchase_price" in header

    entries: list[dict] = []
    for line_no, row in enumerate(reader, start=2):
        if not any((cell or "").strip() for cell in row.values() if isinstance(cell, str)):
            continue  # 空行
        row_fields = {f: row.get(f) for f in CSV_FIELDS if f not in ("id", "purchase_price")}
        row_fields["purchase_price"] = (
            row.get("purchase_price")
            if has_purchase_column
            else _legacy_price_cell(row.get("price"))
        )
        fields, error = parse_payload(row_fields)
        entries.append(
            {"line_no": line_no, "fields": fields, "error": error}
        )
    return entries, None
