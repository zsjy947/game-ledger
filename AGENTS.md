# AGENTS.md — 编码代理指南

GameLedger：本地优先的个人游戏藏品账本（NS / NS2 卡带 + PS4 / PS5 光盘）。
Flask + SQLite 后端、无构建链的原生前端，桌面（pywebview 窗口）与安卓
（WebView 壳 + JS 存储桥）共用同一套前端。当前版本 1.3.0（schema v7）。

## 常用命令

| 操作 | 命令 |
| --- | --- |
| 日常运行 | `start.bat`（或 `python run.py`，浏览器模式便于调试） |
| 测试 | `.venv\Scripts\python.exe -m pytest` |
| 桌面打包 | `build.bat`（产出 `release\GameLedger\` + 便携 zip） |
| 安卓构建 | `android\build_apk.bat`（流水线由共享工具链 android-pack 执行，配置见 `android/pack.toml`） |
| Switch 目录更新 | `.venv\Scripts\python.exe scripts\fetch_games.py` |
| PS 目录更新 | `.venv\Scripts\python.exe scripts\fetch_ps_games.py --sweep`（原生繁中名） |

## 架构速览

- **分层**：`routes.py` 只做 HTTP（解析请求/构造响应）→ `records.py` 字段校验与
  CSV 解析 → `database.py` 全部 SQL。改动保持这个流向，不要让路由直接写 SQL。
- **游戏目录**：`game_ledger/assets/games.json` 是唯一数据源（33,577 条：
  Switch 19,579 + PS 13,998）。桌面端经 `/api/games/catalog` 加载；安卓端走
  构建期生成的 `www/games.js`（`prepare_assets.py` 产出，不入库）。仓库里跟踪的
  `game_ledger/static/games.js` 是历史遗留文件，现流水线不消费它。
- **安卓端无后端**：`StorageBridge.java` 以 JS 桥实现与桌面同一套 REST 语义，
  前端 `app.js` 的 `NATIVE_MODE` 分支切换数据通道。改 REST 语义时两端必须同步，
  用 `tests/native_smoke.mjs`（jsdom 模拟桥）做端到端冒烟。
- **工具链**：安卓构建流水线在共享包 android-pack（apx，`<工作区>/archived/android-pack`，
  或 `ANDROID_PACK_HOME` 指向处）；本仓库只保留 `pack.toml`、`prepare_assets.py`、
  Java 壳与薄入口 `build_apk.py`。流水线问题去 android-pack 侧修，不要把步骤抄回本项目。

## 约定

- **Commit**：Conventional Commits，`type(scope): summary`，正文用英文（与现有历史一致）。
- **迁移**：改表 = `database.py` 的 `SCHEMA_VERSION` 加 1，并在 `MIGRATIONS` 追加步骤；
  迁移自动把旧库备份为 `data/prices.backup-v<旧版本>.db`（同名已存在时跳过不覆盖）。
  v6 起表上没有 CHECK 约束，分类合法性在 `records.py` 校验。
- **分类/平台/类型**：`records.py` 的 `CATEGORIES` / `PLATFORMS` / `ITEM_TYPES` 是
  单一数据源——校验、模板注入、前端下拉/配色/统计卡全部由此驱动，
  新增平台或藏品类型只改这里，无需迁移。
- **口径**：v7 起 `price` 拆为 `purchase_price` / `lowest_price`（NULL=未填、
  0=真实零元，旧 0 哨兵废除）；日租 = 购入金额 ÷ 持有天数，仅前端 `app.js`
  读时计算，不入库、不进 REST。
- **版本**：单源 `game_ledger/__init__.py` 的 `__version__`；页脚与 APK versionName
  自动取它，versionCode 由版本号推导（1.3.0 → 10300）。任何地方都不要硬编码版本。
- **bat 脚本**：内部文案只用 ASCII（cmd 解析非 ASCII bat 易出错）、统一 CRLF；
  `if` 块内的右括号必须转义为 `^(…^)`，否则块提前闭合、后续命令变成无条件执行。
- **数据安全**：`build.bat` 打包前把 `release\GameLedger\data` 移到一旁、构建后原样
  恢复；便携 zip 排除 `data/`。动打包逻辑必须保住这两点（曾真实出现过数据丢失风险）。
- **`keystore/`**（发布签名）被 gitignore，绝不能删除或提交；丢失后无法覆盖安装升级。

## 已知的坑（历史教训，勿重蹈）

- 安卓 WAL：用 `SQLiteOpenHelper.setWriteAheadLoggingEnabled`（构造器内、开库前调用）；
  它不是 `SQLiteDatabase` 的方法，放进 `onConfigure` 也不生效。
- `AndroidManifest.xml` 不要硬编码 versionName/versionCode——显式属性会覆盖
  aapt2 link 的命令行注入；版本统一由 pack.toml 的 `version_ref` 提供。
- PS Store 接口（`web.np.playstation.com/api/graphql/v1/op`）只接受持久化查询
  （内联 query 被拒：not whitelisted），请求必须带 `x-apollo-operation-name` 头；
  全量游戏以 npTitleId 为键（同一作品的不同版本去重、跳过 DLC）；分类目录枚举只返回
  商店默认语言名，原生繁中名必须走 universalSearch 术语扫掠（`--sweep`）。
- Switch 中文数据：欧服 eShop 目录的 Title ID（跨区通用）映射
  [blawar/titledb](https://github.com/blawar/titledb) 的 `HK.zh.json`（港服镜像，
  滞后新发售数天）；简体化名用 OpenCC，人工译名修正维护在 `scripts/zh_aliases.py`。
- CSV 导入的数据可能含引号——前端 `esc()` 必须转义 `"`（历史注入向量），新增
  渲染点一律走 `esc()`。

## 待办与方向（自已归档的 roadmap 沉淀）

- **v1.2.0 发布收尾**：安卓重新出 APK（versionCode 推导保证可覆盖 v1.0.0/v1.1.0）并
  发布 GitHub Release 双资产（v1.1.0 起遗留）。
- **P1**：收藏状态与流转（`status`：在藏/已出/欲购 + 出货价 + 盈亏，「已出」不计入
  总花费）；一键完整备份/恢复（zip 含 prices.db + 版本号，安卓端同能力）；
  Xbox / Switch 怀旧（NSO）/ 周边自由分类等更多平台目录。
- **P2**：花费图表已随 v1.3.0 统计页落地（月度趋势 / 构成分析 / 日租分布）；
  剩余：`app.js`（~2400 行）拆为原生 ES Module（api / ui / suggest / native-bridge）；
  启动时比对 GitHub Release 提示更新（不自动下载）；多账本 UI 切换
  （`SWPT_DATA_DIR` 已支持多实例）。
- **已知小缺陷**：移动端排序无升/降方向切换（卡片列表没有表头，加切换控件收益低）。
- **明确不做**（与「本地优先」定位冲突，勿提议）：云同步 / 多用户 / 账号体系；
  自动比价爬虫；应用商店上架。

## 测试口径

- pytest 覆盖 API CRUD、CSV 往返、迁移链、分类校验、抓取解析——PS 抓取用
  `tests/fixtures/` 离线测（本网络可达性不稳定，网络层变更后需真实联网核对）。
- 前端行为改动先跑 `android/prepare_assets.py` 重建 www，再 `node tests/smoke_gate.mjs`
  （native_smoke.mjs 的门禁包装，自动补 GL_WWW/GL_JSDOM_DIR）；UI 改动以浏览器
  390×844（移动）与 1280×800（桌面）两档复核。
