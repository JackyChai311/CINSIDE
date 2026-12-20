"""CINSIDEmini 后端启动入口（PyInstaller 打包用）。

mini 只承载「网页任务 + Excel 取写」这一部分能力，所以这里单独组装一个
只挂载 mini 路由的 FastAPI 应用，而不是 `from app.main import app`：
主入口会连带拉起 OCR / 视频合成 / Computer Use 智能体等重依赖，
打出来的后端目录 400MB+，而 mini 安装包理应只有「网页任务」那么大。
"""
# ===== 首行强制 UTF-8 输出（与 run.py 一致）=====
import sys as _sys

for _s in (_sys.stdout, _sys.stderr, _sys.stdin):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
_sys.setdefaultencoding = lambda: None  # 保险：屏蔽第三方对默认编码的依赖

import asyncio
import sys
from pathlib import Path

# 打包后：cinside-backend-mini.exe 同级目录是基础目录
# 开发时：backend/ 目录是基础目录
if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent

sys.path.insert(0, str(BASE_DIR))

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())

from fastapi import FastAPI, Query  # noqa: E402
from fastapi.middleware.cors import CORSMiddleware  # noqa: E402

from app.auth import ApiAuthMiddleware, describe_mode  # noqa: E402
from app.config import settings  # noqa: E402
from app.routers import mini  # noqa: E402

app = FastAPI(title="CINSIDEmini 后端", version="0.1.0")

app.add_middleware(ApiAuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[settings.frontend_origin, "http://127.0.0.1:5173", "http://localhost:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

print(f"[init] mini 形态 · {describe_mode()}", flush=True)

# mini 的全部业务接口都在这一个路由里
app.include_router(mini.router)


@app.get("/")
def root():
    return {"name": "CINSIDEmini 后端", "version": "0.1.0", "agent": settings.agent_backend}


@app.get("/api/health")
def health():
    return {"ok": True, "agent_backend": settings.agent_backend, "mini": True}


@app.get("/api/config/share/fetch")
async def share_fetch(code: str = Query(default="")):
    """mini 导入在线 LOOP 卡片要走这里（主进程调用的就是同一路径）。"""
    from starlette.concurrency import run_in_threadpool

    from app.services.share_service import get_gist_share

    return await run_in_threadpool(get_gist_share, code)


def main():
    import argparse

    import uvicorn

    parser = argparse.ArgumentParser(description="CINSIDEmini Backend Server")
    parser.add_argument("--host", default="127.0.0.1", help="Host to bind to")
    parser.add_argument("--port", type=int, default=8003, help="Port to bind to")
    args = parser.parse_args()

    print(f"[cinside-backend-mini] Starting server on {args.host}:{args.port}", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
