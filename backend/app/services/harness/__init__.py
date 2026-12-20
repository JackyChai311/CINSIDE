"""HARNESS：双对象（网页 + Excel）Computer Use 智能体。

分层：
    cdp.py        CDP 通道（执行 JS / 截图 / 可信鼠标键盘）
    web.py        网页对象原语（observe / click / type / select / scroll / extract）
    excel_book.py Excel 对象（工作副本读写，绝不改源文件）
    tools.py      工具注册表（function calling schema + 分发）
    runner.py     智能体循环（决策 → 执行 → 观察 → 再决策）、SSE 事件

导出名按需延迟加载（PEP 562）：`from .harness.cdp import ...` 只应该拉起
CDP 通道，不应该连带导入 runner/tools/video_maker 等重依赖。
CINSIDEmini 的后端只用到 cdp，如果这里在包初始化时就 eager import 全部子模块，
mini 打包就不得不把视频/文档处理等依赖一起塞进包里。
"""
from __future__ import annotations

from importlib import import_module

__all__ = [
    "CDPError",
    "CDPPage",
    "CDPTarget",
    "list_targets",
    "resolve_page_target",
    "ExcelError",
    "ExcelTarget",
    "WebTarget",
    "HarnessTools",
    "HarnessSession",
    "WebBinding",
    "ExcelBinding",
    "ACTIVE",
    "new_session",
    "get_session",
    "recent_sessions",
    "run",
]

# 名称 -> (子模块, 子模块内属性名)
_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    "CDPError": (".cdp", "CDPError"),
    "CDPPage": (".cdp", "CDPPage"),
    "CDPTarget": (".cdp", "CDPTarget"),
    "list_targets": (".cdp", "list_targets"),
    "resolve_page_target": (".cdp", "resolve_page_target"),
    "ExcelError": (".excel_book", "ExcelError"),
    "ExcelTarget": (".excel_book", "ExcelTarget"),
    "WebTarget": (".web", "WebTarget"),
    "HarnessTools": (".tools", "HarnessTools"),
    "HarnessSession": (".runner", "HarnessSession"),
    "WebBinding": (".runner", "WebBinding"),
    "ExcelBinding": (".runner", "ExcelBinding"),
    "ACTIVE": (".runner", "ACTIVE"),
    "new_session": (".runner", "new_session"),
    "get_session": (".runner", "get_session"),
    "recent_sessions": (".runner", "recent_sessions"),
    "run": (".runner", "run"),
}


def __getattr__(name: str):
    target = _LAZY_EXPORTS.get(name)
    if target is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    module_name, attr = target
    value = getattr(import_module(module_name, __name__), attr)
    globals()[name] = value  # 缓存，后续访问不再走 __getattr__
    return value


def __dir__():
    return sorted(set(__all__) | set(globals()))
