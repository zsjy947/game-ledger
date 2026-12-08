# 游戏藏品账本 GameLedger

本地游戏藏品价格记录工具：Flask + SQLite + 桌面窗口，用于 **NS / NS2 卡带与
PS4 / PS5 光盘**的买入价记录与追踪。**内置 3.3 万余款游戏目录**——Switch
19,500+ 款（官方英文介绍 + 盒装封面 + 港服繁体名称/介绍）与 PlayStation
14,000+ 款（港服原生繁体名称）——填表时**输入中文名或常用别名即可搜索关联**
（如「塞尔达王国之泪」「战神」「街霸6」）；支持搜索、分类/来源筛选、排序、
新增时自动联想已有记录并提示价格涨跌、价格历史走势、按来源统计、CSV 导出/导入；
**深色 / 浅色主题一键切换**（浅色为任天堂红点缀）。

## 快速开始（双击即用）

- **日常使用**：双击 **`start.bat`**。首次运行会自动创建虚拟环境并安装依赖（需联网一次），
  之后每次双击即启动服务并自动打开浏览器；关闭黑色窗口即退出服务。
  如果程序已在运行，再次双击只会新开一个浏览器标签，不会重复启动。
  （bat 脚本内部的少量英文提示是刻意的：Windows cmd 解析非 ASCII 编码的 bat 容易出错，
  程序界面与日志均为中文。）
- **打包成桌面软件**：双击 **`build.bat`**，完成后在 `release\GameLedger\` 里双击
  `GameLedger.exe` —— 弹出的是**独立软件窗口**（Edge WebView2 渲染），
  不打开浏览器、没有黑色控制台窗口，任务栏/窗口图标为应用图标。
  - **便携**：整个 `GameLedger` 文件夹拷到任意位置（其他目录、其他电脑）双击即用，
    无需安装；系统需自带 WebView2 运行时（Win10/11 默认已有）；
  - 重复双击会提示「已在运行中」，不会开第二个窗口；
  - 数据保存在 exe 同目录的 `data` 文件夹下，随文件夹一起迁移；
  - 关闭窗口即退出服务。
  重新打包是安全的：`build.bat` 会先把 `release\GameLedger\data` 移到一旁，
  构建完成后再原样恢复——已有数据不会被清空（若移动失败会中止并提示，请先关闭
  正在运行的应用）。打包生成的 `GameLedger-portable.zip` 会**排除 `data` 文件夹**，
  发布资产不会带上你的个人记录。

> 无需命令行；若想手动运行：`python run.py`（浏览器模式，便于开发调试）。

## 安卓构建与签名密钥

安卓版是一个 WebView 壳应用（详见 `android/README.md`），与桌面版共用同一套前端。
构建流水线由共享工具链 **android-pack（apx，`<工作区>/archived/android-pack`）**
执行，本项目以 `android/pack.toml` 配置、`android/build_apk.py` 为薄入口；
工具链准备（JDK 17 + Build-Tools 34 + Platform 34，推荐 `JAVA_HOME` /
`ANDROID_HOME` 系统级安装）见 android-pack README。首次使用先生成发布签名密钥：

```bat
android\build_apk.bat --init-keystore
```

该命令会在仓库根创建 `keystore/` 文件夹（`game-ledger-release.keystore` +
记录随机强密码的 `keystore.properties`），之后正常执行 `android\build_apk.bat`
即可产出 `android\output\GameLedger.apk`（versionName 自动取 `__version__`，
versionCode 由版本号推导，恒单调递增）。

> **`keystore/` 文件夹被 gitignore、绝不能删除**——APK 必须用同一密钥签名才能
> 覆盖安装升级；密钥丢失后只能卸载重装，应用内数据（应用私有 SQLite）会全部丢失。
> 建议把整个 `keystore/` 文件夹另行完整备份（密码盘 / 加密压缩包等）。
> CSV 导出是安卓端唯一的备份手段，重要数据请定期导出
> （注意：CSV 不含价格历史明细，导入往返后每条记录的走势只剩单点）。

## 项目结构

```
game-ledger/
├── start.bat                  # 双击启动（自动建 venv / 装依赖 / 开浏览器）
├── build.bat                  # 双击打包桌面 exe（release\GameLedger\）
├── run.py                    # 开发运行入口（浏览器模式）
├── launcher.py               # PyInstaller 打包入口（桌面窗口模式）
├── wsgi.py                   # WSGI 入口（供 waitress/gunicorn 使用）
├── requirements.txt          # 全部依赖（运行 + 开发/打包）
├── scripts/
│   ├── make_icon.py          # 生成应用图标（任天堂红）
│   ├── icon.ico              # 应用图标（exe / 任务栏 / APK 启动图标源）
│   ├── fetch_games.py        # 抓取/更新内置 Switch 游戏库与封面
│   ├── fetch_ps_games.py     # 抓取/更新内置 PS 港服游戏目录
│   ├── zh_aliases.py         # 人工维护的游戏常用译名别名表
│   └── link_existing.py      # 存量记录反查关联游戏库
├── game_ledger/              # 应用包
│   ├── __init__.py           # create_app 应用工厂 + 全局错误处理
│   ├── config.py             # 集中配置（路径/主机/端口，支持环境变量覆盖）
│   ├── routes.py             # 路由层（只做 HTTP：解析请求/构造响应）
│   ├── records.py            # 领域逻辑（字段校验 + CSV 导入/导出解析）
│   ├── database.py           # 数据访问层（全部 SQL 集中于此）
│   ├── games.py              # 内置游戏库（目录加载/搜索/封面解析）
│   ├── serve.py              # 浏览器模式启动逻辑（端口检测、自动开浏览器）
│   ├── window.py             # 桌面窗口模式（pywebview + 单实例锁 + 固定端口优先）
│   ├── templates/            # 前端页面
│   ├── static/               # 前端 JS / CSS
│   └── assets/               # 内置游戏库数据（games.json）与封面缓存
├── android/                  # 安卓打包工程（详见 android/README.md）
│   ├── pack.toml             # 构建配置（共享工具链 android-pack 消费）
│   ├── build_apk.py/.bat     # APK 构建薄入口（流水线在 android-pack）
│   └── prepare_assets.py     # 安卓资产准备钩子（Jinja2 预渲染 + games.js）
├── tests/                    # pytest 测试
└── data/                     # 本地数据
    ├── prices.db             # SQLite 数据库
    └── covers/               # 运行时下载的封面缓存
```

## 功能与界面

- **统计页**：KPI 概览（总记录 / 总花费 / 总计日租）→ 月度花费趋势 →
  构成分析（分类/类型/账号/来源维度，金额·史低·数量三种指标，横条/环形/树图切换）→
  日租分布 → 史低对照，支持与列表页同款的分类·类型·账号·来源筛选，纯前端聚合；
- **价格历史**：新增/改价自动记录（迁移时为存量记录播种当前价），
  详情弹窗显示价格走势图与最低/最高/记录次数；
  新增联想时提示「历史最低 ¥X」，输入价更低时提示「低于历史最低」；
- **CSV 导出 / 导入**：一键导出全部记录（UTF-8 带 BOM，Excel 直接打开），
  或从 CSV 批量导入——分类+类型+名称重复的行自动跳过，坏行汇报不中断；
- **来源追踪**：每条记录可标注来源（拼多多福袋 / 拼多多V3 / 支付宝刷券 / 其他可自由填写），
  支持按来源筛选，表格中彩色标签展示；
- **自定义别名**：每条记录可填可选别名（如全称「塞尔达传说 旷野之息」加别名「野炊」），
  顶栏搜索与新增联想都会命中别名，多个别名用空格或逗号分隔；
- **深色 / 浅色主题**：右上角一键切换并记忆，首帧前应用主题、切换不闪烁；
  浅色主题以任天堂红（#E60012）为主色与描边；
- **内置游戏库**：33,500+ 款游戏随应用离线内置——Switch 19,500+ 款（名称、官方英文
  介绍、盒装封面、发行商、发售日期、**港服繁体名称与繁体介绍**）与 PlayStation
  14,000+ 款（港服原生繁体名称）。桌面端从 `/api/games/catalog` 加载目录
  （唯一数据源 assets/games.json）；新增/编辑时输入名称即可联想游戏库——
  **中文名、简体化名、常用别名（喷射战士、街霸、怪物猎人、战神……）均可命中**，
  点击「关联」自动把名称补全为规范全称、挂上高清封面与介绍；
  表格显示封面缩略图，点击名称弹出详情页（大图封面 + 介绍，繁体中文优先）；
  未内置的热门封面之外按需下载并缓存到 `data/covers/`，联网一次即离线可用；
- **排序 / 搜索**：分类、名称、价格、来源、更新时间均可点击表头排序；
  顶栏搜索同时命中名称与别名。

### 游戏库数据更新（可选）

```bash
.venv\Scripts\python.exe scripts\fetch_games.py          # 全量目录 + 中文接入 + 前 400 个热门封面
.venv\Scripts\python.exe scripts\fetch_games.py --covers 800   # 自定义本地化封面数量
.venv\Scripts\python.exe scripts\fetch_games.py --skip-covers  # 只更新目录（含中文接入）
.venv\Scripts\python.exe scripts\fetch_games.py --skip-zh      # 跳过中文接入
```

脚本会从 Nintendo eShop（欧洲区）重新抓取并重建 `game_ledger/assets/games.json`
（唯一数据源）与 `static/games.js`（历史遗留跟踪文件——现流水线由
`android/prepare_assets.py` 生成安卓侧 `www/games.js`，不再消费本文件），
按发售日期倒序，封面本地化前 N 个热门游戏。

**PlayStation 目录更新**（可选）：

```bash
.venv\Scripts\python.exe scripts\fetch_ps_games.py --sweep   # universalSearch 术语扫掠（原生繁中名，推荐）
.venv\Scripts\python.exe scripts\fetch_ps_games.py           # 分类目录抓取（商店默认语言，英文名）
```

脚本走 PlayStation Store 港服 GraphQL 接口，全量游戏按 npTitleId 键入目录
（同一作品的不同版本去重、跳过 DLC），与 Switch 目录**幂等合并**进同一个
`games.json`；网络错误指数退避重试，单术语失败跳过不中断。

**中文数据接入**（默认开启，`--skip-zh` 跳过）：欧服目录的 Title ID（跨区通用）映射
[blawar/titledb](https://github.com/blawar/titledb) 的 `HK.zh.json`（港服目录镜像，MIT），
为每条记录补充繁体中文名 `zh`、简体化名 `zhs`（OpenCC 转换 + 塞尔达/马力欧等译名修正）
与繁体介绍 `zi`；常用别名（喷射战士/街霸/怪物猎人等大陆叫法）人工维护在
`scripts/zh_aliases.py`。首次运行会下载约 50 MB 镜像缓存到 `scripts/.cache/`；
港服镜像通常滞后新发售游戏数天。

**存量记录反查**：为手输中文名的旧记录自动匹配游戏库（补封面与介绍），先备份再写库：

```bash
.venv\Scripts\python.exe scripts\link_existing.py          # 预览匹配结果
.venv\Scripts\python.exe scripts\link_existing.py --apply  # 确认无误后写库
```

## 数据库说明

- 数据库文件：`data/prices.db`（打包版在 exe 同目录 `data/` 下），WAL 模式。
- 表结构由 `game_ledger/database.py` 统一管理，采用 `PRAGMA user_version`
  轻量迁移：改表时把 `SCHEMA_VERSION` 加 1 并在 `MIGRATIONS` 追加步骤即可，
  首次运行会自动执行迁移，并把旧库备份为 `data/prices.backup-v<旧版本>.db`
  （同名备份已存在时跳过，不覆盖旧备份）。
  （当前版本：v7 —— v2 新增 `source` 来源字段，v3 新增 `cover`/`intro` 游戏库关联字段，
  v4 新增 `price_history` 价格历史表并为存量记录播种当前价，v5 新增 `alias` 自定义别名字段，
  v6 重建表移除分类 CHECK 约束——分类合法性改由 `records.VALID_CATEGORIES` 校验，
  v7 把 `price` 拆为 `purchase_price`/`lowest_price`（NULL=未填、0=真实零元，旧 0 哨兵废除）
  并新增 `purchased_at`/`item_type`/`account` 三个字段；日租 = 购入金额 ÷ 持有天数，
  由前端读时计算、不入库。）
- 备份数据：应用未运行时直接复制 `data/prices.db`（WAL 模式下如存在
  `prices.db-wal`/`prices.db-shm` 需一并复制，否则仅复制主文件可能缺最后几笔写入；
  最稳妥是正常退出应用后只复制主文件），或用界面上「导出 CSV」。
- 测试使用临时数据库，不会触碰真实数据。

### 表结构（cartridges）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | INTEGER | 主键自增 |
| category | TEXT | 分类，仅允许 `NS` / `NS2` / `PS4` / `PS5`（合法性由 `records.VALID_CATEGORIES` 校验） |
| name | TEXT | 游戏名称 |
| alias | TEXT | 用户自定义别名（可选，如「野炊」，用于检索，最长 100 字符） |
| purchase_price | REAL | 购入金额（可空：NULL=未填不计花费，0=真实零元/免费） |
| lowest_price | REAL | 申报史低（可空，全渠道历史最低卖过多少） |
| purchased_at | TEXT | 购入日期 `YYYY-MM-DD`（可选，日租按此起算，留空回退录入日期） |
| item_type | TEXT | 藏品类型（`game`/`digital`/`console`/`controller`/`storage`/`accessory`/`membership`，默认 `game`） |
| account | TEXT | 归属账号（可选自由文本，最长 50 字符） |
| source | TEXT | 来源（预设值或自定义文本，最长 50 字符，默认空） |
| cover | TEXT | 关联的内置游戏 ID（NSUID，用于封面展示） |
| intro | TEXT | 游戏介绍（关联游戏库时自动填入，可编辑） |
| notes | TEXT | 备注 |
| created_at / updated_at | TIMESTAMP | 创建 / 更新时间（UTC） |

价格历史表 `price_history`：`cartridge_id`（级联删除）、`price`、`changed_at`。

## 配置（环境变量，均可选）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SWPT_HOST` | `127.0.0.1` | 监听地址 |
| `SWPT_PORT` | `5000` | 监听端口（桌面窗口模式优先用固定端口稳定 origin，被占用才回退随机空闲端口） |
| `SWPT_DATA_DIR` | `<根目录>/data` | 数据目录位置 |
| `SWPT_NO_BROWSER` | 未设置 | 设为 `1` 时浏览器模式不自动打开浏览器 |

## REST API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 单页前端 |
| GET | `/api/cartridges?search=&category=&item_type=&account=&source=` | 列表（搜索 / 分类 / 类型 / 账号 / 来源过滤） |
| GET | `/api/cartridges/<id>` | 单条详情 |
| GET | `/api/cartridges/<id>/history` | 价格历史（时间正序） |
| POST | `/api/cartridges` | 新增 |
| PUT | `/api/cartridges/<id>` | 更新（未提供的字段保留原值；改价自动记历史） |
| DELETE | `/api/cartridges/<id>` | 删除 |
| GET | `/api/cartridges/suggest?q=` | 名称联想（最多 5 条，含历史最低价） |
| GET | `/api/games/catalog` | 内置游戏目录（桌面端搜索数据源） |
| GET | `/api/export/csv` | 导出全部记录（UTF-8 带 BOM） |
| POST | `/api/import/csv` | 从 CSV 导入（multipart `file` 字段） |
| GET | `/cover/<game_id>` | 游戏封面（内置资源 → 缓存 → 按需下载） |

响应统一为 `{"success": true|false, "data"?: ..., "message"?: ...}`。

## 测试

```
.venv\Scripts\python.exe -m pytest
```

## 版本历史

- **v1.3.0**（当前，进行中）：桌面壳修复——窗口关闭即释放单实例互斥量（关窗后立即可
  重新启动，不再提示「已在运行中」）；主题选择持久化（WebView2 退出隐私模式、
  固定服务端口稳定 origin、存储目录 `data/webview-profile`）；桌面 UI 去窗口级
  滚动条（表格内部滚动 + 表头吸顶）、游戏库详情改居中悬浮窗、购入日期改单行
  自然输入（自动补分隔符 + 今天快捷键）、排序表头三角预留固定宽度、微文案精简、
  藏品类型 SVG 图标、移除平台汇总卡；新增统计页（KPI 概览 / 月度花费 /
  构成分析 / 史低对照，支持分类·类型·账号·来源筛选，纯前端聚合）；移动端
  统计区改自适应网格（去横滑）。安卓 APK 尚未随此版本重建。
- **v1.2.0**：价格拆为购入/史低（NULL=未填、0=免费，旧 0 哨兵废除，迁移 v7）、
  单件/总计日租、藏品类型（实体/数字/主机/手柄/存储/周边/会员）、购入日期与账号维度、
  移动端筛选抽屉与生效筛选 chips；CSV 升级为 15 列格式（兼容导入 v1.1.0 旧 price 列）。
  安卓 APK 尚未随此版本重建。
- **v1.1.0**（已合入 main）：PS4 / PS5 光盘分类（迁移 v6）、按大平台汇总的
  统计卡、内置 PS 港服目录 14,000+ 款、界面措辞中性化。安卓 APK 尚未随此版本重建。
- **v1.0.0**（[GitHub Release](https://github.com/zsjy947/game-ledger/releases/tag/v1.0.0)）：
  首个发布版，Windows 便携包 + 安卓 APK 双资产；安卓版为重建后的 WebView 壳
  （包名 `com.gameledger.app`、独立发布签名，与更早的侧载测试包不互通，需卸载重装）。
