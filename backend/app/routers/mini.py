"""CINSIDEmini API：站外轻量小应用。

端点：
  GET  /api/mini/tabs            受控 Chrome 标签页列表
  POST /api/mini/inject          向指定标签页注入 mini 右键脚本
  POST /api/mini/evaluate        在指定标签页执行 JS
  GET  /api/mini/steps           步骤列表
  POST /api/mini/steps           追加步骤
  DELETE /api/mini/steps         清空步骤
  DELETE /api/mini/steps/{step_id} 删除单条步骤
  POST /api/mini/action          在站外页面执行点击/输入
  GET  /api/mini/excel/columns   读取 Excel 表头列
  GET  /api/mini/excel/sheets    读取 Excel 工作表
  GET  /api/mini/excel/row       读取指定数据行的值
"""
from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Body, Query
from fastapi.responses import JSONResponse

from ..services import mini_service
from ..services.harness.cdp import CDPError

router = APIRouter(prefix="/api/mini", tags=["mini"])


@router.get("/tabs")
async def get_tabs(cdp_url: str = Query(default="")):
    """列出受控 Chrome 的网页标签页。"""
    try:
        chrome = await mini_service.get_chrome(cdp_url or None)
        tabs = await chrome.list_tabs()
        return {"ok": True, "tabs": tabs}
    except CDPError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"无法连接受控 Chrome：{e}"}, status_code=200)


@router.post("/tabs/open")
async def open_tab(data: dict[str, Any] = Body(...)):
    """在受控 Chrome 中新开一个标签页（供 mini 收藏夹使用）。"""
    url = str(data.get("url") or "").strip()
    if not url:
        return JSONResponse({"ok": False, "error": "url 为空"}, status_code=400)
    try:
        chrome = await mini_service.get_chrome(str(data.get("cdp_url") or ""))
        result = await chrome.new_tab(url)
        return {"ok": True, **result}
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"打开标签失败：{e}"}, status_code=200)


@router.post("/tabs/activate")
async def activate_tab(data: dict[str, Any] = Body(...)):
    """切换到受控 Chrome 里的指定标签页。"""
    target_id = str(data.get("target_id") or "")
    if not target_id:
        return JSONResponse({"ok": False, "error": "target_id 为空"}, status_code=400)
    try:
        chrome = await mini_service.get_chrome(str(data.get("cdp_url") or ""))
        return {"ok": True, **await chrome.activate_tab(target_id)}
    except CDPError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"切换标签失败：{e}"}, status_code=200)


@router.post("/inject")
async def inject(data: dict[str, Any] = Body(...)):
    """向指定标签页注入 mini 右键脚本；all=true 时注入全部标签。"""
    target_id = str(data.get("target_id") or "")
    url = str(data.get("url") or "")
    try:
        chrome = await mini_service.get_chrome(str(data.get("cdp_url") or ""))
        script = mini_service.mini_inject_script()
        if bool(data.get("all")):
            results = await chrome.inject_all(script)
            failed = [r for r in results if not r.get("ok")]
            return {"ok": not failed, "results": results, "error": failed[0].get("error") if failed else ""}
        state = await chrome.inject_mini(script, target_id, url)
        return {"ok": True, "state": state}
    except CDPError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"注入失败：{e}"}, status_code=200)


@router.post("/action")
async def run_action(data: dict[str, Any] = Body(...)):
    """在指定站外标签页执行点击 / 输入（不信任页面 JS 的 element.click）。"""
    try:
        chrome = await mini_service.get_chrome(str(data.get("cdp_url") or ""))
        result = await chrome.execute_action(
            action=str(data.get("action") or ""),
            selector=str(data.get("selector") or ""),
            target_id=str(data.get("target_id") or ""),
            url=str(data.get("url") or ""),
            value=str(data.get("value") or ""),
            clear_first=bool(data.get("clear_first", True)),
            frame_id=str(data.get("frame_id") or ""),
        )
        return {"ok": True, "result": result}
    except CDPError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"操作失败：{e}"}, status_code=200)


@router.post("/evaluate")
async def evaluate(data: dict[str, Any] = Body(...)):
    """在指定标签页执行 JS 并返回结果。"""
    expression = str(data.get("expression") or "")
    target_id = str(data.get("target_id") or "")
    url = str(data.get("url") or "")
    if not expression:
        return JSONResponse({"ok": False, "error": "expression 为空"}, status_code=400)
    try:
        chrome = await mini_service.get_chrome(str(data.get("cdp_url") or ""))
        result = await chrome.evaluate(expression, target_id, url, frame_id=str(data.get("frame_id") or ""))
        return {"ok": True, "result": result}
    except CDPError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"执行失败：{e}"}, status_code=200)


@router.get("/messages")
async def get_messages():
    """取走站外网页 mini 回传的消息（mini 窗口轮询）。"""
    return {"ok": True, "messages": await mini_service.drain_mini_messages()}


# ---------- 步骤列表 ----------

@router.get("/steps")
def get_steps():
    with mini_service._STEPS_LOCK:
        return {"steps": mini_service._load_steps()}


@router.post("/steps")
async def add_step(step: dict[str, Any] = Body(...)):
    with mini_service._STEPS_LOCK:
        steps = mini_service._load_steps()
        step_id = str(step.get("id") or "").strip() or f"step-{int(time.time() * 1000)}-{len(steps)}"
        # 同一 id 重试（网络抖动/前端重试）不能产生重复步骤
        if any(str(s.get("id")) == step_id for s in steps):
            existing = next(s for s in steps if str(s.get("id")) == step_id)
            return {"ok": True, "id": step_id, "duplicate": True, "step": existing}
        record = {
            "id": step_id,
            "action": str(step.get("action") or "pick"),
            "selector": str(step.get("selector") or ""),
            "label": str(step.get("label") or ""),
            "tag": str(step.get("tag") or ""),
            "value": str(step.get("value") or ""),
            "source": str(step.get("source") or "web"),
            "target_id": str(step.get("target_id") or ""),
            "frame_id": str(step.get("frame_id") or ""),
            "frame_url": str(step.get("frame_url") or ""),
            "url": str(step.get("url") or ""),
            "excel_path": str(step.get("excel_path") or ""),
            "excel_sheet": str(step.get("excel_sheet") or ""),
            "excel_col": str(step.get("excel_col") or ""),
            "excel_col_name": str(step.get("excel_col_name") or ""),
            # Excel 两列对比：excel_col 是期望值列，compare_col 是实际值列。
            "compare_col": str(step.get("compare_col") or ""),
            "compare_col_name": str(step.get("compare_col_name") or ""),
            "web_selector": str(step.get("web_selector") or ""),
            "web_label": str(step.get("web_label") or ""),
            "web_target_id": str(step.get("web_target_id") or ""),
            "web_frame_id": str(step.get("web_frame_id") or ""),
            "row_index": step.get("row_index"),
            "status": "pending",
            "created_at": step.get("created_at"),
        }
        steps.append(record)
        mini_service._save_steps(steps)
        return {"ok": True, "id": step_id, "step": record}


@router.patch("/steps/{step_id}")
async def update_step(step_id: str, patch: dict[str, Any] = Body(...)):
    with mini_service._STEPS_LOCK:
        steps = mini_service._load_steps()
        allowed = {
            "action", "selector", "label", "value", "target_id", "frame_id", "frame_url", "url",
            "excel_path", "excel_sheet", "excel_col", "excel_col_name",
            "compare_col", "compare_col_name",
            "web_selector", "web_label", "web_target_id", "web_frame_id",
            "keyword_source", "file_dir",
            "row_index", "status", "last_error", "last_result", "last_run_at",
        }
        found = False
        for s in steps:
            if str(s.get("id")) != step_id:
                continue
            for key in allowed:
                if key in patch:
                    s[key] = patch[key]
            found = True
            break
        if not found:
            return JSONResponse({"ok": False, "error": "步骤不存在"}, status_code=200)
        mini_service._save_steps(steps)
        return {"ok": True}


@router.delete("/steps/{step_id}")
async def delete_step(step_id: str):
    with mini_service._STEPS_LOCK:
        steps = mini_service._load_steps()
        mini_service._save_steps([s for s in steps if str(s.get("id")) != step_id])
        return {"ok": True}


@router.delete("/steps")
async def clear_steps():
    with mini_service._STEPS_LOCK:
        mini_service._save_steps([])
        return {"ok": True}


# ---------- Excel ----------

@router.get("/excel/columns")
def excel_columns(path: str = Query(default=""), sheet: str = Query(default="")):
    if not path:
        return JSONResponse({"ok": False, "error": "path 为空"}, status_code=400)
    try:
        return {"ok": True, "columns": mini_service.excel_columns(path, sheet)}
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)


@router.get("/excel/data")
def excel_data(path: str = Query(default=""), sheet: str = Query(default=""), limit: int = Query(default=200)):
    if not path:
        return JSONResponse({"ok": False, "error": "path 为空"}, status_code=400)
    try:
        data = mini_service.excel_data(path, sheet, max(1, min(int(limit), 1000)))
        return {"ok": True, **data}
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)


@router.get("/excel/cell")
def excel_cell(
    path: str = Query(default=""),
    sheet: str = Query(default=""),
    col: str = Query(default=""),
    row: int = Query(default=0),
):
    if not path or not col or row <= 0:
        return JSONResponse({"ok": False, "error": "path/col/row 不能为空"}, status_code=400)
    try:
        return {"ok": True, "value": mini_service.excel_cell(path, sheet, col, row)}
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)


@router.post("/excel/write")
def excel_write(data: dict[str, Any] = Body(...)):
    """把网页上取到的值写回 Excel 单元格（提取步骤执行时调用）。"""
    path = str(data.get("path") or "")
    col = str(data.get("col") or "")
    try:
        row = int(data.get("row") or 0)
    except (TypeError, ValueError):
        row = 0
    if not path or not col or row <= 0:
        return JSONResponse({"ok": False, "error": "path/col/row 不能为空"}, status_code=400)
    try:
        mini_service.excel_set_cell(
            path, str(data.get("sheet") or ""), col, row,
            "" if data.get("value") is None else str(data.get("value")),
        )
        return {"ok": True}
    except PermissionError:
        return JSONResponse(
            {"ok": False, "error": "写入失败：文件正被 Excel 打开，请关闭后重试（执行完再打开查看）"},
            status_code=200,
        )
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"写入 Excel 失败：{e}"}, status_code=200)


@router.post("/excel/new")
def excel_new(data: dict[str, Any] = Body(...)):
    """在文件目录里新建一个空白 Excel（重名自动加序号）。"""
    from pathlib import Path as _Path

    dir_path = str(data.get("dir") or "")
    if not dir_path:
        return JSONResponse({"ok": False, "error": "dir 为空"}, status_code=400)
    try:
        path = mini_service.create_workbook(
            dir_path,
            str(data.get("name") or ""),
            data.get("headers") if isinstance(data.get("headers"), list) else None,
        )
        return {"ok": True, "path": path, "name": _Path(path).name}
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"新建 Excel 失败：{e}"}, status_code=200)


@router.get("/files/find")
def find_files(
    dir_path: str = Query(default="", alias="dir"),
    keyword: str = Query(default=""),
    limit: int = Query(default=8),
):
    """文件页：在指定目录里按文件名包含关键词找文件（上传 / 文件审查步骤用）。"""
    if not dir_path:
        return JSONResponse({"ok": False, "error": "dir 为空"}, status_code=400)
    try:
        files = mini_service.find_files(dir_path, keyword, max(1, min(int(limit), 50)))
        return {"ok": True, "files": files, "count": len(files)}
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)


@router.post("/upload")
async def upload_file(data: dict[str, Any] = Body(...)):
    """把本地文件塞进网页的文件上传框。"""
    file_path = str(data.get("file") or "")
    selector = str(data.get("selector") or "")
    if not file_path or not selector:
        return JSONResponse({"ok": False, "error": "file/selector 不能为空"}, status_code=400)
    try:
        from pathlib import Path as _Path
        if not _Path(file_path).is_file():
            return JSONResponse({"ok": False, "error": f"本地文件不存在：{file_path}"}, status_code=200)
        chrome = await mini_service.get_chrome(str(data.get("cdp_url") or ""))
        return {
            "ok": True,
            **await chrome.upload_file(
                selector=selector,
                file_path=file_path,
                target_id=str(data.get("target_id") or ""),
                frame_id=str(data.get("frame_id") or ""),
            ),
        }
    except CDPError as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
    except Exception as e:
        return JSONResponse({"ok": False, "error": f"上传失败：{e}"}, status_code=200)


@router.get("/excel/sheets")
def excel_sheets(path: str = Query(default="")):
    if not path:
        return JSONResponse({"ok": False, "error": "path 为空"}, status_code=400)
    try:
        return {"ok": True, "sheets": mini_service.excel_sheets(path)}
    except Exception as e:
        return JSONResponse({"ok": False, "error": str(e)}, status_code=200)
