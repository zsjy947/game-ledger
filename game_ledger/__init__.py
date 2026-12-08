"""游戏藏品账本 — Flask 应用包。"""

from urllib.parse import urlsplit

from flask import Flask, abort, jsonify, render_template, request
from werkzeug.exceptions import HTTPException

from . import config, database

__version__ = "1.3.0"

# 本机回环名：Host/Origin 的主机名部分命中其一即视为本机来源
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _host_name(authority: str) -> str:
    """取 Host 头的主机名部分：剥端口，IPv6 带方括号形式也接受。"""
    if authority.startswith("["):
        return authority[1 : authority.index("]")].lower()
    if authority.count(":") == 1:  # host:port
        authority = authority.split(":", 1)[0]
    return authority.lower()


def _reject_foreign_request() -> None:
    """请求前置校验：Host 必须是本机，写类请求的 Origin 必须是本机。

    服务只监听回环，但浏览器仍可能带来两类站外请求——恶意域名把 A 记录
    指到 127.0.0.1 的 DNS rebinding（Host 是站外域名，读请求同样不可信）
    与其它网页发起的跨站写请求（浏览器对跨站表单 POST / fetch 自带 Origin
    头）。端口不参与判定：固定端口可被 SWPT_PORT 改、窗口模式端口被占时
    回退随机端口，钉死 5000 会误伤这两条正当路径。带不了 Origin 的客户端
    （curl、桌面壳内嵌页面）不受写校验影响。
    """
    if _host_name(request.host) not in _LOOPBACK_HOSTS:
        abort(403, description="拒绝非本机来源的请求（Host 校验失败）")
    if request.method in {"POST", "PUT", "DELETE", "PATCH"}:
        origin = request.headers.get("Origin", "")
        if origin and urlsplit(origin).hostname not in _LOOPBACK_HOSTS:
            abort(403, description="拒绝非本机来源的写请求（Origin 校验失败）")


def create_app() -> Flask:
    """应用工厂：初始化数据库、注册蓝图与全局错误处理。"""
    database.init_db()

    app = Flask(
        __name__,
        template_folder=str(config.TEMPLATE_DIR),
        static_folder=str(config.STATIC_DIR),
    )

    from .routes import bp

    app.register_blueprint(bp)

    # 本机来源校验：窗口模式与固定端口模式共用本工厂且都只监听回环
    # （HOST 默认 127.0.0.1）；显式改绑非回环地址（SWPT_HOST）视为自行
    # 开放局域网访问，不再拦截
    if config.HOST in _LOOPBACK_HOSTS:
        app.before_request(_reject_foreign_request)

    @app.errorhandler(HTTPException)
    def handle_http_error(e: HTTPException):
        """API 路径下的 HTTP 错误统一返回 JSON，其余保持默认页面。"""
        if request.path.startswith("/api/"):
            message = {404: "接口不存在", 405: "请求方法不允许"}.get(e.code, e.description)
            return jsonify({"success": False, "message": message}), e.code
        return e

    @app.errorhandler(Exception)
    def handle_unexpected_error(e: Exception):
        app.logger.exception("未处理的异常")
        if request.path.startswith("/api/"):
            return jsonify({"success": False, "message": "服务器内部错误"}), 500
        return "服务器内部错误", 500

    return app
