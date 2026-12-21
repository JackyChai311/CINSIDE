"""CINSIDEmini：站外轻量小应用的后端能力。

与「站外循环」（plugin_loop）的区别：
  * plugin_loop 是 AI 自主循环（抓文本→LLM 解析→自动填写），已废弃；
  * mini 是「人右键选动作」的轻量工具：在站外 Chrome 里右键任意网页元素
    选「点击 / 输入 / 选中」，在站外 Excel 里选列，动作落进步骤列表。

站外网页通过 CDP 连接受控 Chrome（独立 profile + 独立调试端口），
用 Runtime.evaluate 注入 mini 右键菜单脚本；脚本把用户选择经
`window.__cinsideMiniPost` 回传，再经 CDP 事件通道转发给 mini 窗口。
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

from ..config import _USER_DATA_DIR
from .harness.cdp import CDPPage, CDPError, list_targets

# 受控 Chrome 的 CDP 端点（与主进程 PLUGIN_CHROME_PORT 对应）
DEFAULT_CDP_URL = os.environ.get("CINSIDE_PLUGIN_CDP_URL", "http://localhost:9223")

_MINI_DIR = _USER_DATA_DIR / "_mini"
_STEPS_FILE = _MINI_DIR / "steps.json"
_MAX_STEPS = 500


# ============ 步骤列表持久化 ============

def _load_steps() -> list[dict[str, Any]]:
    try:
        if not _STEPS_FILE.exists():
            return []
        data = json.loads(_STEPS_FILE.read_text(encoding="utf-8"))
        if not isinstance(data, list):
            return []
        # 旧版点 Excel 列会生成 selector 为空的孤立 input 步骤。
        # 把它们的列绑定合并到最近一个尚未绑定列的网页输入步骤，而不是直接丢掉：
        # 用户可能已经先选列、再右键输入框，顺序反了也不应让配置消失。
        cleaned: list[dict[str, Any]] = []
        for raw in data:
            if not isinstance(raw, dict):
                continue
            if (raw.get("source") == "excel" and not raw.get("selector")
                    and raw.get("excel_col") and not raw.get("compare_col")):
                target = next((
                    s for s in reversed(cleaned)
                    if s.get("action") == "input" and s.get("selector") and not s.get("excel_col")
                ), None)
                if target is not None:
                    for key in ("excel_path", "excel_sheet", "excel_col", "excel_col_name", "row_index"):
                        if raw.get(key) not in (None, ""):
                            target[key] = raw[key]
                    continue
            # 两列审查是完整的 Excel-only 步骤，不能按旧版孤立列配置清理。
            if raw.get("source") == "excel" and not raw.get("selector") and not raw.get("compare_col"):
                continue
            cleaned.append(raw)
        return cleaned
    except Exception:
        return []


def _save_steps(steps: list[dict[str, Any]]) -> None:
    try:
        _MINI_DIR.mkdir(parents=True, exist_ok=True)
        # 先写临时文件再替换，避免 mini 高频 patch 与读取并发时把 JSON 截断。
        tmp = _STEPS_FILE.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(steps[-_MAX_STEPS:], ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        os.replace(tmp, _STEPS_FILE)
    except Exception as e:
        print(f"[mini] save steps failed: {e}")


# ============ CDP 连接管理 ============

# 站外 mini 回传消息队列：页面里 window.__cinsideMiniPost → console.log('[cinside-mini]', ...)
# 由 CDP 的 Runtime.consoleAPICalled 事件捕获，推进队列；mini 窗口轮询取走。
_MINI_MESSAGES: list[dict[str, Any]] = []
_MINI_MSG_LOCK = asyncio.Lock()
# 步骤文件的读改写锁：POST/PATCH/DELETE 可能来自 dock 的异步轮询。
_STEPS_LOCK = threading.RLock()
_MAX_MINI_MESSAGES = 200
# 同一次右键选择可能被主框架 + iframe、或重复注入的监听器上报多次。
# 短窗口内按「页面 + 动作 + selector」去重，避免侧边栏出现两条一模一样的步骤。
_RECENT_EVENTS: dict[str, float] = {}
_EVENT_DEDUP_WINDOW = 1.2


async def _push_mini_message(payload: dict[str, Any]) -> None:
    try:
        loop = asyncio.get_running_loop()
        now = loop.time()
    except RuntimeError:
        now = time.monotonic()
    dedup_key = str(payload.get("event_id") or f"legacy-{time.time_ns()}-{id(payload)}")
    async with _MINI_MSG_LOCK:
        last = _RECENT_EVENTS.get(dedup_key, 0.0)
        if now - last < _EVENT_DEDUP_WINDOW:
            return
        _RECENT_EVENTS[dedup_key] = now
        if len(_RECENT_EVENTS) > 500:
            for key, ts in list(_RECENT_EVENTS.items())[:200]:
                if now - ts > _EVENT_DEDUP_WINDOW:
                    _RECENT_EVENTS.pop(key, None)
        _MINI_MESSAGES.append(payload)
        if len(_MINI_MESSAGES) > _MAX_MINI_MESSAGES:
            del _MINI_MESSAGES[:-_MAX_MINI_MESSAGES]


async def drain_mini_messages() -> list[dict[str, Any]]:
    async with _MINI_MSG_LOCK:
        out = list(_MINI_MESSAGES)
        _MINI_MESSAGES.clear()
    return out


class MiniChrome:
    """受控 Chrome 的 CDP 会话管理：枚举标签页 + 向指定页面注入/执行脚本。"""

    def __init__(self, cdp_url: str = ""):
        self.cdp_url = (cdp_url or DEFAULT_CDP_URL).rstrip("/")
        self._pages: dict[str, CDPPage] = {}  # target/iframe id -> CDPPage
        self._page_lock = asyncio.Lock()

    async def list_tabs(self) -> list[dict[str, str]]:
        """列出受控 Chrome 的网页标签页。"""
        targets = await list_targets(self.cdp_url)
        out: list[dict[str, str]] = []
        for t in targets:
            if t.type != "page":
                continue
            url = t.url or ""
            if url.startswith(("chrome://", "devtools://", "chrome-extension://", "about:")):
                continue
            out.append({"id": t.id, "title": t.title or url, "url": url})
        return out

    async def ensure_console_bridge(self) -> None:
        """确保所有已连接页面都挂了 console 回传监听（幂等）。"""
        for target_id, page in list(self._pages.items()):
            if page.alive:
                self._attach_console_bridge(page, target_id)

    @staticmethod
    def _attach_console_bridge(page: CDPPage, target_id: str, frame_id: str = "") -> None:
        # 每次 CDPPage 连接只注册一次。旧实现每次 inject 都 add_listener，
        # 注入几次就有几个 handler 同时入队，一次右键变成多条重复步骤。
        if getattr(page, "_mini_console_ready", False):
            return
        page.add_listener(
            "Runtime.consoleAPICalled",
            MiniChrome._make_console_handler(target_id, frame_id or page.target.id),
        )
        page.add_listener("Runtime.exceptionThrown", MiniChrome._make_exception_handler(target_id))
        try:
            setattr(page, "_mini_console_ready", True)
        except Exception:
            pass

    async def _page(self, target_id: str = "", url: str = "", frame_id: str = "") -> CDPPage:
        """拿到指定页面/子框架的 CDP 会话。

        显式传了 target_id/url 却找不到时必须报错，不能悄悄落到第一个标签页：
        否则用户在 A 页右键，动作却注入/执行到 B 页，表现为「点了没反应」。
        frame_id 是跨域 iframe 的独立 target id；顶层 target_id 始终用于消息归属。
        """
        targets = await list_targets(self.cdp_url)
        page_targets = [t for t in targets if t.type == "page" and t.ws_url]
        if frame_id:
            for t in targets:
                if t.id == frame_id and t.type in ("iframe", "page") and t.ws_url:
                    page = self._pages.get(t.id)
                    if page is None or not page.alive:
                        async with self._page_lock:
                            page = self._pages.get(t.id)
                            if page is None or not page.alive:
                                page = CDPPage(t)
                                await page.connect()
                                self._pages[t.id] = page
                    self._attach_console_bridge(page, target_id or t.parent_id or t.id, t.id)
                    return page
            old = self._pages.pop(frame_id, None)
            if old is not None:
                try:
                    await old.aclose()
                except Exception:
                    pass
            raise CDPError("元素所在的 iframe 已刷新或关闭，请重新右键选择")
        chosen = None
        if target_id:
            for t in page_targets:
                if t.id == target_id:
                    chosen = t
                    break
            if chosen is None:
                raise CDPError("选中的网页标签已关闭或已刷新，请在「站外网页」里重新选择标签")
        if chosen is None and url:
            for t in page_targets:
                if t.url == url or t.url.startswith(url) or url.startswith(t.url):
                    chosen = t
                    break
            if chosen is None and target_id:
                raise CDPError("找不到指定的网页标签，请刷新标签页列表后重试")
        if chosen is None and not target_id and not url:
            # 只有完全未指定目标时，才允许回退到第一个可用网页。
            for t in page_targets:
                if t.url and not t.url.startswith(("chrome://", "devtools://", "about:")):
                    chosen = t
                    break
        if chosen is None:
            raise CDPError("请先在「站外网页」里选择一个要操作的标签页")

        page = self._pages.get(chosen.id)
        if page is None or not page.alive:
            # dock 每 1 秒轮询消息、每 4 秒枚举标签，可能同时首次连接同一页。
            # 不加锁会创建两个 WebSocket + 两套 console listener（重复步骤的另一来源）。
            async with self._page_lock:
                page = self._pages.get(chosen.id)
                if page is None or not page.alive:
                    page = CDPPage(chosen)
                    await page.connect()
                    self._pages[chosen.id] = page
        # 每次连接只挂一次，重复注入不能叠加监听器。
        self._attach_console_bridge(page, chosen.id)
        return page

    @staticmethod
    def _make_exception_handler(target_id: str = ""):
        def _handler(params: dict) -> None:
            try:
                details = params.get("exceptionDetails") or {}
                text = (details.get("exception") or {}).get("description") or details.get("text") or ""
                if text:
                    print(f"[mini] page exception target={target_id[:8]}: {text[:300]}")
            except Exception:
                pass
        return _handler

    @staticmethod
    def _make_console_handler(target_id: str = "", frame_id: str = ""):
        def _handler(params: dict) -> None:
            try:
                args = params.get("args") or []
                if not args:
                    return
                first = args[0].get("value")
                if not isinstance(first, str) or not first.startswith("[cinside-mini]"):
                    return
                rest = first[len("[cinside-mini]"):].strip()
                # 兼容旧的双参数写法：'[cinside-mini]' + 第二个参数才是 JSON
                if not rest and len(args) > 1:
                    second = args[1].get("value")
                    if isinstance(second, str):
                        rest = second.strip()
                if not rest:
                    return
                payload = json.loads(rest)
                if isinstance(payload, dict):
                    payload.setdefault("target_id", target_id)
                    if frame_id and frame_id != target_id:
                        payload.setdefault("frame_id", frame_id)
                # CDP reader 跑在事件循环里，同步回调直接取 running loop 投递任务。
                # 取不到 running loop（极端情况）时退化为同步入队，保证不丢消息。
                try:
                    loop = asyncio.get_running_loop()
                    loop.create_task(_push_mini_message(payload))
                except RuntimeError:
                    _MINI_MESSAGES.append(payload)
                    if len(_MINI_MESSAGES) > _MAX_MINI_MESSAGES:
                        del _MINI_MESSAGES[:-_MAX_MINI_MESSAGES]
            except Exception:
                pass
        return _handler

    async def activate_tab(self, target_id: str) -> dict[str, Any]:
        """把受控 Chrome 的指定标签切到前台窗口。"""
        page = await self._page(target_id)
        try:
            win = await page.send("Browser.getWindowForTarget")
            window_id = win.get("windowId")
            state = ((win.get("bounds") or {}).get("windowState") or "")
            if window_id and state == "minimized":
                await page.send(
                    "Browser.setWindowBounds",
                    windowId=window_id,
                    bounds={"windowState": "normal"},
                )
        except Exception:
            # 某些 Chrome 版本不允许 Browser 域命令；Page.bringToFront 仍可切标签。
            pass
        await page.send("Page.bringToFront")
        return {"ok": True, "target_id": target_id}

    async def new_tab(self, url: str) -> dict[str, Any]:
        """在受控 Chrome 中新开标签并切到前台。"""
        import urllib.parse
        import urllib.request
        endpoint = f"http://127.0.0.1:{self.port}/json/new?" + urllib.parse.quote(url, safe=":/?#[]@!$&'()*+,;=%")
        req = urllib.request.Request(endpoint, method="PUT")
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception:
            # 旧版 Chrome 只接受 GET /json/new
            with urllib.request.urlopen(endpoint, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        target_id = str(data.get("id") or "")
        if target_id:
            try:
                await self.activate_tab(target_id)
            except Exception:
                pass
        return {"ok": True, "target_id": target_id, "url": data.get("url") or url}

    async def _inject_into_page(self, script: str, page: CDPPage) -> dict[str, Any]:
        if not getattr(page, "_mini_init_script_id", ""):
            try:
                res = await page.send("Page.addScriptToEvaluateOnNewDocument", source=script)
                setattr(page, "_mini_init_script_id", str(res.get("identifier") or "1"))
            except Exception as e:
                # 某些受限页面不支持该命令；当前文档注入仍可工作。
                print(f"[mini] addScriptToEvaluateOnNewDocument failed: {e}")
        result = await page.evaluate(
            "(function(){ try { "
            + script
            + "\n return {ok:true, url:location.href, installed:!!window.__cinsideMiniInstalledV2"
            + ", armed:!!(window.__cinsideMiniArmedV6 || window.__cinsideMiniArmedV2)}; } catch(e) { return {ok:false,error:String(e)}; } })()",
            await_promise=False,
        )
        if not isinstance(result, dict) or result.get("ok") is False:
            raise CDPError((result or {}).get("error") if isinstance(result, dict) else "页面未返回注入状态")
        return result or {}

    async def inject_mini(self, script: str, target_id: str = "", url: str = "") -> dict[str, Any]:
        """向指定标签页及其跨域 iframe 注入 mini 脚本。

        Chrome 会把跨域 iframe 暴露成 type=iframe 的独立 target；只连主页面时，
        这些区域完全没有右键监听。这里递归覆盖当前所有子框架，并给每个框架
        注册新文档自动执行，跳转/刷新后无需回 dock 重新注入。
        """
        page = await self._page(target_id, url)
        state = await self._inject_into_page(script, page)
        root_id = page.target.id
        frame_states: list[dict[str, Any]] = []
        try:
            targets = await list_targets(self.cdp_url)
            # parentId 可能指向顶层 page，也可能指向另一个 iframe；按归属链递归覆盖。
            by_parent: dict[str, list[Any]] = {}
            for t in targets:
                if t.type == "iframe" and t.ws_url and t.parent_id:
                    by_parent.setdefault(t.parent_id, []).append(t)
            pending = list(by_parent.get(root_id, []))
            seen: set[str] = set()
            while pending:
                child = pending.pop(0)
                if child.id in seen:
                    continue
                seen.add(child.id)
                pending.extend(by_parent.get(child.id, []))
                try:
                    child_page = await self._page(root_id, frame_id=child.id)
                    child_state = await self._inject_into_page(script, child_page)
                    frame_states.append({"id": child.id, "ok": True, **child_state})
                except Exception as e:
                    frame_states.append({"id": child.id, "ok": False, "error": str(e)})
        except Exception as e:
            print(f"[mini] enumerate iframe targets failed: {e}")
        state["frames"] = frame_states
        state["frame_count"] = len([f for f in frame_states if f.get("ok")])
        return state

    async def inject_all(self, script: str) -> list[dict[str, Any]]:
        """注入所有可操作标签页；单个受限页面失败不影响其他页。"""
        tabs = await self.list_tabs()
        out: list[dict[str, Any]] = []
        for tab in tabs:
            try:
                state = await self.inject_mini(script, tab["id"])
                out.append({"id": tab["id"], "ok": True, **state})
            except Exception as e:
                out.append({"id": tab["id"], "ok": False, "error": str(e)})
        return out

    async def navigate(self, url: str, target_id: str = "") -> None:
        page = await self._page(target_id)
        await page.navigate(url)

    async def evaluate(self, expression: str, target_id: str = "", url: str = "", frame_id: str = "") -> Any:
        page = await self._page(target_id, url, frame_id=frame_id)
        return await page.evaluate(expression)

    async def upload_file(
        self,
        *,
        selector: str,
        file_path: str,
        target_id: str = "",
        frame_id: str = "",
    ) -> dict[str, Any]:
        """把本地文件塞进网页的文件上传框（CDP DOM.setFileInputFiles）。

        selector 可以是 <input type=file> 本身，也可以是包着它的按钮/标签：
        页面里会向下、向上各找一层 input[type=file]。
        """
        page = await self._page(target_id, frame_id=frame_id)
        expr = (
            "(function(){var el=document.querySelector(" + json.dumps(selector) + ");"
            "if(!el) return null;"
            "if(el.tagName==='INPUT'&&(el.type||'').toLowerCase()==='file') return el;"
            "var inner=el.querySelector?el.querySelector('input[type=file]'):null;"
            "if(inner) return inner;"
            "for(var p=el;p&&p!==document.body;p=p.parentElement){"
            "var m=p.querySelector?p.querySelector('input[type=file]'):null;if(m) return m;}"
            "return null;})()"
        )
        res = await page.send(
            "Runtime.evaluate",
            expression=expr,
            returnByValue=False,
            awaitPromise=False,
            userGesture=True,
        )
        obj = ((res.get("result") or {})).get("objectId")
        if not obj:
            raise CDPError("这个元素附近没有文件上传框")
        await page.send("DOM.setFileInputFiles", files=[file_path], objectId=obj)
        return {"ok": True, "file": file_path}

    async def execute_action(
        self,
        *,
        action: str,
        selector: str = "",
        target_id: str = "",
        url: str = "",
        value: str = "",
        clear_first: bool = True,
        frame_id: str = "",
    ) -> dict[str, Any]:
        """在站外页面执行一次「点击 / 输入 / 选中」。

        不使用 element.click() 作为唯一手段：先滚动到元素，再用 CDP 可信鼠标
        点击元素中心，确保 React/Vue 的事件代理、链接跳转、文件按钮都能收到。
        """
        page = await self._page(target_id, url, frame_id=frame_id)
        if not selector:
            raise CDPError("缺少元素 selector")
        expression = f"""
(function(){{
  var el = null;
  try {{ el = document.querySelector({json.dumps(selector)}); }} catch (e) {{}}
  if (!el) return {{ok:false, error:'找不到元素：' + {json.dumps(selector)}}};
  try {{ el.scrollIntoView({{block:'center', inline:'center', behavior:'instant'}}); }} catch (e) {{}}
  var r = el.getBoundingClientRect();
  if (!r || (r.width === 0 && r.height === 0)) {{
    return {{ok:false, error:'元素不可见（可能在折叠区域或 iframe 内）', tag:el.tagName}};
  }}
  return {{
    ok:true, tag:el.tagName,
    x:r.left + r.width / 2, y:r.top + r.height / 2,
    value: el.value || '', text:(el.innerText || '').slice(0,120)
  }};
}})()
"""
        info = await page.evaluate(expression)
        if not isinstance(info, dict) or not info.get("ok"):
            raise CDPError((info or {}).get("error") or "无法定位目标元素")

        if action == "click":
            await page.mouse_click(float(info["x"]), float(info["y"]))
            return {"ok": True, "action": "click", "tag": info.get("tag"), "x": info["x"], "y": info["y"]}

        if action in ("check", "read"):
            # 审查模式：只读取当前值/文本，不点击、不聚焦、不写入
            current = await page.evaluate(
                f"""
(function(){{
  var el = document.querySelector({json.dumps(selector)});
  if (!el) return {{ok:false, error:'找不到元素'}};
  var value = '';
  try {{
    if (el.tagName === 'SELECT') {{
      value = el.options && el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : el.value;
    }} else if ('value' in el && String(el.value || '').length) {{
      value = el.value;
    }} else {{
      value = el.innerText || el.textContent || '';
    }}
  }} catch (e) {{ value = ''; }}
  return {{ok:true, value:String(value || '').trim(), text:String(value || '').trim(), tag:el.tagName}};
}})()
"""
            )
            if not isinstance(current, dict) or not current.get("ok"):
                raise CDPError((current or {}).get("error") or "读取检查目标失败")
            return {"ok": True, "action": "check", **current}

        if action in ("input", "fill"):
            tag = str(info.get("tag") or "").upper()
            if tag == "SELECT":
                selected = await page.evaluate(
                    f"""
(function(){{
  var el = document.querySelector({json.dumps(selector)});
  if (!el) return {{ok:false, error:'找不到下拉框'}};
  var wanted = {json.dumps(value)};
  var opts = [].slice.call(el.options || []);
  function norm(s) {{ return String(s == null ? '' : s).trim().toLowerCase(); }}
  var hit = opts.find(function(o){{ return norm(o.value) === norm(wanted); }})
         || opts.find(function(o){{ return norm(o.text) === norm(wanted); }})
         || opts.find(function(o){{ return norm(o.text).indexOf(norm(wanted)) >= 0 && norm(wanted).length > 0; }});
  if (!hit) return {{ok:false, error:'下拉框没有匹配选项：' + wanted, options:opts.map(function(o){{return o.text;}}).slice(0,30)}};
  el.value = hit.value;
  el.dispatchEvent(new Event('input', {{bubbles:true}}));
  el.dispatchEvent(new Event('change', {{bubbles:true}}));
  return {{ok:true, value:hit.value, text:hit.text}};
}})()
"""
                )
                if not isinstance(selected, dict) or not selected.get("ok"):
                    raise CDPError((selected or {}).get("error") or "下拉选项匹配失败")
                return {"ok": True, "action": "input", "value": value, "selected": selected, "tag": tag}
            # 先聚焦并清空旧值，再走 CDP 的 IME 插入，受控组件才会触发 input/change。
            await page.evaluate(
                f"""
(function(){{
  var el = document.querySelector({json.dumps(selector)});
  if (!el) return false;
  el.focus();
  if ({'true' if clear_first else 'false'}) {{
    try {{
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', {{bubbles:true}}));
      el.dispatchEvent(new Event('change', {{bubbles:true}}));
    }} catch(e) {{}}
  }}
  return true;
}})()
"""
            )
            # Ctrl+A + Delete 清掉 contenteditable / 特殊输入框的残留
            if clear_first:
                try:
                    await page.press_key("a", modifiers=2)  # Ctrl
                    await page.press_key("Delete")
                except Exception:
                    pass
            await page.insert_text(value)
            await page.evaluate(
                f"""
(function(){{
  var el = document.querySelector({json.dumps(selector)});
  if (!el) return;
  el.dispatchEvent(new Event('input', {{bubbles:true}}));
  el.dispatchEvent(new Event('change', {{bubbles:true}}));
  try {{ el.blur(); }} catch(e) {{}}
}})()
"""
            )
            return {"ok": True, "action": "input", "value": value, "tag": info.get("tag")}

        # pick：只高亮/返回元素信息，不改变页面
        return {"ok": True, "action": "pick", "tag": info.get("tag"), "text": info.get("text", "")}

    async def close(self) -> None:
        for page in self._pages.values():
            try:
                await page.aclose()
            except Exception:
                pass
        self._pages.clear()


_chrome: MiniChrome | None = None
_chrome_lock = asyncio.Lock()


async def get_chrome(cdp_url: str = "") -> MiniChrome:
    global _chrome
    # 未显式传 cdp_url 时，以环境变量为准（主进程注入的 CINSIDE_PLUGIN_CDP_URL）。
    # 单例若锁死在一个旧端口上，dev/正式切换或后端重启后就会一直连错端口。
    effective = (cdp_url or DEFAULT_CDP_URL).rstrip("/")
    async with _chrome_lock:
        if _chrome is None:
            _chrome = MiniChrome(effective)
        elif effective != _chrome.cdp_url:
            await _chrome.close()
            _chrome = MiniChrome(effective)
        return _chrome


# ============ 站外 mini 注入脚本 ============
# 注入到受控 Chrome 页面里：右键任意元素弹「点击 / 输入 / 选中」菜单，
# 选择后经 window.__cinsideMiniPost 回传（由 CDP 桥接转发到 mini 窗口）。

MINI_INJECT_SCRIPT = r"""
(function () {
  // V3：新增「选中此元素 → 框选」。旧页面已装过 V2 时不能直接 return，
  // 否则不刷新网页就永远没有新菜单；让新版 contextmenu 再注册一次，
  // 新菜单会移除旧菜单，同一事件的旧监听不会 stopImmediatePropagation。
  var MINI_SCRIPT_VERSION = 7;
  if (window.__cinsideMiniInstalledV2 && window.__cinsideMiniScriptVersion === MINI_SCRIPT_VERSION) return;
  window.__cinsideMiniInstalledV2 = true;
  // V5 及更早版本检查 ArmedV2；升级时关闭它们，避免新旧两份菜单叠加。
  window.__cinsideMiniArmedV2 = false;
  window.__cinsideMiniArmedV6 = true;
  window.__cinsideMiniScriptVersion = MINI_SCRIPT_VERSION;
  window.__cinsideMiniArmed = false; // 停用更旧版脚本的 contextmenu handler
  // 录入 / 审查模式：由 mini 侧广播同步，切换后所有标签页保持一致
  var miniMode = window.__cinsideMiniMode || 'entry';
  window.__cinsideMiniSetMode = function (m) {
    miniMode = (m === 'review') ? 'review' : 'entry';
    window.__cinsideMiniMode = miniMode;
  };

  // 消息回传：单参数拼接成 '[cinside-mini]{...}'，
  // 后端 CDP 的 Runtime.consoleAPICalled 直接取 args[0].value 即可拿到完整 JSON。
  // （早期写成 console.log('[cinside-mini]', json) 两个参数，CDP 只读第一个参数，
  //   JSON 全丢——这就是「右键选了没反应」的根因。）
  window.__cinsideMiniPost = function (payload) {
    try {
      payload = payload || {};
      // 每次菜单选择一个事件 id。重复监听/重复注入只会重复上报同一个 id，
      // 后端可据此去重；连续两次对同一元素的真实操作仍有不同 id，不会被误吞。
      payload.event_id = 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      payload.page_url = location.href;
      // 子框架自己的 URL；iframe target 刷新后可按它重新定位。
      payload.frame_url = location.href;
      console.log('[cinside-mini]' + JSON.stringify(payload));
    } catch (e) {}
  };

  function isInputEl(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.nodeName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (el.isContentEditable) return true;
    var role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    if (role === 'textbox' || role === 'combobox' || role === 'searchbox' || role === 'spinbutton') return true;
    return false;
  }

  function resolveInputEl(el) {
    if (!el || el.nodeType !== 1) return el;
    if (isInputEl(el)) return el;
    try {
      var closest = el.closest && el.closest(
        'input,textarea,select,[contenteditable=""],[contenteditable="true"],' +
        '[role="textbox"],[role="combobox"],[role="searchbox"],[role="spinbutton"]'
      );
      return closest || el;
    } catch (e) { return el; }
  }

  function getLabel(el) {
    if (!el) return '';
    var txt = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title'))) || '';
    if (txt) return String(txt).trim().slice(0, 60);
    var t = (el.innerText || el.value || '').trim();
    return t ? t.slice(0, 60) : (el.nodeName || '').toLowerCase();
  }

  function buildSelector(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    var path = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 8) {
      var part = cur.nodeName.toLowerCase();
      if (cur.id) { path.unshift('#' + CSS.escape(cur.id)); break; }
      var parent = cur.parentElement;
      if (parent) {
        var idx = Array.prototype.indexOf.call(parent.children, cur) + 1;
        part += ':nth-child(' + idx + ')';
      }
      path.unshift(part);
      cur = parent;
      depth++;
    }
    return path.join(' > ');
  }

  // 找右键元素附近（自身 / 内部 / 往上 3 层 / 相邻）的文件上传框
  function nearbyFileInput(el) {
    try {
      if (!el || el.nodeType !== 1) return null;
      if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'file') return el;
      var inner = el.querySelector && el.querySelector('input[type=file]');
      if (inner) return inner;
      var cur = el;
      for (var i = 0; i < 3 && cur; i++) {
        cur = cur.parentElement;
        if (!cur) break;
        var m = cur.querySelector && cur.querySelector('input[type=file]');
        if (m) return m;
        var sib = cur.previousElementSibling || cur.nextElementSibling;
        if (sib && sib.tagName === 'INPUT' && (sib.type || '').toLowerCase() === 'file') return sib;
      }
    } catch (e) {}
    return null;
  }

  // ============ 左键拖框多选：选中此元素 → 行内「框选」 ============
  // 独立覆盖层只在框选期间存在；候选阶段每个元素有编号高光，点编号才回传 pick。
  function installMiniMarquee() {
    if (window.__cinsideStartMarquee) return;
    var layer = null;
    var dragBox = null;
    var tip = null;
    var dragging = false;
    var startX = 0, startY = 0;
    var candidates = [];

    function removeLayer() {
      if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
      layer = null; dragBox = null; tip = null; dragging = false; candidates = [];
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', cancel, true);
      window.removeEventListener('scroll', cancel, true);
    }
    function cancel() { removeLayer(); }
    function onKeyDown(e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    }
    function updateTip(text) { if (tip) tip.textContent = text; }

    function start() {
      removeLayer();
      candidates = [];
      layer = document.createElement('div');
      layer.id = 'cinside-mini-marquee-layer';
      layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;' +
        'background:transparent;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;';
      tip = document.createElement('div');
      tip.style.cssText = 'position:fixed;left:50%;top:14px;transform:translateX(-50%);' +
        'padding:7px 12px;border-radius:8px;background:rgba(49,46,129,.96);color:#fff;' +
        'font-size:12px;line-height:1.4;box-shadow:0 6px 20px rgba(49,46,129,.28);' +
        'pointer-events:auto;white-space:nowrap;user-select:none;';
      tip.textContent = '左键长按拖框选择元素 · Esc 取消';
      layer.appendChild(tip);
      dragBox = document.createElement('div');
      dragBox.style.cssText = 'position:fixed;display:none;border:1.5px solid #6366f1;' +
        'background:rgba(99,102,241,.10);box-shadow:0 0 0 1px rgba(255,255,255,.7) inset;' +
        'pointer-events:none;border-radius:3px;';
      layer.appendChild(dragBox);
      layer.addEventListener('pointerdown', onPointerDown, true);
      layer.addEventListener('pointermove', onPointerMove, true);
      layer.addEventListener('pointerup', onPointerUp, true);
      layer.addEventListener('pointercancel', cancel, true);
      layer.addEventListener('contextmenu', function (e) { e.preventDefault(); e.stopPropagation(); cancel(); }, true);
      document.body.appendChild(layer);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', cancel, true);
      window.addEventListener('scroll', cancel, true);
      return true;
    }

    function onPointerDown(e) {
      if (e.button !== 0) return;
      // 候选阶段点击高亮框/编号是确认选择，不再启动新一轮拖框。
      if (candidates.length) return;
      e.preventDefault(); e.stopPropagation();
      dragging = true; startX = e.clientX; startY = e.clientY;
      dragBox.style.display = 'block';
      dragBox.style.left = startX + 'px'; dragBox.style.top = startY + 'px';
      dragBox.style.width = '0px'; dragBox.style.height = '0px';
      try { layer.setPointerCapture(e.pointerId); } catch (_) {}
    }
    function onPointerMove(e) {
      if (!dragging) return;
      e.preventDefault(); e.stopPropagation();
      var x = Math.min(startX, e.clientX), y = Math.min(startY, e.clientY);
      var w = Math.abs(e.clientX - startX), h = Math.abs(e.clientY - startY);
      dragBox.style.left = x + 'px'; dragBox.style.top = y + 'px';
      dragBox.style.width = w + 'px'; dragBox.style.height = h + 'px';
    }
    function onPointerUp(e) {
      if (!dragging) return;
      e.preventDefault(); e.stopPropagation();
      dragging = false;
      var x = Math.min(startX, e.clientX), y = Math.min(startY, e.clientY);
      var w = Math.abs(e.clientX - startX), h = Math.abs(e.clientY - startY);
      if (w < 8 || h < 8) {
        dragBox.style.display = 'none';
        updateTip('框选范围太小，请重新拖框 · Esc 取消');
        return;
      }
      collectCandidates(x, y, w, h);
    }

    function collectCandidates(x, y, w, h) {
      var right = x + w, bottom = y + h;
      var all = document.querySelectorAll('body *');
      var found = [];
      var vw = window.innerWidth || document.documentElement.clientWidth;
      var vh = window.innerHeight || document.documentElement.clientHeight;
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (!el || el === layer || (el.closest && el.closest('#cinside-mini-marquee-layer'))) continue;
        var tag = (el.nodeName || '').toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'link' || tag === 'meta' || tag === 'noscript') continue;
        var r = el.getBoundingClientRect();
        if (!r || r.width < 3 || r.height < 3 || r.bottom < y || r.top > bottom || r.right < x || r.left > right) continue;
        var style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
        var ix = Math.max(0, Math.min(r.right, right) - Math.max(r.left, x));
        var iy = Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, y));
        if (ix * iy <= 0) continue;
        var area = r.width * r.height;
        var centerInside = r.left + r.width / 2 >= x && r.left + r.width / 2 <= right &&
          r.top + r.height / 2 >= y && r.top + r.height / 2 <= bottom;
        if (!centerInside && (ix * iy) / area < 0.18) continue;
        // HTML/body 和几乎覆盖整个视口的大容器不参与候选，避免第一个编号永远是整页。
        if (tag === 'html' || tag === 'body' || area > vw * vh * 0.82) continue;
        found.push({ el: el, rect: r, area: area });
      }
      found.sort(function (a, b) { return a.area - b.area; });
      // 极端密集页面仍保留可操作性；优先较小、较具体的元素，最多 30 个编号。
      candidates = found.slice(0, 30);
      if (!candidates.length) {
        updateTip('框内没有可选元素，请重新拖框 · Esc 取消');
        dragBox.style.display = 'none';
        return;
      }
      dragBox.style.display = 'none';
      layer.style.pointerEvents = 'none';
      if (candidates.length === 1) { chooseCandidate(0); return; }
      updateTip('发现 ' + candidates.length + ' 个元素，点击编号确认 · Esc 取消');
      candidates.forEach(function (c, idx) { renderCandidate(c, idx); });
    }

    function renderCandidate(c, idx) {
      var r = c.rect;
      var frame = document.createElement('div');
      frame.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;' +
        'width:' + Math.max(2, r.width) + 'px;height:' + Math.max(2, r.height) + 'px;' +
        'border:1.5px solid rgba(99,102,241,.95);border-radius:3px;' +
        'background:rgba(99,102,241,.055);box-shadow:0 0 0 1px rgba(255,255,255,.75) inset;' +
        'pointer-events:auto;cursor:pointer;box-sizing:border-box;';
      frame.title = '选择第 ' + (idx + 1) + ' 个元素';
      frame.onclick = function (e) { e.preventDefault(); e.stopPropagation(); chooseCandidate(idx); };
      var num = document.createElement('button');
      num.type = 'button';
      num.textContent = String(idx + 1);
      num.title = '选择第 ' + (idx + 1) + ' 个元素';
      num.style.cssText = 'position:fixed;left:' + Math.max(2, r.left + 2) + 'px;top:' + Math.max(2, r.top + 2) + 'px;' +
        'min-width:18px;height:18px;padding:0 4px;border:none;border-radius:5px;' +
        'background:#4f46e5;color:#fff;font:700 11px/18px system-ui,sans-serif;cursor:pointer;' +
        'pointer-events:auto;box-shadow:0 2px 7px rgba(49,46,129,.35);z-index:2;';
      num.onmouseenter = function () { frame.style.background = 'rgba(99,102,241,.16)'; };
      num.onmouseleave = function () { frame.style.background = 'rgba(99,102,241,.055)'; };
      num.onclick = function (e) { e.preventDefault(); e.stopPropagation(); chooseCandidate(idx); };
      layer.appendChild(frame); layer.appendChild(num);
    }

    function chooseCandidate(idx) {
      var c = candidates[idx];
      if (!c || !c.el) return;
      var el = c.el;
      var payload = {
        kind: 'mini-action', action: 'pick', selector: buildSelector(el),
        label: getLabel(el), tag: (el.nodeName || '').toLowerCase(),
        value: el.value || el.innerText || '', source: 'marquee',
      };
      removeLayer();
      window.__cinsideMiniPost(payload);
    }

    window.__cinsideStartMarquee = start;
    window.__cinsideCancelMarquee = cancel;
  }
  installMiniMarquee();

  var menu = null;
  function removeMenu() {
    if (menu && menu.parentNode) menu.parentNode.removeChild(menu);
    menu = null;
    var sm = document.getElementById('cinside-mini-submenu');
    if (sm && sm.parentNode) sm.parentNode.removeChild(sm);
  }

  function showMenu(e, el) {
    removeMenu();
    // 清掉旧版本脚本可能留在页面上的同名菜单。
    Array.prototype.forEach.call(document.querySelectorAll('#cinside-mini-menu'), function (old) {
      if (old !== menu && old.parentNode) old.parentNode.removeChild(old);
    });
    var selector = buildSelector(el);
    var tag = el.nodeName.toLowerCase();
    var isBtn = tag === 'button' || tag === 'a' || (el.closest && el.closest('button, a'));
    var isInput = isInputEl(el);

    menu = document.createElement('div');
    menu.id = 'cinside-mini-menu';
    menu.style.cssText = 'position:fixed;z-index:2147483647;background:#fff;border:1px solid #e2e8f0;' +
      'border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:4px 0;min-width:180px;' +
      'font-size:13px;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;';
    menu.style.left = e.clientX + 'px';
    menu.style.top = e.clientY + 'px';

    // 顶部不再显示图标与“CINSIDEmini · 输入框”，改为「录入 / 审查」分段开关
    var reviewMode = (window.__cinsideMiniMode === 'review');
    var title = document.createElement('div');
    title.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:2px;' +
      'padding:4px;margin:0 4px 5px;border-bottom:1px solid #eef2ff;';
    var segWrap = document.createElement('div');
    segWrap.style.cssText = 'display:flex;flex:1;gap:2px;background:#f1f5f9;border-radius:8px;padding:2px;';
    function addSeg(text, value) {
      var seg = document.createElement('div');
      var active = (value === 'review') === reviewMode;
      seg.textContent = text;
      seg.style.cssText = 'flex:1;text-align:center;padding:5px 0;font-size:11px;font-weight:600;' +
        'border-radius:6px;cursor:pointer;transition:all .15s;' +
        (active ? 'background:#fff;color:#4f46e5;box-shadow:0 1px 3px rgba(15,23,42,.10);'
                : 'color:#94a3b8;');
      seg.onmouseenter = function () { if (!((value === 'review') === reviewMode)) seg.style.color = '#6366f1'; };
      seg.onmouseleave = function () { if (!((value === 'review') === reviewMode)) seg.style.color = '#94a3b8'; };
      seg.onclick = function (ev) {
        ev.stopPropagation();
        window.__cinsideMiniMode = value;
        if (typeof window.__cinsideMiniSetMode === 'function') window.__cinsideMiniSetMode(value);
        try { localStorage.setItem('cinside-mini-mode', value); } catch (_) {}
        window.__cinsideMiniPost({ kind: 'mini-mode', mode: value });
        removeMenu();
      };
      segWrap.appendChild(seg);
    }
    addSeg('录入', 'entry');
    addSeg('审查', 'review');
    title.appendChild(segWrap);
    menu.appendChild(title);

    var ICONS = {
      input: '<path d="M5 4h1a3 3 0 0 1 3 3 3 3 0 0 1 3-3h1"/>' +
        '<path d="M13 20h-1a3 3 0 0 1-3-3 3 3 0 0 1-3 3H5"/>' +
        '<path d="M5 16H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h1"/>' +
        '<path d="M13 8h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7"/><path d="M9 7v10"/>',
      click: '<path d="m9 9 5 12 1.8-5.2L21 14Z"/><path d="M7.2 2.2 8 5.1"/>' +
        '<path d="m5.1 8-2.9-.8"/><path d="M14 4.1 12 6"/><path d="m6 12-1.9 2"/>',
      pick: '<circle cx="12" cy="12" r="10"/><line x1="22" x2="18" y1="12" y2="12"/>' +
        '<line x1="6" x2="2" y1="12" y2="12"/><line x1="12" x2="12" y1="6" y2="2"/>' +
        '<line x1="12" x2="12" y1="22" y2="18"/>',
      upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>' +
        '<polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>'
    };

    function addItem(text, icon, primary, fn) {
      var it = document.createElement('div');
      it.style.cssText = 'padding:7px 12px;cursor:pointer;display:flex;align-items:center;gap:9px;' +
        'border-radius:7px;margin:1px 4px;transition:background .12s;' +
        (primary ? 'color:#4f46e5;font-weight:600;' : 'color:#334155;');
      var iconWrap = document.createElement('span');
      iconWrap.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;' +
        'width:18px;height:18px;flex:none;color:' + (primary ? '#6366f1' : '#94a3b8') + ';';
      iconWrap.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" ' +
        'stroke="currentColor" stroke-width="1.9" stroke-linecap="round" ' +
        'stroke-linejoin="round">' + ICONS[icon] + '</svg>';
      var label = document.createElement('span');
      label.textContent = text;
      it.appendChild(iconWrap);
      it.appendChild(label);
      it.onmouseenter = function () {
        it.style.background = primary ? '#eef2ff' : '#f8fafc';
        iconWrap.style.color = '#6366f1';
      };
      it.onmouseleave = function () {
        it.style.background = '';
        iconWrap.style.color = primary ? '#6366f1' : '#94a3b8';
      };
      it.onclick = function () { removeMenu(); fn(); };
      menu.appendChild(it);
      return it;
    }

    // 来源子菜单：EXCEL 列 与 网页元素（选中此元素）两栏，输入与上传文件共用。
    // opts = { excelHeader, webHeader, emptyWeb, emptyExcel, onPick(isWeb, item) }
    function attachSourcePicker(item, opts) {
      var sourceKind = 'excel';
      var sourceToggle = document.createElement('span');
      sourceToggle.style.cssText = 'margin-left:auto;display:flex;flex:none;gap:2px;background:#f1f5f9;' +
        'border-radius:6px;padding:2px;';
      function setSource(kind) {
        sourceKind = kind;
        Array.prototype.forEach.call(sourceToggle.children, function (b) {
          var on = b.dataset.kind === kind;
          b.style.background = on ? '#fff' : 'transparent';
          b.style.color = on ? '#4f46e5' : '#94a3b8';
          b.style.boxShadow = on ? '0 1px 2px rgba(15,23,42,.10)' : 'none';
        });
      }
      ['EXCEL', '网页'].forEach(function (text) {
        var kind = text === 'EXCEL' ? 'excel' : 'web';
        var b = document.createElement('span');
        b.dataset.kind = kind;
        b.textContent = text;
        b.style.cssText = 'padding:2px 6px;font-size:9px;font-weight:700;border-radius:4px;cursor:pointer;';
        b.onclick = function (ev) { ev.stopPropagation(); setSource(kind); };
        // 悬停切换来源并立即展开对应列表，不必先点一下再移到主行。
        b.onmouseenter = function (ev) {
          ev.stopPropagation();
          setSource(kind);
          if (typeof item.__showMiniSources === 'function') item.__showMiniSources(true);
        };
        sourceToggle.appendChild(b);
      });
      setSource('excel');
      item.appendChild(sourceToggle);

      var origEnter = item.onmouseenter;
      var origLeave = item.onmouseleave;
      function removeSub() {
        var sm = document.getElementById('cinside-mini-submenu');
        if (sm && sm.parentNode) sm.parentNode.removeChild(sm);
      }
      item.__showMiniSources = function (force) {
        if (origEnter) origEnter();
        var isWeb = sourceKind === 'web';
        var items = isWeb ? (window.__cinsideMiniPickedEls || []) : (window.__cinsideMiniExcelCols || []);
        if (!items.length && !force) return;
        removeSub();
        var sub = document.createElement('div');
        sub.id = 'cinside-mini-submenu';
        sub.style.cssText = 'position:fixed;z-index:2147483647;background:#fff;border:1px solid #e2e8f0;' +
          'border-radius:10px;box-shadow:0 8px 24px rgba(15,23,42,.14);padding:4px;min-width:160px;max-width:280px;';
        var sh = document.createElement('div');
        sh.textContent = isWeb ? opts.webHeader : opts.excelHeader;
        sh.style.cssText = 'font-size:10px;color:#94a3b8;padding:5px 10px;font-weight:600;';
        sub.appendChild(sh);
        if (!items.length) {
          var empty = document.createElement('div');
          empty.textContent = isWeb ? opts.emptyWeb : opts.emptyExcel;
          empty.style.cssText = 'padding:7px 10px;font-size:11px;color:#94a3b8;white-space:nowrap;';
          sub.appendChild(empty);
        }
        items.forEach(function (c) {
          var ci = document.createElement('div');
          var mainText = isWeb
            ? (c.label || c.selector || '网页元素')
            : (c.col + ' · ' + (c.name || ''));
          ci.textContent = mainText;
          ci.title = c.selector || '';
          ci.style.cssText = 'padding:6px 10px;font-size:11px;color:#334155;cursor:pointer;' +
            'border-radius:6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
          ci.onmouseenter = function () { ci.style.background = '#eef2ff'; ci.style.color = '#4f46e5'; };
          ci.onmouseleave = function () { ci.style.background = ''; ci.style.color = '#334155'; };
          ci.onclick = function (ev) {
            ev.stopPropagation();
            removeMenu();
            opts.onPick(isWeb, c);
          };
          sub.appendChild(ci);
        });
        document.body.appendChild(sub);
        var ir = item.getBoundingClientRect();
        var sr = sub.getBoundingClientRect();
        var left = ir.right + 4;
        if (left + sr.width > window.innerWidth) left = ir.left - sr.width - 4;
        sub.style.left = left + 'px';
        sub.style.top = Math.max(8, Math.min(ir.top, window.innerHeight - sr.height - 8)) + 'px';
        sub.onmouseleave = function () {
          setTimeout(function () {
            var sm = document.getElementById('cinside-mini-submenu');
            if (sm && !sm.matches(':hover') && !item.matches(':hover')) removeSub();
          }, 160);
        };
      };
      item.onmouseenter = item.__showMiniSources;
      item.onmouseleave = function () {
        if (origLeave) origLeave();
        setTimeout(function () {
          var sm = document.getElementById('cinside-mini-submenu');
          if (sm && !sm.matches(':hover') && !item.matches(':hover')) removeSub();
        }, 200);
      };
    }

    if (isInput) {
      var inputItem = addItem(reviewMode ? '检查' : '输入', 'input', true, function () {
        window.__cinsideMiniPost({ kind: 'mini-input', selector: selector, label: getLabel(el), mode: reviewMode ? 'review' : 'entry' });
      });
      attachSourcePicker(inputItem, {
        excelHeader: reviewMode ? '选择 Excel 列作为期望值' : '选择 Excel 列作为输入值',
        webHeader: '选择网页元素作为来源',
        emptyWeb: '暂无；先在网页右键「选中此元素」',
        emptyExcel: '暂无；请先在文件页选择 Excel',
        onPick: function (isWeb, c) {
          if (isWeb) {
            window.__cinsideMiniPost({
              kind: 'mini-input', selector: selector, label: getLabel(el),
              mode: reviewMode ? 'review' : 'entry',
              source: 'web', web_selector: c.selector || '', web_label: c.label || '',
              web_value: c.value || '', web_target_id: c.target_id || '',
              web_frame_id: c.frame_id || '', web_frame_url: c.frame_url || '',
            });
          } else {
            window.__cinsideMiniPost({
              kind: 'mini-input', selector: selector, label: getLabel(el),
              mode: reviewMode ? 'review' : 'entry',
              excel_col: c.col, excel_col_name: c.name || '',
            });
          }
        },
      });
    }

    addItem(isBtn ? '点击此按钮' : '点击此处', 'click', false, function () {
      window.__cinsideMiniPost({
        kind: 'mini-action', action: 'click', selector: selector,
        label: getLabel(el), tag: tag, value: el.value || '',
      });
    });
    var pickItem = addItem('选中此元素', 'pick', false, function () {
      window.__cinsideMiniPost({
        kind: 'mini-action', action: 'pick', selector: selector,
        label: getLabel(el), tag: tag, value: el.value || el.innerText || '',
      });
    });
    // 行内「框选」：普通点击整行仍是单击拾取；点这个小按钮才进入左键拖框。
    var marqueeBtn = document.createElement('button');
    marqueeBtn.type = 'button';
    marqueeBtn.textContent = '框选';
    marqueeBtn.title = '长按鼠标左键拖过一片区域，再从候选元素中选择';
    marqueeBtn.style.cssText = 'margin-left:auto;flex:none;border:1px solid #c7d2fe;background:#eef2ff;' +
      'color:#4f46e5;font:700 10px/18px system-ui,sans-serif;padding:0 7px;border-radius:5px;cursor:pointer;';
    marqueeBtn.onmouseenter = function () { marqueeBtn.style.background = '#e0e7ff'; };
    marqueeBtn.onmouseleave = function () { marqueeBtn.style.background = '#eef2ff'; };
    marqueeBtn.onclick = function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      removeMenu();
      if (typeof window.__cinsideStartMarquee === 'function') window.__cinsideStartMarquee();
    };
    pickItem.appendChild(marqueeBtn);

    // 元素附近有文件上传框时（证件照/附件），多一条「上传文件」：
    // 执行时按文件页的关键词匹配到本地文件再塞进这个 input。
    var fileInput = nearbyFileInput(el);
    if (fileInput) {
      var uploadItem = addItem('上传文件', 'upload', false, function () {
        window.__cinsideMiniPost({
          kind: 'mini-upload', selector: buildSelector(fileInput),
          label: getLabel(el), tag: tag,
        });
      });
      // 悬停「上传文件」直接选文件名关键词来源：网页元素（选中此元素）或 Excel 列；
      // 不选来源直接点「上传文件」仍走侧边栏的「选择关键词来源」菜单。
      attachSourcePicker(uploadItem, {
        excelHeader: '选择 Excel 列作为文件名关键词',
        webHeader: '选择网页元素作为文件名关键词',
        emptyWeb: '暂无；先在网页右键「选中此元素」',
        emptyExcel: '暂无；请先在文件页选择 Excel',
        onPick: function (isWeb, c) {
          if (isWeb) {
            window.__cinsideMiniPost({
              kind: 'mini-upload', selector: buildSelector(fileInput),
              label: getLabel(el), tag: tag, source: 'web',
              web_selector: c.selector || '', web_label: c.label || '',
              web_target_id: c.target_id || '', web_frame_id: c.frame_id || '',
              web_frame_url: c.frame_url || '',
            });
          } else {
            window.__cinsideMiniPost({
              kind: 'mini-upload', selector: buildSelector(fileInput),
              label: getLabel(el), tag: tag, source: 'excel',
              excel_col: c.col, excel_col_name: c.name || '',
            });
          }
        },
      });
    }

    document.body.appendChild(menu);
    var rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) menu.style.left = (window.innerWidth - rect.width - 8) + 'px';
    if (rect.bottom > window.innerHeight) menu.style.top = (window.innerHeight - rect.height - 8) + 'px';

    var close = function (ev) {
      var sub = document.getElementById('cinside-mini-submenu');
      if (menu && !menu.contains(ev.target) && !(sub && sub.contains(ev.target))) {
        removeMenu();
        document.removeEventListener('pointerdown', close, true);
      }
    };
    document.addEventListener('pointerdown', close, true);
  }

  document.addEventListener('contextmenu', function (e) {
    if (!window.__cinsideMiniArmedV6) return;
    var el = e.target;
    if (!el || el.nodeType !== 1) return;
    // 菜单自身不接管
    if (menu && menu.contains(el)) return;
    el = resolveInputEl(el);
    e.preventDefault();
    e.stopPropagation();
    showMenu(e, el);
  }, true);
})();
"""


def mini_inject_script() -> str:
    return MINI_INJECT_SCRIPT


# ============ Excel 列枚举 ============

def excel_columns(path: str, sheet: str = "") -> list[dict[str, Any]]:
    """读取 Excel 表头列（列字母 + 列名），供 mini 侧边栏选择。"""
    from openpyxl import load_workbook

    src = Path(path)
    if not src.exists():
        raise FileNotFoundError(f"Excel 文件不存在：{path}")
    suffix = src.suffix.lower()
    if suffix not in (".xlsx", ".xlsm", ".csv"):
        raise ValueError(f"不支持的表格格式：{suffix}")

    if suffix == ".csv":
        import csv
        with open(src, "r", encoding="utf-8-sig", newline="") as f:
            rows = list(csv.reader(f))
        header = rows[0] if rows else []
        if not header:
            # 空白 CSV 也给 A~H 八列，方便直接选列写入
            return [{"col": _col_letter(i), "name": ""} for i in range(1, 9)]
        return [
            {"col": _col_letter(i + 1), "name": (header[i] if i < len(header) else "").strip()}
            for i in range(len(header))
        ]

    wb = load_workbook(src, read_only=True, data_only=True)
    try:
        ws = wb[sheet] if sheet and sheet in wb.sheetnames else wb[wb.sheetnames[0]]
        # 表头行：前 30 行里第一个非空行
        header_row = None
        for row in ws.iter_rows(min_row=1, max_row=min(30, ws.max_row or 1)):
            if any(c.value is not None and str(c.value).strip() != "" for c in row):
                header_row = row
                break
        if header_row is None:
            # 空白表（刚建的空 Excel）：默认给 A~H 八列，方便直接选列写入
            return [{"col": _col_letter(i), "name": ""} for i in range(1, 9)]
        out = []
        for cell in header_row:
            name = "" if cell.value is None else str(cell.value).strip()
            out.append({"col": cell.column_letter, "name": name})
        return out
    finally:
        wb.close()


def _col_letter(idx: int) -> str:
    out = ""
    idx = max(1, int(idx))
    while idx:
        idx, rem = divmod(idx - 1, 26)
        out = chr(65 + rem) + out
    return out


def create_workbook(dir_path: str, name: str = "", headers: list[str] | None = None) -> str:
    """在指定目录里新建一个空白 xlsx（重名自动加序号），返回完整路径。

    空白表没有表头，excel_columns 会按 A~H 给默认列，用户可以直接选列写入。
    """
    from openpyxl import Workbook

    root = Path(dir_path)
    if not root.exists() or not root.is_dir():
        raise FileNotFoundError(f"目录不存在：{dir_path}")
    safe = re.sub(r'[\\/:*?"<>|]', "", str(name or "")).strip() or "新表格"
    if not safe.lower().endswith(".xlsx"):
        safe += ".xlsx"
    target = root / safe
    seq = 2
    while target.exists():
        target = root / f"{Path(safe).stem}({seq}).xlsx"
        seq += 1
    wb = Workbook()
    ws = wb.active
    for idx, head in enumerate(headers or []):
        ws.cell(row=1, column=idx + 1).value = head
    wb.save(target)
    wb.close()
    return str(target)


def excel_sheets(path: str) -> list[str]:
    from openpyxl import load_workbook

    src = Path(path)
    if not src.exists():
        raise FileNotFoundError(f"Excel 文件不存在：{path}")
    if src.suffix.lower() == ".csv":
        return [src.stem[:28] or "Sheet1"]
    wb = load_workbook(src, read_only=True)
    try:
        return list(wb.sheetnames)
    finally:
        wb.close()


def excel_data(path: str, sheet: str = "", limit: int = 200) -> dict[str, Any]:
    """读取表头与前 N 条数据行。

    row_index 使用 Excel 工作表的真实行号（表头通常是第 1 行），
    这样后续按行取值不会因跳过空行/偏移而出错。
    """
    from openpyxl import load_workbook

    src = Path(path)
    if not src.exists():
        raise FileNotFoundError(f"Excel 文件不存在：{path}")
    suffix = src.suffix.lower()
    if suffix not in (".xlsx", ".xlsm", ".csv"):
        raise ValueError(f"不支持的表格格式：{suffix}")

    if suffix == ".csv":
        import csv
        with open(src, "r", encoding="utf-8-sig", newline="") as f:
            all_rows = list(csv.reader(f))
        header_idx = next((i for i, row in enumerate(all_rows) if any(str(v).strip() for v in row)), None)
        if header_idx is None:
            return {"header_row": 1, "columns": [], "rows": []}
        header = all_rows[header_idx]
        columns = [
            {"col": _col_letter(i + 1), "name": str(v or "").strip()}
            for i, v in enumerate(header)
        ]
        rows = []
        for offset, values in enumerate(all_rows[header_idx + 1:header_idx + 1 + limit]):
            if not any(str(v or "").strip() for v in values):
                continue
            excel_row = header_idx + 2 + offset
            rows.append({
                "row_index": excel_row,
                "values": {
                    columns[i]["col"]: ("" if i >= len(values) else str(values[i] or ""))
                    for i in range(len(columns))
                },
            })
        return {"header_row": header_idx + 1, "columns": columns, "rows": rows}

    wb = load_workbook(src, read_only=True, data_only=True)
    try:
        ws = wb[sheet] if sheet and sheet in wb.sheetnames else wb[wb.sheetnames[0]]
        header_row = None
        header_row_no = 1
        for no, row in enumerate(ws.iter_rows(min_row=1, max_row=min(30, ws.max_row or 1)), start=1):
            if any(c.value is not None and str(c.value).strip() != "" for c in row):
                header_row = row
                header_row_no = no
                break
        if header_row is None:
            return {"header_row": 1, "columns": [], "rows": []}
        columns = [
            {"col": cell.column_letter, "name": "" if cell.value is None else str(cell.value).strip()}
            for cell in header_row
        ]
        rows = []
        max_row = ws.max_row or header_row_no
        for no, row in enumerate(
            ws.iter_rows(min_row=header_row_no + 1, max_row=min(max_row, header_row_no + limit)),
            start=header_row_no + 1,
        ):
            values = {
                cell.column_letter: ("" if cell.value is None else str(cell.value))
                for cell in row
            }
            if not any(str(v).strip() for v in values.values()):
                continue
            rows.append({"row_index": no, "values": values})
        return {"header_row": header_row_no, "columns": columns, "rows": rows}
    finally:
        wb.close()


def excel_cell(path: str, sheet: str, col: str, row_index: int) -> str:
    """按列字母 + 真实行号读取单个单元格（输入/审查步骤执行时调用）。"""
    from openpyxl import load_workbook
    from openpyxl.utils import column_index_from_string

    src = Path(path)
    if not src.exists():
        raise FileNotFoundError(f"Excel 文件不存在：{path}")
    row_index = int(row_index)
    if row_index <= 0:
        raise ValueError("Excel 行号无效")

    if src.suffix.lower() == ".csv":
        import csv
        with open(src, "r", encoding="utf-8-sig", newline="") as f:
            rows = list(csv.reader(f))
        idx = column_index_from_string(col) - 1
        if row_index - 1 >= len(rows) or idx >= len(rows[row_index - 1]):
            return ""
        return str(rows[row_index - 1][idx] or "")

    wb = load_workbook(src, read_only=True, data_only=True)
    try:
        ws = wb[sheet] if sheet and sheet in wb.sheetnames else wb[wb.sheetnames[0]]
        value = ws.cell(row=row_index, column=column_index_from_string(col)).value
        return "" if value is None else str(value)
    finally:
        wb.close()


def excel_set_cell(path: str, sheet: str, col: str, row_index: int, value: str) -> None:
    """把网页上取到的值写回 Excel 单元格（提取步骤执行时调用），并立即落盘。"""
    from openpyxl import load_workbook
    from openpyxl.utils import column_index_from_string

    src = Path(path)
    if not src.exists():
        raise FileNotFoundError(f"Excel 文件不存在：{path}")
    row_index = int(row_index)
    if row_index <= 0:
        raise ValueError("Excel 行号无效")
    col_idx = column_index_from_string(col)
    text = "" if value is None else str(value)

    if src.suffix.lower() == ".csv":
        import csv
        with open(src, "r", encoding="utf-8-sig", newline="") as f:
            rows = list(csv.reader(f))
        while len(rows) < row_index:
            rows.append([])
        row = rows[row_index - 1]
        while len(row) < col_idx:
            row.append("")
        row[col_idx - 1] = text
        tmp = src.with_suffix(".csv.tmp")
        with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
            csv.writer(f).writerows(rows)
        os.replace(tmp, src)
        return

    wb = load_workbook(src)
    try:
        ws = wb[sheet] if sheet and sheet in wb.sheetnames else wb[wb.sheetnames[0]]
        ws.cell(row=row_index, column=col_idx).value = text
        wb.save(src)
    finally:
        wb.close()


# ============ 文件页：按关键词在目录里找文件 ============

# 允许被匹配的文件类型（护照照片、证件扫描件、文档等）
_FILE_EXTS = {
    ".pdf", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp",
    ".doc", ".docx", ".xls", ".xlsx", ".csv", ".txt", ".zip",
}


def find_files(dir_path: str, keyword: str, limit: int = 8) -> list[dict[str, Any]]:
    """在目录（含一层子目录）里按「文件名包含关键词」找文件。

    上传步骤和文件审查步骤都用它：关键词来自网页元素或 Excel 列当前行，
    例如学号 123456 → 匹配到 123456.pdf。
    """
    root = Path(dir_path)
    if not root.exists() or not root.is_dir():
        raise FileNotFoundError(f"文件目录不存在：{dir_path}")
    kw = re.sub(r"\s+", "", str(keyword or "").lower())
    if not kw:
        return []
    hits: list[tuple[int, dict[str, Any]]] = []
    root_depth = len(root.parts)
    for cur, dirs, files in os.walk(root):
        # 只扫当前目录和一层子目录，避免用户选了盘符根目录时长时间遍历
        if len(Path(cur).parts) - root_depth > 1:
            dirs[:] = []
            continue
        for name in files:
            p = Path(cur) / name
            if p.suffix.lower() not in _FILE_EXTS:
                continue
            flat = re.sub(r"\s+", "", name.lower())
            if kw not in flat:
                continue
            try:
                size = p.stat().st_size
            except OSError:
                size = 0
            # 文件名越短通常越接近目标：123.pdf 优先于 123_旧件备份.pdf
            hits.append((len(flat), {"name": name, "path": str(p), "size": size}))
    hits.sort(key=lambda x: x[0])
    return [h[1] for h in hits[: max(1, int(limit))]]
