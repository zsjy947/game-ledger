"""桌面窗口模式：内嵌 WebView，像常见 Windows 软件一样在独立窗口中运行。

由打包入口 launcher.py 使用（双击 exe 直接弹出软件窗口，不打开浏览器、
没有黑色控制台窗口）。开发模式 run.py 仍使用浏览器方式，便于调试。

技术要点：
- Flask 服务通过 werkzeug 监听 127.0.0.1 固定端口（默认 5000，SWPT_PORT 可改）；
  端口被占用时回退随机空闲端口（永不端口冲突，但该次会话的浏览器存储
  不持久——localStorage 按 origin 隔离，固定端口才能跨启动读回同一存储）；
- pywebview 使用系统自带的 Edge WebView2 渲染，private_mode=False +
  data/webview-profile 存储目录让 localStorage 落盘（主题选择持久的前提）；
- Windows 下用命名互斥量保证单实例，重复启动时弹窗提示后退出；窗口关闭
  即释放互斥量（不等进程收尾），关窗后立刻可以重新启动；
- 服务线程为守护线程，窗口关闭即整个程序退出。
"""

import logging
import socket
import sys
import threading
from pathlib import Path

from werkzeug.serving import ThreadedWSGIServer

from . import config, database

logger = logging.getLogger(__name__)

_MUTEX_NAME = "GameLedger_SingleInstance_Mutex"

# 命名互斥量句柄与 kernel32 绑定（win32 only）。句柄必须存下来：互斥量对象
# 活到进程最后一个句柄关闭，若只在启动时用 GetLastError 判存在、从不
# CloseHandle，则窗口关闭后主进程还要走数秒的 teardown（WebView2 收尾、
# 解释器终结）才退出，期间用户重新双击 exe 会被「已在运行中」挡住
_mutex_handle = None
_kernel32 = None


def _ensure_single_instance() -> bool:
    """Windows 下保证只运行一个实例。返回 False 表示已有实例在运行。"""
    global _mutex_handle, _kernel32
    if sys.platform != "win32":
        return True
    import ctypes

    # use_last_error=True：把 Win32 last error 保存到 ctypes 线程私有存储，
    # 避免被 Python/ctypes 中间的系统调用覆盖（GetLastError() 直接读不可靠）
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    # HANDLE 是指针宽度：64 位下必须显式声明 restype/argtypes，否则返回的
    # 句柄按 c_int 截断，后续 CloseHandle 会拿到无效句柄
    _kernel32.CreateMutexW.restype = ctypes.c_void_p
    _kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_wchar_p]
    _kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    _mutex_handle = _kernel32.CreateMutexW(None, False, _MUTEX_NAME)
    # ERROR_ALREADY_EXISTS = 183
    return ctypes.get_last_error() != 183


def _release_mutex() -> None:
    """释放命名互斥量（窗口关闭时由 pywebview 的 closed 事件调用）。

    closed 事件在用户关窗时先于 pywebview 的收尾（含最长 3 秒的 WebView2
    进程等待）触发，此刻窗口已不存在、没有可挡的第二个实例，立即释放句柄
    后用户马上重开 exe 即可启动。进程崩溃未走到这里时，OS 会在进程终止时
    收回句柄，与从不释放等价，单实例保护无回归。
    """
    global _mutex_handle
    if _mutex_handle is not None and _kernel32 is not None:
        _kernel32.CloseHandle(_mutex_handle)
        _mutex_handle = None


def _alert(message: str, title: str = "提示") -> None:
    """弹窗提示（无控制台的打包环境下也能让用户看到信息）。"""
    if sys.platform == "win32":
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, message, title, 0x40)  # MB_ICONINFORMATION
    else:
        print(message)


class _WindowWsgiServer(ThreadedWSGIServer):
    """exe 专用监听服务：SO_EXCLUSIVEADDRUSE 封死端口共绑。

    werkzeug 默认 allow_reuse_address=True，Windows 下两个都设 SO_REUSEADDR
    的 socket 会静默共绑同一端口（请求在两个实例间不确定路由，窗口可能
    显示另一个数据目录的内容）；REUSEADDR 与 EXCLUSIVEADDRUSE 语义互斥，
    本服务关掉前者并对自身 socket 设后者，拒绝一切后续共绑。
    """

    allow_reuse_address = False

    def server_bind(self) -> None:
        if sys.platform == "win32" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def _port_in_use(host: str, port: int) -> bool:
    """connect 探测端口是否已有监听者。

    bind 层探测不出 SO_REUSEADDR 型持有者的可共绑态（Windows 下会静默共绑
    成功），connect 对任何监听者都能连通；端口空闲时 connect 被拒。
    与 serve.py 的 _probe_port 同型，只区分「有人听 / 没人听」。
    """
    try:
        with socket.create_connection((host, port), timeout=0.5):
            return True
    except OSError:
        return False


def _bind_server(app) -> tuple[ThreadedWSGIServer, bool]:
    """优先绑固定端口（稳定 origin 是浏览器存储跨启动持久的前提），
    被占用则回退随机端口。返回 (server, degraded)，degraded=True 表示
    本次会话主题等浏览器存储不持久。

    占用判定必须放在 bind 之前：werkzeug 的绑定失败不走异常，而是
    print + sys.exit(1)（BaseWSGIServer.__init__ 的 except OSError 分支），
    「绑完捕获 OSError」的回退代码永远执行不到。except (OSError, SystemExit)
    只兜 connect 探测与绑定之间毫秒级的 TOCTOU 竞态；端口 0 让 OS 分配，
    保留「永不端口冲突」的初衷——回退路径保证永远能起来。
    """
    if _port_in_use(config.HOST, config.PORT):
        logger.warning(
            "端口 %s 已被占用，回退随机端口（本次会话主题设置不持久）", config.PORT
        )
        return _WindowWsgiServer(config.HOST, 0, app), True
    try:
        return _WindowWsgiServer(config.HOST, config.PORT, app), False
    except (OSError, SystemExit):
        logger.warning(
            "端口 %s 绑定失败，回退随机端口（本次会话主题设置不持久）", config.PORT
        )
        return _WindowWsgiServer(config.HOST, 0, app), True


def _webview_profile_dir() -> Path:
    """WebView2 用户数据目录：放 data/ 下——随 SWPT_DATA_DIR 天然多实例
    隔离；build.bat 打包的数据保全逻辑（移开/还原 data）与便携 zip 的
    data/ 排除清单自动覆盖它，升级重打包不丢主题选择，也不随包膨胀。
    """
    return config.DATA_DIR / "webview-profile"


def open_window() -> None:
    """启动本地服务并打开桌面窗口（阻塞直到窗口关闭）。"""
    try:
        import webview
    except ImportError:
        _alert("缺少 pywebview 组件，无法打开窗口。\n请先运行: pip install -r requirements.txt", "错误")
        raise SystemExit(1)

    if not _ensure_single_instance():
        _alert("游戏藏品账本 已在运行中。", "提示")
        raise SystemExit(0)

    database.init_db()

    from . import create_app

    app = create_app()

    server, _degraded = _bind_server(app)
    url = f"http://{config.HOST}:{server.server_address[1]}"
    threading.Thread(target=server.serve_forever, daemon=True, name="flask-server").start()
    logger.info("本地服务已启动：%s", url)

    window = webview.create_window(
        "游戏藏品账本",
        url,
        width=1180,
        height=780,
        min_size=(960, 620),
        background_color="#0f1117",
    )
    # 窗口一关就释放互斥量：closed 事件先于 pywebview 的收尾等待触发
    window.events.closed += _release_mutex
    # private_mode=False（InPrivate 下 localStorage 纯内存、关窗即删）+
    # 固定存储目录：主题选择落盘，重开不丢；关窗收尾也不再走 clear_user_data
    # 的最长 3 秒等待。主题首帧预绑定在 index.html 内联脚本里，宿主层修好后
    # 默认深色、选择持久、刷新无闪变，前端零改动。
    # 放开下载：pywebview 默认 ALLOW_DOWNLOADS=False 会在 WebView2 的
    # DownloadStarting 回调里静默取消下载——「导出 CSV」走的正是页面导航
    # 下载，不设置就是点了没反应。置 True 后 pywebview 弹系统保存对话框。
    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.start(private_mode=False, storage_path=str(_webview_profile_dir()))
    # 走到这里说明窗口已关闭
    server.shutdown()
    logger.info("窗口已关闭，程序退出。")
