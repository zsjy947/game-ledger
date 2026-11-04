/**
 * native_smoke.mjs 的门禁包装：补齐 GL_JSDOM_DIR / GL_WWW 默认值，
 * 供 CI / 自动化直接 `node tests/smoke_gate.mjs` 运行（环境变量仍可覆盖）。
 *
 * 前置：GL_WWW 指向的 www 目录需先由 `python android/prepare_assets.py`
 * 生成（Jinja2 预渲染 index.html + 注入 games.js + 复制 app.js/style.css）。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

process.env.GL_JSDOM_DIR ??= join(ROOT, "build", "jsdom-env");
process.env.GL_WWW ??= join(ROOT, "android", "app", "src", "main", "assets", "www");

await import("./native_smoke.mjs");
