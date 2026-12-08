/**
 * NATIVE_MODE 端到端冒烟测试（Node + jsdom）。
 *
 * 用安卓壳构建产物（android/app/src/main/assets/www）验证：
 * index.html + games.js + app.js 在 file:// 语义下能通过模拟的
 * GameLedgerBridge 完成 列表加载 → 渲染 → 提交新增 → 编辑更新（PUT）→ 删除
 * 全流程。
 *
 * 模拟桥为 StorageBridge 的 v7 语义最小化身（设计 §12.2）：
 * price 拆 purchase_price/lowest_price、purchased_at/item_type/account 新列、
 * ?account=/?item_type= 筛选、NULL 不播种历史、0 照播种、PUT 部分更新合并
 * 与价格历史追加规则。非法标量载荷（金额/购入日期/账号）与桌面 records.py、
 * 真桥同判 400。查询解析按表单编码语义（'+'=空格，与 Flask 一致）。
 *
 * 用法：node tests/native_smoke.mjs（在 /tmp/gl-jsdom 下运行，
 *       环境变量 GL_WWW 指向 www 目录）
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const JSDOM_DIR = process.env.GL_JSDOM_DIR; // jsdom 所在目录（npm install jsdom 的位置）
if (!JSDOM_DIR) {
  console.error("GL_JSDOM_DIR not set");
  process.exit(2);
}
const require2 = createRequire(join(JSDOM_DIR, "package.json"));
const { JSDOM } = require2("jsdom");

const WWW = process.env.GL_WWW;
if (!WWW) {
  console.error("GL_WWW not set");
  process.exit(2);
}

const html = readFileSync(join(WWW, "index.html"), "utf-8");
const gamesJs = readFileSync(join(WWW, "games.js"), "utf-8");
const appJs = readFileSync(join(WWW, "app.js"), "utf-8");
const styleCss = readFileSync(join(WWW, "style.css"), "utf-8");

// ── 模拟 SQLite 后端（与 StorageBridge 语义一致的最小实现）─────────────────
const db = {
  seq: 3,
  now: "2026-09-29 00:00:00",
  rows: [
    // 行 1：有购入金额、无申报史低、账号=港服主号（日租走 created_at 回退）
    { id: 1, category: "NS", name: "塞尔达传说 旷野之息", alias: "野炊", purchase_price: 185.5, lowest_price: null, purchased_at: "", item_type: "game", account: "港服主号", notes: "", source: "拼多多福袋", cover: "", intro: "", created_at: "2026-09-28 10:00:00", updated_at: "2026-09-28 10:00:00" },
    // 行 2：数字版（type-digital 渲染）、申报史低 319、有购入日期
    { id: 2, category: "NS2", name: "马力欧卡丁车 世界", alias: "", purchase_price: 359, lowest_price: 319, purchased_at: "2026-08-01", item_type: "digital", account: "", notes: "", source: "", cover: "", intro: "", created_at: "2026-09-28 11:00:00", updated_at: "2026-09-28 11:00:00" },
    // 行 3：购入 NULL（v6 旧 0 迁移后的典型形态）——不计花费、不显示日租
    { id: 3, category: "PS4", name: "免费领取的游戏", alias: "", purchase_price: null, lowest_price: null, purchased_at: "", item_type: "game", account: "日服副号", notes: "", source: "", cover: "", intro: "", created_at: "2026-09-29 09:00:00", updated_at: "2026-09-29 09:00:00" },
  ],
  history: { 1: [{ price: 185.5, changed_at: "2026-09-28 10:00:00" }] },
};

function listRows(params) {
  let rows = db.rows.slice();
  const search = params.get("search");
  const category = params.get("category");
  const itemType = params.get("item_type");
  const account = params.get("account");
  const source = params.get("source");
  if (search) rows = rows.filter((r) => r.name.includes(search) || r.alias.includes(search));
  if (category) rows = rows.filter((r) => r.category === category);
  if (itemType) rows = rows.filter((r) => r.item_type === itemType);
  if (account) rows = rows.filter((r) => r.account === account);
  if (source) rows = rows.filter((r) => r.source === source);
  rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  return rows;
}

// ── 校验原语（records.py / StorageBridge.Parsed 的 JS 化身，三端同步口径）──
// 购入日期：先正则后真实存在性（拒绝 2026-02-30，允许未来日期）
const PURCHASED_AT_RE = /^\d{4}-\d{2}-\d{2}$/;
function isRealIsoDate(value) {
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
// 可空金额载荷解析（records._parse_money / StorageBridge.parseMoney 同语义）：
// 返回 number（通过）| null（清空）| string（400 错误消息）。
// 显式 null 与空白串 → NULL（未填），bool/非数字串/负数/±Inf → 400。
function parseMoneyPayload(raw, error) {
  if (raw == null) return null;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t) return null;
    const v = Number(t);
    return Number.isFinite(v) && v >= 0 ? v : error;
  }
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : error;
  return error; // bool 等非法标量
}

function request(method, path, query, jsonBody) {
  const params = new URLSearchParams(query || "");
  const body = jsonBody ? JSON.parse(jsonBody) : {};
  const ok = (data) => JSON.stringify({ status: 200, body: { success: true, data } });
  const idMatch = path.match(/^\/api\/cartridges\/(\d+)$/);

  if (path === "/api/cartridges" && method === "GET") {
    // 列表端点与两端同形：不带 min_price（min_price 只在 /suggest 出现，
    // 就地注入会污染 db.rows 并回流到后续 PUT 响应）
    return ok(listRows(params));
  }
  if (path === "/api/cartridges/suggest" && method === "GET") {
    return ok([]);
  }
  if (path === "/api/cartridges" && method === "POST") {
    // 默认列展开与 StorageBridge.insertRecord 对齐：金额 NULL=未填、类型默认 game
    const record = { id: ++db.seq, created_at: db.now, updated_at: db.now, notes: "", source: "", cover: "", intro: "", alias: "", purchase_price: null, lowest_price: null, purchased_at: "", item_type: "game", account: "", ...body };
    db.rows.push(record);
    if (record.purchase_price != null) db.history[record.id] = [{ price: record.purchase_price, changed_at: db.now }];
    return JSON.stringify({ status: 201, body: { success: true, data: record } });
  }
  if (idMatch && method === "PUT") {
    // v7 更新合并（StorageBridge.updateCartridge 语义最小化身）：
    // 缺键=保留原值；文本键出现（哪怕空串/显式 null）=覆盖；
    // 金额显式 null=清空（NULL=未填）；purchase_price 变更（NULL→值 或
    // 数值差超阈值）追加历史，同值与数值→NULL 不追加。
    // 非法标量载荷与两端同判 400（records.parse_payload / Parsed.parse 对齐）
    const id = Number(idMatch[1]);
    const row = db.rows.find((r) => r.id === id);
    if (!row) {
      return JSON.stringify({ status: 404, body: { success: false, message: "记录不存在" } });
    }
    const prevPrice = row.purchase_price;
    const bad = (message) => JSON.stringify({ status: 400, body: { success: false, message } });
    const next = { ...row };
    for (const k of ["category", "name"]) {
      if (k in body) next[k] = String(body[k] ?? "").trim() || row[k];
    }
    for (const k of ["alias", "notes", "source", "cover", "intro", "account"]) {
      if (k in body) next[k] = body[k] == null ? "" : String(body[k]).trim();
    }
    if ("item_type" in body) next.item_type = String(body.item_type ?? "").trim() || row.item_type || "game";
    // 金额：bool/非数字串/负数/±Inf → 400（两端同判）；显式 null/空白串 → NULL（清空）
    for (const k of ["purchase_price", "lowest_price"]) {
      if (k in body) {
        const parsed = parseMoneyPayload(
          body[k],
          k === "purchase_price" ? "购入金额格式不正确" : "史低格式不正确"
        );
        if (typeof parsed === "string") return bad(parsed);
        next[k] = parsed;
      }
    }
    // purchased_at：非字符串标量（bool/数字）与非法日期串 → 400（两端同判）；
    // 键出现且值为空/null → 清空
    if ("purchased_at" in body) {
      const raw = body.purchased_at;
      if (raw == null) next.purchased_at = "";
      else if (typeof raw !== "string") return bad("购入日期格式需为 YYYY-MM-DD");
      else {
        const value = raw.trim();
        if (!value) next.purchased_at = "";
        else if (!PURCHASED_AT_RE.test(value) || !isRealIsoDate(value)) {
          return bad("购入日期格式需为 YYYY-MM-DD");
        } else next.purchased_at = value;
      }
    }
    // account：非字符串标量 → 400（records.py / StorageBridge 均不吞值，同判 400）
    if ("account" in body && body.account != null && typeof body.account !== "string") {
      return bad("账号格式不正确");
    }
    Object.assign(row, next, { updated_at: db.now });
    if (
      next.purchase_price != null &&
      (prevPrice == null || Math.abs(next.purchase_price - prevPrice) > 1e-9)
    ) {
      (db.history[id] ??= []).push({ price: next.purchase_price, changed_at: db.now });
    }
    return ok(row);
  }
  if (idMatch && method === "DELETE") {
    const id = Number(idMatch[1]);
    db.rows = db.rows.filter((r) => r.id !== id);
    return JSON.stringify({ status: 200, body: { success: true, message: "删除成功" } });
  }
  if (idMatch && /\.history$/.test(path) === false && method === "GET") {
    const row = db.rows.find((r) => r.id === Number(idMatch[1]));
    return row ? ok(row) : JSON.stringify({ status: 404, body: { success: false, message: "记录不存在" } });
  }
  if (path.endsWith("/history") && method === "GET") {
    const id = Number(path.split("/")[3]);
    return ok(db.history[id] || []);
  }
  return JSON.stringify({ status: 404, body: { success: false, message: "接口不存在" } });
}

// ── jsdom 装载 www 页面 ────────────────────────────────────────────────────
const dom = new JSDOM(html, {
  url: "file:///android_asset/www/index.html", // 触发 NATIVE_MODE
  runScripts: "outside-only",
  pretendToBeVisual: true,
});
const { window } = dom;

window.GameLedgerBridge = {
  request,
  saveFile: (filename) => `/Downloads/${filename}`,
};
window.requestAnimationFrame = (fn) => setTimeout(fn, 0);
// index.html 的内联注入脚本在 outside-only 模式下不会执行，这里手动补上
window.__APP__ = {
  version: "1.2.0-test",
  sourcePresets: ["拼多多福袋", "拼多多V3", "支付宝刷券"],
  platforms: [
    { value: "nintendo", label: "任天堂", class: "nintendo" },
    { value: "playstation", label: "PlayStation", class: "playstation" },
  ],
  categories: [
    { value: "NS", label: "NS", class: "ns", platform: "nintendo" },
    { value: "NS2", label: "NS2", class: "ns2", platform: "nintendo" },
    { value: "PS4", label: "PS4", class: "ps4", platform: "playstation" },
    { value: "PS5", label: "PS5", class: "ps5", platform: "playstation" },
  ],
  // 与 records.ITEM_TYPES 一致（7 值，单一数据源的桩化身）
  itemTypes: [
    { value: "game", label: "实体游戏", class: "type-game" },
    { value: "digital", label: "数字版", class: "type-digital" },
    { value: "console", label: "主机", class: "type-console" },
    { value: "controller", label: "手柄", class: "type-controller" },
    { value: "storage", label: "存储", class: "type-storage" },
    { value: "accessory", label: "周边配件", class: "type-accessory" },
    { value: "membership", label: "会员", class: "type-membership" },
  ],
};

// 依 index.html 的脚本顺序执行：games.js（内联文本）→ app.js
window.eval(gamesJs);
window.eval(appJs);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (sel) => window.document.querySelector(sel);
const $$ = (sel) => [...window.document.querySelectorAll(sel)];
const results = [];
const check = (name, cond) => {
  results.push([name, !!cond]);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
};

await sleep(300); // 等 loadData 渲染

check("NATIVE_MODE 生效（卡片渲染）", $("#cardList").textContent.includes("塞尔达传说"));
check("分类下拉动态生成（含 PS5）", [...$("#formCategory").options].some((o) => o.value === "PS5"));
check("平台汇总卡已移除（v1.3：汇总维度移到统计页构成分析）", $("#statPlat-nintendo") === null && $("#statPlat-playstation") === null);
check("统计卡不含逐分类卡（statCat 已移除）", $("#statCat-ns") === null);
check("界面无「卡带」字眼（按钮/占位/空态）", !window.document.body.textContent.includes("卡带"));
check("游戏库已加载（19579 款）", Array.isArray(window.__GAMES__) && window.__GAMES__.length > 10000);
check("游戏搜索可用（索引已构建）", typeof window.searchGames === "function" && window.searchGames("塞尔达").length > 0);
check("统计卡：总数 = 3", $("#statTotal").textContent === "3");
check("统计卡：总花费 544.50（NULL 不计，契约锚点）", $("#statCost").textContent.includes("544.50"));

// ── 布局骨架结构断言 ────────────────────────────────────────────────────────
check("侧栏骨架：筛选面板常驻于边栏（side-filters）", $("#filterPanel") !== null && $("#filterPanel").classList.contains("side-filters"));
check("统计区共 3 卡（总记录+花费+日租，平台卡已移除）", $$("#statCards .stat-card").length === 3);

// ── v1.2 口径断言（日租）+ v1.3 注记形态变更 ───────────────────────────────
check("统计卡含总计日租且匹配 /天（口径注记）", $("#statDailyRent") !== null && /\/天/.test($("#statDailyRent").textContent));
check("总计日租口径注记移至卡片 title（stat-note 常驻副文本已移除）", ($("#statDailyRentCard").title || "").includes("首购") && $("#statDailyRentNote") === null);
check("dailyRent 确定性用例：250÷10=25", window.dailyRent({ purchase_price: 250, purchased_at: "2026-10-24" }, new Date("2026-11-03T00:00:00")) === 25);
check("dailyRent：购入 NULL 返回 null", window.dailyRent({ purchase_price: null, created_at: "2026-09-28 10:00:00" }) === null);
check("dailyRent：当天购入钳制为 1 天", window.dailyRent({ purchase_price: 250, purchased_at: "2026-11-03" }, new Date("2026-11-03T00:00:00")) === 250);
check("formatPrice(null) 显示 —（废除 0 哨兵）", window.formatPrice(null) === "—" && window.formatPrice(0) === "0.00");
check("表单新控件齐备（购入/史低/日期/类型/账号）", $("#formPurchasePrice") !== null && $("#formLowestPrice") !== null && $("#formPurchasedAt") !== null && $("#formAccount") !== null && $("#formItemType") !== null);
check("购入日期为单行文本输入（inputmode=numeric，非原生 date）", $("#formPurchasedAt").tagName === "INPUT" && $("#formPurchasedAt").type === "text" && $("#formPurchasedAt").getAttribute("inputmode") === "numeric");
check("类型下拉含「数字版」", [...$("#formItemType").options].some((o) => o.value === "digital" && o.textContent === "数字版"));
check("类型 tag 渲染（type-digital class）", window.document.querySelector(".type-tag.type-digital") !== null);
check("账号 datalist 选项含「港服主号」", $$("#accountList option").some((o) => o.value === "港服主号"));
check("账号筛选下拉含「港服主号」", [...$("#accountFilter").options].some((o) => o.value === "港服主号"));

// 购入 NULL 的种子行不显示日租（—）；有购入金额的行显示
const nullCard = $$(".card-item").find((el) => el.textContent.includes("免费领取的游戏"));
const zeldaCard = $$(".card-item").find((el) => el.textContent.includes("塞尔达传说"));
check("购入 NULL 的行无日租（整段省略）", nullCard !== undefined && !nullCard.textContent.includes("/天"));
check("有购入金额的行显示日租（/天）", zeldaCard !== undefined && zeldaCard.textContent.includes("/天"));
check("购入 NULL 的行花费显示「购 —」", nullCard !== undefined && nullCard.textContent.includes("购 —"));
check("移动卡片日租无 ☕ emoji（v1.3 微文案：¥x.xx/天）", zeldaCard !== undefined && !zeldaCard.textContent.includes("☕") && zeldaCard.textContent.includes("/天"));

// 详情弹窗：日租行走 rentCell（与表格同源渲染），空值呈现灰 —
zeldaCard.querySelector(".name-link").dispatchEvent(new window.Event("click"));
await sleep(50);
const zeldaDetail = $("#detailRows").textContent;
check("详情弹窗日租行渲染（rentCell 与表格同源）", zeldaDetail.includes("日租") && zeldaDetail.includes("/天"));
check("详情弹窗空值呈现：无申报史低显示 —", zeldaDetail.includes("史低（申报）") && zeldaDetail.includes("—"));
nullCard.querySelector(".name-link").dispatchEvent(new window.Event("click"));
await sleep(50);
check(
    "详情弹窗：购入 NULL 的日租显示 —（无 /天）",
    $("#detailRows").textContent.includes("日租—") && !$("#detailRows").textContent.includes("/天")
);
$("#detailCloseBtn").dispatchEvent(new window.Event("click"));
await sleep(50);

// 账号筛选：?account= 精确匹配 + 花费跟随筛选集
$("#accountFilter").value = "港服主号";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
const filteredCards = $$(".card-item");
check("账号筛选后卡片只剩对应记录", filteredCards.length === 1 && filteredCards[0].textContent.includes("塞尔达传说"));
check("账号筛选后总花费只算该账号（185.50）", $("#statCost").textContent.includes("185.50"));
// 生效筛选 chips（新渲染点）：账号值经 esc 渲染，单点移除即恢复全量
check("生效筛选 chips 显示账号（esc 渲染）", $("#activeChips").textContent.includes("账号：港服主号"));
// 委托监听挂在 #activeChips 上，派发需 bubbles:true（与真实点击一致）
$$('#activeChips .chip[data-clear="account"]')[0].dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(300);
check("点击 chip 移除账号筛选（恢复 3 条与总花费）", $$(".card-item").length === 3 && $("#statCost").textContent.includes("544.50"));
$("#accountFilter").value = "";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
check("清除筛选后 chips 清空", $("#activeChips").children.length === 0);

// 组合筛选交集为空：账号条件不得被静默重置（下拉值 / chips / 后续操作三处一致）
$("#accountFilter").value = "港服主号";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
$("#itemTypeFilter").value = "digital";
$("#itemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
check("组合筛选交集为空时卡片为 0", $$(".card-item").length === 0);
check("交集为空时账号筛选保留（不被静默重置）", $("#accountFilter").value === "港服主号");
check("交集为空时生效 chips 仍显示账号", $("#activeChips").textContent.includes("账号：港服主号"));
$("#itemTypeFilter").value = "";
$("#itemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
check("类型还原后账号筛选仍生效（1 条）", $$(".card-item").length === 1 && $("#cardList").textContent.includes("塞尔达传说"));
$$('#activeChips .chip[data-clear="account"]')[0].dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(300);
check("清理组合筛选（恢复 3 条）", $$(".card-item").length === 3);

// 类型筛选：?item_type= 精确匹配
$("#itemTypeFilter").value = "digital";
$("#itemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
const digitalCards = $$(".card-item");
check("类型筛选后只剩数字版记录", digitalCards.length === 1 && digitalCards[0].textContent.includes("马力欧卡丁车"));
$("#itemTypeFilter").value = "";
$("#itemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(300);

// ── 统计页（v1.3）：入口切换 / KPI / 构成分析维度 / 独立筛选 / 返回键 ──────
// 此时库内 3 条（185.5 + 359 + NULL），总花费契约锚点 544.50
$("#statsEntryBtn").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("统计页入口：body.stats-view 打开", window.document.body.classList.contains("stats-view"));
check("统计页 KPI：记录数 = 3（全量聚合）", $("#statsKpiCount") !== null && $("#statsKpiCount").textContent === "3");
check("统计页 KPI：总花费 544.50（沿用契约锚点）", $("#statsKpiCost") !== null && $("#statsKpiCost").textContent.includes("544.50"));
check("构成分析：默认分类维度渲染（含 NS 行）", $("#statsMixBody").textContent.includes("NS"));
$("#statsMixSeg .seg-btn[data-dim='source']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("构成分析切「来源」维度出现「拼多多福袋」行", $("#statsMixBody").textContent.includes("拼多多福袋"));
check("构成分析：来源空值聚合为「未标注」行（Σ=总花费）", $("#statsMixBody").textContent.includes("未标注"));
// 口径补强：均花=Σ购入÷已填条数（544.50/2，购入 NULL 不计）；趋势走 SVG；史低对照 meta（359−319）
check("统计页 KPI：记录均花 272.25（Σ购入÷已填条数，NULL 不计）", $$("#statsKpis .stats-kpi").some((el) => el.textContent.includes("记录均花") && el.textContent.includes("272.25")));
check("统计页趋势：月度花费渲染为 SVG 柱状（复用价格走势 SVG 方案）", $("#statsTrendBody svg.stats-chart") !== null);
check("统计页趋势 meta：近 12 个月合计口径", ($("#statsTrendMeta").textContent || "").startsWith("近 12 个月合计 ¥"));
check("统计页史低对照 meta：已填 1 条 · 溢价合计 ¥40.00", ($("#statsLowMeta").textContent || "").includes("已填史低 1 条") && ($("#statsLowMeta").textContent || "").includes("溢价合计 ¥40.00"));
// ── 图表系统（v1.3.1）：指标/形态切换、环形/树图、日租分布 ────────────────
check("趋势默认柱状：动画柱已渲染", $$("#statsTrendBody .chart-bar").length > 0);
$("#statsTrendFormSeg .seg-btn[data-form='line']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("趋势切「曲线」：平滑路径 + 面积 + 数据点", $("#statsTrendBody .line-path") !== null && $("#statsTrendBody .area-fill") !== null && $$("#statsTrendBody .line-dot").length > 0);
$("#statsTrendMetricSeg .seg-btn[data-metric='count']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("趋势切「数量」：meta 改条数口径", ($("#statsTrendMeta").textContent || "").startsWith("近 12 个月共"));
$("#statsTrendMetricSeg .seg-btn[data-metric='cost']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
$("#statsMixFormSeg .seg-btn[data-form='treemap']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
// 注：此前流程已把维度切到「来源」，这里断言树图渲染本身（矩形 + 标签），不绑定维度
check("构成切「树图」：squarified 矩形渲染且带标签", $$("#statsMixBody .tm-rect").length > 0 && $$("#statsMixBody .tm-label").length > 0);
$("#statsMixFormSeg .seg-btn[data-form='donut']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("构成切回「环形」：环段 + 中心合计 + 图例", $$("#statsMixBody .donut-ring").length > 0 && $("#statsMixBody .donut-total") !== null && $$("#statsMixBody .lg-row").length > 0);
$("#statsMixMetricSeg .seg-btn[data-metric='low']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("构成切「史低」指标：环形中心为史低合计口径", ($("#statsMixBody .donut-cap") || {}).textContent === "史低合计");
$("#statsMixMetricSeg .seg-btn[data-metric='cost']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
// ── 条形/数量回归锚（先红后绿）：条形分支此前引用未定义的 byCount 抛
// ReferenceError，点击「条形」图形冻结；数量口径此前 sum 恒 0，占比恒 0。
// 维度仍是「来源」（上文切过）：两桶 = 未标注(2 条) / 拼多多福袋(1 条)。
$("#statsMixFormSeg .seg-btn[data-form='bar']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check(
  "构成切「条形」：横条行渲染且为金额口径（未因 byCount 引用错误冻结）",
  $$("#statsMixBody .mix-row").length === 2 &&
    $$("#statsMixBody .mix-fill").length === 2 &&
    $("#statsMixBody").textContent.includes("¥")
);
$("#statsMixMetricSeg .seg-btn[data-metric='count']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check(
  "构成切「数量」（条形）：条数口径 1/2 条且占比非零（无 0 条 / 无 1.5% 兜底宽）",
  $$("#statsMixBody .mix-row").length === 2 &&
    $("#statsMixBody").textContent.includes("2 条") &&
    $("#statsMixBody").textContent.includes("1 条") &&
    !$("#statsMixBody").textContent.includes("0 条") &&
    !$$("#statsMixBody .mix-fill").some((el) => el.style.width === "1.5%")
);
$("#statsMixFormSeg .seg-btn[data-form='donut']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
$("#statsMixMetricSeg .seg-btn[data-metric='cost']").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("日租分布：直方图渲染且 meta 含均摊口径", $("#statsRentBody svg.stats-chart") !== null && ($("#statsRentMeta").textContent || "").includes("平均 ¥"));
// 统计页筛选独立于列表页：只作用于统计页四块，不回写列表
$("#statItemTypeFilter").value = "digital";
$("#statItemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(50);
check("统计页筛选类型=digital 后 KPI 总数 = 1", $("#statsKpiCount").textContent === "1");
check("统计页筛选不影响列表页（列表仍 3 卡）", $$(".card-item").length === 3);
$("#statItemTypeFilter").value = "";
$("#statItemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(50);
// §7.4 第 2 行：有记录但筛选交集为空 → ②③④统一「当前筛选无匹配记录」（不与「暂无花费数据」互窜）
$("#statCategoryFilter").value = "NS2";
$("#statItemTypeFilter").value = "game"; // NS2 种子记录是 digital → 交集为空
$("#statItemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(50);
check("统计页筛选交集为空：趋势显示「当前筛选无匹配记录」", $("#statsTrendBody").textContent.includes("当前筛选无匹配记录"));
check("统计页筛选交集为空：构成分析/史低对照同文案且区块未隐藏", $("#statsMixBody").textContent.includes("当前筛选无匹配记录") && $("#statsLowBody").textContent.includes("当前筛选无匹配记录") && $("#statsTrend").hidden === false);
check("统计页筛选交集为空：KPI 记录数归 0", $("#statsKpiCount").textContent === "0");
$("#statCategoryFilter").value = "";
$("#statItemTypeFilter").value = "";
$("#statItemTypeFilter").dispatchEvent(new window.Event("change"));
await sleep(50);

// ── 统计页两个边缘态回归锚（评审修复）：桥级 POST 探针 + 用后即删 ──────────
// 探针 A：填申报史低但未填购入（两端校验都允许）→ 计入「已填史低」并以脚注交代
// 探针 B：购入金额与日期都在近 12 个月窗口外 → 趋势给空态文案而非「¥0 空轴图」
const probeLow = JSON.parse(
  window.GameLedgerBridge.request("POST", "/api/cartridges", "", JSON.stringify({ category: "PS4", name: "史低无购入探针", lowest_price: 99 }))
);
const probeOld = JSON.parse(
  window.GameLedgerBridge.request("POST", "/api/cartridges", "", JSON.stringify({ category: "PS5", name: "窗口外花费探针", purchase_price: 50, purchased_at: "2020-01-15" }))
);
$("#searchBtn").dispatchEvent(new window.Event("click")); // loadData → refreshStatsPool 回填
await sleep(300);
check(
  "史低对照：填史低未填购入计入已填史低计数（2 条）",
  ($("#statsLowMeta").textContent || "").includes("已填史低 2 条")
);
check(
  "史低对照：脚注交代「未填购入」（不静默排除，对得上账）",
  $("#statsLowBody").textContent.includes("未填购入")
);
$("#statCategoryFilter").value = "PS5"; // 只剩窗口外探针（id3 无购入金额）→ 趋势退化态
$("#statCategoryFilter").dispatchEvent(new window.Event("change"));
await sleep(50);
check(
  "趋势：购入全在窗口外 → 空态文案而非 ¥0 空轴图",
  $("#statsTrendBody").textContent.includes("近 12 个月没有花费") && $("#statsTrendBody svg.stats-chart") === null
);
check("趋势空态 meta 如实显示窗口合计 ¥0", ($("#statsTrendMeta").textContent || "").includes("¥0"));
$("#statCategoryFilter").value = "";
$("#statCategoryFilter").dispatchEvent(new window.Event("change"));
await sleep(50);
window.GameLedgerBridge.request("DELETE", `/api/cartridges/${probeOld.body.data.id}`, "", null);
window.GameLedgerBridge.request("DELETE", `/api/cartridges/${probeLow.body.data.id}`, "", null);
$("#searchBtn").dispatchEvent(new window.Event("click"));
await sleep(300);
check("统计页探针清理：已填史低回到 1 条（不影响后续断言）", ($("#statsLowMeta").textContent || "").includes("已填史低 1 条"));

check("返回键：统计页打开时返回 true 并切回列表", window.__onBackPressed() === true && !window.document.body.classList.contains("stats-view"));

// 模拟新增：填表 → 提交
$("#fabAdd").dispatchEvent(new window.Event("click"));
await sleep(50);
$("#formCategory").value = "NS";
$("#formName").value = "喷射战士3";
$("#formPurchasePrice").value = "149.9";
$("#cartridgeForm").dispatchEvent(new window.Event("submit", { cancelable: true }));
await sleep(300); // 等 nativeApi + loadData 回刷

check("新增后总数 = 4", $("#statTotal").textContent === "4");
check("新增记录出现在卡片列表", $("#cardList").textContent.includes("喷射战士3"));
check("价格历史写入（NULL 不播种/非 NULL 播种，模拟桥内校验）", db.history[db.seq] && db.history[db.seq][0].price === 149.9);

// 模拟删除第一条
const firstDelete = $("#cardList .delete-btn");
firstDelete.dispatchEvent(new window.Event("click"));
await sleep(50);
$("#confirmDelete").dispatchEvent(new window.Event("click"));
await sleep(300);
check("删除后总数 = 3", $("#statTotal").textContent === "3");

// 返回键处理函数已暴露
check("__onBackPressed 已暴露", typeof window.__onBackPressed === "function");
check("返回键：无弹层时返回 false", window.__onBackPressed() === false);
$("#fabAdd").dispatchEvent(new window.Event("click"));
await sleep(50);
check("返回键：抽屉打开时返回 true 并关闭", window.__onBackPressed() === true && !$("#modalOverlay").classList.contains("active"));

// 筛选抽屉（移动端底部 sheet）：开合 + 返回键层级（最底层，弹层优先）
$("#filterToggle").dispatchEvent(new window.Event("click"));
await sleep(50);
check("筛选抽屉可打开（filterPanel.open + 遮罩类）", $("#filterPanel").classList.contains("open") && window.document.body.classList.contains("sheet-open"));
check("返回键：筛选抽屉打开时返回 true 并关闭", window.__onBackPressed() === true && !$("#filterPanel").classList.contains("open") && !window.document.body.classList.contains("sheet-open"));

// ── PUT 更新路径（桥级 v7 语义：部分更新合并 / 显式 null 清空 / 历史追加）────
// 缺键=保留原值（app.js 表单全量提交覆盖不到的分支，直接打桥）
const putPartial = JSON.parse(
  window.GameLedgerBridge.request("PUT", "/api/cartridges/2", "", JSON.stringify({ account: "港服主号" }))
);
check(
  "桥 PUT：缺键保留（名称/购入金额不变）",
  putPartial.status === 200 && putPartial.body.data.name === "马力欧卡丁车 世界" && putPartial.body.data.purchase_price === 359
);
check("桥 PUT：提供的键已更新", putPartial.body.data.account === "港服主号");
check("桥 PUT：购入金额未变不追加历史", db.history[2] === undefined);

// 显式 null：金额→NULL（未填），文本→清空
const putNull = JSON.parse(
  window.GameLedgerBridge.request("PUT", "/api/cartridges/2", "", JSON.stringify({ account: null, lowest_price: null }))
);
check(
  "桥 PUT：显式 null 清空（account=''/lowest=NULL）",
  putNull.status === 200 && putNull.body.data.account === "" && putNull.body.data.lowest_price === null
);
check("桥 PUT：清空史低不追加历史（数值→NULL 不记）", db.history[2] === undefined);

// 含空格的筛选值：app.js 用 URLSearchParams 构造查询（空格→'+'），
// 桥端须按表单编码语义把 '+' 解回空格（与桌面 Flask request.args 一致）
JSON.parse(
  window.GameLedgerBridge.request("PUT", "/api/cartridges/2", "", JSON.stringify({ account: "港服 主号" }))
);
$("#searchBtn").dispatchEvent(new window.Event("click"));
await sleep(300); // 回刷下拉选项（新账号进入 option 列表）
$("#accountFilter").value = "港服 主号";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
check(
  "含空格筛选值经 '+' 编码可命中（表单编码语义）",
  $$(".card-item").length === 1 && $("#cardList").textContent.includes("马力欧卡丁车")
);
$("#accountFilter").value = "";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);

// UI 编辑流程走 PUT：改购入金额 → 历史追加；同值重提 → 不追加
const editBtnOf = (text) =>
  $$(".card-item .edit-btn").find((btn) => btn.closest(".card-item").textContent.includes(text));
editBtnOf("塞尔达传说").dispatchEvent(new window.Event("click"));
await sleep(50);
$("#formPurchasePrice").value = "200";
$("#cartridgeForm").dispatchEvent(new window.Event("submit", { cancelable: true }));
await sleep(300);
check(
  "编辑提交走 PUT（购入金额 200.00 已生效）",
  editBtnOf("塞尔达传说") !== undefined &&
    editBtnOf("塞尔达传说").closest(".card-item").textContent.includes("200.00")
);
check("PUT 变更追加历史（185.5 → 200 两点）", db.history[1].length === 2 && db.history[1][1].price === 200);
editBtnOf("塞尔达传说").dispatchEvent(new window.Event("click"));
await sleep(50);
$("#cartridgeForm").dispatchEvent(new window.Event("submit", { cancelable: true }));
await sleep(300);
check("PUT 同值重提不追加历史（仍 2 点）", db.history[1].length === 2);

// ── 购入日期单行输入（v1.3）：提交时规范化清洗（直赋 .value 与真实键入同路径）──
editBtnOf("塞尔达传说").dispatchEvent(new window.Event("click"));
await sleep(50);
$("#formPurchasedAt").value = "2026-3-5"; // 宽松形态：归一为 2026-03-05
$("#cartridgeForm").dispatchEvent(new window.Event("submit", { cancelable: true }));
await sleep(300);
const zeldaCard2 = $$(".card-item").find((el) => el.textContent.includes("塞尔达传说"));
zeldaCard2.querySelector(".name-link").dispatchEvent(new window.Event("click"));
await sleep(50);
check("购入日期 2026-3-5 规范化为 2026-03-05（详情呈现）", $("#detailRows").textContent.includes("2026-03-05"));
$("#detailCloseBtn").dispatchEvent(new window.Event("click"));
await sleep(50);
// 非法输入：客户端拦截不发请求（toast 文案与后端逐字一致），记录与库内值不变
editBtnOf("塞尔达传说").dispatchEvent(new window.Event("click"));
await sleep(50);
$("#formPurchasedAt").value = "garbage";
$("#cartridgeForm").dispatchEvent(new window.Event("submit", { cancelable: true }));
await sleep(300);
check("非法日期提交被拦截（toast 提示，总数不变）", $("#toast").textContent.includes("购入日期格式需为 YYYY-MM-DD") && $("#statTotal").textContent === "3");
const row1AfterDate = JSON.parse(window.GameLedgerBridge.request("GET", "/api/cartridges/1", "", null)).body.data;
check("非法日期未发请求（库内仍为上次合法值）", row1AfterDate.purchased_at === "2026-03-05");

// ── 日期输入即时排版（v1.3 评审修复：粘贴短格式补零、不再出现非法月中间态）──
// input/blur 事件路径（jsdom 手动派发；直赋 .value 的提交清洗已在上方覆盖）
const dateInput = $("#formPurchasedAt");
const fireInput = (v) => {
  dateInput.value = v;
  dateInput.dispatchEvent(new window.Event("input"));
};
fireInput("2026/1/5");
check("粘贴 2026/1/5 即时归一为 2026-01-05（设计 §4.2）", dateInput.value === "2026-01-05");
fireInput("2025.12.3");
check("粘贴 2025.12.3 即时归一为 2025-12-03（日补零）", dateInput.value === "2025-12-03");
fireInput("20250105");
check("粘贴 20250105 排版为 2025-01-05（8 位数字流）", dateInput.value === "2025-01-05");
fireInput("20263");
check("键入 20263 排版为 2026-03（单数字月 ≥2 即补零）", dateInput.value === "2026-03");
fireInput("20261");
check("键入 20261 排版为 2026-1（0/1 开头等待第二位）", dateInput.value === "2026-1");
fireInput("202615");
check("数字流 202615 排版为 2026-01-5（月>12 回退单数字月日重切）", dateInput.value === "2026-01-5");
fireInput("garbage");
check("键入字母被清洗为空（仅收数字，提交按未填日期）", dateInput.value === "");
dateInput.value = "2026-3-5";
dateInput.dispatchEvent(new window.Event("blur"));
check("blur 补零：2026-3-5 → 2026-03-05（合法短格式失焦修正）", dateInput.value === "2026-03-05");
dateInput.value = "2026-15";
dateInput.dispatchEvent(new window.Event("blur"));
check("blur 不改写非法值（2026-15 留待提交拦截，不静默变形）", dateInput.value === "2026-15");
dateInput.value = ""; // 还原未填，避免影响后续跨筛选集与桥级校验

// ── 跨筛选集点击（findRecord 双查找）：列表筛选集外的记录经统计页可开详情/编辑 ──
// 给塞尔达（购入 200）补申报史低 150 → 溢价 +50，进入统计页溢价 TOP5
JSON.parse(window.GameLedgerBridge.request("PUT", "/api/cartridges/1", "", JSON.stringify({ lowest_price: 150 })));
$("#accountFilter").value = "港服 主号";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);
check("列表页设账号筛选后只剩 1 卡", $$(".card-item").length === 1 && $$(".card-item")[0].textContent.includes("马力欧卡丁车"));
$("#statsEntryBtn").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
const lowRow = $("#statsLowBody .low-row");
check("统计页溢价行列出筛选集外的塞尔达（+50）", lowRow !== null && lowRow.textContent.includes("塞尔达传说") && lowRow.textContent.includes("+¥50.00"));
lowRow.dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("点击筛选集外记录名 → 详情打开且名称正确", $("#detailOverlay").classList.contains("active") && $("#detailName").textContent === "塞尔达传说 旷野之息");
$("#detailEditBtn").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("详情「编辑此记录」→ 编辑表单打开且 editId 为该记录 id（findRecord 双查找）", $("#modalOverlay").classList.contains("active") && $("#editId").value === "1");
$("#cancelBtn").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
window.__onBackPressed(); // 关统计页回列表
await sleep(50);
$("#accountFilter").value = "";
$("#accountFilter").dispatchEvent(new window.Event("change"));
await sleep(300);

// ── 桥级保真度：非法标量载荷三端同判（桌面 records.py ↔ 真桥 ↔ 模拟桥）──────
// 修复前模拟桥对非法标量静默产数据（空串金额→0、bool→1、非法日期落库），
// 且 GET 列表就地注入 min_price 污染 db.rows 并回流 PUT 响应——此节钉住两端语义。
const bridgePut = (payload) =>
  JSON.parse(window.GameLedgerBridge.request("PUT", "/api/cartridges/2", "", JSON.stringify(payload)));
const putMoneyBool = bridgePut({ purchase_price: true });
check(
  "桥 PUT：金额 bool 400（购入金额格式不正确）",
  putMoneyBool.status === 400 && putMoneyBool.body.message === "购入金额格式不正确"
);
const putLowestBad = bridgePut({ lowest_price: "abc" });
check(
  "桥 PUT：史低非法串 400（史低格式不正确）",
  putLowestBad.status === 400 && putLowestBad.body.message === "史低格式不正确"
);
const putBlankMoney = bridgePut({ purchase_price: "   " });
check(
  "桥 PUT：金额空白串清空为 NULL（非 0 哨兵）且不播种历史",
  putBlankMoney.status === 200 && putBlankMoney.body.data.purchase_price === null && db.history[2] === undefined
);
const putDateBad = bridgePut({ purchased_at: "garbage" });
check(
  "桥 PUT：purchased_at 非法串 400",
  putDateBad.status === 400 && putDateBad.body.message === "购入日期格式需为 YYYY-MM-DD"
);
check("桥 PUT：purchased_at 非字符串标量 400", bridgePut({ purchased_at: 20260801 }).status === 400);
check("桥 PUT：purchased_at 不存在的日期 400（2026-02-30）", bridgePut({ purchased_at: "2026-02-30" }).status === 400);
const putAccountBool = bridgePut({ account: false });
check(
  "桥 PUT：account 非字符串标量 400（账号格式不正确）",
  putAccountBool.status === 400 && putAccountBool.body.message === "账号格式不正确"
);
const listedRows = JSON.parse(window.GameLedgerBridge.request("GET", "/api/cartridges", "", null)).body.data;
check(
  "桥 GET 列表：记录不含 min_price（min_price 只在 /suggest，与两端列表端点同形）",
  Array.isArray(listedRows) && listedRows.every((r) => !("min_price" in r))
);
const putCleanShape = bridgePut({ notes: "保真度探针" });
check(
  "桥 PUT：响应不含 min_price（列表派生字段不回流）",
  putCleanShape.status === 200 && !("min_price" in putCleanShape.body.data)
);

// escJsStr 转义回归锚点：含反斜杠/单引号的 cover（CSV 自由文本）内联 onerror
// 经 HTML 实体解码后必须仍是可编译的 JS（修复前裸 \ 会提前转义收尾引号）
const escProbe = window.document.createElement("div");
escProbe.innerHTML = `<img data-x="if(!coverImgError(this,'${window.escJsStr("盒装\\")}'))this.remove()">`;
let backslashOk = false;
try {
  new Function(escProbe.firstChild.getAttribute("data-x"));
  backslashOk = true;
} catch {
  /* SyntaxError */
}
check("escJsStr 反斜杠双写（含 \\ 的 cover 不炸 onerror）", backslashOk);
const quoteProbe = window.document.createElement("div");
quoteProbe.innerHTML = `<img data-x="${window.escJsStr("它's")}">`;
let quoteOk = false;
try {
  quoteOk = new Function(`return '${quoteProbe.firstChild.getAttribute("data-x")}';`)() === "它's";
} catch {
  /* SyntaxError */
}
check("escJsStr 单引号转义（解码后字符串值还原）", quoteOk);
// 字面换行（CSV 引号字段可含）：裸 \r/\n 在单行字符串字面量里是 SyntaxError，
// onerror 整体失效 → 封面加载失败时 this.remove() 不执行
const nlProbe = window.document.createElement("div");
nlProbe.innerHTML = `<img data-x="if(!coverImgError(this,'${window.escJsStr("盒\r\n装")}'))this.remove()">`;
let newlineOk = false;
try {
  newlineOk =
    new Function(nlProbe.firstChild.getAttribute("data-x")) !== null &&
    !nlProbe.firstChild.getAttribute("data-x").includes("\n") &&
    !nlProbe.firstChild.getAttribute("data-x").includes("\r");
} catch {
  /* SyntaxError */
}
check("escJsStr 换行转义（含字面 \\r\\n 的 cover 不炸 onerror）", newlineOk);

// ── v1.3 锚点：esc 纯函数 + 排序三角固定预留宽度 ───────────────────────────
check("esc 转义双引号（统计页新渲染点纪律）", window.esc('实"验') === "实&quot;验");
check(
  "排序表头三角预留固定宽度（style.css th.sortable::after width:14px 声明）",
  styleCss.includes("th.sortable::after") &&
    /th\.sortable::after\s*\{[^}]*width:\s*14px/.test(styleCss)
);
check("sticky 表头背景为不透明 token（--thead-bg，防滚动透字）", styleCss.includes("--thead-bg: #") && /thead th\s*\{[^}]*background:\s*var\(--thead-bg\)/.test(styleCss));

// ── 统计页空库态（设计 §7.4 第 1 行）：①空态引导 + ②③④隐藏 + 「去添加」动线 ──
// 清库按当前列表逐条删（前面的探针 POST 会前移 db.seq，硬编码 id 会漏删）
const drainList = JSON.parse(window.GameLedgerBridge.request("GET", "/api/cartridges", "", null));
for (const row of drainList.body.data) {
  JSON.parse(window.GameLedgerBridge.request("DELETE", `/api/cartridges/${row.id}`, "", null));
}
$("#searchBtn").dispatchEvent(new window.Event("click")); // loadData → refreshStatsPool 回填空池
await sleep(300);
$("#statsEntryBtn").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("空库统计页：KPI 显示「暂无记录」引导", $("#statsKpis").textContent.includes("暂无记录"));
check("空库统计页：②③④区块隐藏（设计 §7.4 第 1 行）", $("#statsTrend").hidden === true && $("#statsMix").hidden === true && $("#statsLow").hidden === true);
const statsAddBtn = $("#statsAddBtn");
check("空库统计页：「去添加」按钮存在", statsAddBtn !== null);
statsAddBtn.dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);
check("空库「去添加」→ 新增弹窗打开（统计页动线衔接）", $("#modalOverlay").classList.contains("active"));
$("#cancelBtn").dispatchEvent(new window.Event("click", { bubbles: true }));
await sleep(50);

// ── 统计页加载态：首次全量拉取失败 → 「加载失败」+ 页首 hint + ②③④隐藏 ─────
// 独立 jsdom 实例（桥恒 500）：加载中/失败/空库是三个事实，不允许互窜——
// 修复前此场景误报「暂无记录 + 去添加」，引导用户往空库里添加数据
const dom2 = new JSDOM(html, {
  url: "file:///android_asset/www/index.html", // 触发 NATIVE_MODE
  runScripts: "outside-only",
  pretendToBeVisual: true,
});
const w2 = dom2.window;
w2.GameLedgerBridge = {
  request: () =>
    JSON.stringify({ status: 500, body: { success: false, message: "storage unavailable" } }),
  saveFile: (filename) => `/Downloads/${filename}`,
};
w2.__APP__ = window.__APP__; // 注入同一份单一数据源桩（只读常量）
w2.eval(appJs);
await sleep(100); // 等 initData 的 loadData + refreshStatsPool 双双失败
w2.document.querySelector("#statsEntryBtn").dispatchEvent(new w2.Event("click", { bubbles: true }));
await sleep(50);
const kpi2 = w2.document.querySelector("#statsKpis");
check("统计页加载态：首次拉取失败显示「加载失败」", kpi2.textContent.includes("加载失败"));
check("统计页加载态：不误报「暂无记录/去添加」", !kpi2.textContent.includes("暂无记录") && w2.document.querySelector("#statsAddBtn") === null);
check("统计页加载态：页首「统计数据未同步」hint 可见", w2.document.querySelector("#statsSyncHint").hidden === false);
check("统计页加载态：②③④区块隐藏", w2.document.querySelector("#statsTrend").hidden === true && w2.document.querySelector("#statsMix").hidden === true && w2.document.querySelector("#statsLow").hidden === true);

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
