# 安卓版（GameLedger.apk）

本目录是安卓打包工程：把同一套前端（内置游戏库 + 原生存储桥）打进一个
无后端的 WebView 壳应用，产出可直接安装的 APK。

## 与桌面版的差异

| | 桌面版（pywebview 窗口） | 安卓版 |
| --- | --- | --- |
| 后端 | Flask + SQLite（`data/prices.db`） | 无后端，`StorageBridge.java` 直连应用私有 SQLite |
| 数据层 | REST API over HTTP | 同一套 REST 语义，经 `GameLedgerBridge.request()` JS 桥同步调用 |
| 游戏库 | `/api/games/catalog`（服务端内存直出） | 构建期生成的 `www/games.js`（`window.__GAMES__`） |
| 封面 | 内置资源 → 本地缓存 → 在线下载 | 内置资产 + 缺失时在线回退（`app.js` 的 `coverImgError`） |
| 运行方式 | 桌面窗口（pywebview） | 安装 APK，全屏竖屏 WebView |
| 数据位置 | exe 同目录 `data/` | 应用私有目录 `prices.db`（随更新保留、卸载即清） |

前端在 `file://` 协议下自动进入 `NATIVE_MODE`（`game_ledger/static/app.js`），
全部 REST 调用改走存储桥；CSV 导出走 `StorageBridge.saveFile()`（写入系统下载目录），
CSV 导入走系统文件选择器（`onShowFileChooser`）。

## 构建

构建流水线由共享工具链 **android-pack（apx）** 执行：本目录只保留项目私有的
部分——`pack.toml`（构建配置）、`prepare_assets.py`（资产准备钩子）、
`app/`（Manifest + Java 壳）与薄入口 `build_apk.py`。工具链安装、配置字段
与 SDK 升级规程见 android-pack 仓库 README
（`<工作区>/archived/android-pack`，或 `ANDROID_PACK_HOME` 指向的位置）。

1. 确保已运行过桌面版 `start.bat`（存在 .venv，内含 jinja2/Pillow）；
2. 准备工具链（只需一次，见 android-pack README「工具链准备」：
   推荐 `JAVA_HOME` + `ANDROID_HOME` 系统级安装，全机项目共用）；
3. 首次构建先生成签名密钥：`android\build_apk.bat --init-keystore`
   （签名与备份注意事项见仓库根 README「安卓签名密钥」小节）；
4. 双击 `build_apk.bat`（等价 `.venv\Scripts\python.exe android\build_apk.py`），
   自动完成：资产预渲染 → 图标生成 → aapt2 → javac → d8 → zipalign → apksigner
   （versionName 自动取 `game_ledger.__version__`，versionCode 由版本号推导）；
5. 产物：`android\output\GameLedger.apk`，传到手机安装
   （需允许「安装未知应用」；签名证书固定，后续版本可直接覆盖安装）。

## 存储桥语义

`StorageBridge.request(method, path, query, jsonBody)` 同步返回
`{"status": int, "body": <与桌面端 REST 响应一致的 JSON>}`，覆盖：
列表（搜索/分类/类型/账号/来源筛选）、CRUD、suggest（含历史最低价）、价格历史、
CSV 导出/导入（校验与去重规则移植自 `game_ledger/records.py`）。
表结构与迁移链（`PRAGMA user_version` v1→v7）与 `game_ledger/database.py`
一致，桌面端导出的 CSV 可直接导入。

## 注意

- SQLite 数据在应用私有目录，卸载即失；CSV 导出是唯一备份手段（README 已注明，
  CSV 不含价格历史明细，往返后走势只剩单点）；
- 新包名 `com.gameledger.app` + 新发布签名与旧侧载的 SwitchPriceTracker 不互通，
  需先卸载旧版再安装；
- 应用商店上架需要正式签名与合规审查，本 APK 为自签名旁加载包。
