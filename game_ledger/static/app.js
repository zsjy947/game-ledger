/**
 * 游戏藏品账本 — 前端交互逻辑
 */

// ── 常量（服务端注入，前后端单一数据源）────────────────────────────────────
const SOURCE_PRESETS = window.__APP__.sourcePresets || [];
const CATEGORIES = window.__APP__.categories || []; // [{value,label,class,platform}]
const PLATFORMS = window.__APP__.platforms || [];   // [{value,label,class}] 注入保留（单一数据源锚）；首页平台汇总卡已于 v1.3 移除
const ITEM_TYPES = window.__APP__.itemTypes || [];  // [{value,label,class}] 藏品类型（v7 正交维度）
const ITEM_TYPE_MAP = {};
for (const t of ITEM_TYPES) ITEM_TYPE_MAP[t.value] = t;
// 默认类型：与 records.DEFAULT_ITEM_TYPE 对应（注入链只传 ITEM_TYPES，首项即默认值）
const DEFAULT_ITEM_TYPE_FALLBACK = ITEM_TYPES[0] ? ITEM_TYPES[0].value : "game";
const SOURCE_CUSTOM = "__custom__";
const SOURCE_CLASS = {
    "拼多多福袋": "src-fudai",
    "拼多多V3": "src-v3",
    "支付宝刷券": "src-zfb",
};

// 口径注记文案（单一文案源：tooltip 与详情脚注共用，不散落模板字符串）
const NOTE_DAILY_RENT = "购入金额 ÷ 持有天数（未填购入日期按录入日起算）";
const NOTE_TOTAL_DAILY = "总购入 ÷ 首购至今天数（整体日均持有成本）";
const NOTE_TOTAL_COST = "只统计已填购入金额的记录（未填不计，0 元照计）";

// 藏品类型 → sprite 图标 id（与 index.html 内联 sprite 的 symbol 一一对应；
// 全部硬编码常量，不含用户数据，esc() 约束不适用）
const TYPE_ICONS = {
    game: "i-cartridge", // 实体游戏与封面兜底共用同一枚卡带 symbol（原 #i-game 逐坐标重复，已删）
    digital: "i-digital",
    console: "i-console",
    controller: "i-controller",
    storage: "i-storage",
    accessory: "i-accessory",
    membership: "i-membership",
};

// 日租等数值排序字段：null（未填）恒排最后，不参与方向翻转
const NUMERIC_SORT_FIELDS = new Set(["purchase_price", "lowest_price", "daily_rent"]);

// 安卓壳（file:// 协议）下走原生存储桥；?native=1 供浏览器模拟测试
const NATIVE_MODE =
    location.protocol === "file:" ||
    new URLSearchParams(location.search).has("native");

// 内置游戏库：桌面端从 /api/games/catalog 加载（服务端内存直出）；
// 安卓壳由打包期生成的 games.js 提供（window.__GAMES__，见 android/prepare_assets.py）
let GAMES = [];
const GAMES_INDEX = {};
let GAMES_SEARCH = [];

function buildGamesIndex() {
    for (const g of GAMES) GAMES_INDEX[g.i] = g;
    // 预归一化搜索字段（约 2 万款 × 若干字段，避免每次键入重复正则）
    GAMES_SEARCH = GAMES.map((g) => {
        const fields = [g.t];
        if (g.zh) fields.push(g.zh);
        if (g.zhs) fields.push(g.zhs);
        if (g.zs) fields.push(...g.zs);
        return { g, fields: fields.map(normText) };
    });
}

// 微任务里初始化：buildGamesIndex 依赖文件后部定义的 normText
const gamesReady = NATIVE_MODE
    ? Promise.resolve().then(() => {
          GAMES = Array.isArray(window.__GAMES__) ? window.__GAMES__ : [];
          buildGamesIndex();
      })
    : fetch("/api/games/catalog")
          .then((res) => (res.ok ? res.json() : { data: [] }))
          .then((result) => {
              GAMES = Array.isArray(result.data) ? result.data : [];
              buildGamesIndex();
          })
          .catch(() => {}); // 加载失败时游戏库功能降级为空，记录功能不受影响

/** 封面地址：桌面端走 /cover/<id>（内置资源→缓存→在线）；安卓端用内置资产封面。 */
function coverUrl(gameId) {
    return NATIVE_MODE
        ? `covers/${encodeURIComponent(gameId)}.jpg`
        : `/cover/${encodeURIComponent(gameId)}`;
}

/**
 * 封面加载失败的回退链：安卓壳内置封面缺失时切换到在线官方地址；
 * 在线也失败（或非安卓环境）返回 false，由调用方移除/隐藏元素。
 */
function coverImgError(img, gameId) {
    const game = gameId ? GAMES_INDEX[gameId] : null;
    if (NATIVE_MODE && game && game.c && img.dataset.onlineFallback !== "1") {
        img.dataset.onlineFallback = "1";
        img.src = game.c;
        return true;
    }
    return false;
}
window.coverImgError = coverImgError; // 供内联 onerror 调用

// ── State ──────────────────────────────────────────────────────────────────
let cartridges = [];
let sortField = "updated_at";
let sortDir = "desc";
let deleteTargetId = null;
let suggestTimer = null;
let suggestData = [];
let suggestSeq = 0;      // 联想请求序号：丢弃过期的慢响应，防止旧结果覆盖新输入
let selectedGame = null; // 新增/编辑弹窗中关联的内置游戏条目
let introDraft = "";     // 待提交的游戏介绍
let detailRecord = null; // 详情弹窗当前记录

// ── DOM refs ───────────────────────────────────────────────────────────────
const $ = (sel) => document.querySelector(sel);
const tableBody = $("#tableBody");
const cardList = $("#cardList");
const statsBar = $("#statsBar");
const accountBar = $("#accountBar");
const searchInput = $("#searchInput");
const categoryFilter = $("#categoryFilter");
const itemTypeFilter = $("#itemTypeFilter");
const accountFilter = $("#accountFilter");
const sourceFilter = $("#sourceFilter");
const filterToggle = $("#filterToggle");
const filterPanel = $("#filterPanel");
const filterClose = $("#filterClose");
const activeChips = $("#activeChips");
const mobileSort = $("#mobileSort");
const fabAdd = $("#fabAdd");
const modalOverlay = $("#modalOverlay");
const modalTitle = $("#modalTitle");
const cartridgeForm = $("#cartridgeForm");
const confirmOverlay = $("#confirmOverlay");
const detailOverlay = $("#detailOverlay");
const toast = $("#toast");
const formName = $("#formName");
const formAlias = $("#formAlias");
const formPurchasePrice = $("#formPurchasePrice");
const formLowestPrice = $("#formLowestPrice");
const formPurchasedAt = $("#formPurchasedAt");
const formItemType = $("#formItemType");
const formAccount = $("#formAccount");
const accountDatalist = $("#accountList");
const formCategory = $("#formCategory");
const formSource = $("#formSource");
const formSourceCustom = $("#formSourceCustom");
const formNotes = $("#formNotes");
const themeToggle = $("#themeToggle");
const editIdInput = $("#editId");
const submitBtn = $("#submitBtn");
const suggestDropdown = $("#suggestDropdown");
const gameLinkGroup = $("#gameLinkGroup");
const gameChip = $("#gameChip");
const gameChipTitle = $("#gameChipTitle");
const gameChipMeta = $("#gameChipMeta");
const gameChipCover = $("#gameChipCover");
const statsEntryBtn = $("#statsEntryBtn");
const statsBackBtn = $("#statsBackBtn");
const statsView = $("#statsView");
const statsSyncHint = $("#statsSyncHint");
const statsKpis = $("#statsKpis");
const statCategoryFilter = $("#statCategoryFilter");
const statItemTypeFilter = $("#statItemTypeFilter");
const statAccountFilter = $("#statAccountFilter");
const statSourceFilter = $("#statSourceFilter");

// ── 来源选项 ───────────────────────────────────────────────────────────────
/** 分类选项：筛选与表单两处下拉共用 __APP__.categories 配置。 */
function buildCategoryOptions() {
    for (const select of [categoryFilter, formCategory]) {
        select.innerHTML = "";
        select.appendChild(
            new Option(select === formCategory ? "请选择分类" : "全部分类", "")
        );
        for (const cat of CATEGORIES) {
            select.appendChild(new Option(cat.value, cat.value));
        }
    }
}

function buildSourceOptions() {
    formSource.innerHTML = "";
    formSource.appendChild(new Option("未指定", ""));
    for (const s of SOURCE_PRESETS) {
        formSource.appendChild(new Option(s, s));
    }
    formSource.appendChild(new Option("其他（填写）", SOURCE_CUSTOM));
    refreshSourceFilter();
}

/** 类型选项：筛选与表单两处下拉共用 __APP__.itemTypes 配置。 */
function buildItemTypeOptions() {
    for (const select of [itemTypeFilter, formItemType]) {
        select.innerHTML = "";
        select.appendChild(
            new Option(select === formItemType ? "请选择类型" : "全部类型", "")
        );
        for (const t of ITEM_TYPES) {
            select.appendChild(new Option(t.label, t.value));
        }
    }
}

/** 来源筛选下拉 = 预设来源 + 记录里出现过的自定义来源（此前只填了「全部来源」，筛选形同虚设） */
function refreshSourceFilter() {
    const current = sourceFilter.value;
    const sources = new Set(SOURCE_PRESETS);
    for (const c of cartridges) {
        if (c.source) sources.add(c.source);
    }
    sourceFilter.innerHTML = "";
    sourceFilter.appendChild(new Option("全部来源", ""));
    for (const s of sources) {
        sourceFilter.appendChild(new Option(s, s));
    }
    // 用户已选的来源不在当前筛选结果集时保留原值（组合筛选交集为空是真实状态，
    // 静默重置会让生效 chips 与下拉失配、后续操作悄悄丢掉该条件）
    if (current && !sources.has(current)) {
        sourceFilter.appendChild(new Option(current, current));
    }
    sourceFilter.value = current;
}

/** 账号筛选下拉 + 表单 datalist：选项 = 当前记录集里出现过的 distinct 账号
 * （无预设常量，与来源同构；自由短文本，不建账号表）。 */
function refreshAccountOptions() {
    const current = accountFilter.value;
    const accounts = new Set();
    for (const c of cartridges) {
        if (c.account) accounts.add(c.account);
    }
    accountFilter.innerHTML = "";
    accountFilter.appendChild(new Option("全部账号", ""));
    for (const a of accounts) {
        accountFilter.appendChild(new Option(a, a));
    }
    // 用户已选的账号不在当前筛选结果集时保留原值（组合筛选交集为空是真实状态，
    // 静默重置会让生效 chips 与下拉失配、后续操作悄悄丢掉该条件）
    if (current && !accounts.has(current)) {
        accountFilter.appendChild(new Option(current, current));
    }
    accountFilter.value = current;

    accountDatalist.innerHTML = "";
    for (const a of accounts) {
        const opt = document.createElement("option");
        opt.value = a;
        accountDatalist.appendChild(opt);
    }
}

function sourceClass(name) {
    return SOURCE_CLASS[name] || "src-custom";
}

function syncSourceCustomVisibility() {
    formSourceCustom.style.display =
        formSource.value === SOURCE_CUSTOM ? "block" : "none";
}

/** 游戏库关联组仅在实体/数字版游戏显示（设计 §4.3：其余类型隐藏入口，存量数据保留）。 */
function syncGameLinkVisibility() {
    const show = formItemType.value === "game" || formItemType.value === "digital";
    gameLinkGroup.style.display = show ? "" : "none";
}

/** 根据记录里的来源值回填表单（预设 → 下拉；自定义 → 其他 + 文本框）。 */
function setFormSource(value) {
    if (!value) {
        formSource.value = "";
    } else if (SOURCE_PRESETS.includes(value)) {
        formSource.value = value;
    } else {
        formSource.value = SOURCE_CUSTOM;
        formSourceCustom.value = value;
    }
    syncSourceCustomVisibility();
}

/** 读取表单里的最终来源值。 */
function readFormSource() {
    return formSource.value === SOURCE_CUSTOM
        ? formSourceCustom.value.trim()
        : formSource.value;
}

// ── 游戏库关联 ─────────────────────────────────────────────────────────────
const CJK_RE = /[\u4e00-\u9fff]/;
// 先删 ™®©（NFKC 会把 ™ 展开成 tm），再折叠全角（皮克敏４→皮克敏4）、小写、去空白
const normText = (s) =>
    (s || "")
        .replace(/[™®©]/g, "")
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\s+/g, "");

/** 中文名：简体化名优先，其次港服繁体名，最后英文名。 */
function gameDisplayName(g) {
    return g.zhs || g.zh || g.t;
}

/**
 * 搜索内置游戏库：英文名 / 繁体中文名 / 简体化名 / 人工别名。
 * 前缀命中优先于包含命中；含中文的短名（如别名「耀西」）允许反向包含，
 * 输入「耀西与不可思议图鉴」也能命中；同分按标题长度升序（正统作品优先）。
 */
function searchGames(keyword, limit = 6) {
    const q = normText(keyword);
    if (!q) return [];
    const ranked = [];
    for (const { g, fields } of GAMES_SEARCH) {
        let rank = null;
        for (const f of fields) {
            if (!f) continue;
            if (f.includes(q)) {
                rank = Math.min(rank ?? 2, f.startsWith(q) ? 0 : 1);
            } else if (f.length >= 2 && CJK_RE.test(f) && q.includes(f)) {
                rank = Math.min(rank ?? 2, 1);
            }
        }
        if (rank !== null) ranked.push([rank, g]);
    }
    ranked.sort((a, b) => a[0] - b[0] || a[1].t.length - b[1].t.length);
    return ranked.slice(0, limit).map(([, g]) => g);
}

/** 游戏条目的英文名（与显示名不同时用于副标题）。 */
function gameSubtitle(g) {
    const display = gameDisplayName(g);
    return display === g.t ? "" : g.t;
}

function renderGameChip() {
    if (!selectedGame) {
        gameChip.style.display = "none";
        return;
    }
    gameChip.style.display = "flex";
    gameChipTitle.textContent = gameDisplayName(selectedGame);
    const meta = [gameSubtitle(selectedGame), selectedGame.p, selectedGame.dt].filter(Boolean);
    gameChipMeta.textContent = meta.join(" · ") || "已关联内置游戏库";
    gameChipCover.src = coverUrl(selectedGame.i);
    gameChipCover.style.display = "";
    gameChipCover.onerror = () => {
        gameChipCover.style.display = "none";
    };
}

function pickGame(game) {
    selectedGame = game;
    // 繁体中文介绍优先（港服数据），没有再用英文
    introDraft = game.zi || game.d || "";
    // 联想选中后自动用全称覆盖输入框（如「塞尔达」→「塞尔达传说 旷野之息」）
    formName.value = gameDisplayName(game);
    renderGameChip();
    hideSuggest();
}

function clearGame() {
    selectedGame = null;
    introDraft = "";
    renderGameChip();
}

// ── API helpers ────────────────────────────────────────────────────────────
async function api(path, options = {}) {
    if (NATIVE_MODE) return nativeApi(path, options);
    // 非 JSON 响应（如 500 的 HTML 错误页）或网络失败统一降级，
    // 调用方按 result.success 分支即可
    try {
        const res = await fetch(path, {
            headers: { "Content-Type": "application/json" },
            ...options,
        });
        return await res.json();
    } catch {
        return { success: false, message: "网络错误，请重试" };
    }
}

/**
 * 安卓壳：REST 语义直连 StorageBridge（SQLite）。
 * 桥同步返回 {"status", "body"}，这里包装成与 fetch 一致的 Promise 形态。
 */
function nativeApi(path, options = {}) {
    return new Promise((resolve) => {
        const method = (options.method || "GET").toUpperCase();
        const [pathOnly, query = ""] = path.split("?");
        let envelope;
        try {
            envelope = JSON.parse(
                window.GameLedgerBridge.request(
                    method, pathOnly, query,
                    options.body ? String(options.body) : ""
                )
            );
        } catch {
            resolve({ success: false, message: "本地存储不可用" });
            return;
        }
        let body = envelope && envelope.body;
        if (typeof body === "string") {
            try {
                body = JSON.parse(body);
            } catch {
                /* 保留原文，由下方统一兜底 */
            }
        }
        resolve(
            body && typeof body === "object" && "success" in body
                ? body
                : { success: false, message: "本地存储响应异常" }
        );
    });
}

// ── Toast ──────────────────────────────────────────────────────────────────
function showToast(message, type = "success") {
    toast.textContent = message;
    toast.className = `toast ${type} show`;
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(() => {
        toast.classList.remove("show");
    }, 2500);
}

// ── Load & Render ──────────────────────────────────────────────────────────
async function loadData() {
    const search = searchInput.value.trim();
    const category = categoryFilter.value;
    const itemType = itemTypeFilter.value;
    const account = accountFilter.value;
    const source = sourceFilter.value;
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (category) params.set("category", category);
    if (itemType) params.set("item_type", itemType);
    if (account) params.set("account", account);
    if (source) params.set("source", source);

    const result = await api(`/api/cartridges?${params.toString()}`);
    renderActiveChips(); // 生效筛选 chips（移动端抽屉收起后仍可见可移除）
    if (result.success) {
        cartridges = result.data;
        sortData();
        renderTable();
        refreshSourceFilter(); // 记录里的自定义来源进筛选下拉
        refreshAccountOptions(); // 记录里的账号进筛选下拉与表单 datalist
    }
    // 统计页全量缓存回填：loadData 的返回带筛选参数，不能当 statsPool，
    // 否则统计页筛选独立性被静默打破（设计 §7.3）；增删改/导入后必经此处。
    // 放在 success 守卫之外：池的拉取与列表请求互不依赖——启动时列表失败
    // 若连池也不拉，统计页会永远停在加载态，没有翻身机会
    refreshStatsPool();
}

/** 生效筛选 chips：搜索/分类/类型/账号/来源各生成一枚可移除胶囊
 *  （值是用户自由文本，渲染点全部经 esc()）。桌面端 CSS 隐藏（筛选常驻边栏）。 */
function renderActiveChips() {
    const typeInfo = itemTypeFilter.value ? ITEM_TYPE_MAP[itemTypeFilter.value] : null;
    const chips = [
        ["search", "搜索", searchInput.value.trim()],
        ["category", "分类", categoryFilter.value],
        ["itemType", "类型", typeInfo ? typeInfo.label : itemTypeFilter.value],
        ["account", "账号", accountFilter.value],
        ["source", "来源", sourceFilter.value],
    ].filter(([, , value]) => value);
    activeChips.innerHTML = chips
        .map(
            ([key, label, value]) =>
                `<button type="button" class="chip" data-clear="${key}" title="移除筛选：${esc(label)}"><span>${esc(label)}：${esc(value)}</span><span class="chip-x" aria-hidden="true">×</span></button>`
        )
        .join("");
}

function sortData() {
    const numeric = NUMERIC_SORT_FIELDS.has(sortField);
    cartridges.sort((a, b) => {
        if (numeric) {
            // 日租无存储键，按 dailyRent() 读时计算；未填（null）恒排最后
            const va =
                sortField === "daily_rent" ? dailyRent(a) : a[sortField];
            const vb =
                sortField === "daily_rent" ? dailyRent(b) : b[sortField];
            if (va == null && vb == null) return 0;
            if (va == null) return 1;
            if (vb == null) return -1;
            return sortDir === "asc" ? va - vb : vb - va;
        }
        let va = a[sortField];
        let vb = b[sortField];
        if (va == null) va = "";
        if (vb == null) vb = "";
        if (typeof va === "number" && typeof vb === "number") {
            return sortDir === "asc" ? va - vb : vb - va;
        }
        va = String(va).toLowerCase();
        vb = String(vb).toLowerCase();
        if (va < vb) return sortDir === "asc" ? -1 : 1;
        if (va > vb) return sortDir === "asc" ? 1 : -1;
        return 0;
    });
}

/** 类型标签 HTML：sprite 图标 + label（label 来自注入的 ITEM_TYPES，全部渲染点经 esc；
 *  `<use>` 引用是硬编码 id 常量，不含用户数据）。未知值回退实体游戏
 *  （与后端 parse_payload 的默认回退一致）。 */
function typeTagHtml(itemType) {
    const info = ITEM_TYPE_MAP[itemType] || ITEM_TYPE_MAP.game;
    if (!info) return "";
    const icon = TYPE_ICONS[info.value] || TYPE_ICONS.game;
    return `<span class="type-tag ${info.class}"><svg class="type-ico" aria-hidden="true"><use href="#${icon}"></use></svg>${esc(info.label)}</span>`;
}

/** 封面兜底 markup：sprite 卡带图标（与 img 互斥显示，替代 🎮 emoji）。 */
const COVER_FALLBACK_HTML =
    '<svg class="cover-fallback" aria-hidden="true"><use href="#i-cartridge"></use></svg>';

/** 金额单元格：未填（NULL）→ 灰「—」，有值 → ¥x.xx（0 是真实零元照常显示）。 */
function moneyCell(v) {
    return v == null ? '<span class="muted">—</span>' : `¥${formatPrice(v)}`;
}

/** 日租有值部分的展示 markup（表格、详情与移动卡片共用同一形态）。 */
function rentValueHtml(rent) {
    return `¥${formatPrice(rent)}<span class="rent-unit">/天</span>`;
}

/** 日租单元格：无购入金额 → 灰「—」；有 → 主题色 ¥x.xx/天（读时计算）。 */
function rentCell(record) {
    const rent = dailyRent(record);
    return rent == null ? '<span class="muted">—</span>' : rentValueHtml(rent);
}

function renderTable() {
    renderStats();

    if (cartridges.length === 0) {
        tableBody.innerHTML =
            '<tr><td colspan="9" class="empty-state">暂无记录，点击「＋ 新增」开始添加</td></tr>';
        cardList.innerHTML =
            '<div class="empty-state card-empty">暂无记录，点右下角 ＋ 开始添加</div>';
        return;
    }

    tableBody.innerHTML = cartridges
        .map(
            (c) => `
            <tr>
                <td class="cover-cell">
                    <div class="cover-thumb">${
                        c.cover
                            ? `<img loading="lazy" src="${coverUrl(c.cover)}" onerror="if(!coverImgError(this,'${escJsStr(c.cover)}'))this.remove()">`
                            : COVER_FALLBACK_HTML
                    }</div>
                </td>
                <td class="category-cell"><span class="category-tag ${c.category.toLowerCase()}">${esc(c.category)}</span>${typeTagHtml(c.item_type)}</td>
                <td>
                    <span class="name-link" data-id="${c.id}" title="查看详情">${esc(c.name)}</span>${
                        c.alias
                            ? `<span class="name-alias" title="别名：${esc(c.alias)}">${esc(c.alias)}</span>`
                            : ""
                    }
                </td>
                <td class="price-cell">${moneyCell(c.purchase_price)}</td>
                <td class="price-cell">${moneyCell(c.lowest_price)}</td>
                <td class="rent-cell">${rentCell(c)}</td>
                <td class="src-account-cell">${
                    c.source
                        ? `<span class="source-tag ${sourceClass(c.source)}">${esc(c.source)}</span>`
                        : ""
                }${
                    c.account
                        ? `<span class="account-line">${esc(c.account)}</span>`
                        : ""
                }${!c.source && !c.account ? '<span class="muted">—</span>' : ""}</td>
                <td>${formatDate(c.updated_at)}</td>
                <td class="actions-col">
                    <button class="btn btn-secondary btn-sm edit-btn" data-id="${c.id}">编辑</button>
                    <button class="btn btn-danger btn-sm delete-btn" data-id="${c.id}">删除</button>
                </td>
            </tr>`
        )
        .join("");

    renderCards();

    // 绑定事件（表格与卡片共用选择器）
    bindRecordEvents(tableBody);
    bindRecordEvents(cardList);
}

/** 窄屏卡片列表：封面 + 名称/别名 + 花费行（购入·史低·日租）+ 来源·账号·时间 + 操作。 */
function renderCards() {
    cardList.innerHTML = cartridges
        .map(
            (c) => {
                const rent = dailyRent(c);
                return `
        <div class="card-item">
            <div class="card-cover">
                <div class="cover-thumb">${
                    c.cover
                        ? `<img loading="lazy" src="${coverUrl(c.cover)}" onerror="if(!coverImgError(this,'${escJsStr(c.cover)}'))this.remove()">`
                        : COVER_FALLBACK_HTML
                }</div>
            </div>
            <div class="card-main">
                <div class="card-title-row">
                    <span class="name-link" data-id="${c.id}">${esc(c.name)}</span>
                    <span class="card-tags"><span class="category-tag ${c.category.toLowerCase()}">${esc(c.category)}</span>${typeTagHtml(c.item_type)}</span>
                </div>
                ${
                    c.alias
                        ? `<div class="card-alias" title="别名：${esc(c.alias)}">${esc(c.alias)}</div>`
                        : ""
                }
                ${
                    c.notes
                        ? `<div class="card-notes" title="${esc(c.notes)}">${esc(c.notes)}</div>`
                        : ""
                }
                <div class="card-cost-row">
                    <span class="card-cost">购 ${moneyCell(c.purchase_price)}</span>
                    <span class="card-cost">低 ${moneyCell(c.lowest_price)}</span>${
                        rent == null
                            ? ""
                            : `<span class="card-rent">${rentValueHtml(rent)}</span>`
                    }
                </div>
                <div class="card-date">${
                    [c.source, c.account].filter(Boolean).map(esc).join(" · ")
                }${c.source || c.account ? " · " : ""}${formatDate(c.updated_at)}</div>
            </div>
            <div class="card-actions">
                <button class="btn-icon edit-btn" data-id="${c.id}" aria-label="编辑" title="编辑"><svg class="btn-ico" aria-hidden="true"><use href="#i-edit"></use></svg></button>
                <button class="btn-icon btn-icon-danger delete-btn" data-id="${c.id}" aria-label="删除" title="删除"><svg class="btn-ico" aria-hidden="true"><use href="#i-delete"></use></svg></button>
            </div>
        </div>`;
            }
        )
        .join("");
}

/** 记录列表事件绑定：编辑/删除/名称点详情（表格与卡片共用）。 */
function bindRecordEvents(scope) {
    scope.querySelectorAll(".edit-btn").forEach((btn) => {
        btn.addEventListener("click", () => openEditModal(parseInt(btn.dataset.id)));
    });
    scope.querySelectorAll(".delete-btn").forEach((btn) => {
        btn.addEventListener("click", () => openDeleteConfirm(parseInt(btn.dataset.id)));
    });
    scope.querySelectorAll(".name-link").forEach((el) => {
        el.addEventListener("click", () => openDetailModal(parseInt(el.dataset.id)));
    });
}

let statCardsBuilt = false;

/** KPI 卡口径 tooltip 注入（只建一次）。v1.3 起平台汇总卡移除——两条平台等于把
 *  「分类」换个粒度再数一遍，信息增量为零，且未来扩平台会横向膨胀；
 *  汇总维度移到统计页「构成分析」可切换维度（设计 §6）。.stat-note 常驻副文本
 *  一并移除，口径只留在 tooltip（悬停才出现，不占版面）。 */
function ensureStatCards() {
    if (statCardsBuilt) return;
    statCardsBuilt = true;
    const costCard = $("#statCards .accent-cost");
    if (costCard) costCard.title = NOTE_TOTAL_COST;
    const rentCard = $("#statDailyRentCard");
    if (rentCard) rentCard.title = NOTE_TOTAL_DAILY;
    const rentTh = $("#thDailyRent");
    if (rentTh) rentTh.title = NOTE_DAILY_RENT;
    const purchaseTh = $("#thPurchase");
    if (purchaseTh) purchaseTh.title = NOTE_TOTAL_COST;
}

/** 总花费 + 总计日租口径（首页 KPI 与统计页共用同一份实现，口径不分叉）：
 *  总花费 = Σ purchase_price（仅非 NULL；0 是真实零元照计）；
 *  总计日租 = 总花费 ÷ max(1, 首购至今天数)。无「有购入金额」的记录返回 null。 */
function totalCostAndDailyRent(rows) {
    let totalCost = 0;
    let earliest = null;
    for (const c of rows) {
        if (c.purchase_price == null) continue; // 未填不计；0 照计（其购入日计入首购日）
        totalCost += c.purchase_price;
        const d = purchaseDate(c);
        if (d && (earliest === null || d < earliest)) earliest = d;
    }
    if (earliest === null) return { totalCost, daily: null };
    const now = new Date();
    const days = daysBetween(
        earliest,
        new Date(now.getFullYear(), now.getMonth(), now.getDate())
    );
    return { totalCost, daily: totalCost / days };
}

function renderStats() {
    ensureStatCards();
    // 总记录 + 总花费 + 总计日租（跟随当前筛选集）；单次遍历同时算来源/账号分布
    const sourceCounts = {};
    const accountCounts = {};
    for (const c of cartridges) {
        if (c.source) sourceCounts[c.source] = (sourceCounts[c.source] || 0) + 1;
        if (c.account) accountCounts[c.account] = (accountCounts[c.account] || 0) + 1;
    }
    const { totalCost, daily } = totalCostAndDailyRent(cartridges);
    const dailyEl = $("#statDailyRent");
    if (dailyEl) {
        // 筛选集内没有「有购入金额」的记录时显示 —
        dailyEl.textContent = daily === null ? "—" : `¥${formatMoney(daily)}/天`;
    }

    $("#statTotal").textContent = cartridges.length;
    $("#statCost").textContent = "¥" + formatMoney(totalCost);

    // 来源分布：小标题词 + 标签组（去「来源分布：」冒号句式，设计 §6）
    const entries = Object.entries(sourceCounts).sort((a, b) => b[1] - a[1]);
    statsBar.innerHTML = entries.length
        ? '<span class="dist-label">来源</span>' +
          entries
              .map(
                  ([name, n]) =>
                      `<span class="source-tag ${sourceClass(name)}">${esc(name)} × ${n}</span>`
              )
              .join(" ")
        : "";

    // 账号分布（同来源分布样式；仅显示出现过的账号）
    const aEntries = Object.entries(accountCounts).sort((a, b) => b[1] - a[1]);
    accountBar.innerHTML = aEntries.length
        ? '<span class="dist-label">账号</span>' +
          aEntries
              .map(
                  ([name, n]) =>
                      `<span class="account-tag">${esc(name)} × ${n}</span>`
              )
              .join(" ")
        : "";
}

// ── Helpers ────────────────────────────────────────────────────────────────
/** 统一记录查找：列表页点击的记录必在 cartridges（列表筛选集，命中第一支），
 *  统计页点击的记录必在 statsPool（全量缓存，命中第二支）；两处都未中 =
 *  记录已被并发删除，调用方静默返回（设计 §7.1，防跨视图点击静默失效）。 */
function findRecord(id) {
    return cartridges.find((c) => c.id === id) ?? statsPool.find((c) => c.id === id) ?? null;
}

/** HTML 转义：& < > " ' 都处理——esc 的结果既用于文本节点也用于双引号属性
 * （title="别名：..." 等），引号不转义会被 CSV 导入的数据逃逸出属性。 */
function esc(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** 内联 onerror 里的单引号 JS 字符串专用（coverImgError(this,'…')）：
 * 浏览器先把属性值做 HTML 实体解码再编译 JS，所以先做 JS 层转义
 * （反斜杠双写、单引号前置反斜杠、换行转 \r/\n——CSV 引号字段可含字面换行，
 * 裸换行会让字符串字面量未终止、onerror 编译失败），再过 esc 的 HTML 层——
 * &#39; 解码回 ' 时反斜杠已在位，恰好构成 \'；裸反斜杠解码后是 \\，不会提前转义收尾引号。 */
function escJsStr(str) {
    return esc(
        String(str)
            .replace(/\\/g, "\\\\")
            .replace(/\r/g, "\\r")
            .replace(/\n/g, "\\n")
            .replace(/'/g, "\\'")
    );
}

// ── 日租（读时计算，不入库不进 REST；双端共用这一份实现，设计 §1.2）────────
/** 有效购入日期（本地零点）：purchased_at 优先（用户申报的本地 YYYY-MM-DD），
 *  否则回退 created_at——SQLite UTC 时间戳按 formatDate 同一规则转本地后取日期。 */
function purchaseDate(record) {
    const declared = String(record.purchased_at || "").trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(declared);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
    const ca = record.created_at;
    if (!ca) return null;
    const dt = new Date(String(ca) + (String(ca).includes("Z") ? "" : "Z"));
    if (isNaN(dt.getTime())) return null;
    return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

/** 本地零点日期间的天数（自然日差）；当天/未来日期钳制为 1，不产生负数。
 *  单件日租与总计日租共用这一份天数口径。 */
function daysBetween(start, now) {
    return Math.max(1, Math.round((now - start) / 86400000));
}

/** 持有天数 = 今天 − 有效购入日期（自然日差）；日期不可得返回 null。
 *  now 参数仅供测试注入，生产调用不传。 */
function heldDays(record, now = new Date()) {
    const start = purchaseDate(record);
    if (!start) return null;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return daysBetween(start, today);
}

/** 单件日租 = 购入金额 ÷ max(1, 持有天数)；无购入金额（NULL）返回 null 不显示。
 *  250 元的游戏买了 10 天 → 250 ÷ 10 = 25 元/天。 */
function dailyRent(record, now = new Date()) {
    if (record.purchase_price == null) return null;
    const days = heldDays(record, now);
    return days == null ? null : record.purchase_price / days;
}

function formatPrice(p) {
    const n = parseFloat(p);
    // v7 起 NULL=未填显示「—」（0 哨兵时代的 "0.00" 会把未填伪装成免费）
    if (isNaN(n)) return "—";
    return n.toFixed(2);
}

/** 纯文本金额：未填 → 「—」，有值 → 「¥x.xx」（调用处不再手工拼 ¥）。 */
function moneyText(v) {
    return v == null ? "—" : `¥${formatPrice(v)}`;
}

function formatMoney(n) {
    return n.toLocaleString("zh-CN", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
}

function formatDate(d) {
    if (!d) return "-";
    const dt = new Date(d + (d.includes("Z") ? "" : "Z"));
    if (isNaN(dt.getTime())) return d;
    const pad = (n) => String(n).padStart(2, "0");
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(
        dt.getHours()
    )}:${pad(dt.getMinutes())}`;
}

// ── Modal: Add / Edit ──────────────────────────────────────────────────────
/** 弹层锁滚：任何模态/筛选抽屉打开时锁 body 滚动（修移动端「弹窗内滚动条 +
 *  背后窗口滚动条两道」，桌面本就 overflow:hidden 时无感）。 */
function syncScrollLock() {
    const locked =
        modalOverlay.classList.contains("active") ||
        detailOverlay.classList.contains("active") ||
        confirmOverlay.classList.contains("active") ||
        filterPanel.classList.contains("open");
    document.body.classList.toggle("no-scroll", locked);
}

function openAddModal() {
    modalTitle.textContent = "新增";
    cartridgeForm.reset();
    editIdInput.value = "";
    formSourceCustom.value = "";
    formAlias.value = "";
    formItemType.value = DEFAULT_ITEM_TYPE_FALLBACK;
    syncGameLinkVisibility();
    submitBtn.textContent = "保存";
    clearGame();
    syncSourceCustomVisibility();
    suggestData = [];
    hideSuggest();
    modalOverlay.classList.add("active");
    syncScrollLock();
    formCategory.focus();
}

function openEditModal(id) {
    const record = findRecord(id);
    if (!record) return;
    modalTitle.textContent = "编辑";
    editIdInput.value = record.id;
    formCategory.value = record.category;
    formItemType.value = ITEM_TYPE_MAP[record.item_type] ? record.item_type : DEFAULT_ITEM_TYPE_FALLBACK;
    formName.value = record.name;
    formAlias.value = record.alias || "";
    // NULL=未填显示空输入框（提交时回落为 null），0=免费照常显示 0
    formPurchasePrice.value = record.purchase_price == null ? "" : String(record.purchase_price);
    formLowestPrice.value = record.lowest_price == null ? "" : String(record.lowest_price);
    formPurchasedAt.value = record.purchased_at || "";
    formAccount.value = record.account || "";
    formSourceCustom.value = "";
    setFormSource(record.source || "");
    formNotes.value = record.notes || "";
    selectedGame = record.cover ? GAMES_INDEX[record.cover] || { i: record.cover, t: record.name, d: record.intro || "" } : null;
    introDraft = record.intro || "";
    renderGameChip();
    syncGameLinkVisibility();
    submitBtn.textContent = "更新";
    suggestData = [];
    hideSuggest();
    modalOverlay.classList.add("active");
    syncScrollLock();
}

function closeModal() {
    modalOverlay.classList.remove("active");
    suggestData = [];
    hideSuggest();
    syncScrollLock();
}

/** 表单金额输入 → null（未填）/ 数字；非法输入返回 false 交由调用方提示。
 *  空串=未填（提交 null 清空语义），0=真实零元照常提交。 */
function parseMoneyInput(raw) {
    if (raw === "") return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return false;
    return n;
}

/** 购入日期键入排版（仅 input 事件调用——jsdom/安卓直赋 .value 不触发，
 *  清洗由提交时 normalizeDateInput 统一做）：
 *  - 含 / . 等分隔符的粘贴整段归一补零（2026/1/5 → 2026-01-05、
 *    2025.12.3 → 2025-12-03，设计 §4.2）；解析不出完整日期（残缺粘贴）
 *    退回数字流排版，不吞用户输入；
 *  - 纯数字流按 4-2-2 自动补连字符，月段智能判位：单数字 ≥2 即补零
 *    （键入 "3" 立即呈现 "2026-03"），两位 >12 视为「单数字月+单数字日」
 *    重切（"202615" → 2026-01-5），不再产生 2026-15 这类非法月中间态。
 */
function formatDateTyping(raw) {
    const text = String(raw || "");
    if (/[^\d-]/.test(text)) {
        const normalized = normalizeDateInput(text);
        if (normalized) return normalized;
    }
    const digits = text.replace(/\D/g, "").slice(0, 8);
    if (digits.length <= 4) return digits;
    const m2 = digits.slice(4, 6);
    let month;
    let dayStart;
    if (m2.length === 2 && +m2 > 12) {
        month = "0" + m2[0]; // 两位月 >12：单数字月+单数字日重切（6-7 位短格式粘贴）
        dayStart = 5;
    } else if (m2.length === 1 && +m2 >= 2) {
        month = "0" + m2; // 单数字月 2-9 无歧义，即时补零
        dayStart = 5;
    } else {
        month = m2; // "0"/"1" 开头等待第二位（01/10/11/12）
        dayStart = 6;
    }
    const day = digits.slice(dayStart, dayStart + 2);
    return [digits.slice(0, 4), month, day].filter(Boolean).join("-");
}

/** 购入日期规范化（清洗放在 submitForm 读取处而非 input 事件，保证直赋
 *  .value 的测试与真实用户同路径）：
 *  ""/空白 → ""（未填）；2026-3-5 / 2026/3/5 / 2026.3.5 / 20260305 → 2026-03-05；
 *  其余（缺段/超界/不存在的日期）→ null，由调用方提示（文案与后端
 *  records._parse_purchased_at 逐字一致，客户端预检同口径）。 */
function normalizeDateInput(raw) {
    const value = String(raw == null ? "" : raw).trim();
    if (!value) return "";
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(value);
    if (!m) m = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
    if (!m) return null;
    const y = +m[1];
    const mo = +m[2];
    const d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
        return null;
    }
    const pad = (n) => String(n).padStart(2, "0");
    return `${m[1]}-${pad(mo)}-${pad(d)}`;
}

async function submitForm(e) {
    e.preventDefault();
    if (submitBtn.disabled) return; // 防止连击造成重复记录

    const id = editIdInput.value;
    const category = formCategory.value;
    const name = formName.value.trim();
    const alias = formAlias.value.trim();
    const purchaseRaw = formPurchasePrice.value.trim();
    const lowestRaw = formLowestPrice.value.trim();
    const source = readFormSource();
    const notes = formNotes.value.trim();
    const account = formAccount.value.trim();

    if (!category || !name) {
        showToast("请填写分类和名称", "error");
        return;
    }
    if (formSource.value === SOURCE_CUSTOM && !source) {
        showToast("请填写自定义来源名称", "error");
        return;
    }
    // 与后端 records.parse_payload 同口径的客户端预检（错误文案逐字一致）
    const purchasePrice = parseMoneyInput(purchaseRaw);
    if (purchasePrice === false) {
        showToast("购入金额格式不正确", "error");
        return;
    }
    const lowestPrice = parseMoneyInput(lowestRaw);
    if (lowestPrice === false) {
        showToast("史低格式不正确", "error");
        return;
    }
    if (account.length > 50) {
        showToast("账号不能超过 50 个字符", "error");
        return;
    }
    // 购入日期规范化（单行输入；null=格式非法 → 客户端拦截不发请求，
    // 错误文案与后端 records._parse_purchased_at 逐字一致）
    const purchasedAt = normalizeDateInput(formPurchasedAt.value);
    if (purchasedAt === null) {
        showToast("购入日期格式需为 YYYY-MM-DD", "error");
        return;
    }

    const body = {
        category,
        name,
        alias,
        purchase_price: purchasePrice, // null=未填（不计花费），数字=金额（0=免费）
        lowest_price: lowestPrice,
        purchased_at: purchasedAt, // ""=未填 / YYYY-MM-DD（已规范化）
        item_type: formItemType.value || DEFAULT_ITEM_TYPE_FALLBACK,
        account,
        notes,
        source,
        cover: selectedGame ? selectedGame.i : "",
        intro: introDraft,
    };

    submitBtn.disabled = true;
    try {
        let result;
        if (id) {
            result = await api(`/api/cartridges/${id}`, {
                method: "PUT",
                body: JSON.stringify(body),
            });
        } else {
            result = await api("/api/cartridges", {
                method: "POST",
                body: JSON.stringify(body),
            });
        }

        if (result.success) {
            showToast(id ? "更新成功！" : "添加成功！");
            closeModal();
            loadData();
        } else {
            showToast(result.message || "操作失败", "error");
        }
    } finally {
        submitBtn.disabled = false;
    }
}

// ── Suggest / Autocomplete ─────────────────────────────────────────────────
function hideSuggest() {
    suggestSeq++; // 使在途的联想响应失效
    suggestDropdown.classList.remove("active");
    suggestDropdown.innerHTML = "";
    suggestData = [];
}

async function onNameInput() {
    // Only trigger in add mode (no editId)
    if (editIdInput.value) {
        hideSuggest();
        return;
    }

    const q = formName.value.trim();
    if (!q) {
        hideSuggest();
        return;
    }

    const seq = suggestSeq + 1;
    suggestSeq = seq;
    await gamesReady; // 游戏目录异步加载，联想前等待（本地接口，毫秒级）
    if (seq !== suggestSeq) return; // 输入已变化或下拉已关闭，丢弃过期响应
    const [recordsResult, gameMatches] = await Promise.all([
        api(`/api/cartridges/suggest?q=${encodeURIComponent(q)}`),
        Promise.resolve(searchGames(q)),
    ]);
    if (seq !== suggestSeq) return; // 输入已变化或下拉已关闭，丢弃过期响应

    suggestData = recordsResult.success ? recordsResult.data : [];
    renderSuggest(gameMatches);
}

function renderSuggest(gameMatches = []) {
    if (!suggestData.length && !gameMatches.length) {
        hideSuggest();
        return;
    }

    const purchaseRaw = formPurchasePrice.value.trim();
    const inputPrice = purchaseRaw !== "" ? parseFloat(purchaseRaw) : null;
    const hasInput = inputPrice !== null && !isNaN(inputPrice);

    let html = "";

    if (suggestData.length) {
        html += '<div class="suggest-section">已有记录</div>';
        html += suggestData
            .map((item) => {
                // v7：purchase_price null=未填、0=真实零元——不做 falsy 合并，
                // 否则「未填」会伪装成「免费」参与比价（设计 §13）
                const existingPrice = item.purchase_price;
                let compareHtml = "";
                if (hasInput && existingPrice != null) {
                    const diff = inputPrice - existingPrice;
                    if (diff > 0.01) {
                        compareHtml = `<span class="suggest-compare price-up">涨 ¥${diff.toFixed(2)}</span>`;
                    } else if (diff < -0.01) {
                        compareHtml = `<span class="suggest-compare price-down">降 ¥${Math.abs(diff).toFixed(2)}</span>`;
                    } else {
                        compareHtml = `<span class="suggest-compare price-same">价格持平</span>`;
                    }
                }
                // 历史最低价（系统口径）：输入价不高于历史最低时提示划算
                const minPrice = item.min_price;
                let minHtml = "";
                if (minPrice != null && hasInput) {
                    if (inputPrice <= minPrice + 0.01) {
                        minHtml = `<span class="suggest-compare price-down">低于历史最低 ¥${formatPrice(minPrice)}</span>`;
                    } else if (existingPrice != null && minPrice < existingPrice - 0.01) {
                        minHtml = `<span class="suggest-compare price-same">历史最低 ¥${formatPrice(minPrice)}</span>`;
                    }
                }
                // 申报史低（申报口径）低于系统最低时的互补参考行（设计 §1.4）
                let declaredHtml = "";
                if (
                    item.lowest_price != null &&
                    minPrice != null &&
                    item.lowest_price < minPrice - 0.01
                ) {
                    declaredHtml = `<span class="suggest-compare price-same">申报史低 ¥${formatPrice(item.lowest_price)}</span>`;
                }
                return `
                <div class="suggest-item" data-id="${item.id}">
                    <span class="suggest-name">${esc(item.name)}</span>
                    <span class="category-tag ${item.category.toLowerCase()}">${esc(item.category)}</span>
                    <span class="suggest-existing">已有 ${moneyText(existingPrice)}</span>
                    ${compareHtml}
                    ${minHtml}
                    ${declaredHtml}
                    <span class="suggest-hint">→ 更新此记录</span>
                </div>`;
            })
            .join("");
    }

    if (gameMatches.length) {
        html += '<div class="suggest-section">内置游戏库</div>';
        html += gameMatches
            .map(
                (g) => {
                    const subtitle = gameSubtitle(g);
                    const subHtml = subtitle
                        ? `<span class="suggest-en">${esc(subtitle)}</span>`
                        : "";
                    return `
                <div class="suggest-item game-item" data-game="${esc(g.i)}">
                    <span class="suggest-game-cover">${COVER_FALLBACK_HTML}<img loading="lazy" src="${coverUrl(g.i)}" onerror="if(!coverImgError(this,'${escJsStr(g.i)}'))this.remove()"></span>
                    <span class="suggest-name">${esc(gameDisplayName(g))}${subHtml}</span>
                    <span class="suggest-existing">${esc(g.p || "")}</span>
                    <span class="suggest-hint">→ 关联</span>
                </div>`;
                }
            )
            .join("");
    }

    suggestDropdown.innerHTML = html;
    suggestDropdown.classList.add("active");

    suggestDropdown.querySelectorAll(".suggest-item[data-id]").forEach((el) => {
        el.addEventListener("click", () => fillFromSuggest(parseInt(el.dataset.id)));
    });
    suggestDropdown.querySelectorAll(".suggest-item.game-item").forEach((el) => {
        el.addEventListener("click", () => {
            const game = GAMES_INDEX[el.dataset.game];
            if (game) pickGame(game);
        });
    });
}

function fillFromSuggest(id) {
    const record = suggestData.find((item) => item.id === id);
    if (!record) return;

    editIdInput.value = record.id;
    formCategory.value = record.category;
    formItemType.value = ITEM_TYPE_MAP[record.item_type] ? record.item_type : DEFAULT_ITEM_TYPE_FALLBACK;
    formName.value = record.name;
    formAlias.value = record.alias || "";
    // 保留用户已填的购入金额（空或 0 时用已有值；NULL 记录回落为未填）
    const purchaseRaw = formPurchasePrice.value.trim();
    if (purchaseRaw === "" || parseFloat(purchaseRaw) === 0) {
        formPurchasePrice.value = record.purchase_price == null ? "" : String(record.purchase_price);
    }
    formLowestPrice.value = record.lowest_price == null ? "" : String(record.lowest_price);
    formPurchasedAt.value = record.purchased_at || "";
    formAccount.value = record.account || "";
    formSourceCustom.value = "";
    setFormSource(record.source || "");
    formNotes.value = record.notes || "";
    selectedGame = record.cover ? GAMES_INDEX[record.cover] || { i: record.cover, t: record.name, d: record.intro || "" } : null;
    introDraft = record.intro || "";
    renderGameChip();
    syncGameLinkVisibility();
    modalTitle.textContent = "更新";
    submitBtn.textContent = "更新";
    hideSuggest();
}

// ── Detail modal ───────────────────────────────────────────────────────────
let detailChartSeq = 0; // 详情切换序号：丢弃过期走势响应

async function loadPriceHistory(record) {
    const box = $("#detailChart");
    const seq = ++detailChartSeq;
    box.style.display = "none";
    if (!record) return;

    const result = await api(`/api/cartridges/${record.id}/history`);
    const points = result.success ? result.data : [];
    if (seq !== detailChartSeq || !points.length) return; // 详情已切换或无历史

    const prices = points.map((p) => p.price);
    const min = Math.min(...prices);
    const max = Math.max(...prices);

    // SVG 走势：横向铺满容器，上下留边距；单点只画标记
    const W = 300;
    const H = 64;
    const PAD = 6;
    let poly = "";
    if (points.length > 1) {
        const stepX = (W - PAD * 2) / (points.length - 1);
        poly = points
            .map((p, i) => {
                const y =
                    max === min
                        ? H / 2
                        : PAD + ((max - p.price) / (max - min)) * (H - PAD * 2);
                return `${(PAD + i * stepX).toFixed(1)},${y.toFixed(1)}`;
            })
            .join(" ");
    }

    // 申报史低（用户申报口径）与走势（系统口径）互补并列呈现，不合并（设计 §1.4）
    const declaredLowest =
        record.lowest_price != null
            ? ` · 申报史低 ¥${formatPrice(record.lowest_price)}`
            : "";
    box.innerHTML = `
        <div class="detail-chart-title">购入价走势<span class="detail-chart-meta">最低 ¥${formatPrice(min)} · 最高 ¥${formatPrice(max)} · 共 ${points.length} 次${declaredLowest}</span></div>
        <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
            ${
                poly
                    ? `<polyline points="${poly}" fill="none" style="stroke: var(--primary)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
                       <circle cx="${poly.split(" ").slice(-1)[0].split(",")[0]}" cy="${poly.split(" ").slice(-1)[0].split(",")[1]}" r="3" style="fill: var(--primary)"/>`
                    : `<circle cx="${W / 2}" cy="${H / 2}" r="3.5" style="fill: var(--primary)"/>`
            }
        </svg>`;
    box.style.display = "";
}

function openDetailModal(id) {
    const record = findRecord(id);
    if (!record) return;
    detailRecord = record;

    $("#detailName").textContent = record.name;
    $("#detailCover").style.display = record.cover ? "" : "none";
    $("#detailCover").src = record.cover ? coverUrl(record.cover) : "";
    $("#detailCover").onerror = () => {
        // 安卓壳内置封面缺失时回退在线官方地址，仍失败才隐藏
        if (!coverImgError($("#detailCover"), record.cover)) {
            $("#detailCover").style.display = "none";
        }
    };

    const tags = [
        `<span class="category-tag ${record.category.toLowerCase()}">${esc(record.category)}</span>`,
        typeTagHtml(record.item_type),
        record.source
            ? `<span class="source-tag ${sourceClass(record.source)}">${esc(record.source)}</span>`
            : "",
    ].filter(Boolean);
    $("#detailTags").innerHTML = tags.join(" ");

    const rows = [
        ["购入金额", moneyCell(record.purchase_price)],
        ["史低（申报）", moneyCell(record.lowest_price)],
        ["日租", rentCell(record)],
        ["购入日期", record.purchased_at ? esc(record.purchased_at) : '<span class="muted">—</span>'],
        ["账号", record.account ? esc(record.account) : '<span class="muted">—</span>'],
        ["来源", record.source ? esc(record.source) : '<span class="muted">—</span>'],
        ["录入时间", formatDate(record.created_at)],
        ["更新时间", formatDate(record.updated_at)],
    ];
    if (record.alias) {
        rows.splice(3, 0, ["别名", esc(record.alias)]);
    }
    $("#detailRows").innerHTML =
        rows
            .map(([k, v]) => `<div class="detail-row"><span>${k}</span><span>${v}</span></div>`)
            .join("") +
        `<div class="detail-footnote">日租 = ${esc(NOTE_DAILY_RENT)}</div>`;

    loadPriceHistory(record);

    const game = record.cover ? GAMES_INDEX[record.cover] : null;
    // 繁体中文介绍优先：记录里存的是英文自动介绍时，换用目录里的繁体介绍；
    // 用户手动编辑过的介绍（与目录原文不同）保持原样
    let intro = record.intro || "";
    if (game && game.zi && (!intro || intro === game.d)) {
        intro = game.zi;
    } else if (!intro && game) {
        intro = game.d;
    }
    const introBox = $("#detailIntro");
    if (intro) {
        introBox.style.display = "";
        introBox.innerHTML =
            `<div class="detail-intro-title">游戏介绍</div>` +
            `<p>${esc(intro)}</p>` +
            (game
                ? `<div class="detail-intro-meta">${esc(game.p || "")}${
                      game.g ? " · " + esc(game.g) : ""
                  }${game.dt ? " · " + esc(game.dt) : ""}</div>`
                : "");
    } else {
        introBox.style.display = "none";
        introBox.innerHTML = "";
    }

    detailOverlay.classList.add("active");
    syncScrollLock();
}

function closeDetailModal() {
    detailChartSeq++; // 使在途的走势响应失效
    detailRecord = null;
    detailOverlay.classList.remove("active");
    syncScrollLock();
}

// ── Delete confirmation ────────────────────────────────────────────────────
function openDeleteConfirm(id) {
    deleteTargetId = id;
    confirmOverlay.classList.add("active");
    syncScrollLock();
}

function closeDeleteConfirm() {
    deleteTargetId = null;
    confirmOverlay.classList.remove("active");
    syncScrollLock();
}

async function confirmDelete() {
    if (!deleteTargetId) return;
    const result = await api(`/api/cartridges/${deleteTargetId}`, {
        method: "DELETE",
    });
    if (result.success) {
        showToast("删除成功！");
        closeDeleteConfirm();
        loadData();
    } else {
        showToast(result.message || "删除失败", "error");
    }
}

// ── Sorting ────────────────────────────────────────────────────────────────
function handleSort(field) {
    if (sortField === field) {
        sortDir = sortDir === "asc" ? "desc" : "asc";
    } else {
        sortField = field;
        sortDir = "asc";
    }
    // 更新表头样式
    document.querySelectorAll("th.sortable").forEach((th) => {
        th.classList.remove("sorted-asc", "sorted-desc");
        if (th.dataset.sort === field) {
            th.classList.add(sortDir === "asc" ? "sorted-asc" : "sorted-desc");
        }
    });
    // 同步移动端排序下拉（category/source 不在选项里时跳过）
    if ([...mobileSort.options].some((o) => o.value === sortField)) {
        mobileSort.value = sortField;
    }
    sortData();
    renderTable();
}

// ── Event bindings ─────────────────────────────────────────────────────────
$("#searchBtn").addEventListener("click", loadData);
$("#resetBtn").addEventListener("click", () => {
    searchInput.value = "";
    categoryFilter.value = "";
    itemTypeFilter.value = "";
    accountFilter.value = "";
    sourceFilter.value = "";
    mobileSort.value = "updated_at";
    sortField = "updated_at";
    sortDir = "desc";
    loadData();
});
searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") loadData();
});
categoryFilter.addEventListener("change", loadData);
itemTypeFilter.addEventListener("change", loadData);
accountFilter.addEventListener("change", loadData);
sourceFilter.addEventListener("change", loadData);

// 生效筛选 chips：单点移除对应条件并刷新（事件委托，chips 由 renderActiveChips 重绘）
activeChips.addEventListener("click", (e) => {
    const btn = e.target.closest(".chip[data-clear]");
    if (!btn) return;
    const key = btn.dataset.clear;
    if (key === "search") searchInput.value = "";
    else if (key === "category") categoryFilter.value = "";
    else if (key === "itemType") itemTypeFilter.value = "";
    else if (key === "account") accountFilter.value = "";
    else if (key === "source") sourceFilter.value = "";
    loadData();
});

// 筛选抽屉（移动端 ≤720px 由 CSS 呈现为底部 sheet；桌面侧栏常驻，
// .open 无样式效果）：点「筛选」开合，遮罩/ESC/系统返回键均可关闭
function closeFilterSheet() {
    filterPanel.classList.remove("open");
    document.body.classList.remove("sheet-open");
    filterToggle.setAttribute("aria-expanded", "false");
    syncScrollLock();
}

filterToggle.addEventListener("click", () => {
    const open = filterPanel.classList.toggle("open");
    document.body.classList.toggle("sheet-open", open);
    filterToggle.setAttribute("aria-expanded", String(open));
    syncScrollLock();
});

filterClose.addEventListener("click", closeFilterSheet);

// 点抽屉外部（遮罩/主区）关闭；filterToggle 自身的点击在目标阶段已处理完，需排除
document.addEventListener("click", (e) => {
    if (
        filterPanel.classList.contains("open") &&
        !filterPanel.contains(e.target) &&
        !filterToggle.contains(e.target)
    ) {
        closeFilterSheet();
    }
});

// 移动端排序（卡片列表无表头）：字段切换，名称升序其余降序
mobileSort.addEventListener("change", () => {
    sortField = mobileSort.value;
    sortDir = sortField === "name" ? "asc" : "desc";
    sortData();
    renderTable();
});

$("#addBtn").addEventListener("click", openAddModal);
fabAdd.addEventListener("click", openAddModal);

// ── CSV 导出 / 导入 ────────────────────────────────────────────────────────
$("#exportBtn").addEventListener("click", async () => {
    if (NATIVE_MODE) {
        // 安卓壳：经存储桥取 CSV 文本，由原生层写入系统下载目录
        const result = await api("/api/export/csv");
        const data = result.success && result.data;
        if (!data) {
            showToast(result.message || "导出失败", "error");
            return;
        }
        const saved = window.GameLedgerBridge.saveFile(
            data.filename, "text/csv; charset=utf-8", data.content
        );
        showToast(
            saved ? `已导出到：${saved}` : "导出失败，请重试",
            saved ? "success" : "error"
        );
        return;
    }
    window.location.href = "/api/export/csv";
});

$("#importBtn").addEventListener("click", () => $("#importFile").click());

/** 读文本文件（FileReader，兼容旧 WebView；file.text() 在 minSdk 24 旧内核上不可靠）。 */
function readFileText(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(file, "utf-8");
    });
}

$("#importFile").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = ""; // 允许连续导入同一个文件
    if (!file) return;
    try {
        let result;
        if (NATIVE_MODE) {
            // 安卓壳：无 multipart，读文件文本后以 JSON 提交
            const content = await readFileText(file);
            result = await api("/api/import/csv", {
                method: "POST",
                body: JSON.stringify({ content }),
            });
        } else {
            const fd = new FormData();
            fd.append("file", file);
            const res = await fetch("/api/import/csv", { method: "POST", body: fd });
            result = await res.json();
        }
        if (result.success) {
            const firstError = result.data && result.data.errors && result.data.errors[0];
            showToast(firstError ? `${result.message}；${firstError}` : result.message, "success");
            loadData();
        } else {
            showToast(result.message || "导入失败", "error");
        }
    } catch {
        showToast("导入失败，请重试", "error");
    }
});
$("#modalClose").addEventListener("click", closeModal);
$("#cancelBtn").addEventListener("click", closeModal);
modalOverlay.addEventListener("click", (e) => {
    if (e.target === modalOverlay) closeModal();
});
cartridgeForm.addEventListener("submit", submitForm);
formSource.addEventListener("change", syncSourceCustomVisibility);
formItemType.addEventListener("change", syncGameLinkVisibility);
$("#gameChipRemove").addEventListener("click", clearGame);

// Detail events
$("#detailClose").addEventListener("click", closeDetailModal);
$("#detailCloseBtn").addEventListener("click", closeDetailModal);
detailOverlay.addEventListener("click", (e) => {
    if (e.target === detailOverlay) closeDetailModal();
});
$("#detailEditBtn").addEventListener("click", () => {
    const id = detailRecord && detailRecord.id;
    closeDetailModal();
    if (id) openEditModal(id);
});

// Suggest events
formName.addEventListener("input", () => {
    clearTimeout(suggestTimer);
    suggestTimer = setTimeout(onNameInput, 300);
});
formPurchasePrice.addEventListener("input", () => {
    if (suggestData.length) renderSuggest();
});

// 购入日期：键入/粘贴时即时排版归一（分隔符粘贴整段补零 + 4-2-2 连字符，
// 见 formatDateTyping）；「今天」快捷键覆盖最常见的当日录入；
// 提交时的最终清洗仍在 submitForm 读取处做（normalizeDateInput）
formPurchasedAt.addEventListener("input", () => {
    const formatted = formatDateTyping(formPurchasedAt.value);
    if (formatted !== formPurchasedAt.value) formPurchasedAt.value = formatted;
});
// 失焦修正：合法短格式（如 2026-3-5）补零为规范呈现；非法值不静默改写，
// 留待提交时 normalizeDateInput 拦截提示
formPurchasedAt.addEventListener("blur", () => {
    if (!formPurchasedAt.value) return;
    const normalized = normalizeDateInput(formPurchasedAt.value);
    if (normalized) formPurchasedAt.value = normalized;
});
$("#dateTodayBtn").addEventListener("click", () => {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    formPurchasedAt.value = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    formPurchasedAt.focus();
});
document.addEventListener("click", (e) => {
    if (!suggestDropdown.contains(e.target) && e.target !== formName) {
        hideSuggest();
    }
});

$("#confirmCancel").addEventListener("click", closeDeleteConfirm);
$("#confirmDelete").addEventListener("click", confirmDelete);
confirmOverlay.addEventListener("click", (e) => {
    if (e.target === confirmOverlay) closeDeleteConfirm();
});

document.querySelectorAll("th.sortable").forEach((th) => {
    th.addEventListener("click", () => handleSort(th.dataset.sort));
});

// ── Keyboard shortcuts ─────────────────────────────────────────────────────
document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
        if (confirmOverlay.classList.contains("active")) {
            closeDeleteConfirm();
        } else if (detailOverlay.classList.contains("active")) {
            closeDetailModal();
        } else if (modalOverlay.classList.contains("active")) {
            closeModal();
        } else if (document.body.classList.contains("stats-view")) {
            setStatsView(false); // 统计页（视图层级：在筛选抽屉之上）
        } else if (filterPanel.classList.contains("open")) {
            closeFilterSheet(); // 最底层：筛选抽屉
        }
    }
    if (e.ctrlKey && e.key === "k") {
        e.preventDefault();
        searchInput.focus();
    }
});

// ── 安卓返回键（由 MainActivity 注入调用）──────────────────────────────────
// 返回 true 表示前端已消费（关闭了弹层），false 交给壳做 WebView 后退/退出
window.__onBackPressed = function () {
    if (confirmOverlay.classList.contains("active")) {
        closeDeleteConfirm();
    } else if (detailOverlay.classList.contains("active")) {
        closeDetailModal();
    } else if (modalOverlay.classList.contains("active")) {
        closeModal();
    } else if (document.body.classList.contains("stats-view")) {
        setStatsView(false); // 统计页（视图层级：确认框 > 详情 > 表单 > 统计页 > 抽屉）
    } else if (filterPanel.classList.contains("open")) {
        closeFilterSheet(); // 最底层：筛选抽屉
    } else {
        return false;
    }
    return true;
};

// ── Stats view（统计页 v1.3：同文档视图切换，纯前端聚合，REST 零改动）──────
// 不做新路由：主题预绑定 / __APP__ 注入 / 安卓 prepare_assets 资产三项全部复用
// （设计 §7.1）。数据零后端：全部由 statsPool（无参全量缓存）在客户端聚合，
// 日租/持有天数复用 purchaseDate()/daysBetween() 同一份实现，口径不分叉。

let statsPool = [];
let statsPoolStale = false; // 全量缓存拉取失败：页首提示「统计数据未同步」
let statsPoolLoaded = false; // 首次全量拉取成功前统计页显示加载态（加载中/失败与空库是三个事实）
let statsMixDim = "category";
let trendMetric = "cost"; // 花费 | 数量
let trendForm = "bar"; // 柱状 | 曲线
let mixMetric = "cost"; // 花费 | 史低 | 数量
let mixForm = "donut"; // 环形 | 条形 | 树图
const STATS_MONTHS = 12;
const statsTrendSection = $("#statsTrend");
const statsMixSection = $("#statsMix");
const statsRentSection = $("#statsRent");
const statsLowSection = $("#statsLow");

/** 全量缓存回填（启动一次 + 每次 loadData 成功后并行再拉一次，增删改/导入
 *  后必经 loadData，覆盖全部变更路径）。只认无参全量请求——loadData 的返回
 *  是服务端筛选结果，直接当 statsPool 会静默打破统计页的筛选独立性（§7.3）。 */
let statsPoolSeq = 0; // 序号守卫：连续操作下两次在途全量拉取按完成序覆盖，旧响应后到会打回陈旧快照
async function refreshStatsPool() {
    const seq = ++statsPoolSeq;
    const result = await api("/api/cartridges");
    if (seq !== statsPoolSeq) return; // 过期响应：已有更新的拉取在途，丢弃（同 suggestSeq/detailChartSeq 口径）
    if (result.success) {
        statsPool = result.data;
        statsPoolStale = false;
        statsPoolLoaded = true;
        refreshStatsFilterOptions(); // 记录里出现过的账号/来源进统计筛选下拉
    } else {
        statsPoolStale = true; // 保持上次数据，页首 muted 提示
    }
    if (isStatsView()) renderStatsView();
}

function isStatsView() {
    return document.body.classList.contains("stats-view");
}

/** 统计页开关：body.stats-view 驱动两视图显隐与 FAB 隐藏（CSS 单一事实源）。 */
function setStatsView(open) {
    document.body.classList.toggle("stats-view", open);
    statsEntryBtn.setAttribute("aria-pressed", String(open));
    if (open) {
        renderStatsView();
        statsView.scrollTop = 0; // 每次进入回到页首
    }
}

/** 统计页筛选下拉：分类/类型来自注入常量（同一单一数据源）；账号/来源的
 *  distinct 从 statsPool 推导（不从 cartridges——选项集不被列表筛选劫持）。
 *  实例独立于列表页筛选（两个视图关注点不同，联动会产生「统计被列表劫持」
 *  的隐藏状态，设计决策 16）。 */
function buildStatsFilters() {
    statCategoryFilter.innerHTML = "";
    statCategoryFilter.appendChild(new Option("全部分类", ""));
    for (const cat of CATEGORIES) {
        statCategoryFilter.appendChild(new Option(cat.value, cat.value));
    }
    statItemTypeFilter.innerHTML = "";
    statItemTypeFilter.appendChild(new Option("全部类型", ""));
    for (const t of ITEM_TYPES) {
        statItemTypeFilter.appendChild(new Option(t.label, t.value));
    }
    refreshStatsFilterOptions();
}

/** 账号/来源筛选选项从 statsPool 推导；用户已选值不在当前集合时保留
 *  （与列表页筛选下拉同一容错口径）。 */
function refreshStatsFilterOptions() {
    for (const [select, field, allLabel, presets] of [
        [statAccountFilter, "account", "全部账号", null],
        [statSourceFilter, "source", "全部来源", SOURCE_PRESETS],
    ]) {
        const current = select.value;
        const values = new Set(presets || []);
        for (const c of statsPool) {
            if (c[field]) values.add(c[field]);
        }
        select.innerHTML = "";
        select.appendChild(new Option(allLabel, ""));
        for (const v of values) select.appendChild(new Option(v, v));
        if (current && !values.has(current)) {
            select.appendChild(new Option(current, current));
        }
        select.value = current;
    }
}

function statFiltered() {
    const category = statCategoryFilter.value;
    const itemType = statItemTypeFilter.value;
    const account = statAccountFilter.value;
    const source = statSourceFilter.value;
    return statsPool.filter(
        (c) =>
            (!category || c.category === category) &&
            (!itemType || c.item_type === itemType) &&
            (!account || c.account === account) &&
            (!source || c.source === source)
    );
}

/** 渲染统计页四块（仅可见态执行）。空态三态见设计 §7.4：
 *  首次拉取完成前=加载态（拉取失败→「加载失败」+ 页首 hint）；空库=①空态引导、
 *  ②③④隐藏；有记录但筛选交集为空=四块各自「当前筛选无匹配记录」。 */
function renderStatsView() {
    if (!isStatsView()) return;
    statsSyncHint.hidden = !statsPoolStale;
    if (!statsPoolLoaded) {
        // 加载态：拉取在途 → 「加载中…」；首次拉取失败（stale 且无历史数据）→
        // 「加载失败」。二者都不误报「暂无记录」——空库是确定性事实，未加载不是
        statsKpis.innerHTML = `<div class="stats-empty">${statsPoolStale ? "加载失败" : "加载中…"}</div>`;
        statsTrendSection.hidden = true;
        statsMixSection.hidden = true;
        statsRentSection.hidden = true;
        statsLowSection.hidden = true;
        return;
    }
    const rows = statFiltered();
    renderStatsKpis(rows);
    // 库里没有任何记录：②③④⑤无数据可算，整块隐藏（设计 §7.4 第 1 行）
    const poolEmpty = statsPool.length === 0;
    statsTrendSection.hidden = poolEmpty;
    statsMixSection.hidden = poolEmpty;
    statsRentSection.hidden = poolEmpty;
    statsLowSection.hidden = poolEmpty;
    if (poolEmpty) return;
    renderStatsTrend(rows);
    renderStatsMix(rows);
    renderStatsRent(rows);
    renderStatsLow(rows);
}

/** ① 概览 KPI：记录数 / 总花费 / 记录均花 / 总计日租（复用首页口径）。
 *  KPI 不是终点：总花费卡点击滚动到②月度趋势。 */
function renderStatsKpis(rows) {
    if (!statsPool.length) {
        statsKpis.innerHTML =
            '<div class="stats-empty stats-empty-primary"><p>暂无记录</p>' +
            '<button type="button" class="btn btn-primary" id="statsAddBtn">去添加</button></div>';
        $("#statsAddBtn").addEventListener("click", () => {
            openAddModal(); // 关闭弹窗回到统计页原位
        });
        return;
    }
    const { totalCost, daily } = totalCostAndDailyRent(rows);
    const costCount = rows.filter((c) => c.purchase_price != null).length;
    const hasCost = costCount > 0;
    const avg = hasCost ? totalCost / costCount : null;
    statsKpis.innerHTML = `
        <div class="stats-kpi"><span class="stat-label">记录数</span><span class="stat-value" id="statsKpiCount">${rows.length}</span></div>
        <div class="stats-kpi kpi-cost${hasCost ? " kpi-link" : ""}" id="statsKpiCost"${hasCost ? ' title="查看月度花费"' : ""}><span class="stat-label">总花费</span><span class="stat-value">${hasCost ? "¥" + formatMoney(totalCost) : "—"}</span></div>
        <div class="stats-kpi kpi-avg"><span class="stat-label">记录均花</span><span class="stat-value">${avg === null ? "—" : "¥" + formatMoney(avg)}</span></div>
        <div class="stats-kpi kpi-rent"><span class="stat-label">总计日租</span><span class="stat-value">${daily === null ? "—" : `¥${formatMoney(daily)}<span class="rent-unit">/天</span>`}</span></div>`;
}

/** ② 趋势：近 12 个月月度花费 SVG 柱状（离散月份，柱比折线诚实——记录数少时
 *  折线会夸大趋势；hover title 显金额与条数）。归月复用 purchaseDate()。 */
function renderStatsTrend(rows) {
    const meta = $("#statsTrendMeta");
    const body = $("#statsTrendBody");
    if (!rows.length) {
        // 筛选交集为空 ≠ 没填金额：口径文案要区分（设计 §7.4 第 2 行）
        meta.textContent = "";
        body.innerHTML = '<div class="stats-empty">当前筛选无匹配记录</div>';
        return;
    }
    const byCost = trendMetric === "cost";
    const source = byCost ? rows.filter((c) => c.purchase_price != null) : rows;
    if (byCost && !source.length) {
        meta.textContent = "";
        body.innerHTML =
            '<div class="stats-empty">暂无花费数据 — 在记录里填写购入金额后，这里会展示花费分析</div>';
        return;
    }
    const now = new Date();
    const months = [];
    for (let i = STATS_MONTHS - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        months.push({
            key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`,
            label: `${d.getMonth() + 1}月`,
            sum: 0,
            count: 0,
        });
    }
    const byKey = new Map(months.map((m) => [m.key, m]));
    for (const c of source) {
        const d = purchaseDate(c);
        if (!d) continue;
        const bucket = byKey.get(
            `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
        );
        if (bucket) {
            if (byCost) bucket.sum += c.purchase_price;
            bucket.count++;
        }
    }
    const windowTotal = months.reduce((s, m) => s + m.sum, 0);
    const windowCount = months.reduce((s, m) => s + m.count, 0);
    const max = Math.max(...months.map((m) => (byCost ? m.sum : m.count)));
    if (max === 0) {
        // 有购入金额但画不出任何柱（全部落在近 12 个月之外，或窗口内只有 0 元购入）：
        // 归入空态文案体系（§7.4 补行），不给「¥0 轴线 + 月份标签」的空图
        meta.textContent = byCost
            ? `近 ${STATS_MONTHS} 个月合计 ¥0`
            : `近 ${STATS_MONTHS} 个月共 0 条`;
        body.innerHTML = months.some((m) => m.count > 0)
            ? '<div class="stats-empty">近 12 个月只有 0 元购入 — 没有可绘制的花费</div>'
            : '<div class="stats-empty">近 12 个月没有花费 — 已填购入金额的记录都在更早的月份</div>';
        return;
    }
    const W = 640;
    const H = 190;
    const padL = 48;
    const padR = 8;
    const padT = 12;
    const padB = 26;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const slot = innerW / months.length;
    const barW = Math.min(34, slot * 0.5);
    const parts = [];
    const axisLabel = (v) =>
        byCost ? "¥" + Math.round(v).toLocaleString("zh-CN") : String(Math.round(v));
    const tip = (m) =>
        byCost
            ? `${m.key} · ¥${formatMoney(m.sum)}（${m.count} 条）`
            : `${m.key} · ${m.count} 条`;
    const metaText = byCost
        ? `近 ${STATS_MONTHS} 个月合计 ¥${formatMoney(windowTotal)}`
        : `近 ${STATS_MONTHS} 个月共 ${windowCount} 条`;
    // hairline 网格：0 / 半程 / 顶值（颜色走 --chart-grid，不新增彩虹色）
    for (const frac of [0, 0.5, 1]) {
        const y = padT + innerH - innerH * frac;
        parts.push(
            `<line class="chart-grid" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"/>`
        );
        parts.push(
            `<text class="chart-axis" x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${axisLabel(max * frac)}</text>`
        );
    }
    if (trendForm === "line") {
        // 曲线：平滑路径 + 渐变面积 + 数据点；pathLength=1 归一供描画动画使用
        const pts = months.map((m, i) => ({
            x: padL + slot * i + slot / 2,
            y: padT + innerH - (m.sum > 0 || m.count > 0 ? ((byCost ? m.sum : m.count) / max) * innerH : 0),
            m,
        }));
        const path = smoothPath(pts, padT, padT + innerH);
        parts.push(
            `<defs><linearGradient id="trendAreaGrad" x1="0" y1="0" x2="0" y2="1">` +
                `<stop offset="0" stop-color="var(--primary)" stop-opacity="0.28"/>` +
                `<stop offset="1" stop-color="var(--primary)" stop-opacity="0"/>` +
                `</linearGradient></defs>`
        );
        parts.push(
            `<path class="area-fill" d="${path} L ${(padL + innerW).toFixed(1)} ${(padT + innerH).toFixed(1)} L ${padL} ${(padT + innerH).toFixed(1)} Z" fill="url(#trendAreaGrad)" stroke="none"/>`
        );
        parts.push(
            `<path class="line-path" d="${path}" pathLength="1" fill="none" stroke="var(--primary)" stroke-width="2.5" stroke-linecap="round"/>`
        );
        pts.forEach((p, i) => {
            parts.push(
                `<circle class="line-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.5" fill="var(--primary)" style="animation-delay:${150 + i * 55}ms"><title>${tip(p.m)}</title></circle>`
            );
        });
    } else {
        months.forEach((m, i) => {
            const v = byCost ? m.sum : m.count;
            const x = padL + slot * i + (slot - barW) / 2;
            if (v > 0) {
                const h = Math.max(2, (v / max) * innerH);
                const y = padT + innerH - h;
                parts.push(
                    `<rect class="chart-bar" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" style="animation-delay:${i * 40}ms"><title>${tip(m)}</title></rect>`
                );
            }
        });
    }
    months.forEach((m, i) => {
        const x = padL + slot * i + slot / 2;
        parts.push(
            `<text class="chart-axis" x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle">${m.label}</text>`
        );
    });
    body.innerHTML = `<svg class="stats-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="近 ${STATS_MONTHS} 个月月度${byCost ? "花费" : "新增"}${trendForm === "line" ? "曲线" : "柱状图"}">${parts.join("")}</svg>`;
    meta.textContent = metaText;
}

/** Catmull-Rom → 三次贝塞尔：统计曲线的平滑过渡（数据点少时不发散）。
 *  控制点 y 夹在绘图区内——0 值月旁的大跳变会把曲线过冲压出基线。 */
function smoothPath(pts, yMin = -Infinity, yMax = Infinity) {
    if (pts.length < 2) return "";
    const clampY = (v) => Math.min(yMax, Math.max(yMin, v));
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[Math.max(0, i - 1)];
        const p1 = pts[i];
        const p2 = pts[i + 1];
        const p3 = pts[Math.min(pts.length - 1, i + 2)];
        const c1x = p1.x + (p2.x - p0.x) / 6;
        const c1y = clampY(p1.y + (p2.y - p0.y) / 6);
        const c2x = p2.x - (p3.x - p1.x) / 6;
        const c2y = clampY(p2.y - (p3.y - p1.y) / 6);
        d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
}

/** ③ 对比：构成分析——维度分段（分类/类型/来源/账号）+ 横条图（宽度=金额占比，
 *  色=该维度既有色板；来源/账号空值聚合为「未标注」中性行，保证 Σ=总花费）。 */
function mixFillClass(dim, key) {
    if (dim === "category") {
        const cat = CATEGORIES.find((c) => c.value === key);
        if (cat) return cat.class;
    } else if (dim === "source") {
        return sourceClass(key); // src-fudai/src-v3/src-zfb/src-custom
    }
    return ""; // 类型/账号维度用中性 --text-muted
}

function renderStatsMix(rows) {
    const body = $("#statsMixBody");
    if (!rows.length) {
        body.innerHTML = '<div class="stats-empty">当前筛选无匹配记录</div>';
        return;
    }
    const byCost = mixMetric === "cost";
    const byLow = mixMetric === "low";
    const byCount = () => mixMetric === "count";
    const pool = byCost
        ? rows.filter((c) => c.purchase_price != null)
        : byLow
          ? rows.filter((c) => c.lowest_price != null)
          : rows;
    if (!pool.length) {
        body.innerHTML = byCost
            ? '<div class="stats-empty">暂无花费数据 — 在记录里填写购入金额后，这里会展示构成分析</div>'
            : '<div class="stats-empty">暂无史低数据 — 在记录里填写史低金额后，这里会展示史低构成</div>';
        return;
    }
    const buckets = new Map();
    for (const c of pool) {
        let key;
        if (statsMixDim === "category") {
            key = c.category;
        } else if (statsMixDim === "itemType") {
            key = (ITEM_TYPE_MAP[c.item_type] || ITEM_TYPE_MAP.game).label;
        } else {
            key = c[statsMixDim] || "未标注";
        }
        if (!buckets.has(key)) buckets.set(key, { key, sum: 0, count: 0 });
        const b = buckets.get(key);
        // 数量口径下 sum 累加条数：排序/占比/环形/树图与文本同读一个口径
        b.sum += byCount() ? 1 : byLow ? c.lowest_price : c.purchase_price;
        b.count++;
    }
    const items = [...buckets.values()].sort((a, b) => b.sum - a.sum);
    const total = items.reduce((s, b) => s + b.sum, 0);
    const amountText = (b) =>
        byCount()
            ? `${b.count} 条`
            : `¥${formatMoney(b.sum)}<span class="mix-count"> · ${b.count} 条</span>`;
    if (mixForm === "donut") {
        body.innerHTML = donutMarkup(items, total);
        return;
    }
    if (mixForm === "treemap") {
        body.innerHTML = treemapMarkup(items);
        return;
    }
    body.innerHTML = items
        .map((b, i) => {
            const pct = total ? (b.sum / total) * 100 : 0;
            const cls = mixFillClass(statsMixDim, b.key);
            return `<div class="mix-row">
                <span class="mix-name" title="${esc(b.key)}">${esc(b.key)}</span>
                <span class="mix-track"><span class="mix-fill ${cls}" style="width:${Math.max(pct, 1.5).toFixed(1)}%;animation-delay:${i * 50}ms"></span></span>
                <span class="mix-amount">${amountText(b)}</span>
            </div>`;
        })
        .join("");
}

/** 构成值文本（图例/树图用，全精度）。 */
function mixTotalText(total) {
    return mixMetric === "count" ? `${total} 条` : `¥${formatMoney(total)}`;
}

/** 环形中心合计：内孔直径只有 66 单位，≥1000 时去掉小数防白字压环。 */
function mixTotalCompact(total) {
    if (mixMetric === "count") return `${total} 条`;
    if (Math.abs(total) >= 1000) return `¥${Math.round(total).toLocaleString("zh-CN")}`;
    return `¥${formatMoney(total)}`;
}

function mixMetricCap() {
    return mixMetric === "count" ? "记录数" : mixMetric === "low" ? "史低合计" : "花费合计";
}

/** 环形图：逐段扫入 + 中心合计 + 图例（前 6 项成环，其余聚合为「其他」保读性）。 */
function donutMarkup(items, total) {
    const R = 44;
    const C = 2 * Math.PI * R;
    const top = items.slice(0, 6);
    const rest = items.slice(6);
    const segs = rest.length
        ? top.concat([
              {
                  key: "其他",
                  sum: rest.reduce((s, b) => s + b.sum, 0),
                  count: rest.reduce((s, b) => s + b.count, 0),
                  rest: rest,
              },
          ])
        : top;
    const parts = [];
    let cum = 0;
    segs.forEach((b, i) => {
        const frac = total ? b.sum / total : 0;
        const len = Math.max(frac * C, frac > 0 ? 2 : 0);
        const colorVar =
            b.rest || b.key === "未标注" ? "var(--text-muted)" : `var(--pal-${(i % 8) + 1})`;
        parts.push(
            `<circle class="donut-ring" cx="60" cy="60" r="${R}" stroke="${colorVar}"` +
                ` stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-cum).toFixed(2)}"` +
                ` style="--sweep:${(-cum - 16).toFixed(2)}px;animation-delay:${i * 85}ms">` +
                `<title>${esc(b.key)} · ${mixTotalText(b.sum)}（${b.count} 条）</title></circle>`
        );
        cum += len;
    });
    const legend = segs
        .map((b, i) => {
            const pct = total ? ((b.sum / total) * 100).toFixed(1) : "0.0";
            const colorVar =
                b.rest || b.key === "未标注" ? "var(--text-muted)" : `var(--pal-${(i % 8) + 1})`;
            return `<div class="lg-row">
                <span class="lg-dot" style="background:${colorVar}"></span>
                <span class="lg-name" title="${esc(b.key)}">${esc(b.key)}</span>
                <span class="lg-val">${mixTotalText(b.sum)}</span>
                <span class="lg-pct">${pct}%</span>
            </div>`;
        })
        .join("");
    return `<div class="donut-wrap">
        <svg class="donut-chart" viewBox="0 0 120 120" role="img" aria-label="构成环形图">
            <circle class="donut-track" cx="60" cy="60" r="${R}"/>
            <g transform="rotate(-90 60 60)">${parts.join("")}</g>
            <text class="donut-total" x="60" y="58" text-anchor="middle">${mixTotalCompact(total)}</text>
            <text class="donut-cap" x="60" y="74" text-anchor="middle">${mixMetricCap()}</text>
        </svg>
        <div class="donut-legend">${legend}</div>
    </div>`;
}

/** 矩形树图：squarified 布局，面积=构成占比，色=序数调色板。 */
function treemapMarkup(items) {
    const W = 640;
    const H = 200;
    const rects = squarify(
        items.map((b) => ({ ...b, value: Math.max(b.sum, 0.0001) })),
        0,
        0,
        W,
        H
    );
    const body = rects
        .map((r, i) => {
            const colorVar =
                r.it.key === "未标注" ? "var(--text-muted)" : `var(--pal-${(i % 8) + 1})`;
            const showName = r.w >= 56 && r.h >= 22;
            const showVal = r.w >= 56 && r.h >= 42;
            return `<g>
                <rect class="tm-rect" x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.w.toFixed(1)}" height="${r.h.toFixed(1)}" rx="6" style="fill:${colorVar};animation-delay:${i * 45}ms">` +
                `<title>${esc(r.it.key)} · ${mixTotalText(r.it.sum)}（${r.it.count} 条）</title></rect>` +
                (showName
                    ? `<text class="tm-label" x="${(r.x + 8).toFixed(1)}" y="${(r.y + 18).toFixed(1)}">${esc(
                          r.it.key.length > Math.floor(r.w / 12) ? r.it.key.slice(0, Math.max(2, Math.floor(r.w / 12) - 1)) + "…" : r.it.key
                      )}</text>`
                    : "") +
                (showVal
                    ? `<text class="tm-label-sub" x="${(r.x + 8).toFixed(1)}" y="${(r.y + 33).toFixed(1)}">${mixTotalText(r.it.sum)}</text>`
                    : "") +
                `</g>`;
        })
        .join("");
    return `<svg class="stats-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="构成矩形树图">${body}</svg>`;
}

/** Squarified treemap：经典最坏长宽比贪心（Bruls et al. 简化版）。 */
function squarify(items, x, y, w, h) {
    const total = items.reduce((s, it) => s + it.value, 0) || 1;
    const queue = items.map((it) => ({ it, area: (it.value / total) * w * h }));
    const out = [];
    let rx = x;
    let ry = y;
    let rw = w;
    let rh = h;
    let i = 0;
    while (i < queue.length) {
        const horizontal = rw >= rh; // 短边方向放一条 strip
        const side = horizontal ? rh : rw;
        const strip = [];
        let stripArea = 0;
        let best = Infinity;
        while (i < queue.length) {
            const cand = strip.concat(queue[i]);
            const area = stripArea + queue[i].area;
            const thick = area / side;
            let worst = 0;
            for (const it of cand) {
                const len = it.area / thick;
                worst = Math.max(worst, thick / len, len / thick);
            }
            if (strip.length === 0 || worst <= best) {
                strip.push(queue[i]);
                stripArea = area;
                best = worst;
                i++;
            } else break;
        }
        const thick = stripArea / side;
        let off = 0;
        for (const it of strip) {
            const len = it.area / thick;
            if (horizontal) out.push({ x: rx, y: ry + off, w: thick, h: len, it: it.it });
            else out.push({ x: rx + off, y: ry, w: len, h: thick, it: it.it });
            off += len;
        }
        if (horizontal) {
            rx += thick;
            rw -= thick;
        } else {
            ry += thick;
            rh -= thick;
        }
    }
    return out;
}

/** ⑤ 日租分布：单件日租分桶直方图（<1 / 1–2 / 2–3 / 3–5 / 5–10 / ≥10 / 未计价），
 *  回答「我的持有成本都落在哪一档」。桶边界固定，跨筛选集可比。 */
function renderStatsRent(rows) {
    const meta = $("#statsRentMeta");
    const body = $("#statsRentBody");
    if (!rows.length) {
        meta.textContent = "";
        body.innerHTML = '<div class="stats-empty">当前筛选无匹配记录</div>';
        return;
    }
    const buckets = [
        { label: "<¥1", test: (r) => r < 1 },
        { label: "¥1–2", test: (r) => r < 2 },
        { label: "¥2–3", test: (r) => r < 3 },
        { label: "¥3–5", test: (r) => r < 5 },
        { label: "¥5–10", test: (r) => r < 10 },
        { label: "≥¥10", test: () => true },
    ].map((b) => ({ label: b.label, test: b.test, count: 0 }));
    let unpriced = 0;
    let priced = 0;
    let rentSum = 0;
    for (const c of rows) {
        const r = dailyRent(c);
        if (r == null) {
            unpriced++;
            continue;
        }
        priced++;
        rentSum += r;
        buckets.find((b) => b.test(r)).count++;
    }
    if (!priced) {
        meta.textContent = "";
        body.innerHTML =
            '<div class="stats-empty">暂无可计日租的记录 — 填写购入金额后按持有天数分桶展示</div>';
        return;
    }
    const avg = rentSum / priced;
    meta.textContent = `已计日租 ${priced} 条 · 平均 ¥${formatMoney(avg)}/天${unpriced ? ` · ${unpriced} 条未计价` : ""}`;
    const max = Math.max(...buckets.map((b) => b.count), 1);
    const W = 640;
    const H = 150;
    const padL = 34;
    const padR = 8;
    const padT = 12;
    const padB = 26;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const slot = innerW / buckets.length;
    const barW = Math.min(44, slot * 0.52);
    const parts = [];
    for (const frac of [0, 0.5, 1]) {
        const y = padT + innerH - innerH * frac;
        parts.push(
            `<line class="chart-grid" x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"/>`
        );
        parts.push(
            `<text class="chart-axis" x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${Math.round(max * frac)}</text>`
        );
    }
    buckets.forEach((b, i) => {
        const x = padL + slot * i + (slot - barW) / 2;
        if (b.count > 0) {
            const h = Math.max(2, (b.count / max) * innerH);
            parts.push(
                `<rect class="chart-bar" x="${x.toFixed(1)}" y="${(padT + innerH - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="4" style="animation-delay:${i * 40}ms"><title>${esc(b.label)} · ${b.count} 条</title></rect>`
            );
        }
        parts.push(
            `<text class="chart-axis" x="${(x + barW / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${esc(b.label)}</text>`
        );
    });
    body.innerHTML = `<svg class="stats-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="日租分布直方图">${parts.join("")}</svg>`;
}

/** ④ 明细：史低对照——回答「我买亏了吗」。溢价行 danger 色（颜色用于指出异常），
 *  点击行开详情；未填史低、已填史低但未填购入的记录都不参与对照，
 *  分别以脚注交代（meta 计数与脚注对得上账，不静默排除）。 */
function renderStatsLow(rows) {
    const meta = $("#statsLowMeta");
    const body = $("#statsLowBody");
    if (!rows.length) {
        meta.textContent = "";
        body.innerHTML = '<div class="stats-empty">当前筛选无匹配记录</div>';
        return;
    }
    // 筛选集内没有任何购入金额：购入 vs 史低的对照无从谈起（§7.4 第 3 行，
    // ②③④同文案；记录数 KPI 仍有值，故只清空本块的计数行）
    if (!rows.some((c) => c.purchase_price != null)) {
        meta.textContent = "";
        body.innerHTML =
            '<div class="stats-empty">暂无花费数据 — 在记录里填写购入金额后，这里会展示花费分析</div>';
        return;
    }
    const filled = rows.filter((c) => c.lowest_price != null);
    const uncounted = rows.length - filled.length;
    const comparable = filled.filter((c) => c.purchase_price != null);
    const unPurchased = filled.length - comparable.length; // 已填史低但未填购入：无法对照，脚注交代
    const lowFootnote = [
        uncounted > 0 ? `另有 ${uncounted} 条未填史低` : "",
        unPurchased > 0 ? `已填史低中 ${unPurchased} 条未填购入` : "",
    ]
        .filter(Boolean)
        .join("；");
    const below = comparable.filter((c) => c.purchase_price < c.lowest_price - 0.01);
    const above = comparable.filter((c) => c.purchase_price > c.lowest_price + 0.01);
    const premium = above.reduce((s, c) => s + (c.purchase_price - c.lowest_price), 0);
    meta.textContent = `已填史低 ${filled.length} 条 · 低于史低入手 ${below.length} 条 · 高于史低 ${above.length} 条 · 溢价合计 ¥${formatMoney(premium)}`;
    if (!filled.length) {
        body.innerHTML = '<div class="stats-empty">暂无已填史低的记录</div>';
        return;
    }
    const top = [...above]
        .sort(
            (a, b) =>
                b.purchase_price - b.lowest_price - (a.purchase_price - a.lowest_price)
        )
        .slice(0, 5);
    body.innerHTML =
        (top.length
            ? top
                  .map((c, i) => {
                      const diff = c.purchase_price - c.lowest_price;
                      // 溢价条：以史低为基线的溢价幅度（≥2% 起显，防 0 宽度）
                      const pct = Math.min(100, Math.max(4, (diff / c.lowest_price) * 100));
                      return `<button type="button" class="low-row" data-id="${c.id}">
                    <span class="low-main">
                        <span class="low-name">${esc(c.name)}</span>
                        <span class="low-prices">购 ¥${formatPrice(c.purchase_price)} / 史低 ¥${formatPrice(c.lowest_price)}</span>
                        <span class="low-diff">+¥${formatMoney(diff)}</span>
                    </span>
                    <span class="low-track"><span class="low-fill" style="width:${pct.toFixed(1)}%;animation-delay:${i * 60}ms"></span></span>
                </button>`;
                  })
                  .join("")
            : '<div class="stats-empty">没有高于申报史低的记录</div>') +
        (lowFootnote
            ? `<div class="stats-footnote">${lowFootnote}，未计入对照</div>`
            : "");
}

// 统计页事件：入口钮切换（桌面上是开关，移动端另有返回钮）、筛选重绘、
// 维度分段、溢价行与 KPI 入口点击（事件委托，行由每次渲染重建）
statsEntryBtn.addEventListener("click", () => setStatsView(!isStatsView()));
statsBackBtn.addEventListener("click", () => setStatsView(false));
for (const select of [
    statCategoryFilter,
    statItemTypeFilter,
    statAccountFilter,
    statSourceFilter,
]) {
    select.addEventListener("change", renderStatsView);
}
$("#statsMixSeg").addEventListener("click", (e) => {
    const btn = e.target.closest(".seg-btn");
    if (!btn || btn.dataset.dim === statsMixDim) return;
    statsMixDim = btn.dataset.dim;
    for (const b of $("#statsMixSeg").querySelectorAll(".seg-btn")) {
        b.classList.toggle("active", b === btn);
    }
    renderStatsView();
});
/** 分段切换通用绑定：seg 容器 id → 点击后写入的回调（active 类就地翻转）。 */
function bindSeg(segId, onPick) {
    $(segId).addEventListener("click", (e) => {
        const btn = e.target.closest(".seg-btn");
        if (!btn || btn.classList.contains("active")) return;
        for (const b of $(segId).querySelectorAll(".seg-btn")) {
            b.classList.toggle("active", b === btn);
        }
        onPick(btn);
        renderStatsView();
    });
}
bindSeg("#statsTrendMetricSeg", (btn) => {
    trendMetric = btn.dataset.metric;
});
bindSeg("#statsTrendFormSeg", (btn) => {
    trendForm = btn.dataset.form;
});
bindSeg("#statsMixMetricSeg", (btn) => {
    mixMetric = btn.dataset.metric;
});
bindSeg("#statsMixFormSeg", (btn) => {
    mixForm = btn.dataset.form;
});
$("#statsLowBody").addEventListener("click", (e) => {
    const row = e.target.closest(".low-row[data-id]");
    if (row) openDetailModal(parseInt(row.dataset.id, 10));
});
statsKpis.addEventListener("click", (e) => {
    if (!e.target.closest("#statsKpiCost")) return;
    const trend = $("#statsTrend");
    if (!trend) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    trend.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
});

// ── 主题切换（深色/浅色）──────────────────────────────────────────────────
// 首帧主题已在 <head> 内联脚本里确定（无闪烁）；太阳/月亮图标由 CSS
// 按主题切换（SVG 在方框内精确居中），这里只同步提示文字
function syncThemeButton() {
    const light = document.documentElement.dataset.theme === "light";
    themeToggle.title = light ? "切换到深色模式" : "切换到浅色模式";
}
themeToggle.addEventListener("click", () => {
    const root = document.documentElement;
    const next = root.dataset.theme === "light" ? "dark" : "light";
    root.classList.add("theming"); // 短暂启用全局颜色过渡，切换更顺滑
    root.dataset.theme = next;
    try {
        localStorage.setItem("swpt-theme", next);
    } catch {
        /* localStorage 不可用时本次会话内切换仍生效 */
    }
    syncThemeButton();
    setTimeout(() => root.classList.remove("theming"), 400);
});
syncThemeButton();

// ── Init ───────────────────────────────────────────────────────────────────
buildCategoryOptions();
buildItemTypeOptions();
buildSourceOptions();
buildStatsFilters();
syncSourceCustomVisibility();
syncGameLinkVisibility();
loadData();
