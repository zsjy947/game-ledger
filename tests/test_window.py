"""窗口模式（window.py）单测：端口绑定回退、排他监听语义、互斥量释放、
WebView2 存储目录。

pywebview 窗口生命周期与命名互斥量的端到端时序无法在 pytest 里自动化
（需要真实窗口与 WebView2），由 %TEMP% 下的探针脚本另行端到端验证
（docs/design-v1.3.md §1.1/§1.2 验证方式）；本文件覆盖可单测的纯逻辑。
"""

import socket
import sys
import threading

import pytest
from werkzeug.serving import make_server

from game_ledger import config, window


def _wsgi_stub(environ, start_response):
    start_response("200 OK", [])
    return [b""]


def _free_port(host: str) -> int:
    """向 OS 要一个空闲端口（bind 0 领号后释放，仅作占位起点）。"""
    with socket.socket() as s:
        s.bind((host, 0))
        return s.getsockname()[1]


def _hold_with_plain_socket(host: str):
    """普通 socket（无 SO_REUSEADDR）占住一个端口，返回 (sock, port)。"""
    sock = socket.socket()
    sock.bind((host, 0))
    sock.listen(1)
    return sock, sock.getsockname()[1]


def _hold_with_werkzeug(host: str):
    """werkzeug 默认服务（allow_reuse_address=True）占住一个端口。

    它造成的是「bind 层看不出被占」的静默共绑态——裸 bind 探测在这种
    持有者面前失效，必须作为独立用例守住 connect 探测回退机制。"""
    srv = make_server(host, 0, _wsgi_stub, threaded=True)
    return srv, srv.server_address[1]


def _serve_one_request(server) -> None:
    """让 server 真实服务一个 HTTP 请求后关闭（探针 H 组前置：EXCLUSIVE
    服务过请求、端口沾上 TIME_WAIT 后立即重绑必须成功）。"""
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        with socket.create_connection(server.server_address[:2], timeout=2) as conn:
            conn.sendall(b"GET / HTTP/1.0\r\nHost: t\r\n\r\n")
            data = b""
            while True:
                chunk = conn.recv(1024)
                if not chunk:
                    break
                data += chunk
        assert b"200 OK" in data
    finally:
        server.shutdown()
        t.join(timeout=2)
        server.server_close()


class TestBindServer:
    """_bind_server：固定端口优先、两种持有者下的回退（退化路径必须双测）。"""

    def _assert_fallback(self, monkeypatch, occupied_port: int) -> None:
        monkeypatch.setattr(config, "PORT", occupied_port)
        server, degraded = window._bind_server(_wsgi_stub)
        try:
            assert degraded is True
            assert server.server_address[1] != occupied_port
        finally:
            server.server_close()

    def test_free_port_binds_fixed(self, monkeypatch):
        """端口空闲：绑定的就是 config.PORT，非降级。"""
        monkeypatch.setattr(config, "PORT", _free_port(config.HOST))
        server, degraded = window._bind_server(_wsgi_stub)
        try:
            assert degraded is False
            assert server.server_address[1] == config.PORT
        finally:
            server.server_close()

    def test_occupied_by_plain_socket_falls_back(self, monkeypatch):
        sock, port = _hold_with_plain_socket(config.HOST)
        try:
            self._assert_fallback(monkeypatch, port)
        finally:
            sock.close()

    def test_occupied_by_werkzeug_reuseaddr_falls_back(self, monkeypatch):
        """SO_REUSEADDR 型持有者的静默共绑态也必须被 connect 探测发现。"""
        srv, port = _hold_with_werkzeug(config.HOST)
        try:
            self._assert_fallback(monkeypatch, port)
        finally:
            srv.server_close()


class TestExclusiveBind:
    """_WindowWsgiServer 的排他语义（探针 C/G/H 组的 pytest 化）。"""

    def test_exclusive_rejects_plain_holder(self):
        sock, port = _hold_with_plain_socket(config.HOST)
        try:
            # werkzeug 绑定失败路径是 print + sys.exit(1)，表现为 SystemExit
            with pytest.raises((OSError, SystemExit)):
                window._WindowWsgiServer(config.HOST, port, _wsgi_stub)
        finally:
            sock.close()

    def test_exclusive_rejects_werkzeug_holder(self):
        srv, port = _hold_with_werkzeug(config.HOST)
        try:
            with pytest.raises((OSError, SystemExit)):
                window._WindowWsgiServer(config.HOST, port, _wsgi_stub)
        finally:
            srv.server_close()

    def test_rebind_after_serving_real_request(self):
        """服务过真实请求后 server_close，立即重绑同端口必须成功——
        排他语义不伤「关窗秒重开」路径。"""
        port = _free_port(config.HOST)
        server = window._WindowWsgiServer(config.HOST, port, _wsgi_stub)
        _serve_one_request(server)
        again = window._WindowWsgiServer(config.HOST, port, _wsgi_stub)
        again.server_close()


class TestMutex:
    def test_ensure_single_instance_non_win32(self, monkeypatch):
        """非 win32 平台不做任何 win32 调用，直接放行。"""
        monkeypatch.setattr(sys, "platform", "linux")
        monkeypatch.setattr(window, "_mutex_handle", None)
        monkeypatch.setattr(window, "_kernel32", None)
        assert window._ensure_single_instance() is True
        assert window._mutex_handle is None

    def test_release_mutex_non_win32_noop(self, monkeypatch):
        """非 win32 下句柄恒为 None，释放必须安全空转不抛错。"""
        monkeypatch.setattr(sys, "platform", "linux")
        monkeypatch.setattr(window, "_mutex_handle", None)
        monkeypatch.setattr(window, "_kernel32", None)
        window._release_mutex()
        assert window._mutex_handle is None

    def test_release_mutex_closes_handle_once(self, monkeypatch):
        """有句柄时 CloseHandle 并清空；重复调用幂等（不再 CloseHandle）。"""
        calls = []

        class _FakeKernel32:
            def CloseHandle(self, handle):
                calls.append(handle)

        monkeypatch.setattr(window, "_kernel32", _FakeKernel32())
        monkeypatch.setattr(window, "_mutex_handle", 4242)
        window._release_mutex()
        assert calls == [4242]
        assert window._mutex_handle is None
        window._release_mutex()
        assert calls == [4242]


class TestWebviewProfileDir:
    def test_default_location(self):
        assert window._webview_profile_dir() == config.DATA_DIR / "webview-profile"

    def test_follows_data_dir(self, tmp_path, monkeypatch):
        """SWPT_DATA_DIR 指向他处时随动（多实例天然隔离）。"""
        monkeypatch.setattr(config, "DATA_DIR", tmp_path / "elsewhere")
        assert (
            window._webview_profile_dir() == tmp_path / "elsewhere" / "webview-profile"
        )
