# -*- mode: python ; coding: utf-8 -*-
"""CINSIDEmini 专用后端打包配置（只含网页任务 + Excel 取写）。

用法（在 backend/ 目录）：
    .venv\\Scripts\\pyinstaller.exe cinside-backend-mini.spec --distpath dist-mini --workpath build-mini

与主程序 cinside-backend.spec 的区别：
  * 入口是 run_mini.py（只挂 mini 路由），不是 run.py（全量 app.main）；
  * 不 collect_submodules('app')，只按 run_mini.py 的真实导入链收集；
  * 显式 excludes 掉 OCR / PDF / 视频 / 计算机视觉等重依赖，
    避免任何间接导入把它们重新拉回包里。
"""
import os

block_cipher = None

datas = []
binaries = []
hiddenimports = []

# mini 后端真正需要的第三方包（uvicorn 及其协议实现必须显式收集）
for pkg in ['fastapi', 'starlette', 'uvicorn', 'websockets', 'openpyxl', 'et_xmlfile', 'httpx', 'pydantic']:
    try:
        from PyInstaller.utils.hooks import collect_all

        ret = collect_all(pkg)
        datas += ret[0]
        binaries += ret[1]
        hiddenimports += ret[2]
    except Exception:
        pass

hiddenimports += [
    'uvicorn.logging',
    'uvicorn.loops',
    'uvicorn.loops.auto',
    'uvicorn.protocols',
    'uvicorn.protocols.http',
    'uvicorn.protocols.http.auto',
    'uvicorn.protocols.http.h11_impl',
    'uvicorn.protocols.websockets',
    'uvicorn.protocols.websockets.auto',
    'uvicorn.lifespan',
    'uvicorn.lifespan.on',
    'dotenv',
    'app.routers.mini',
    'app.services.mini_service',
    'app.services.share_service',
    'app.services.harness.cdp',
]

# 主程序才需要的东西：OCR(onnxruntime/openvino)、PDF(fitz/pdfminer)、
# 文档解析(markitdown/lxml/PIL)、视频与图像(cv2/av/pptx/docx)……
excludes = [
    'cv2', 'onnxruntime', 'openvino', 'fitz', 'pymupdf', 'pdfminer', 'lxml',
    'PIL', 'Pillow', 'numpy', 'pandas', 'scipy', 'matplotlib', 'torch',
    'markitdown', 'browser_use', 'playwright', 'pptx', 'docx', 'av',
    'soundfile', 'tkinter', 'IPython', 'pytest', 'PyQt5', 'PySide6',
    'app.main', 'app.routers.config', 'app.routers.cowork', 'app.routers.document',
    'app.routers.harness', 'app.routers.ppt', 'app.routers.upload',
    'app.routers.verify', 'app.routers.ws', 'app.routers.archive',
    'app.services.harness.runner', 'app.services.harness.tools',
    'app.services.harness.web', 'app.services.harness.excel_book',
    'app.services.harness.slide', 'app.services.harness.workspace',
    'app.services.video_maker',
]

a = Analysis(
    ['run_mini.py'],
    pathex=[os.path.abspath('.')],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=excludes,
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='cinside-backend-mini',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon='../assets/app-icon.ico',
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='cinside-backend-mini',
)
