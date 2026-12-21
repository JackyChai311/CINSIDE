"use strict";

const { app, BrowserWindow, BrowserView, ipcMain, shell, Tray, Menu, MenuItem, nativeImage, session, powerSaveBlocker, screen, globalShortcut } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");
const https = require("https");
const { spawn, execFile } = require("child_process");
const crypto = require("crypto");
const zlib = require("zlib");
const { autoUpdater } = require("electron-updater");

// === CINSIDEmini 独立入口标记（必须在 userData / 单实例锁之前确定）===
// 三种启动方式：--cinside-mini、CINSIDE_MINI=1、打包版 resources/mini.flag。
function detectMiniFlag() {
  if (!app.isPackaged) return false;
  const candidates = [
    path.join(process.resourcesPath || "", "mini.flag"),
    path.join(__dirname, "mini.flag"),
    path.join(__dirname, "..", "electron", "mini.flag"),
    path.join(__dirname, "..", "mini.flag"),
  ];
  return candidates.some((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
}
let forceMini = process.argv.includes("--cinside-mini") || process.env.CINSIDE_MINI === "1" || detectMiniFlag();

// === 开发版 / 正式版 / mini 三入口并存 ===
// 每种形态必须有独立 userData（决定单实例锁）和端口。否则主程序已在托盘运行时，
// 双击 mini 会拿到主程序的单实例锁，只唤起大窗口，mini 自己的 dock 永远不出现。
const isDev = !app.isPackaged;
if (forceMini) {
  app.setPath("userData", path.join(
    app.getPath("appData"),
    isDev ? "CINSIDE-mini-dev" : "CINSIDEmini"
  ));
} else if (isDev) {
  // 独立 userData → 单实例锁与正式版分离；dev 的日志/屏蔽规则也不写入正式版目录。
  app.setPath("userData", path.join(app.getPath("appData"), "CINSIDE-dev"));
}
const BACKEND_PORT = Number(process.env.CINSIDE_BACKEND_PORT || (forceMini ? (isDev ? 8002 : 8003) : (isDev ? 8001 : 8000)));
const CDP_PORT = String(process.env.CINSIDE_CDP_PORT || (forceMini ? (isDev ? "9233" : "9231") : (isDev ? "9223" : "9222")));
const PLUGIN_CHROME_PORT = String(process.env.CINSIDE_PLUGIN_CDP_PORT || (forceMini ? (isDev ? "9234" : "9232") : (isDev ? "9224" : "9223")));

// mini 与主程序使用不同 userData，localStorage 不互通。
// 用应用数据目录下的共享收件箱传递“从 mini 导入的 LOOP 卡片”。
const SHARED_APP_DATA_DIR = path.join(app.getPath("appData"), isDev ? "CINSIDE-dev-shared" : "CINSIDE-shared");
const SKILL_INBOX_FILE = path.join(SHARED_APP_DATA_DIR, "mini-skill-inbox.json");
// mini 与主程序共享的轻量数据：账号密码、网页收藏（按 localStorage key 存）
const MINI_SYNC_FILE = path.join(SHARED_APP_DATA_DIR, "mini-shared-data.json");

function readSharedData() {
  try {
    const raw = JSON.parse(fs.readFileSync(MINI_SYNC_FILE, "utf8"));
    return (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw : {};
  } catch (_) { return {}; }
}

// 记录 mini 的删除操作：{ credIds: [], favUrls: [] }，避免主程序下次启动合并时复活
function readSyncTombstones() {
  const d = readSharedData();
  const t = d.__tombstones;
  return (t && typeof t === "object") ? t : {};
}

function writeSharedData(obj) {
  try {
    fs.mkdirSync(path.dirname(MINI_SYNC_FILE), { recursive: true });
    const tmp = MINI_SYNC_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(obj || {}, null, 2), "utf8");
    fs.renameSync(tmp, MINI_SYNC_FILE);
    return true;
  } catch (e) {
    debugLog(`[mini-sync] write failed: ${e && e.message}`);
    return false;
  }
}

function readSkillInbox() {
  try {
    const raw = JSON.parse(fs.readFileSync(SKILL_INBOX_FILE, "utf8"));
    return Array.isArray(raw) ? raw : [];
  } catch (_) { return []; }
}

function writeSkillInbox(items) {
  try {
    fs.mkdirSync(path.dirname(SKILL_INBOX_FILE), { recursive: true });
    const tmp = SKILL_INBOX_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(items.slice(-100), null, 2), "utf8");
    fs.renameSync(tmp, SKILL_INBOX_FILE);
    return true;
  } catch (e) {
    debugLog(`[mini-skill] inbox write failed: ${e && e.message}`);
    return false;
  }
}

function normalizeImportedTemplate(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("卡片内容为空或格式不正确");
  }
  const now = Date.now();
  const tpl = {
    ...data,
    id: `tpl_${now}_${Math.random().toString(36).slice(2, 8)}`,
    name: String(data.name || "未命名卡片").slice(0, 100),
    createdAt: now,
    updatedAt: now,
    mode: data.mode || "loop",
    dataSourceMarks: Array.isArray(data.dataSourceMarks) ? data.dataSourceMarks : [],
    reviewMarks: Array.isArray(data.reviewMarks) ? data.reviewMarks : [],
    entryMarks: Array.isArray(data.entryMarks) ? data.entryMarks : [],
  };
  if (!tpl.dataSourceMarks.length && !tpl.reviewMarks.length && !tpl.entryMarks.length
      && !tpl.flowGraph && !tpl.mappings && !tpl.customTextEntries) {
    throw new Error("分享内容不是有效的 LOOP 卡片");
  }
  return tpl;
}

function decodeOfflineSkillCode(code) {
  const b64 = code.slice("CSL1:".length).replace(/\s+/g, "");
  if (!b64 || b64.length > 20 * 1024 * 1024) throw new Error("离线密钥为空或过长");
  const raw = zlib.gunzipSync(Buffer.from(b64, "base64"));
  return normalizeImportedTemplate(JSON.parse(raw.toString("utf8")));
}

async function fetchOnlineSkillCode(code) {
  const resp = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/config/share/fetch?code=${encodeURIComponent(code)}`, {
    headers: { "X-CINSIDE-Token": API_TOKEN },
    signal: AbortSignal.timeout(20000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false || !data.template) {
    throw new Error(data.error || "获取在线分享卡片失败");
  }
  return normalizeImportedTemplate(data.template);
}

async function injectSkillIntoRunningMain(template) {
  // 兼容尚未包含 mini-skill IPC 的旧版主程序：通过它自己的 CDP 端口，
  // 在主界面 localStorage 中按 id 幂等写入 cinside_skills。
  const ports = [...new Set([
    process.env.CINSIDE_MAIN_CDP_PORT,
    isDev ? "9223" : "9222",
    "9222", "9223",
  ].filter(Boolean).map(String))];
  let targets = null;
  for (const port of ports) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(900) });
      if (!resp.ok) continue;
      const list = await resp.json();
      const found = (Array.isArray(list) ? list : []).find((t) => {
        if (t.type !== "page" || !t.webSocketDebuggerUrl) return false;
        const url = String(t.url || "");
        if (/[?&]mini=1/.test(url) || /detach=/.test(url)) return false;
        return url.includes("dist/index.html") || url.includes("localhost:5173") || url.includes("127.0.0.1:5173");
      });
      if (found) { targets = found; break; }
    } catch (_) {}
  }
  if (!targets) return false;

  const expression = `(function(){
    try {
      var tpl = ${JSON.stringify(template)};
      var key = 'cinside_skills';
      var skills = JSON.parse(localStorage.getItem(key) || '[]');
      if (!Array.isArray(skills)) skills = [];
      var idx = skills.findIndex(function(s){ return s && String(s.id) === String(tpl.id); });
      if (idx >= 0) skills[idx] = Object.assign({}, skills[idx], tpl, { updatedAt: Date.now() });
      else skills.unshift(Object.assign({}, tpl, { updatedAt: Date.now() }));
      localStorage.setItem(key, JSON.stringify(skills));
      try { window.dispatchEvent(new CustomEvent('cinside-mini-skills-changed')); } catch (_) {}
      return { ok: true, count: skills.length };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  })()`;

  return await new Promise((resolve) => {
    let settled = false;
    let ws;
    const done = (v) => { if (settled) return; settled = true; try { if (ws) ws.close(); } catch (_) {} resolve(v); };
    const timer = setTimeout(() => done(false), 5000);
    try {
      ws = new WebSocket(targets.webSocketDebuggerUrl);
      ws.addEventListener("error", () => { clearTimeout(timer); done(false); });
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
      });
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.id !== 1) return;
          clearTimeout(timer);
          const value = msg.result && msg.result.result && msg.result.result.value;
          done(!!(value && value.ok));
        } catch (_) { clearTimeout(timer); done(false); }
      });
    } catch (_) { clearTimeout(timer); done(false); }
  });
}

// ---- 账号 / 收藏等 localStorage 数据的跨进程同步 ----
const SYNC_KEYS = new Set([
  "cinside_credentials",
  "cinside-favorite-sites-left",
  "cinside-favorite-sites-right",
]);

function syncExpressionGet(keys) {
  return `(function(){var o={};${keys.map(k => `try{o[${JSON.stringify(k)}]=localStorage.getItem(${JSON.stringify(k)});}catch(e){}`).join("")}return o;})()`;
}

async function readMainLocalData(keys) {
  const ports = [...new Set([process.env.CINSIDE_MAIN_CDP_PORT, isDev ? "9223" : "9222", "9222", "9223"].filter(Boolean).map(String))];
  let target = null;
  for (const port of ports) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(700) });
      if (!resp.ok) continue;
      const list = await resp.json();
      target = (Array.isArray(list) ? list : []).find((t) => {
        if (t.type !== "page" || !t.webSocketDebuggerUrl) return false;
        const u = String(t.url || "");
        if (/[?&]mini=1/.test(u) || /detach=/.test(u)) return false;
        return u.includes("dist/index.html") || u.includes("localhost:5173") || u.includes("127.0.0.1:5173");
      });
      if (target) break;
    } catch (_) {}
  }
  if (!target) return null;
  return await new Promise((resolve) => {
    let settled = false; let ws;
    const done = (v) => { if (settled) return; settled = true; try { if (ws) ws.close(); } catch (_) {} resolve(v); };
    const timer = setTimeout(() => done(null), 4000);
    try {
      ws = new WebSocket(target.webSocketDebuggerUrl);
      ws.addEventListener("error", () => { clearTimeout(timer); done(null); });
      ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: syncExpressionGet(keys), returnByValue: true } })));
      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.id !== 1) return;
          clearTimeout(timer);
          done((msg.result && msg.result.result && msg.result.result.value) || null);
        } catch (_) { clearTimeout(timer); done(null); }
      });
    } catch (_) { clearTimeout(timer); done(null); }
  });
}

// 主程序启动时把 mini 写入共享文件的数据合并进 localStorage（按 id/url 合并，避免互相覆盖）
function flushSharedDataToMain() {
  if (forceMini || !mainWindow || mainWindow.isDestroyed()) return;
  const shared = readSharedData();
  const keys = Object.keys(shared).filter((k) => SYNC_KEYS.has(k));
  if (!keys.length) return;
  const tombstones = readSyncTombstones();
  const mergeExpr = `(function(){
    try {
      var incoming = ${JSON.stringify(Object.fromEntries(keys.map(k => [k, shared[k]])))};
      var tombstones = ${JSON.stringify(tombstones)};
      function parse(v, fallback){ try { return JSON.parse(v); } catch(e){ return fallback; } }
      Object.keys(incoming).forEach(function(k){
        var raw = incoming[k];
        if (raw == null) return;
        if (k === 'cinside_credentials') {
          var cur = parse(localStorage.getItem(k) || '{}', {});
          var inc = parse(raw, {});
          if (cur && typeof cur === 'object') {
            (tombstones.credIds || []).forEach(function(id){ delete cur[id]; });
            if (inc && typeof inc === 'object') Object.keys(inc).forEach(function(id){ cur[id] = inc[id]; });
            localStorage.setItem(k, JSON.stringify(cur));
          }
        } else if (k.indexOf('cinside-favorite-sites') === 0) {
          var list = parse(localStorage.getItem(k) || '[]', []);
          var add = parse(raw, []);
          if (Array.isArray(list)) {
            var dead = {}; (tombstones.favUrls || []).forEach(function(u){ dead[u] = true; });
            list = list.filter(function(s){ return !(s && s.url && dead[s.url]); });
            var seen = {}; list.forEach(function(s){ if (s && s.url) seen[s.url] = true; });
            if (Array.isArray(add)) add.forEach(function(s){ if (s && s.url && !seen[s.url]) { list.push(s); seen[s.url] = true; } });
            localStorage.setItem(k, JSON.stringify(list));
          }
        }
      });
      try { window.dispatchEvent(new CustomEvent('cinside-mini-data-changed',{detail:{keys:Object.keys(incoming)}})); } catch(e){}
      return true;
    } catch(e) { return false; }
  })()`;
  try {
    mainWindow.webContents.executeJavaScript(mergeExpr).catch(() => {});
  } catch (_) {}
}

function deliverSkillToMain(template) {
  // forceMini 进程里的 mainWindow 只是隐藏的 mini 主界面，使用独立 userData，
  // 不能把它误当成正在运行的 CINSIDE 主程序。
  if (forceMini || !mainWindow || mainWindow.isDestroyed()) return false;
  const wc = mainWindow.webContents;
  if (!wc || wc.isDestroyed() || wc.getURL().includes("loading")) return false;
  wc.send("cinside-mini-skill-imported", template);
  return true;
}

function flushSkillInboxToMain() {
  if (forceMini) return;
  const items = readSkillInbox();
  if (!items.length) return;
  items.forEach((tpl) => {
    try { deliverSkillToMain(tpl); } catch (_) {}
  });
}

async function flushPendingSkillsFromMini() {
  const items = readSkillInbox();
  if (!items.length) return;
  for (const tpl of items) {
    const delivered = deliverSkillToMain(tpl);
    if (!delivered) {
      const injected = await injectSkillIntoRunningMain(tpl).catch(() => false);
      if (injected) writeSkillInbox(readSkillInbox().filter((x) => x && x.id !== tpl.id));
    }
  }
}

let skillInboxWatchTimer = null;
function startSkillInboxWatcher() {
  if (forceMini) return;
  try {
    fs.mkdirSync(SHARED_APP_DATA_DIR, { recursive: true });
    // 跨进程没有直接 IPC：mini 写共享收件箱后，主程序通过目录 watcher 即时接收。
    fs.watch(SHARED_APP_DATA_DIR, (_event, filename) => {
      if (filename && String(filename) !== path.basename(SKILL_INBOX_FILE) && !String(filename).startsWith("mini-skill-inbox.json")) return;
      if (skillInboxWatchTimer) clearTimeout(skillInboxWatchTimer);
      skillInboxWatchTimer = setTimeout(flushSkillInboxToMain, 160);
    });
  } catch (e) {
    debugLog(`[mini-skill] inbox watcher failed: ${e && e.message}`);
  }
}

// === 进程间接口令牌 ===
// 为什么需要：渲染进程里的 BrowserView 用 webSecurity:false 加载第三方学校网站，
// 该设置会让页面**绕过 CORS**。因此任何被载入核验的第三方页面都能直接读本机后端：
//   /api/config/settings 明文返回全部 API Key，/api/records 含护照号等个人数据。
// CORS 白名单挡不住（webSecurity 关闭后浏览器不再执行 CORS 检查），
// 所以必须给后端一把第三方页面拿不到的密钥：这里随机生成，
// 经环境变量交给 Python 后端，经 preload 交给自家渲染进程。
const API_TOKEN = crypto.randomBytes(32).toString("hex");
// 生产 enforce（真正拦截）；开发 report（只记日志不拦）——
// 开发期若某个调用点漏加请求头，不至于让整片功能失效；
// 也允许直接用浏览器打开 localhost:5173 调试。
const API_AUTH_MODE = isDev ? "report" : "enforce";

// 统一日志文件，供调试用。
// 注意：部分环境的安全软件会拦截 electron.exe 对 AppData 目录的写入（open EPERM/EBADF），
// 导致日志静默丢失。这里做 fallback 链——userData 不可写时轮流退回 LOCALAPPDATA、项目目录。
function resolveLogFile() {
  const candidates = [
    app ? path.join(app.getPath("userData"), "cinside-debug.log") : null,
    path.join(process.env.LOCALAPPDATA || ".", "cinside-debug.log"),
    path.join(process.cwd(), "cinside-debug.log"),
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      fs.appendFileSync(c, ""); // 探测可写
      return c;
    } catch (e) { console.log(`[debugLog] candidate rejected: ${c} err=${e.message}`); }
  }
  return candidates[0]; // 全不可写时退回默认，写失败由 debugLog 兜底留痕
}
const LOG_FILE = (typeof global.__CINSIDE_LOG_FILE === "string")
  ? global.__CINSIDE_LOG_FILE
  : resolveLogFile();
// 日志批量落盘：LOOP 高频路径下逐行 appendFileSync 会阻塞主进程事件循环（BrowserView 合成同线程），
// 改为内存队列 + 200ms 批量写，文件超 2MB 截断轮转（与后端 extract.log 同策略）
const LOG_MAX_BYTES = 2 * 1024 * 1024;
const logQueue = [];
function debugLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  console.log(msg);
  logQueue.push(line);
}
function flushLogQueueSync() {
  if (logQueue.length === 0) return;
  const lines = logQueue.splice(0, logQueue.length).join("");
  try {
    try {
      // 轮转：超限截断（写失败交给外层兜底留痕）
      if (fs.statSync(LOG_FILE).size > LOG_MAX_BYTES) fs.truncateSync(LOG_FILE, 0);
    } catch (e) { /* 文件不存在等，交给 appendFile 兜底 */ }
    fs.appendFileSync(LOG_FILE, lines);
  } catch (e) {
    // 写盘失败必须留痕（异常静默吞会导致「日志莫名消失」难排查）
    console.log(`[debugLog] WRITE FAILED -> LOG_FILE=${LOG_FILE} err=${e && e.message}`);
  }
}
setInterval(flushLogQueueSync, 200).unref();
process.on("exit", flushLogQueueSync);

// 资源路径解析：开发环境和打包环境路径不同
function resolveAssetPath(relativePath) {
  if (isDev) {
    return path.join(__dirname, "../../", relativePath);
  }
  // 打包后：assets 被打包到 app.asar/assets/
  return path.join(__dirname, "../", relativePath);
}

// 开启 CDP，让后端 browser-use 能连接到这个 Electron 实例并控制 BrowserView
app.commandLine.appendSwitch("remote-debugging-port", CDP_PORT);

// 设置 AppUserModelID，使 Windows 任务栏显示窗口自身图标（app-icon.ico）
// 而不是 electron.exe 的默认图标。必须在 app.whenReady() 之前调用。
app.setName("CINSIDE");
app.setAppUserModelId("com.cinside.app");

let mainWindow = null;
let splashWindow = null;
let dockWindow = null;
let miniMenuAnchor = null;
// 左右两个 BrowserView：left = 数据源网页 / right = 学校系统网页
let leftBrowserView = null;
let rightBrowserView = null;
let backendProcess = null;
let backendReady = false;
// 脱离的面板窗口：{ left: BrowserWindow, bottom: BrowserWindow }
const detachedPanels = {};

// === 防误关：开启后关闭按钮改为最小化到系统托盘 ===
let preventAccidentalClose = false;
let tray = null;
let isQuitting = false;

// === CINSIDEmini 独立入口标记（逻辑已提前到 userData/单实例锁之前）===

// === 单实例锁：防误关把窗口最小化到托盘后，用户再从快捷方式启动 ===
// 若不开锁会再起一整套 electron（6+ 进程）——旧实例还躺在托盘里，
// 每"重启"一次进程翻一倍（2026-08-17 用户实测进程越来越多即此因）。
// 第二实例直接退出并唤起托盘里的旧实例；dev 流程不受影响
// （dev-clean 启动前先杀光旧 electron，锁永远拿得到）。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (event, argv) => {
    // 两个入口各管各的窗口：
    //  - CINSIDEmini 图标（--cinside-mini）：只保证屏幕边缘 dock 侧边栏在位并前置，
    //    不把 CINSIDE 本体大窗口拉到前台（mini 是独立轻量入口，不是本体的一个模式）；
    //  - 普通 CINSIDE 入口（无该参数）：把本体主窗口唤到前台。
    const wantMini = Array.isArray(argv) && argv.includes("--cinside-mini");
    if (wantMini) {
      // 已存在则仅 show+focus（函数内部处理），不会重复开
      createDockWindow();
    }
    debugLog(`[second-instance] 触发 wantMini=${wantMini}, detachedPanels keys=[${Object.keys(detachedPanels).join(",")}], 所有窗口数=${BrowserWindow.getAllWindows().length}`);
    // 兜底清理：销毁所有残留分离面板窗口（含未在 detachedPanels 中的孤儿窗口），
    // 否则旧进程被唤起时前端 detached 状态仍为 true，导致"数据源面板自动分离"（奇偶交替现象）
    destroyDetachedPanels();
    if (!wantMini) {
      // 主窗口可能已被用户关闭、dock 仍在运行：第二实例/托盘唤回时按需重建。
      showOrCreateMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        // 强制前端把所有 detached 状态复位为 false，主窗口重新渲染所有面板
        const sides = ["left", "bottom", "browser-left", "browser-right", "browser-excel"];
        for (const s of sides) {
          try { mainWindow.webContents.send("panel-reattached", s); } catch (_) {}
        }
      }
    }
  });
}

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 480,
    height: 220,
    frame: false,
    alwaysOnTop: true,
    transparent: false,
    resizable: false,
    movable: false,
    center: true,
    skipTaskbar: true,
    backgroundColor: "#ffffff",
    title: "CINSIDE",
    icon: path.join(__dirname, "../../assets/app-icon.ico"),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const splashPath = isDev
    ? path.join(__dirname, "../public/splash.html")
    : path.join(__dirname, "../dist/splash.html");
  splashWindow.loadFile(splashPath);

  splashWindow.on("closed", () => {
    splashWindow = null;
  });
}

function closeSplashWindow() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
    // 不要在这里把 splashWindow 设为 null；
    // close() 是异步的，closed 事件触发时才会真正从 BrowserWindow.getAllWindows() 中移除。
    // 在 close() 和 closed 之间，启动兜底扫描可能误把它当成分离窗口销毁。
  }
}

function createWindow() {
  const workArea = require("electron").screen.getPrimaryDisplay().workAreaSize;
  // 窗口尺寸不超过工作区，并留出一些边距，避免超出屏幕
  const winW = Math.min(1680, Math.max(1024, workArea.width - 40));
  const winH = Math.min(940, Math.max(600, workArea.height - 40));

  mainWindow = new BrowserWindow({
    width: winW,
    height: winH,
    minWidth: 1024,
    minHeight: 600,
    title: forceMini ? "CINSIDEmini · 右键直选" : "CINSIDE · 申请信息核验",
    show: false,
    icon: path.join(__dirname, "../../assets/app-icon.ico"),
    // 无边框窗口：移除系统标题栏和菜单栏
    frame: false,
    // macOS：点击未激活窗口时首个 mousedown 直接传给页面而不是只用于激活窗口
    //（Windows 忽略此参数，配合下方 focus 焦点回收双保险）
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  // 居中显示，确保不超出工作区
  mainWindow.center();

  // 移除默认菜单栏（File, Edit, View, Window, Help）
  const { Menu } = require("electron");
  Menu.setApplicationMenu(null);

  // 禁用主窗口原生 Ctrl+滚轮/捏合缩放（自定义 UI 缩放由渲染进程控制）。
  // 这样渲染进程的 wheel 监听器可以使用 passive:true，不会阻塞 BrowserView 的滚轮事件。
  try {
    mainWindow.webContents.setLayoutZoomResizingEnabled(false);
    mainWindow.webContents.setVisualZoomResizingEnabled(false);
  } catch (_) {}

  // 外部链接用系统浏览器打开
  // 加协议白名单：shell.openExternal 对任意协议都照单全收，file: / 自定义协议
  // 可能被用来拉起本机程序。这里只放行常见的正常外链协议，其余记日志并拒绝。
  const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const proto = new URL(url).protocol;
      if (ALLOWED_EXTERNAL_PROTOCOLS.has(proto)) {
        shell.openExternal(url);
      } else {
        debugLog(`[open-external] 已拒绝非白名单协议: ${String(url).slice(0, 120)}`);
      }
    } catch (e) {
      debugLog(`[open-external] URL 解析失败，已拒绝: ${e}`);
    }
    return { action: "deny" };
  });

  // CINSIDEmini 独立入口：环境变量 CINSIDE_MINI=1 启动时给页面加 ?mini=1，
  // 前端据此默认开启 miniMode（标题栏 ⚡ 常亮，无需手动开开关）
  const miniQuery = forceMini;
  if (isDev) {
    mainWindow.loadURL(miniQuery ? "http://localhost:5173/?mini=1" : "http://localhost:5173");
    // 只有显式开启调试模式时才打开 DevTools，避免普通用户看到
    if (process.env.CINSIDE_DEVTOOLS === "1") {
      mainWindow.webContents.openDevTools();
    }
  } else {
    mainWindow.loadFile(
      path.join(__dirname, "../dist/index.html"),
      miniQuery ? { query: { mini: "1" } } : undefined
    );
  }

  // 主窗口加载完成后关闭启动页并显示主窗口。
  // CINSIDEmini 独立入口（forceMini）例外：本体大窗口创建后保持隐藏，
  // 只在屏幕边缘挂 dock 侧边栏（见 whenReady 中的 createDockWindow），
  // 避免"双击 CINSIDEmini 图标却拉起整个 CINSIDE 本体"。
  mainWindow.webContents.on("did-finish-load", () => {
    closeSplashWindow();
    // 独立 mini 启动时默认隐藏大窗口；但用户之后明确从 dock / 托盘要求唤回时必须显示。
    if (forceMini && !(mainWindow && mainWindow._showRequested)) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
      // 显示后把 webContents 焦点落在主页面（HTML 层），保证启动后第一次点击就生效
      try { mainWindow.webContents.focus(); } catch {}
    }
  });

  // === 焦点修复：切回程序/启动后第一次点击被吞 ===
  // 无边框主窗口上叠着原生 BrowserView（网页层）。窗口失活时 webContents 焦点会留在网页层，
  // 重新激活窗口（任务栏/Alt+Tab/托盘/启动）后点击 HTML 层按钮，第一次 mousedown+mouseup
  // 会被「焦点从网页层转回主页面」的过程打断，无法组合成 click 事件 → 表现为要点两次才生效。
  // 对策：窗口每次获得焦点时主动把 webContents 焦点收回主页面。
  // 用户直接点网页层回来的场景不受影响：点击本身会把焦点带回 BrowserView。
  mainWindow.on("focus", () => {
    try {
      if (!mainWindow.webContents.isFocused()) mainWindow.webContents.focus();
    } catch {}
  });

  // === 临时插桩：进入/切回 WEB 视图后第一次点击被吞问题的定位（CINSIDE_CLICK_DEBUG=1 启用） ===
  if (process.env.CINSIDE_CLICK_DEBUG === "1") {
    const _t0 = Date.now();
    const _ts = () => `+${Date.now() - _t0}ms`;
    mainWindow.on("focus", () => debugLog(`[clickdbg] ${_ts()} WIN focus`));
    mainWindow.on("blur", () => debugLog(`[clickdbg] ${_ts()} WIN blur`));
    mainWindow.webContents.on("focus", () => debugLog(`[clickdbg] ${_ts()} mainWC focus`));
    mainWindow.webContents.on("blur", () => debugLog(`[clickdbg] ${_ts()} mainWC blur`));
    const _hookViews = () => {
      for (const [nm, v] of [["leftView", leftBrowserView], ["rightView", rightBrowserView]]) {
        if (!v || v._clickdbgHooked) continue;
        v._clickdbgHooked = true;
        v.webContents.on("focus", () => debugLog(`[clickdbg] ${_ts()} ${nm} focus`));
        v.webContents.on("blur", () => debugLog(`[clickdbg] ${_ts()} ${nm} blur`));
      }
    };
    _hookViews();
    const _hookTimer = setInterval(() => {
      _hookViews();
      if (leftBrowserView && rightBrowserView && leftBrowserView._clickdbgHooked && rightBrowserView._clickdbgHooked) {
        clearInterval(_hookTimer);
      }
    }, 500);
    setTimeout(() => clearInterval(_hookTimer), 30000);
  }

  // === 渲染进程崩溃/无响应自动恢复：白屏时自动重载主窗口（LOOP 状态在后端，重载可继续操作） ===
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    debugLog(`[main] ⚠️ 主窗口渲染进程崩溃: reason=${details?.reason} exitCode=${details?.exitCode} — 3 秒后自动重载`);
    setTimeout(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reload();
          debugLog("[main] 主窗口已自动重载（崩溃恢复）");
        }
      } catch (err) {
        debugLog(`[main] 崩溃恢复重载失败: ${err && err.message}`);
      }
    }, 3000);
  });
  mainWindow.webContents.on("unresponsive", () => {
    debugLog("[main] ⚠️ 主窗口无响应（可能长任务阻塞渲染）");
  });
  // 渲染层未捕获异常转发到调试日志（定位白屏根因用）
  mainWindow.webContents.on("console-message", (details, _level, legacyMessage, _line, legacySourceId) => {
    // Electron 35+ 将结构化字段放进 details；旧版仍使用后续位置参数。
    const message = details && typeof details.message === "string" ? details.message : legacyMessage;
    const sourceId = details && typeof details.sourceId === "string" ? details.sourceId : legacySourceId;
    if (typeof message !== "string") return;
    if (message.startsWith("[cinside-crash]")) {
      debugLog(`[renderer-crash] ${message}`);
    } else if (/^(Uncaught|TypeError|ReferenceError|SyntaxError|RangeError)/i.test(message)) {
      debugLog(`[main] 渲染层异常: ${message} @ ${sourceId}`);
    }
  });

  mainWindow.on("closed", () => {
    // 先断开主窗口引用，再关闭它的 BrowserView，避免对已销毁窗口调用 getBrowserViews。
    // dock 是独立小应用，关闭 CINSIDE 主界面时必须保留，后端也继续为 dock 服务。
    mainWindow = null;
    destroyBrowserViews();
    destroyDetachedPanels();
  });

  // === 防误关拦截：开启时点关闭改为最小化到托盘 ===
  mainWindow.on("close", (e) => {
    if (!isQuitting && preventAccidentalClose && mainWindow) {
      e.preventDefault();
      mainWindow.hide();
      // 首次隐藏时显示托盘气泡提示
      if (tray) {
        tray.displayBalloon({
          iconType: "info",
          title: "CINSIDE 仍在后台运行",
          content: "已最小化到系统托盘。点击托盘图标可恢复窗口，右键可退出。",
        });
      }
    }
  });

  // 创建系统托盘
  createTray();
}

// ============ 系统托盘（防误关时显示） ============
function createTray() {
  // 托盘只在需要时创建一次
  if (tray) return;

  // 托盘图标在 dev（项目根 assets）与打包版（app.asar 内 assets）下路径不同，
  // 逐一尝试，避免打包版取到空图标导致托盘图标不可见、右键菜单（含“退出 CINSIDE”）无法访问。
  const iconCandidates = [
    path.join(__dirname, "../../assets/app-icon.ico"),          // dev: d:\CINSIDE\assets
    path.join(__dirname, "../dist/app-icon.ico"),               // dev/打包通用: vite 将 public/ 拷入 dist（打包后在 app.asar/dist）
    path.join(app.getAppPath(), "assets", "app-icon.ico"),      // 打包: app.asar/assets
    path.join(process.resourcesPath, "assets", "app-icon.ico"), // 兜底: resources/assets（extraResources）
  ];
  let trayIcon = nativeImage.createEmpty();
  for (const iconPath of iconCandidates) {
    try {
      if (!fs.existsSync(iconPath)) continue;
      const img = nativeImage.createFromPath(iconPath);
      if (!img.isEmpty()) { trayIcon = img; break; }
      const buf = fs.readFileSync(iconPath);
      const imgBuf = nativeImage.createFromBuffer(buf);
      if (!imgBuf.isEmpty()) { trayIcon = imgBuf; break; }
    } catch (_) {}
  }

  tray = new Tray(trayIcon);
  // 终极兜底：所有 ico 路径都落空时，直接提取 exe 自身的内嵌图标（打包版必有效）
  if (trayIcon.isEmpty() && process.platform === "win32" && app.getFileIcon) {
    app.getFileIcon(process.execPath, { size: "normal" })
      .then((img) => { if (tray && !tray.isDestroyed() && !img.isEmpty()) tray.setImage(img); })
      .catch(() => {});
  }
  tray.setToolTip(forceMini ? "CINSIDEmini · 站外网页右键直选" : "CINSIDE · 申请信息核验");

  // 菜单按入口分工：mini 独立入口只围绕 dock 侧边栏，本体入口管理主窗口
  const menuItems = forceMini
    ? [
        {
          label: "显示 CINSIDEmini 侧边栏",
          click: () => { createDockWindow(); },
        },
      ]
    : [
        {
          label: "显示主窗口",
          click: () => { showOrCreateMainWindow(); },
        },
        {
          label: "最小化到托盘",
          click: () => {
            if (mainWindow) mainWindow.hide();
          },
        },
      ];
  menuItems.push({ type: "separator" }, {
    label: forceMini ? "退出 CINSIDEmini" : "退出 CINSIDE",
    click: () => {
      isQuitting = true;
      app.quit();
    },
  });
  tray.setContextMenu(Menu.buildFromTemplate(menuItems));

  if (forceMini) {
    // mini 形态：单击/双击托盘都是切换 dock 侧边栏，不把本体大窗口拉出来
    const toggleDock = () => {
      if (dockWindow && !dockWindow.isDestroyed()) {
        destroyDockWindow();
      } else {
        createDockWindow();
      }
    };
    tray.on("click", toggleDock);
    tray.on("double-click", toggleDock);
  } else {
    // 单击托盘图标：切换主窗口显示/隐藏
    tray.on("click", () => {
      if (mainWindow && mainWindow.isVisible() && mainWindow.isFocused()) {
        mainWindow.hide();
      } else {
        showOrCreateMainWindow();
      }
    });

    // 双击托盘图标：显示主窗口（已关闭则重建）
    tray.on("double-click", () => { showOrCreateMainWindow(); });
  }
}

// ============ 左右两个 BrowserView 的统一工厂 ============
function makeBrowserView() {
  const view = new BrowserView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
  });
  // 禁用默认的 Ctrl+滚轮缩放（改为主进程通过 setZoomFactor 控制），
  // 这样注入的 wheel 监听器可以使用 passive: true，避免阻塞页面正常滚动
  try {
    view.webContents.setLayoutZoomResizingEnabled(false);
    view.webContents.setVisualZoomResizingEnabled(false);
  } catch (_) {}
  return view;
}

function createBrowserViews() {
  if (!leftBrowserView) {
    leftBrowserView = makeBrowserView();
    leftBrowserView.webContents.loadURL("about:blank");
    attachViewMessageRelay(leftBrowserView, "left");
    setupTwoStepPasteInterceptor(leftBrowserView, "left");
  }
  if (!rightBrowserView) {
    rightBrowserView = makeBrowserView();
    rightBrowserView.webContents.loadURL("about:blank");
    attachViewMessageRelay(rightBrowserView, "right");
    setupTwoStepPasteInterceptor(rightBrowserView, "right");
  }
}

// ============ 滚轮兜底：部分网站（透明遮罩吞滚轮事件）无法直接滚动页面 ============
// passive 监听 + 下一帧校验：页面自己滚动了就不插手；没滚动才手动滚动鼠标位置下最深的可滚动元素
// 支持纵向 + 横向（deltaX 占优或 Shift+滚轮）；宽松兜底允许 overflow:hidden 容器
//（niceScroll 类自定义滚动插件被屏蔽/折叠 CSS 干扰后 wheel 失效：它 preventDefault 了默认滚动
//  自己却不滚——程序方式给 hidden 容器赋 scrollTop/scrollLeft 仍然有效，可救回）
const SCROLL_ASSIST_SCRIPT = `
(function () {
  if (window.__cinsideScrollAssistInstalled) return;
  window.__cinsideScrollAssistInstalled = true;
  // 严格模式：只认 overflow 为 auto/scroll/overlay 的可滚动元素
  function roomStrict(el, delta, horizontal) {
    try {
      var room = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
      if (room <= 2) return false;
      var o = getComputedStyle(el)[horizontal ? 'overflowX' : 'overflowY'];
      if (o !== 'auto' && o !== 'scroll' && o !== 'overlay') return false;
      var pos = horizontal ? el.scrollLeft : el.scrollTop;
      if (delta > 0) return pos + (horizontal ? el.clientWidth : el.clientHeight) < (horizontal ? el.scrollWidth : el.scrollHeight) - 1;
      return pos > 1;
    } catch (e) { return false; }
  }
  // 宽松模式：overflow:hidden 的容器程序赋值也能滚动（仅兜底路径对非根元素使用）
  function roomLoose(el, delta, horizontal) {
    try {
      var room = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
      if (room <= 2) return false;
      var pos = horizontal ? el.scrollLeft : el.scrollTop;
      if (delta > 0) return pos + (horizontal ? el.clientWidth : el.clientHeight) < (horizontal ? el.scrollWidth : el.scrollHeight) - 1;
      return pos > 1;
    } catch (e) { return false; }
  }
  window.addEventListener('wheel', function (e) {
    if (e.ctrlKey) return; // Ctrl+滚轮走缩放
    // 横向：deltaX 占优（触控板横滑）或 Shift+滚轮（浏览器约定的横向滚动）
    var horizontal = Math.abs(e.deltaX) > Math.abs(e.deltaY) || (e.shiftKey && e.deltaY !== 0);
    var delta = horizontal ? (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) : e.deltaY;
    if (e.deltaMode === 1) delta *= 16;
    else if (e.deltaMode === 2) delta *= (horizontal ? window.innerWidth : window.innerHeight);
    if (!delta) return;
    // 快照事件路径上可滚动元素的当前位置（双向都记录，页面任一轴滚了都算页面自理）
    var watched = [];
    try {
      var path = e.composedPath ? e.composedPath() : [];
      for (var i = 0; i < path.length && watched.length < 15; i++) {
        var n = path[i];
        if (!n || n.nodeType !== 1) continue;
        if (n.scrollHeight > n.clientHeight + 2 || n.scrollWidth > n.clientWidth + 2) watched.push({ el: n, top: n.scrollTop, left: n.scrollLeft });
      }
    } catch (err) {}
    var root = document.scrollingElement || document.documentElement;
    var rootBefore = root ? (horizontal ? root.scrollLeft : root.scrollTop) : 0;
    var cx = e.clientX, cy = e.clientY;
    requestAnimationFrame(function () {
      try {
        // 页面自己滚了（路径上的可滚动元素或根滚动条位置变化）→ 不插手
        // 轴感知：横向意图只认 scrollLeft 变化——niceScroll 半失效时常把 Shift+滚轮
        // 错误映射成纵向微动，若两轴混查会被误判「页面已自理」从而放弃横向兜底
        for (var j = 0; j < watched.length; j++) {
          if (horizontal ? (watched[j].el.scrollLeft !== watched[j].left) : (watched[j].el.scrollTop !== watched[j].top)) return;
        }
        if (root && (horizontal ? root.scrollLeft : root.scrollTop) !== rootBefore) return;
        // 从鼠标位置向下找最深的可滚动元素（含被透明遮罩压在下面的内容）
        var stack = [];
        try { stack = document.elementsFromPoint(cx, cy) || []; } catch (err) {}
        // 两遍扫描：先严格（overflow 可滚），再宽松（hidden 也程序滚动，救 niceScroll 失效容器）
        for (var pass = 0; pass < 2; pass++) {
          var roomFn = pass === 0 ? roomStrict : roomLoose;
          for (var s = 0; s < stack.length; s++) {
            var cur = stack[s];
            var depth = 0;
            while (cur && cur.nodeType === 1 && depth < 12) {
              depth++;
              if (roomFn(cur, delta, horizontal)) {
                if (horizontal) cur.scrollLeft += delta; else cur.scrollTop += delta;
                return;
              }
              cur = cur.parentElement;
            }
          }
        }
        // 根/html/body 兜底：宽松模式——niceScroll 常把根容器锁成 overflow:hidden，
        // 此时它是全页唯一有横向余量的元素，严格模式会漏掉；程序赋值仍然可滚
        var roots = [root, document.body, document.documentElement];
        for (var ri = 0; ri < roots.length; ri++) {
          var rel = roots[ri];
          if (rel && roomLoose(rel, delta, horizontal)) {
            if (horizontal) rel.scrollLeft += delta; else rel.scrollTop += delta;
            return;
          }
        }
      } catch (err) {}
    });
  }, { passive: true });
})();
`;

// 把 BrowserView 内部通过 window.__cinsidePostMessage 发回的消息转发到前端
function attachViewMessageRelay(view, side) {
  // 页面加载完成后注入细滚动条样式 + 拾取模式光标 CSS
  view.webContents.on("did-finish-load", () => {
    view.webContents.insertCSS(`
      ::-webkit-scrollbar { width: 4px; height: 4px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(148,163,184,.30); border-radius: 4px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(99,102,241,.45); }
      ::-webkit-scrollbar-corner { background: transparent; }
      .cinside-picking, .cinside-picking * { cursor: crosshair !important; }
      .cinside-picking *:hover { outline: 2px dashed #6366f1 !important; outline-offset: 1px !important; box-shadow: 0 0 0 4px rgba(99,102,241,.15) !important; }
      @keyframes cinside-pick-flash { 0% { outline: 3px solid #6366f1; outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0.30); } 70% { outline: 3px solid rgba(99,102,241,0.4); outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0.10); } 100% { outline: 3px solid rgba(99,102,241,0); outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0); } }
      .cinside-pick-flash { animation: cinside-pick-flash 0.28s ease-out forwards; }
    `).catch(() => {});
    // 页面重载后若拾取模式仍激活，重新注入拾取脚本
    if (pickingActive[side]) {
      // 绑定输入模式标记随导航丢失：重注入 picker 后必须补回，否则右键选列菜单静默失效
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[side]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
  });

  view.webContents.on("dom-ready", () => {
    // 在 DOM 就绪时立即注入屏蔽规则（比 did-finish-load 早很多，减少导航闪烁）
    applyBlockRules(side);
    view.webContents.executeJavaScript(SCROLL_ASSIST_SCRIPT).catch(() => {});
    view.webContents.executeJavaScript(`
      (function () {
        if (window.__cinsideRelayInstalled) return;
        window.__cinsideRelayInstalled = true;
        window.__cinsidePostMessage = function (payload) {
          try { console.log('[cinside-relay]', JSON.stringify(payload)); } catch (e) {}
        };
        // Ctrl+滚轮缩放：passive:true 不阻塞页面正常滚动
        // 默认缩放已在主进程通过 setLayoutZoomResizingEnabled(false) 禁用
        window.addEventListener('wheel', function (e) {
          if (e.ctrlKey) {
            console.log('[cinside-relay]', JSON.stringify({ kind: 'ctrl-wheel', deltaY: e.deltaY }));
          }
        }, { passive: true });
      })();
    `).catch(() => {});
    // 重新应用亮度（导航后页面重置，filter 会丢失）
    applyBrightness(view, side);
  });

  // 页面内导航（SPA 路由、hash 变化等）后，重注入拾取脚本
  view.webContents.on("did-navigate", () => {
    // 父页面导航时关闭弹窗
    closePopupView(side);
    if (pickingActive[side]) {
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[side]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
    // 导航后立即注入屏蔽规则（dom-ready 也会注入，这里作为兜底）
    applyBlockRules(side);
  });
  view.webContents.on("did-navigate-in-page", () => {
    if (pickingActive[side]) {
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[side]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
    // SPA 路由变化后重新注入屏蔽规则（SPA 可能重新渲染了被屏蔽元素）
    applyBlockRules(side);
  });

  // LOOP 常驻右键绑定 / CINSIDEmini：整页加载完成后补武装（window 标记随导航丢失）
  view.webContents.on("did-finish-load", () => {
    if (loopBindArmed[side]) syncLoopBindArming(side);
    if (miniArmed[side]) syncMiniArming(side);
  });

  // 加载状态变化：通知前端 loading 开始/结束
  view.webContents.on("did-start-loading", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("view-message", { side, payload: { kind: "view-loading", loading: true } });
    }
  });
  view.webContents.on("did-stop-loading", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("view-message", { side, payload: { kind: "view-loading", loading: false } });
      // 页面加载完成后强制重绘 BrowserView，解决内容更新不显示的问题
      // 使用版本号防止旧 setTimeout 的 bounds 覆盖渲染进程发送的新 bounds
      if (mainWindow.getBrowserViews().includes(view)) {
        const b = view.getBounds();
        view._cinsideBoundsVer = (view._cinsideBoundsVer || 0) + 1;
        const ver = view._cinsideBoundsVer;
        setTimeout(() => {
          if (ver === view._cinsideBoundsVer && !view.webContents.isDestroyed()) {
            try { view.setBounds(b); } catch (_) {}
          }
        }, 50);
      }
    }
  });
  view.webContents.on("did-fail-load", (_e, errorCode, _errorDescription, validatedURL) => {
    if (errorCode !== -3 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("view-message", { side, payload: { kind: "view-loading", loading: false, error: errorCode, url: validatedURL } });
    }
  });

  // 监听 console message，把 [cinside-relay] 前缀的日志解析回前端
  view.webContents.on("console-message", (details, _level, legacyMessage) => {
    const message = details && typeof details.message === "string" ? details.message : legacyMessage;
    if (typeof message !== "string") return;
    // 全量转发 BrowserView console 日志到调试文件
    if (message.startsWith("[onPick]") || message.startsWith("[BrowserPane")) {
      debugLog(`[view:${side}] ${message}`);
    }
    const tag = "[cinside-relay]";
    if (message.startsWith(tag)) {
      try {
        const payload = JSON.parse(message.slice(tag.length).trim());
        // Ctrl+滚轮缩放：直接在主进程调整 zoom factor
        if (payload.kind === "ctrl-wheel") {
          const cur = view.webContents.getZoomFactor();
          const next = Math.max(0.5, Math.min(3.0, Math.round((cur + (payload.deltaY < 0 ? 0.1 : -0.1)) * 100) / 100));
          if (next !== cur) {
            try { view.webContents.setZoomFactor(next); } catch (_) {}
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send("view-message", { side, payload: { kind: "zoom-changed", factor: next } });
            }
          }
          return;
        }
        debugLog(`[main] relay ${side}: kind=${payload.kind}, tag=${payload.tag || "n/a"}, selector=${payload.selector || "n/a"}`);
        // 右键菜单请求：前端需要返回 Excel 列列表，这里需要特殊处理
        // 前端通过 view-message 收到后，用 executeJavaScript 回传列列表到 picker 脚本
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("view-message", { side, payload });
        }
      } catch (_) {}
    }
  });

  // 拦截 window.open()：在主窗口创建覆盖弹窗 BrowserView
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url && url !== "about:blank") {
      createPopupView(side, url, mainWindow);
    }
    return { action: "deny" };
  });
}

// ============ 弹窗（window.open）管理 ============
// 当网页调用 window.open() 时，创建一个覆盖在父 view 上的 BrowserView
// 支持：拾取元素、高亮、关闭弹窗
const popupViews = {}; // side -> { view, win, url }

// 弹窗居中：在父 view bounds 内按 82% 缩放并居中（最小 520x400，不超过父 view）
function computePopupBounds(parentBounds) {
  const pw = parentBounds.width || 800;
  const ph = parentBounds.height || 600;
  const w = Math.max(Math.min(Math.round(pw * 0.82), pw), Math.min(520, pw));
  const h = Math.max(Math.min(Math.round(ph * 0.82), ph), Math.min(400, ph));
  return {
    x: (parentBounds.x || 0) + Math.round((pw - w) / 2),
    y: (parentBounds.y || 0) + Math.round((ph - h) / 2),
    width: w,
    height: h,
  };
}

function createPopupView(parentSide, url, win) {
  // 先关闭已有的弹窗
  closePopupView(parentSide);
  debugLog(`[popup] 创建弹窗: side=${parentSide} url=${String(url || "").slice(0, 200)}`);

  if (!win || win.isDestroyed()) return;

  // 获取父 view 及其 bounds
  const detachedSide = parentSide === "left" ? "browser-left" : "browser-right";
  const isDetached = !!detachedPanels[detachedSide] && !detachedPanels[detachedSide].isDestroyed();
  const parentView = isDetached
    ? detachedPanels[detachedSide + "_view"]
    : (parentSide === "left" ? leftBrowserView : rightBrowserView);
  if (!parentView) return;

  let parentBounds;
  try { parentBounds = parentView.getBounds(); } catch (_) { parentBounds = { x: 0, y: 0, width: 800, height: 600 }; }

  const view = new BrowserView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
  });
  // 禁用默认 Ctrl+滚轮缩放（与主 view 一致）
  try {
    view.webContents.setLayoutZoomResizingEnabled(false);
    view.webContents.setVisualZoomResizingEnabled(false);
  } catch (_) {}

  // 附加消息中继（与主 view 完全一致）
  view.webContents.on("did-finish-load", () => {
    view.webContents.insertCSS(`
      ::-webkit-scrollbar { width: 4px; height: 4px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(148,163,184,.30); border-radius: 4px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(99,102,241,.45); }
      ::-webkit-scrollbar-corner { background: transparent; }
      .cinside-picking, .cinside-picking * { cursor: crosshair !important; }
      .cinside-picking *:hover { outline: 2px dashed #6366f1 !important; outline-offset: 1px !important; box-shadow: 0 0 0 4px rgba(99,102,241,.15) !important; }
      @keyframes cinside-pick-flash { 0% { outline: 3px solid #6366f1; outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0.30); } 70% { outline: 3px solid rgba(99,102,241,0.4); outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0.10); } 100% { outline: 3px solid rgba(99,102,241,0); outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0); } }
      .cinside-pick-flash { animation: cinside-pick-flash 0.28s ease-out forwards; }
    `).catch(() => {});
    // 页面加载后若拾取模式激活，注入拾取脚本
    const picking = isDetached ? detachedPickingActive[detachedSide] : pickingActive[parentSide];
    if (picking) {
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[parentSide]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
    // LOOP 常驻右键绑定 / CINSIDEmini：弹窗整页加载后同样补武装
    if (loopBindArmed[parentSide]) syncLoopBindArming(parentSide);
    if (miniArmed[parentSide]) syncMiniArming(parentSide);
  });

  view.webContents.on("dom-ready", () => {
    view.webContents.executeJavaScript(SCROLL_ASSIST_SCRIPT).catch(() => {});
    view.webContents.executeJavaScript(`
      (function () {
        if (window.__cinsideRelayInstalled) return;
        window.__cinsideRelayInstalled = true;
        window.__cinsidePostMessage = function (payload) {
          try { console.log('[cinside-relay]', JSON.stringify(payload)); } catch (e) {}
        };
        // Ctrl+滚轮缩放：passive:true 不阻塞页面正常滚动
        window.addEventListener('wheel', function (e) {
          if (e.ctrlKey) {
            console.log('[cinside-relay]', JSON.stringify({ kind: 'ctrl-wheel', deltaY: e.deltaY }));
          }
        }, { passive: true });
      })();
    `).catch(() => {});
  });

  view.webContents.on("did-navigate", () => {
    const picking = isDetached ? detachedPickingActive[detachedSide] : pickingActive[parentSide];
    if (picking) {
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[parentSide]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
  });
  view.webContents.on("did-navigate-in-page", () => {
    const picking = isDetached ? detachedPickingActive[detachedSide] : pickingActive[parentSide];
    if (picking) {
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[parentSide]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
  });

// 弹窗内的 console-message 转发到前端（side = parentSide，拾取结果正常回传）
view.webContents.on("console-message", (details, _level, legacyMessage) => {
  const message = details && typeof details.message === "string" ? details.message : legacyMessage;
  if (typeof message !== "string") return;
  if (message.startsWith("[onPick]") || message.startsWith("[BrowserPane")) {
    debugLog(`[popup:${side}] ${message}`);
  }
  const tag = "[cinside-relay]";
  if (message.startsWith(tag)) {
    try {
      const payload = JSON.parse(message.slice(tag.length).trim());
      // 发给弹窗所在的窗口（fromPopup 标记：拾取结果来自弹窗，执行时路由到弹窗 view）
      if (win && !win.isDestroyed()) {
        win.webContents.send("view-message", { side: parentSide, payload, fromPopup: true });
      }
      // 如果是脱离窗口的弹窗，也要发给主窗口
      if (win !== mainWindow && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("view-message", { side: parentSide, payload, fromPopup: true });
      }
    } catch (_) {}
  }
  });

  // 弹窗内再次 window.open：替换当前弹窗
  view.webContents.setWindowOpenHandler(({ url: subUrl }) => {
    if (subUrl && subUrl !== "about:blank") {
      createPopupView(parentSide, subUrl, win);
    }
    return { action: "deny" };
  });

  // 加载 URL 并设置 bounds（居中于父 view，四周露出父页面）
  view.webContents.loadURL(url);
  view.setBounds(computePopupBounds(parentBounds));
  win.addBrowserView(view);

  popupViews[parentSide] = { view, win, url };

  // 通知前端弹窗已创建
  notifyPopupCreated(parentSide, url, win);
}

function closePopupView(parentSide) {
  const popup = popupViews[parentSide];
  if (!popup) return;
  try {
    if (popup.win && !popup.win.isDestroyed()) {
      popup.win.removeBrowserView(popup.view);
    }
    if (popup.view.webContents && !popup.view.webContents.isDestroyed()) {
      popup.view.webContents.close();
    }
  } catch (e) {
    console.warn("[closePopupView]", e?.message || e);
  }
  popupViews[parentSide] = null;
  notifyPopupClosed(parentSide);
}

function notifyPopupCreated(parentSide, url, win) {
  const data = { parentSide, url };
  if (win && !win.isDestroyed()) win.webContents.send("popup-created", data);
  if (win !== mainWindow && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("popup-created", data);
  }
}

function notifyPopupClosed(parentSide) {
  const data = { parentSide };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("popup-closed", data);
  }
  // 也通知所有脱离窗口
  for (const key of Object.keys(detachedPanels)) {
    const w = detachedPanels[key];
    if (w && !w.isDestroyed()) {
      w.webContents.send("popup-closed", data);
    }
  }
}

function closeAllPopupViews() {
  for (const side of Object.keys(popupViews)) {
    closePopupView(side);
  }
}

// ============ 通用 view 操作 ============
// 跟踪每个 side 的拾取模式状态：导航/重载后需重注入拾取脚本
const pickingActive = { left: false, right: false };
// 跟踪每个 side 的「绑定输入」右键选列模式：picker 重注入会把 __cinsideBindInputMode 重置为 false，
// 必须在每次重注入后按此状态补回，否则绑定中点一次按钮跳转页面后右键选 Excel 列就静默失效
const bindInputModeActive = { left: false, right: false };
// 跟踪每个 side 的「LOOP 常驻右键绑定」武装：选好 LOOP 列后开启，
// 无需进入绑定模式即可右键输入框选列绑定（循环起点）。独立于 picker 生命周期，
// 由 syncLoopBindArming 在每次页面加载/导航后补注入。
const loopBindArmed = { left: false, right: false };
// 各侧当前 LOOP 列名：右键菜单置顶「⚡ LOOP 列」一键绑定项用
const loopBindCol = { left: "", right: "" };
// CINSIDEmini：常驻右键快捷动作菜单（无需进入任何模式，右键网页元素直接选「点击/输入/选中」）。
// 独立于 picker 生命周期，由 syncMiniArming 在页面加载/导航后补注入。
const miniArmed = { left: false, right: false };

// 把 LOOP 常驻右键绑定标记注入指定 webContents（含 iframe 武装），幂等。
// 监听器只装一次（__cinsideLoopCtxInstalled）；开关只改 __cinsideLoopBindArmed。
function buildLoopBindArmScript(enabled, loopCol) {
  const colJson = JSON.stringify(typeof loopCol === "string" ? loopCol : "");
  return `
(function () {
  window.__cinsideLoopBindArmed = ${enabled ? "true" : "false"};
  window.__cinsideLoopCol = ${colJson};
  if (!${enabled ? "true" : "false"}) return 'disarmed';
  if (window.__cinsideLoopCtxInstalled) return 'armed';
  window.__cinsideLoopCtxInstalled = true;
  var handler = function (e) {
    // picker 在绑定模式下自己处理右键（onContextMenu 已接管），避免双菜单
    if (window.__cinsidePickerActive && window.__cinsideBindInputMode) return;
    // CINSIDEmini 显式开启时优先接管（它的菜单口径更全：任意元素可点/输入/选中）
    if (window.__cinsideMiniArmed) return;
    if (window.__cinsideOnContextMenu) {
      try { window.__cinsideOnContextMenu(e); } catch (_) {}
    }
  };
  var armDoc = function (doc) {
    if (!doc || doc.__cinsideLoopCtxArmed) return;
    try {
      doc.addEventListener('contextmenu', handler, true);
      doc.__cinsideLoopCtxArmed = true;
    } catch (_) {}
  };
  var armAll = function () {
    armDoc(document);
    try {
      var frames = document.querySelectorAll('iframe, frame');
      for (var i = 0; i < frames.length; i++) {
        try { armDoc(frames[i].contentDocument); } catch (_) {}
      }
    } catch (_) {}
  };
  armAll();
  // iframe 异步加载完成后补挂
  setTimeout(armAll, 800);
  setTimeout(armAll, 2500);
  return 'armed';
})();
`;
}

// CINSIDEmini 常驻右键菜单武装：只挂 contextmenu 监听（不动左键拾取），
// handler 调用 picker 脚本里的 __cinsideOnContextMenu（含 mini 菜单逻辑）。
// 监听器只装一次（__cinsideMiniCtxInstalled）；开关只改 __cinsideMiniArmed。
function buildMiniArmScript(enabled) {
  return `
(function () {
  window.__cinsideMiniArmed = ${enabled ? "true" : "false"};
  if (!${enabled ? "true" : "false"}) return 'disarmed';
  if (window.__cinsideMiniCtxInstalled) return 'armed';
  window.__cinsideMiniCtxInstalled = true;
  var handler = function (e) {
    // picker「绑定输入」模式优先；同一事件被多个常驻监听器投递时由 onContextMenu 内部去重
    if (window.__cinsidePickerActive && window.__cinsideBindInputMode) return;
    if (window.__cinsideOnContextMenu) {
      try { window.__cinsideOnContextMenu(e); } catch (_) {}
    }
  };
  var armDoc = function (doc) {
    if (!doc || doc.__cinsideMiniCtxArmed) return;
    try {
      doc.addEventListener('contextmenu', handler, true);
      doc.__cinsideMiniCtxArmed = true;
    } catch (_) {}
  };
  var armAll = function () {
    armDoc(document);
    try {
      var frames = document.querySelectorAll('iframe, frame');
      for (var i = 0; i < frames.length; i++) {
        try { armDoc(frames[i].contentDocument); } catch (_) {}
      }
    } catch (_) {}
  };
  armAll();
  setTimeout(armAll, 800);
  setTimeout(armAll, 2500);
  return 'armed';
})();
`;
}

// 按当前状态把 LOOP 武装标记补到主 view / 脱离 view / 弹窗（页面导航会清掉 window 标记）
function syncLoopBindArming(side) {
  const enabled = !!loopBindArmed[side];
  if (!enabled) return;
  const script = buildLoopBindArmScript(true, loopBindCol[side]);
  const targets = [];
  const mainView = side === "left" ? leftBrowserView : rightBrowserView;
  if (mainView && mainView.webContents && !mainView.webContents.isDestroyed()) targets.push(mainView.webContents);
  const detached = detachedPanels[`browser-${side}_view`];
  if (detached && detached.webContents && !detached.webContents.isDestroyed()) targets.push(detached.webContents);
  const popup = popupViews[side];
  if (popup && popup.view && !popup.view.webContents.isDestroyed()) targets.push(popup.view.webContents);
  for (const wc of targets) {
    // picker 未注入时 onContextMenu 不存在：先注入 picker（保持停用态），再挂常驻右键
    wc.executeJavaScript(`(function(){ if (!window.__cinsideOnContextMenu) { return 'need-picker'; } return 'ok'; })()`)
      .then((r) => {
        if (r === 'need-picker') {
          return wc.executeJavaScript(ELEMENT_PICKER_SCRIPT)
            .then(() => wc.executeJavaScript("window.__cinsidePickerActive = false; document.body.classList.remove('cinside-picking'); if (window.__cinsideRemoveFrameArms) { try { window.__cinsideRemoveFrameArms(); } catch (_) {} }"));
        }
      })
      .then(() => wc.executeJavaScript(script))
      .catch(() => {});
  }
}

// CINSIDEmini：按当前状态把 mini 武装标记补到主 view / 脱离 view / 弹窗（window 标记随导航丢失）
function syncMiniArming(side) {
  const enabled = !!miniArmed[side];
  if (!enabled) return;
  const script = buildMiniArmScript(true);
  const targets = [];
  const mainView = side === "left" ? leftBrowserView : rightBrowserView;
  if (mainView && mainView.webContents && !mainView.webContents.isDestroyed()) targets.push(mainView.webContents);
  const detached = detachedPanels[`browser-${side}_view`];
  if (detached && detached.webContents && !detached.webContents.isDestroyed()) targets.push(detached.webContents);
  const popup = popupViews[side];
  if (popup && popup.view && popup.view.webContents && !popup.view.webContents.isDestroyed()) targets.push(popup.view.webContents);
  for (const wc of targets) {
    // picker 未注入时 onContextMenu 不存在：先注入 picker（保持停用态），再挂 mini 右键
    wc.executeJavaScript(`(function(){ if (!window.__cinsideOnContextMenu) { return 'need-picker'; } return 'ok'; })()`)
      .then((r) => {
        if (r === 'need-picker') {
          return wc.executeJavaScript(ELEMENT_PICKER_SCRIPT)
            .then(() => wc.executeJavaScript("window.__cinsidePickerActive = false; document.body.classList.remove('cinside-picking'); if (window.__cinsideRemoveFrameArms) { try { window.__cinsideRemoveFrameArms(); } catch (_) {} }"));
        }
      })
      .then(() => wc.executeJavaScript(script))
      .catch(() => {});
  }
}
// 跟踪每个 side 的元素屏蔽规则（含 mode），导航/重载后自动重注入
const blockRulesBySide = { left: [], right: [] };
// 缓存每个 side 的完整屏蔽 CSS 字符串，导航开始时立即 insertCSS 防闪烁
const blockCssBySide = { left: "", right: "" };
// insertCSS 返回的 key，用于移除旧规则
let blockCssKey = { left: null, right: null };
// 折叠规则的 JS key，用于移除旧脚本
let blockJsKey = { left: null, right: null };
// 屏蔽规则按 host 持久化到 userData：preload 在 document_start 就要拿到 CSS，
// 等前端 renderer 启动再推送就来不及（跳转/刷新时侧边栏会先闪现一帧）
const BLOCK_RULES_FILE = path.join(app.getPath("userData"), "block-rules.json");
let persistedBlockRules = {};
try {
  const parsed = JSON.parse(fs.readFileSync(BLOCK_RULES_FILE, "utf8"));
  if (parsed && typeof parsed === "object") persistedBlockRules = parsed;
} catch (_) {}
let blockRulesSaveTimer = null;
function schedulePersistBlockRules() {
  if (blockRulesSaveTimer) clearTimeout(blockRulesSaveTimer);
  blockRulesSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(BLOCK_RULES_FILE, JSON.stringify(persistedBlockRules)); } catch (_) {}
  }, 300);
}
// 由规则数组计算屏蔽/折叠 CSS（applyBlockRules 与 preload 的 document_start 注入共用）
function computeBlockCss(rules) {
  var hideSelectors = [];
  var collapseSelectors = [];
  var autoSidebarDetect = false;
  (rules || []).forEach(function (r) {
    if (r.mode === "collapse") {
      collapseSelectors.push(r.selector);
      // 自动侧边栏折叠选择器特征：包含 [class*= 或 aside 标签
      if (r.selector.indexOf("[class*=") >= 0 || r.selector === "aside" || r.selector.indexOf("[id*=") >= 0) {
        autoSidebarDetect = true;
      }
    } else {
      hideSelectors.push(r.selector);
    }
  });

  var cssParts = [];
  if (hideSelectors.length > 0) {
    cssParts.push(hideSelectors.join(",\n") + " { display: none !important; }");
  }
  // 手动折叠规则的 CSS（选择器精确匹配）：width:0 + transform 双保险
  var manualCollapseSels = collapseSelectors.filter(function(s) {
    return s.indexOf("[class*=") < 0 && s !== "aside" && s.indexOf("[id*=") < 0;
  });
  if (manualCollapseSels.length > 0) {
    cssParts.push(manualCollapseSels.map(function (s) {
      return s + " { width: 0 !important; min-width: 0 !important; max-width: 0 !important; overflow: hidden !important; padding: 0 !important; margin: 0 !important; border: 0 !important; flex: 0 0 0 !important; transform: translateX(-100%) !important; transition: transform 0.25s ease-out, width 0.25s ease-out; }";
    }).join("\n"));
  }
  // 自动检测到的侧边栏折叠类
  cssParts.push(".cinside-sidebar-hidden { width: 0 !important; min-width: 0 !important; max-width: 0 !important; overflow: hidden !important; padding: 0 !important; margin: 0 !important; border: 0 !important; flex: 0 0 0 !important; opacity: 0 !important; pointer-events: none !important; transition: width 0.25s ease-out, opacity 0.2s ease-out; }");
  cssParts.push(".cinside-sidebar-hidden.cinside-sidebar-left { transform: translateX(-105%) !important; }");
  cssParts.push(".cinside-sidebar-hidden.cinside-sidebar-right { transform: translateX(105%) !important; }");
  cssParts.push(".cinside-expanded { width: revert !important; min-width: revert !important; max-width: revert !important; overflow: revert !important; padding: revert !important; margin: revert !important; border: revert !important; flex: revert !important; transform: none !important; opacity: 1 !important; pointer-events: auto !important; }");

  // 自动侧边栏折叠：直接用 CSS 折叠所有匹配选择器的元素（不等 JS 检测）
  // 排除已被用户手动展开的 (.cinside-expanded)
  if (autoSidebarDetect) {
    var autoCollapseCss = collapseSelectors.filter(function(s) {
      return s.indexOf("[class*=") >= 0 || s === "aside" || s.indexOf("[id*=") >= 0;
    }).map(function(s) {
      return s + ":not(.cinside-expanded) { width: 0 !important; min-width: 0 !important; max-width: 0 !important; overflow: hidden !important; padding: 0 !important; margin: 0 !important; border: 0 !important; flex: 0 0 0 !important; opacity: 0 !important; pointer-events: none !important; }";
    });
    if (autoCollapseCss.length > 0) {
      cssParts.push(autoCollapseCss.join("\n"));
    }
  }
  return { css: cssParts.join("\n"), hideSelectors, collapseSelectors, manualCollapseSels, autoSidebarDetect };
}
// BrowserPane 亮度（0.3~2.0），导航/重载后自动重新应用
const browserBrightness = { left: 1.0, right: 1.0 };

function applyBrightness(view, side) {
  if (!view || !view.webContents || view.webContents.isDestroyed()) return;
  const val = browserBrightness[side] ?? 1.0;
  const filter = Math.abs(val - 1.0) < 0.001 ? "" : `brightness(${val})`;
  // 应用到 body 而非 documentElement，避免在 <html> 上创建新的合成层导致根滚动器滚轮事件失效
  view.webContents.executeJavaScript(
    `document.body.style.filter=${JSON.stringify(filter)};void 0;`
  ).catch(() => {});
}

function applyBlockRules(side) {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!view) return;
  var oldCssKey = blockCssKey[side];
  blockCssKey[side] = null;
  const rules = blockRulesBySide[side];
  if (!rules || rules.length === 0) {
    // 无规则：移除旧CSS（insertCSS + style标签），并注入清理JS恢复被折叠的元素
    blockCssBySide[side] = "";
    if (oldCssKey) view.webContents.removeInsertedCSS(oldCssKey).catch(() => {});
    view.webContents.executeJavaScript(
      "(function(){['cinside-block-style','cinside-block-early'].forEach(function(id){var s=document.getElementById(id);if(s)s.remove();});})();"
    ).catch(() => {});
    var cleanupJs = "(function() {\n" +
      "  document.querySelectorAll('.cinside-sidebar-hidden, .cinside-collapsed').forEach(function(el) {\n" +
      "    el.classList.remove('cinside-sidebar-hidden', 'cinside-sidebar-left', 'cinside-sidebar-right', 'cinside-collapsed', 'cinside-expanded');\n" +
      "    el.style.removeProperty('width');\n" +
      "    el.style.removeProperty('min-width');\n" +
      "    el.style.removeProperty('max-width');\n" +
      "    el.style.removeProperty('overflow');\n" +
      "    el.style.removeProperty('transform');\n" +
      "    el.style.removeProperty('opacity');\n" +
      "    el.style.removeProperty('pointer-events');\n" +
      "    el.style.removeProperty('padding');\n" +
      "    el.style.removeProperty('margin');\n" +
      "    el.style.removeProperty('border');\n" +
      "    el.style.removeProperty('flex');\n" +
      "    delete el.dataset.cinsideAutoMarked;\n" +
      "    delete el.dataset.cinsideCollapsed;\n" +
      "    delete el.dataset.cinsideForceCollapsed;\n" +
      "    delete el.dataset.cinsideCollapse;\n" +
      "    delete el.dataset.cinsideBtnAttached;\n" +
      "  });\n" +
      "  document.querySelectorAll('.cinside-expand-btn').forEach(function(b) { b.remove(); });\n" +
      "})();";
    view.webContents.executeJavaScript(cleanupJs).catch(() => {});
    return;
  }

  var computed = computeBlockCss(rules);
  var collapseSelectors = computed.collapseSelectors;
  var manualCollapseSels = computed.manualCollapseSels;
  var autoSidebarDetect = computed.autoSidebarDetect;

  if (computed.css) {
    var fullCss = computed.css;
    // 缓存 CSS 字符串（调试/备份用）
    blockCssBySide[side] = fullCss;
    // 方式1：executeJavaScript 同步注入 <style> 标签 —— 比 insertCSS 更快生效，
    // 在 dom-ready 时能在页面渲染前立即应用 CSS，避免侧边栏先显示再被隐藏的闪烁
    var styleInjectJs = "(function(){\n" +
      "  var existing = document.getElementById('cinside-block-style');\n" +
      "  if (existing) existing.remove();\n" +
      "  var early = document.getElementById('cinside-block-early');\n" +
      "  if (early) early.remove();\n" +
      "  var style = document.createElement('style');\n" +
      "  style.id = 'cinside-block-style';\n" +
      "  style.textContent = " + JSON.stringify(fullCss) + ";\n" +
      "  (document.head || document.documentElement).appendChild(style);\n" +
      "})();";
    view.webContents.executeJavaScript(styleInjectJs).catch(() => {});
    // 方式2：insertCSS 作为持久化备份（防止页面 JS 移除 <style> 标签）；
    // 关键：使用 user origin —— Electron 的 user 样式会跨导航持久应用到该
    // webContents 的所有后续页面，能确保跳转后新页面在首次渲染前就应用屏蔽/折叠
    // CSS，避免侧边栏先画出来再被隐藏的闪烁。author origin 不会跨导航持久化。
    view.webContents.insertCSS(fullCss, { cssOrigin: "user" }).then(function (key) {
      blockCssKey[side] = key;
      if (oldCssKey) {
        view.webContents.removeInsertedCSS(oldCssKey).catch(() => {});
      }
    }).catch(() => {});
  } else if (oldCssKey) {
    view.webContents.removeInsertedCSS(oldCssKey).catch(() => {});
    view.webContents.executeJavaScript(
      "(function(){['cinside-block-style','cinside-block-early'].forEach(function(id){var s=document.getElementById(id);if(s)s.remove();});})();"
    ).catch(() => {});
  }

  // 折叠 JS：手动选择器折叠 + 可选的自动几何检测
  if (collapseSelectors.length > 0) {
    view.webContents.executeJavaScript(buildCollapseJs(manualCollapseSels, autoSidebarDetect)).catch(() => {});
  }
}

// 折叠 JS 构建器：applyBlockRules（dom-ready 注入）与 preload（document_start 注入）共用。
// document_start 时 body 可能尚未创建，观察者挂在 documentElement 上（subtree 覆盖后续整个 body）。
// 幂等性由 DOM dataset 守卫保证（cinsideCollapsed/cinsideAutoMarked/cinsideBtnAttached/cinsideToggled 跨 JS 世界共享），
// 因此 preload（隔离世界）与 dom-ready（主世界）各跑一遍不会重复折叠或重复挂按钮。
function buildCollapseJs(manualCollapseSels, autoSidebarDetect) {
  return "(function() {\n" +
      "  var manualSels = " + JSON.stringify(manualCollapseSels) + ";\n" +
      "  var autoDetect = " + (autoSidebarDetect ? "true" : "false") + ";\n" +
      "  var scanTimer = null;\n" +
      "  function scheduleScan() {\n" +
      "    if (scanTimer) return;\n" +
      "    scanTimer = setTimeout(doScan, 16);\n" +
      "  }\n" +
      "  // 强制折叠手动选择的元素\n" +
      "  function forceCollapseManual(el) {\n" +
      "    if (el.dataset.cinsideCollapsed === '1') return;\n" +
      "    el.dataset.cinsideCollapsed = '1';\n" +
      "    el.classList.add('cinside-collapsed');\n" +
      "    el.style.setProperty('width', '0px', 'important');\n" +
      "    el.style.setProperty('min-width', '0px', 'important');\n" +
      "    el.style.setProperty('max-width', '0px', 'important');\n" +
      "    el.style.setProperty('overflow', 'hidden', 'important');\n" +
      "    el.style.setProperty('transform', 'translateX(-100%)', 'important');\n" +
      "    // 尝试点击网站的原生关闭按钮，然后回收父容器预留空间\n" +
      "    try { tryClickNativeToggle(el, 'left'); } catch(e) {}\n" +
      "    setTimeout(function() { try { reclaimParentSpace(el, 'left'); } catch(e) {} }, 250);\n" +
      "    setTimeout(function() { try { reclaimParentSpace(el, 'left'); } catch(e) {} }, 900);\n" +
      "    var obs = new MutationObserver(function() {\n" +
      "      if (el.classList.contains('cinside-expanded')) return;\n" +
      "      el.style.setProperty('width', '0px', 'important');\n" +
      "      el.style.setProperty('min-width', '0px', 'important');\n" +
      "      el.style.setProperty('max-width', '0px', 'important');\n" +
      "      el.style.setProperty('overflow', 'hidden', 'important');\n" +
      "      el.style.setProperty('transform', 'translateX(-100%)', 'important');\n" +
      "    });\n" +
      "    obs.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });\n" +
      "  }\n" +
      "  // 尝试点击网站自身提供的侧边栏关闭/折叠/切换按钮（优先于纯样式隐藏）\n" +
      "  function tryClickNativeToggle(el, side) {\n" +
      "    if (el.dataset.cinsideToggled === '1') return false;\n" +
      "    el.dataset.cinsideToggled = '1';\n" +
      "    var elId = el.id ? el.id : null;\n" +
      "    var toggles = [];\n" +
      "    var addToggle = function(btn, score) {\n" +
      "      if (!btn || btn.dataset && btn.dataset.cinsideToggleTried === '1') return;\n" +
      "      try { btn.dataset.cinsideToggleTried = '1'; } catch(e) {}\n" +
      "      toggles.push({ b: btn, score: score || 0 });\n" +
      "    };\n" +
      "    // 1) 侧边栏内部：通常有一个收起/关闭按钮（chevron / × / toggle 图标）\n" +
      "    try {\n" +
      "      var innerCandidates = el.querySelectorAll('button, [role=\"button\"], [data-toggle], [aria-controls], a[href=\"#\"], [class*=\"icon\" i], svg, i');\n" +
      "      for (var ii = 0; ii < innerCandidates.length; ii++) {\n" +
      "        var c = innerCandidates[ii];\n" +
      "        var txt = ((c.textContent || '') + ' ' + (c.getAttribute('aria-label') || '') + ' ' + (c.getAttribute('title') || '') + ' ' + (c.className || '') + ' ' + (c.id || '')).toLowerCase();\n" +
      "        var s = 0;\n" +
      "        if (/(collapse|toggle|hide|close|minimize|收起|折叠|关闭|drawer|sider|sidebar|chevron|angle-left|angle-right|arrow-left|arrow-right|leftarrow|rightarrow|back|nav-toggle|menu|退出|收起侧栏|[×x»«<>]|三)/.test(txt)) s += 3;\n" +
      "        if (c.querySelector('svg, i, [class*=\"icon\" i]')) s += 1;\n" +
      "        if (s >= 3) addToggle(c, s);\n" +
      "      }\n" +
      "    } catch(e) {}\n" +
      "    // 2) 外部：aria-controls 指向该侧边栏的元素\n" +
      "    if (elId) {\n" +
      "      try {\n" +
      "        var controlled = document.querySelectorAll('[aria-controls=\"' + elId + '\"]');\n" +
      "        for (var ci = 0; ci < controlled.length; ci++) addToggle(controlled[ci], 5);\n" +
      "      } catch(e) {}\n" +
      "      try {\n" +
      "        var dtgt = document.querySelectorAll('[data-target=\"#' + elId + '\"]');\n" +
      "        for (var di = 0; di < dtgt.length; di++) addToggle(dtgt[di], 4);\n" +
      "      } catch(e) {}\n" +
      "    }\n" +
      "    // 3) 通用切换按钮选择器（顶部常见的汉堡/三横线等）\n" +
      "    try {\n" +
      "      var generic = document.querySelectorAll('.sidebar-toggle, .toggle-sidebar, .sidebar-toggle-btn, .sider-trigger, .ant-layout-sider-trigger, .drawer-toggle, .menu-toggle, .hamburger, .burger, .nav-toggle, .btn-collapse, .btn-menu, .app-sidebar__toggle, .main-sidebar__toggle, #sidebar-toggle, #menu-toggle, [data-sidebar-toggle], [data-action=\"toggle-sidebar\"], [data-toggle=\"sidebar\"], [class*=\"sidebar-toggle\" i], [id*=\"sidebar-toggle\" i], [class*=\"sider-trigger\" i]');\n" +
      "      for (var gi = 0; gi < generic.length; gi++) {\n" +
      "        var g = generic[gi];\n" +
      "        var gSig = ((g.textContent || '') + ' ' + (g.getAttribute('aria-label') || '') + ' ' + (g.getAttribute('title') || '') + ' ' + (g.className || '') + ' ' + (g.id || '')).toLowerCase();\n" +
      "        var gScore = 3;\n" +
      "        if (/(collapse|toggle|hide|close|minimize|收起|折叠|关闭|menu|drawer|sider|sidebar|chevron|angle|arrow|hamburger|burger|nav|×|x|三|»|«)/.test(gSig)) gScore += 1;\n" +
      "        if (g.getAttribute('aria-expanded') === 'true') gScore += 1;\n" +
      "        addToggle(g, gScore);\n" +
      "      }\n" +
      "    } catch(e) {}\n" +
      "    // 4) 父容器中的兄弟元素（布局中经常在标题栏放 toggle 按钮）\n" +
      "    try {\n" +
      "      var parent = el.parentElement;\n" +
      "      if (parent) {\n" +
      "        var sibs = parent.querySelectorAll('button, [role=\"button\"], a[href=\"#\"], [class*=\"icon\" i], svg, i');\n" +
      "        for (var si = 0; si < sibs.length; si++) {\n" +
      "          var sb = sibs[si];\n" +
      "          if (sb === el || el.contains(sb)) continue;\n" +
      "          var sbSig = ((sb.textContent || '') + ' ' + (sb.getAttribute('aria-label') || '') + ' ' + (sb.getAttribute('title') || '') + ' ' + (sb.className || '') + ' ' + (sb.id || '')).toLowerCase();\n" +
      "          if (/(collapse|toggle|hide|close|minimize|收起|折叠|关闭|menu|drawer|sider|sidebar|chevron|angle|arrow|back|nav|hamburger|burger|[×x»«<>]|三)/.test(sbSig)) addToggle(sb, 2);\n" +
      "        }\n" +
      "      }\n" +
      "    } catch(e) {}\n" +
      "    // 按得分从高到低点击，最多尝试 3 个\n" +
      "    toggles.sort(function(a, b) { return b.score - a.score; });\n" +
      "    var clicked = 0;\n" +
      "    for (var ti = 0; ti < toggles.length && clicked < 3; ti++) {\n" +
      "      var t = toggles[ti].b;\n" +
      "      try {\n" +
      "        var rect = t.getBoundingClientRect && t.getBoundingClientRect();\n" +
      "        var cs = window.getComputedStyle(t);\n" +
      "        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || (rect && (rect.width < 2 || rect.height < 2))) continue;\n" +
      "        var ev = new MouseEvent('click', { bubbles: true, cancelable: true, view: window, composed: true });\n" +
      "        t.dispatchEvent(ev);\n" +
      "        if (typeof t.click === 'function') try { t.click(); } catch(e) {}\n" +
      "        clicked++;\n" +
      "        el.dataset.cinsideNativeToggled = '1';\n" +
      "      } catch(e) {}\n" +
      "    }\n" +
      "    return clicked > 0;\n" +
      "  }\n" +
      "  // 向上遍历容器，回收父/兄弟元素预留的侧边栏间距（grid/flex/margin/padding/left 等），消除黑区\n" +
      "  function reclaimParentSpace(el, side) {\n" +
      "    var marginSide = side === 'left' ? 'marginLeft' : 'marginRight';\n" +
      "    var marginSideCSS = side === 'left' ? 'margin-left' : 'margin-right';\n" +
      "    var paddingSide = side === 'left' ? 'paddingLeft' : 'paddingRight';\n" +
      "    var paddingSideCSS = side === 'left' ? 'padding-left' : 'padding-right';\n" +
      "    var posSide = side === 'left' ? 'left' : 'right';\n" +
      "    // 1) 处理兄弟元素：常见「兄弟 main 有 margin-left: 200px」或 padding-left 预留\n" +
      "    try {\n" +
      "      var parent = el.parentElement;\n" +
      "      if (parent) {\n" +
      "        for (var bi = 0; bi < parent.children.length; bi++) {\n" +
      "          var sib = parent.children[bi];\n" +
      "          if (sib === el) continue;\n" +
      "          try {\n" +
      "            var sibTag = (sib.tagName || '').toLowerCase();\n" +
      "            if (sibTag === 'script' || sibTag === 'style' || sibTag === 'link' || sibTag === 'meta' || sibTag === 'noscript') continue;\n" +
      "            var sCS = window.getComputedStyle(sib);\n" +
      "            var mv = parseFloat(sCS[marginSide]);\n" +
      "            var pv = parseFloat(sCS[paddingSide]);\n" +
      "            if (!isNaN(mv) && mv > 10) sib.style.setProperty(marginSideCSS, '0px', 'important');\n" +
      "            if (!isNaN(pv) && pv > 10) sib.style.setProperty(paddingSideCSS, '0px', 'important');\n" +
      "            var pos = sCS.position;\n" +
      "            if (pos === 'absolute' || pos === 'fixed' || pos === 'sticky' || pos === 'relative') {\n" +
      "              var lv = parseFloat(sCS[posSide]);\n" +
      "              if (!isNaN(lv) && lv > 10) sib.style.setProperty(posSide, '0px', 'important');\n" +
      "            }\n" +
      "          } catch(e) {}\n" +
      "        }\n" +
      "      }\n" +
      "    } catch(e) {}\n" +
      "    // 2) 向上遍历祖先，修正 grid/flex/margin/padding 预留（向上最多 8 层）\n" +
      "    var cur = el.parentElement;\n" +
      "    var depth = 0;\n" +
      "    while (cur && cur !== document.documentElement && depth < 8) {\n" +
      "      depth++;\n" +
      "      try {\n" +
      "        var curCS = window.getComputedStyle(cur);\n" +
      "        // Grid：把侧边栏对应列的宽度设为 0px（左→第一列，右→最后一列）\n" +
      "        if (curCS.display === 'grid' || curCS.display === 'inline-grid') {\n" +
      "          var tc = cur.style ? cur.style.gridTemplateColumns : '';\n" +
      "          if (!tc) tc = curCS.gridTemplateColumns;\n" +
      "          if (tc && /\\d/.test(tc)) {\n" +
      "            var cols = tc.trim().split(/\\s+/).filter(function(x) { return x.length > 0; });\n" +
      "            if (cols.length >= 2) {\n" +
      "              var targetIdx = side === 'left' ? 0 : cols.length - 1;\n" +
      "              var firstPx = parseFloat(cols[targetIdx]);\n" +
      "              if (!isNaN(firstPx) && firstPx > 0) {\n" +
      "                cols[targetIdx] = '0px';\n" +
      "                cur.style.setProperty('grid-template-columns', cols.join(' '), 'important');\n" +
      "              }\n" +
      "            }\n" +
      "          }\n" +
      "        }\n" +
      "        // 容器自身的 margin/padding/pos 预留\n" +
      "        var mvC = parseFloat(curCS[marginSide]);\n" +
      "        var pvC = parseFloat(curCS[paddingSide]);\n" +
      "        if (!isNaN(mvC) && mvC > 10) cur.style.setProperty(marginSideCSS, '0px', 'important');\n" +
      "        if (!isNaN(pvC) && pvC > 10) cur.style.setProperty(paddingSideCSS, '0px', 'important');\n" +
      "        var posC = curCS.position;\n" +
      "        if (posC === 'absolute' || posC === 'fixed' || posC === 'sticky' || posC === 'relative') {\n" +
      "          var lvC = parseFloat(curCS[posSide]);\n" +
      "          if (!isNaN(lvC) && lvC > 10) cur.style.setProperty(posSide, '0px', 'important');\n" +
      "        }\n" +
      "      } catch(e) {}\n" +
      "      cur = cur.parentElement;\n" +
      "    }\n" +
      "    // 3) 兜底：body/documentElement 上的 margin/padding 预留（部分框架会在这里偏移）\n" +
      "    try {\n" +
      "      var bodyCS = window.getComputedStyle(document.body);\n" +
      "      var bMv = parseFloat(bodyCS[marginSide]);\n" +
      "      var bPv = parseFloat(bodyCS[paddingSide]);\n" +
      "      if (!isNaN(bMv) && bMv > 10) document.body.style.setProperty(marginSideCSS, '0px', 'important');\n" +
      "      if (!isNaN(bPv) && bPv > 10) document.body.style.setProperty(paddingSideCSS, '0px', 'important');\n" +
      "      var docCS = window.getComputedStyle(document.documentElement);\n" +
      "      var dMv = parseFloat(docCS[marginSide]);\n" +
      "      var dPv = parseFloat(docCS[paddingSide]);\n" +
      "      if (!isNaN(dMv) && dMv > 10) document.documentElement.style.setProperty(marginSideCSS, '0px', 'important');\n" +
      "      if (!isNaN(dPv) && dPv > 10) document.documentElement.style.setProperty(paddingSideCSS, '0px', 'important');\n" +
      "    } catch(e) {}\n" +
      "  }\n" +
      "  // 自动检测侧边栏：通过几何特征\n" +
      "  function autoDetectSidebars() {\n" +
      "    var vw = window.innerWidth;\n" +
      "    var vh = window.innerHeight;\n" +
      "    var found = [];\n" +
      "    // 候选选择器：aside/nav + 各种常见侧边栏类名/id + body 前4层后代\n" +
      "    var candidateSels = 'aside, nav, [role=\"navigation\"], [class*=\"sidebar\" i], [class*=\"sider\" i], [class*=\"side-bar\" i], [class*=\"sidenav\" i], [class*=\"side-nav\" i], [class*=\"side-menu\" i], [class*=\"left-menu\" i], [class*=\"left-panel\" i], [class*=\"left-nav\" i], [class*=\"left-sidebar\" i], [class*=\"right-panel\" i], [class*=\"right-sidebar\" i], [class*=\"drawer\" i], [class*=\"nav-menu\" i], [class*=\"layout-sider\" i], [class*=\"ant-layout-sider\" i], [class*=\"el-aside\" i], [class*=\"app-sidebar\" i], [class*=\"main-sidebar\" i], [class*=\"menu-panel\" i], [class*=\"nav-panel\" i], [class*=\"sidebar-content\" i], [class*=\"side-content\" i], [id*=\"sidebar\" i], [id*=\"sidenav\" i], [id*=\"side-bar\" i]';\n" +
      "    var candidates = document.querySelectorAll(candidateSels);\n" +
      "    // 额外递归扫描 body 前 4 层，捕获无特征类名的侧边栏\n" +
      "    var extraEls = [];\n" +
      "    function collectLayer(root, depth) {\n" +
      "      if (depth > 4 || !root || !root.children) return;\n" +
      "      for (var i = 0; i < root.children.length; i++) {\n" +
      "        var child = root.children[i];\n" +
      "        try {\n" +
      "          var r = child.getBoundingClientRect();\n" +
      "          // 直接符合侧边栏特征的，加入候选\n" +
      "          if (r.width >= 80 && r.width <= 500 && r.height >= vh * 0.4 && (r.left <= 10 || r.right >= vw - 10)) {\n" +
      "            extraEls.push(child);\n" +
      "          }\n" +
      "          // 只有当元素足够大（>=60% 视口宽、>=40% 视口高）时才继续递归（容器元素）\n" +
      "          if (r.width >= vw * 0.5 && r.height >= vh * 0.4) {\n" +
      "            collectLayer(child, depth + 1);\n" +
      "          }\n" +
      "        } catch(e) {}\n" +
      "      }\n" +
      "    }\n" +
      "    collectLayer(document.body, 0);\n" +
      "    var candidatesArr = [].slice.call(candidates);\n" +
      "    for (var ei = 0; ei < extraEls.length; ei++) candidatesArr.push(extraEls[ei]);\n" +
      "    var seen = new Set();\n" +
      "    candidatesArr.forEach(function(el) {\n" +
      "      if (seen.has(el) || el.dataset.cinsideAutoMarked === '1' || el.classList.contains('cinside-expanded')) return;\n" +
      "      seen.add(el);\n" +
      "      try {\n" +
      "        // 测量自然尺寸：临时移除 CSS 折叠来测量\n" +
      "        var rect = el.getBoundingClientRect();\n" +
      "        var naturalW = rect.width;\n" +
      "        var naturalH = rect.height;\n" +
      "        if (naturalW === 0 || naturalH === 0) {\n" +
      "          // 被 CSS 预折叠了，临时彻底展开测量（覆盖所有被 CSS 隐藏的属性）\n" +
      "          var savedStyle = el.getAttribute('style') || '';\n" +
      "          el.style.setProperty('width', 'auto', 'important');\n" +
      "          el.style.setProperty('min-width', '0', 'important');\n" +
      "          el.style.setProperty('max-width', 'none', 'important');\n" +
      "          el.style.setProperty('opacity', '1', 'important');\n" +
      "          el.style.setProperty('overflow', 'visible', 'important');\n" +
      "          el.style.setProperty('display', 'block', 'important');\n" +
      "          el.style.setProperty('flex', '0 0 auto', 'important');\n" +
      "          el.style.setProperty('transform', 'none', 'important');\n" +
      "          el.style.setProperty('padding', '0', 'important');\n" +
      "          el.style.setProperty('margin', '0', 'important');\n" +
      "          el.style.setProperty('border', '0', 'important');\n" +
      "          el.style.setProperty('pointer-events', 'auto', 'important');\n" +
      "          var r2 = el.getBoundingClientRect();\n" +
      "          naturalW = r2.width;\n" +
      "          naturalH = r2.height;\n" +
      "          var onLeft2 = r2.left <= 10;\n" +
      "          var onRight2 = r2.right >= vw - 10;\n" +
      "          // 恢复原始内联样式（CSS 预折叠规则仍通过 <style> 标签生效）\n" +
      "          if (savedStyle) el.setAttribute('style', savedStyle); else el.removeAttribute('style');\n" +
      "          if (naturalW < 80 || naturalW > 500) return;\n" +
      "          if (naturalH < vh * 0.4) return;\n" +
      "          if (!onLeft2 && !onRight2) return;\n" +
      "          found.push({ el: el, side: onLeft2 ? 'left' : 'right', area: naturalW * naturalH });\n" +
      "          return;\n" +
      "        }\n" +
      "        if (naturalW < 80 || naturalW > 500) return;\n" +
      "        if (naturalH < vh * 0.4) return;\n" +
      "        var onLeft = rect.left <= 10;\n" +
      "        var onRight = rect.right >= vw - 10;\n" +
      "        if (!onLeft && !onRight) return;\n" +
      "        // 排除已被折叠的祖先的子元素\n" +
      "        var p = el.parentElement;\n" +
      "        while (p && p !== document.body) {\n" +
      "          if (p.classList.contains('cinside-sidebar-hidden')) return;\n" +
      "          p = p.parentElement;\n" +
      "        }\n" +
      "        // 检查元素是否真正可见\n" +
      "        var cs = getComputedStyle(el);\n" +
      "        if (cs.display === 'none' || cs.visibility === 'hidden') return;\n" +
      "        found.push({ el: el, side: onLeft ? 'left' : 'right', area: naturalW * naturalH });\n" +
      "      } catch(e) {}\n" +
      "    });\n" +
      "    // 在同一侧取面积最大的（通常是最外层容器）\n" +
      "    var best = { left: null, right: null };\n" +
      "    found.forEach(function(f) {\n" +
      "      if (!best[f.side] || f.area > best[f.side].area) best[f.side] = f;\n" +
      "    });\n" +
      "    ['left', 'right'].forEach(function(sd) {\n" +
      "      if (best[sd] && !best[sd].el.classList.contains('cinside-expanded')) {\n" +
      "        collapseAutoSidebar(best[sd].el, sd);\n" +
      "      }\n" +
      "    });\n" +
      "  }\n" +
      "  function collapseAutoSidebar(el, sd) {\n" +
      "    if (el.dataset.cinsideAutoMarked === '1') return;\n" +
      "    el.dataset.cinsideAutoMarked = '1';\n" +
      "    el.classList.add('cinside-sidebar-hidden', sd === 'left' ? 'cinside-sidebar-left' : 'cinside-sidebar-right');\n" +
      "    // 优先：尝试点击网站自身的侧边栏切换/关闭按钮\n" +
      "    try { tryClickNativeToggle(el, sd); } catch(e) {}\n" +
      "    // 回收父/兄弟/祖先容器的预留间距（消除黑区）——两次定时以兼容网站动画和异步 re-render\n" +
      "    setTimeout(function() { try { reclaimParentSpace(el, sd); } catch(e) {} }, 250);\n" +
      "    setTimeout(function() { try { reclaimParentSpace(el, sd); } catch(e) {} }, 900);\n" +
      "    // 创建展开按钮\n" +
      "    var btn = document.createElement('div');\n" +
      "    btn.className = 'cinside-expand-btn';\n" +
      "    var btnPos = sd === 'left' ? 'left:0;' : 'right:0;';\n" +
      "    var btnArrow = sd === 'left' ? '\\u25B6' : '\\u25C0';\n" +
      "    btn.style.cssText = 'position:fixed;' + btnPos + 'top:50%;transform:translateY(-50%);width:14px;height:48px;background:rgba(99,102,241,0.85);color:#fff;cursor:pointer;z-index:2147483646;display:flex;align-items:center;justify-content:center;font-size:9px;border-radius:' + (sd === 'left' ? '0 3px 3px 0' : '3px 0 0 3px') + ';opacity:0;transition:opacity 0.2s;pointer-events:auto;';\n" +
      "    btn.textContent = btnArrow;\n" +
      "    btn.title = '\\u70B9\\u51FB\\u5C55\\u5F00\\u4FA7\\u8FB9\\u680F';\n" +
      "    btn.addEventListener('mouseenter', function() { btn.style.opacity = '1'; });\n" +
      "    btn.addEventListener('mouseleave', function() { btn.style.opacity = sd === 'left' ? (window.mouseX < 30 ? '0.3' : '0') : (window.mouseX > window.innerWidth - 30 ? '0.3' : '0'); });\n" +
      "    btn.addEventListener('click', function(e) {\n" +
      "      e.stopPropagation();\n" +
      "      e.preventDefault();\n" +
      "      el.classList.add('cinside-expanded');\n" +
      "      el.classList.remove('cinside-sidebar-hidden', 'cinside-sidebar-left', 'cinside-sidebar-right');\n" +
      "      // 尝试反向点击原生按钮以恢复（若 site 支持）\n" +
      "      try { tryClickNativeToggle(el, sd); } catch(e) {}\n" +
      "      // 展开时也清理我们在兄弟/祖先上覆盖的 margin/padding/grid\n" +
      "      try { clearReclaimedSpace(el, sd); } catch(e) {}\n" +
      "      btn.remove();\n" +
      "    });\n" +
      "    document.body.appendChild(btn);\n" +
      "    btn.style.opacity = '0.3';\n" +
      "    el._cinsideExpandBtn = btn;\n" +
      "    // 鼠标移到边缘显示按钮\n" +
      "    document.addEventListener('mousemove', function(ev) {\n" +
      "      window.mouseX = ev.clientX;\n" +
      "      if ((sd === 'left' && ev.clientX < 8) || (sd === 'right' && ev.clientX > window.innerWidth - 8)) {\n" +
      "        btn.style.opacity = '1';\n" +
      "      } else if ((sd === 'left' && ev.clientX > 30) || (sd === 'right' && ev.clientX < window.innerWidth - 30)) {\n" +
      "        btn.style.opacity = '0';\n" +
      "      }\n" +
      "    });\n" +
      "    // 监控被 SPA 恢复：若 sidebar 被重新加回，重设类名并再次回收间距\n" +
      "    var obs = new MutationObserver(function() {\n" +
      "      if (el.classList.contains('cinside-expanded')) return;\n" +
      "      if (!el.classList.contains('cinside-sidebar-hidden')) {\n" +
      "        el.classList.add('cinside-sidebar-hidden', sd === 'left' ? 'cinside-sidebar-left' : 'cinside-sidebar-right');\n" +
      "        setTimeout(function() { try { reclaimParentSpace(el, sd); } catch(e) {} }, 100);\n" +
      "      }\n" +
      "    });\n" +
      "    obs.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });\n" +
      "  }\n" +
      "  // 展开时清理在兄弟/祖先/body/html 上通过 reclaimParentSpace 设置的 !important 覆盖\n" +
      "  function clearReclaimedSpace(el, side) {\n" +
      "    var marginSideCSS = side === 'left' ? 'margin-left' : 'margin-right';\n" +
      "    var paddingSideCSS = side === 'left' ? 'padding-left' : 'padding-right';\n" +
      "    var posSide = side === 'left' ? 'left' : 'right';\n" +
      "    var clearOn = function(node) {\n" +
      "      try {\n" +
      "        if (!node || !node.style) return;\n" +
      "        node.style.removeProperty(marginSideCSS);\n" +
      "        node.style.removeProperty(paddingSideCSS);\n" +
      "        node.style.removeProperty(posSide);\n" +
      "        node.style.removeProperty('grid-template-columns');\n" +
      "      } catch(e) {}\n" +
      "    };\n" +
      "    try {\n" +
      "      var parent = el.parentElement;\n" +
      "      if (parent) {\n" +
      "        for (var i = 0; i < parent.children.length; i++) {\n" +
      "          if (parent.children[i] !== el) clearOn(parent.children[i]);\n" +
      "        }\n" +
      "      }\n" +
      "    } catch(e) {}\n" +
      "    var cur = el.parentElement;\n" +
      "    var d = 0;\n" +
      "    while (cur && cur !== document.documentElement && d < 8) {\n" +
      "      d++;\n" +
      "      clearOn(cur);\n" +
      "      cur = cur.parentElement;\n" +
      "    }\n" +
      "    clearOn(document.body);\n" +
      "    clearOn(document.documentElement);\n" +
      "  }\n" +
      "  function doScan() {\n" +
      "    scanTimer = null;\n" +
      "    // 手动选择器\n" +
      "    manualSels.forEach(function(sel) {\n" +
      "      document.querySelectorAll(sel).forEach(function(el) {\n" +
      "        forceCollapseManual(el);\n" +
      "        // 手动折叠也创建展开按钮\n" +
      "        if (el.dataset.cinsideBtnAttached) return;\n" +
      "        el.dataset.cinsideBtnAttached = '1';\n" +
      "        // 先判断方向：根据元素左/右边缘贴边情况，决定按钮在哪一侧\n" +
      "        var r = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, right: window.innerWidth };\n" +
      "        var onLeft = r.left <= 10 || r.left < (window.innerWidth - r.right);\n" +
      "        var sdBtn = onLeft ? 'left' : 'right';\n" +
      "        var btn = document.createElement('div');\n" +
      "        btn.style.cssText = 'position:fixed;' + (onLeft ? 'left:0;border-radius:0 3px 3px 0;' : 'right:0;border-radius:3px 0 0 3px;') + 'top:50%;transform:translateY(-50%);width:14px;height:48px;background:rgba(99,102,241,0.85);color:#fff;cursor:pointer;z-index:2147483646;display:flex;align-items:center;justify-content:center;font-size:9px;opacity:0;transition:opacity 0.2s;pointer-events:auto;';\n" +
      "        btn.textContent = onLeft ? '\\u25B6' : '\\u25C0';\n" +
      "        btn.title = '\\u70B9\\u51FB\\u5C55\\u5F00\\u4FA7\\u8FB9\\u680F';\n" +
      "        btn.addEventListener('mouseenter', function() { btn.style.opacity = '1'; });\n" +
      "        btn.addEventListener('mouseleave', function() { btn.style.opacity = '0'; });\n" +
      "        btn.addEventListener('click', function(e) {\n" +
      "          e.stopPropagation();\n" +
      "          e.preventDefault();\n" +
      "          el.classList.add('cinside-expanded');\n" +
      "          el.style.setProperty('width', '', 'important');\n" +
      "          el.style.setProperty('min-width', '', 'important');\n" +
      "          el.style.setProperty('max-width', '', 'important');\n" +
      "          el.style.setProperty('overflow', '', 'important');\n" +
      "          el.style.setProperty('transform', '', 'important');\n" +
      "          // 清理回收的父/兄弟容器间距（让侧边栏展开时布局同步恢复）\n" +
      "          try { clearReclaimedSpace(el, sdBtn); } catch(e) {}\n" +
      "          btn.remove();\n" +
      "        });\n" +
      "        document.body.appendChild(btn);\n" +
      "        document.addEventListener('mousemove', function(ev) {\n" +
      "          if (onLeft) {\n" +
      "            if (ev.clientX < 8) btn.style.opacity = '1';\n" +
      "            else if (ev.clientX > 30) btn.style.opacity = '0';\n" +
      "          } else {\n" +
      "            if (ev.clientX > window.innerWidth - 8) btn.style.opacity = '1';\n" +
      "            else if (ev.clientX < window.innerWidth - 30) btn.style.opacity = '0';\n" +
      "          }\n" +
      "        });\n" +
      "      });\n" +
      "    });\n" +
      "    // 自动检测\n" +
      "    if (autoDetect) autoDetectSidebars();\n" +
      "  }\n" +
      "  doScan();\n" +
      "  var mo = new MutationObserver(function() { scheduleScan(); });\n" +
      "  // document_start 时 body 可能未创建：先观察 documentElement（其 subtree 涵盖后续整个 body）；\n" +
      "  // 连 documentElement 都没有时，等它出现再挂观察并补一次扫描\n" +
      "  function startMo() {\n" +
      "    var t = document.body || document.documentElement;\n" +
      "    if (t) { mo.observe(t, { childList: true, subtree: true }); return; }\n" +
      "    var boot = new MutationObserver(function() {\n" +
      "      if (document.documentElement) { boot.disconnect(); startMo(); doScan(); }\n" +
      "    });\n" +
      "    boot.observe(document, { childList: true });\n" +
      "  }\n" +
      "  startMo();\n" +
      "  window.addEventListener('resize', function() { scheduleScan(); });\n" +
      "  window.addEventListener('beforeunload', function() { mo.disconnect(); if (scanTimer) clearTimeout(scanTimer); });\n" +
      "})();";
}

function loadView(side, url) {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!view || !url || typeof url !== "string") return;
  view.webContents.loadURL(url);
}

// === 模态覆盖层锁：modalOverlayDepth > 0 时禁止任何 BrowserView 被 add 回窗口，
// 防止 BrowserPane 的 150ms sync() 定时器或 resize 事件在模态期间把原生视图加回来遮挡 HTML ===
let modalOverlayDepth = 0;
let dockWasVisibleForModal = false;

function showView(side, bounds, _url) {
  // 注意：不再根据 url 不一致就自动 loadURL。
  // URL 加载只通过显式的 view-load / detached-view-load IPC 触发，
  // 否则数据源网站任何重定向（加斜杠/HTTPS/SPA 路由）都会让 sync() 触发无限刷新，
  // 导致已注入的拾取脚本和高亮层丢失。
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!mainWindow || !view) return;
  if (bounds) view.setBounds(bounds);
  if (process.env.CINSIDE_CLICK_DEBUG === "1") {
    debugLog(`[clickdbg] view-show side=${side} bounds=${JSON.stringify(bounds)} newlyMounted=${!mainWindow.getBrowserViews().includes(view)}`);
  }
  if (!mainWindow.getBrowserViews().includes(view)) {
    mainWindow.addBrowserView(view);
    // 重新挂载后强制合成器重绘：removeBrowserView→addBrowserView 后视图经常保持
    // 白屏（内容未重绘），直到下一次 loadURL 才恢复（即「切Excel再切回网页白屏」）
    try { view.webContents.invalidate(); } catch (_) {}
    // addBrowserView 会把 webContents 焦点抢给网页层：主窗口处于激活态时把焦点收回
    // 主页面，否则启动/重新挂载后第一次点击 HTML 按钮会被焦点转移吞掉。
    // 仅在「新挂载」分支执行——用户在网页层打字时视图保持挂载，不会走到这里。
    try {
      if (mainWindow.isFocused() && !mainWindow.webContents.isFocused()) mainWindow.webContents.focus();
    } catch (_) {}
  }
  // 确保 BrowserView 在最上层（HTML 层之上），否则 HTML 层可能拦截鼠标滚轮事件。
  // 弹窗（popup BrowserView）打开时 addBrowserView 会在主 view 之上，无需额外处理。
  // 注意：HTML 弹窗（设置对话框等）打开时 App.tsx 会主动 viewHide，所以不会被覆盖。
  try { mainWindow.setTopBrowserView(view); } catch (_) {}
  // 强制重绘：通过 setBounds 再次触发 Chromium 合成器刷新，解决后台
  // 加载/JS执行后 BrowserView 内容不更新直到重新切换tab才显示的问题
  // 使用版本号防止旧 setTimeout 的 bounds 覆盖新的 setBounds（zoom变化/页面加载时布局频繁变化）
  if (bounds) {
    view._cinsideBoundsVer = (view._cinsideBoundsVer || 0) + 1;
    const ver = view._cinsideBoundsVer;
    setTimeout(() => {
      if (ver === view._cinsideBoundsVer && !view.webContents.isDestroyed()) {
        try { view.setBounds(bounds); } catch (_) {}
        // 补一次强制重绘（与 addBrowserView 后的 invalidate 同理）
        try { view.webContents.invalidate(); } catch (_) {}
      }
    }, 100);
  }
  // 同步弹窗 view 的 bounds（居中于主 view）
  const popup = popupViews[side];
  if (popup && popup.win === mainWindow && bounds) {
    popup.view.setBounds(computePopupBounds(bounds));
    if (!mainWindow.getBrowserViews().includes(popup.view)) {
      mainWindow.addBrowserView(popup.view);
    }
    // 弹窗必须在主 view 之上
    try { mainWindow.setTopBrowserView(popup.view); } catch (_) {}
  }
}

function hideView(side) {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!mainWindow || !view) return;
  if (mainWindow.getBrowserViews().includes(view)) {
    mainWindow.removeBrowserView(view);
  }
  // 同时隐藏弹窗
  const popup = popupViews[side];
  if (popup && popup.win === mainWindow && mainWindow.getBrowserViews().includes(popup.view)) {
    mainWindow.removeBrowserView(popup.view);
  }
}

function hideAllViews() {
  hideView("left");
  hideView("right");
}

// 在指定 view 中执行 JS（用于元素选择脚本注入、高亮等）
function executeInView(side, script) {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!view) return Promise.resolve(undefined);
  return view.webContents.executeJavaScript(script).catch((e) => {
    console.error(`[executeInView:${side}]`, e);
    return undefined;
  });
}

// 在指定 view 中插入 CSS（用于高亮样式）
function insertCSSInView(side, css) {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!view) return Promise.resolve(undefined);
  return view.webContents.insertCSS(css).catch((e) => {
    console.error(`[insertCSSInView:${side}]`, e);
    return undefined;
  });
}

function destroyBrowserViews() {
  closeAllPopupViews();
  hideAllViews();
  // 安全销毁：webContents 可能在 window-all-closed 时已被 Electron 内部销毁，
  // 直接 .destroy() 会抛 "Cannot read properties of undefined"。
  // 用 try-catch + 存在性检查，确保不会因销毁失败而阻断退出流程。
  for (const ref of [leftBrowserView, rightBrowserView]) {
    if (!ref) continue;
    try {
      if (ref.webContents && !ref.webContents.isDestroyed()) {
        ref.webContents.close();
      }
    } catch (e) {
      console.warn("[destroyBrowserViews] webContents 关闭失败:", e?.message || e);
    }
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.removeBrowserView(ref);
      }
    } catch (e) {
      console.warn("[destroyBrowserViews] 移除 view 失败:", e?.message || e);
    }
  }
  leftBrowserView = null;
  rightBrowserView = null;
}

// ============ 元素选择脚本：监听点击并回传 selector / 文本 / 位置 ============
// 注入到目标 view，激活后下一次点击会被捕获，并阻止默认行为
const ELEMENT_PICKER_SCRIPT = `
(function () {
  var needsInstall = !window.__cinsidePickerInstalled;
  if (needsInstall) {
    window.__cinsidePickerInstalled = true;
    window.__cinsidePickerActive = false;
    window.__cinsideJustPicked = false;
  }

  // 深查询：支持 ' >>> ' 分段穿透 shadowRoot / iframe contentDocument，
  // 与高亮层(buildHighlightScript)的 deepQuery 行为一致，用于 buildSelector 自检
  function deepQuerySel(sel) {
    if (!sel) return null;
    if (sel.indexOf('>>>') === -1) {
      try { return document.querySelector(sel); } catch (e) { return null; }
    }
    var segs = sel.split('>>>');
    var ctx = document;
    var found = null;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i].trim();
      if (!s) return null;
      try { found = ctx.querySelector(s); } catch (e) { return null; }
      if (!found) return null;
      if (i < segs.length - 1) {
        var next = null;
        try { if (found.shadowRoot) next = found.shadowRoot; } catch (e) {}
        if (!next) { try { if (found.contentDocument) next = found.contentDocument; } catch (e) {} }
        if (!next) return null;
        ctx = next;
      }
    }
    return found;
  }

  // 兜底唯一选择器：每层用 nth-child 位置定位（不截断、不依赖 class、不限深度），
  // 从元素到根（或最近带 id 的祖先 / shadow host / iframe 边界）的全路径必然唯一。
  // 仅在 class 选择器无法精确解析回原元素时使用——保证高亮/点击不再落到相邻元素。
  function buildPositionalSelector(el) {
    var chain = [];
    var path = [];
    var cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.id) {
        path.unshift('#' + CSS.escape(cur.id));
        chain.unshift(path.join(' > '));
        path = [];
        var root0 = cur.getRootNode ? cur.getRootNode() : null;
        if (root0 && root0.host) { cur = root0.host; continue; }
        break;
      }
      var parent = cur.parentElement;
      var part = cur.nodeName.toLowerCase();
      if (parent) {
        var idx = Array.prototype.indexOf.call(parent.children, cur) + 1;
        part += ':nth-child(' + idx + ')';
      }
      path.unshift(part);
      if (parent) { cur = parent; continue; }
      // 到达当前文档树顶层：跨 shadow root / iframe 继续
      var root = cur.getRootNode ? cur.getRootNode() : null;
      if (root && root.host) {
        chain.unshift(path.join(' > '));
        path = [];
        cur = root.host;
        continue;
      }
      try {
        var topDoc = cur.ownerDocument;
        var frameEl = topDoc && topDoc.defaultView && topDoc.defaultView.frameElement;
        if (frameEl) {
          chain.unshift(path.join(' > '));
          path = [];
          cur = frameEl;
          continue;
        }
      } catch (_) {}
      break;
    }
    if (path.length) chain.unshift(path.join(' > '));
    return chain.join(' >>> ');
  }

  function buildSelector(el) {
    if (el.id) return '#' + CSS.escape(el.id);
    var chain = [];   // 每个 shadow 层一段路径（跨 shadow DOM 时各段用 ' >>> ' 连接）
    var path = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1) {
      // id 短路：作为当前段的锚点结束该段（shadow 内 id 在该 shadowRoot 内唯一）
      if (cur.id) {
        path.unshift('#' + CSS.escape(cur.id));
        chain.unshift(path.join(' > '));
        path = [];
        var root0 = cur.getRootNode ? cur.getRootNode() : null;
        if (root0 && root0.host) { cur = root0.host; depth = 0; continue; }
        break;
      }
      var part = cur.nodeName.toLowerCase();
      if (cur.className && typeof cur.className === 'string') {
        // 过滤 cinside-* 临时类（拾取/高亮时注入），否则拾取结束后类被移除，选择器失效
        // 注意：模板字符串中必须写 \\s，否则 \s 会被解析成字面 s，split(/\s+/) 变成 split(/s+/)
        var cls = cur.className.trim().split(/\\s+/)
          .filter(function (c) { return c && c.indexOf('cinside') !== 0; })
          .slice(0, 2).join('.');
        if (cls) part += '.' + cls;
      }
      var parent = cur.parentElement;
      if (parent) {
        var siblings = Array.prototype.filter.call(parent.children, function (c) { return c.nodeName === cur.nodeName; });
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      path.unshift(part);
      depth++;
      if (parent && depth < 8) { cur = parent; continue; }
      // 到达当前文档树顶层：若在 shadow root 内，跨越到 host 继续向上
      var root = cur.getRootNode ? cur.getRootNode() : null;
      if (root && root.host) {
        chain.unshift(path.join(' > '));
        path = [];
        cur = root.host;
        depth = 0;
        continue;
      }
      // iframe 边界：顶层元素的 ownerDocument 有 frameElement 时，跨越到 iframe 元素继续向上
      try {
        var topDoc = cur.ownerDocument;
        var frameEl = topDoc && topDoc.defaultView && topDoc.defaultView.frameElement;
        if (frameEl) {
          chain.unshift(path.join(' > '));
          path = [];
          cur = frameEl;
          depth = 0;
          continue;
        }
      } catch (_) {}
      break;
    }
    if (path.length) chain.unshift(path.join(' > '));
    var sel = chain.join(' >>> ');
    // 自检：class 选择器可能因 class 截断(.slice(0,2))或深度上限(8)截断在分叉点之前而不唯一，
    // 命中相邻元素（如同时高亮/点到"录取""拒绝"）。若不能精确解析回原元素，回退到按位置的唯一选择器。
    try {
      if (deepQuerySel(sel) === el) return sel;
    } catch (_) {}
    try {
      var posSel = buildPositionalSelector(el);
      if (posSel) return posSel;
    } catch (_) {}
    return sel;
  }

  function getLabel(el) {
    if (el.labels && el.labels[0]) return el.labels[0].innerText.trim();
    if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
    if (el.getAttribute('placeholder')) return el.getAttribute('placeholder');
    if (el.getAttribute('name')) return el.getAttribute('name');
    var txt = (el.innerText || '').trim().slice(0, 40);
    return txt;
  }

  // 元素矩形：统一转换到主视口坐标（iframe 内元素累加各层 frame 偏移）
  function getRect(el) {
    var r = el.getBoundingClientRect();
    var x = r.x, y = r.y;
    try {
      var doc = el.ownerDocument;
      while (doc && doc !== document) {
        var frameEl = doc.defaultView && doc.defaultView.frameElement;
        if (!frameEl) break;
        var fr = frameEl.getBoundingClientRect();
        x += fr.left + (frameEl.clientLeft || 0);
        y += fr.top + (frameEl.clientTop || 0);
        doc = frameEl.ownerDocument;
      }
    } catch (_) {}
    return { x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height) };
  }

  function highlight(el, color) {
    try {
      // 用 data 属性标记当前闪光颜色，CSS keyframe 通过该属性选择颜色
      el.setAttribute('data-cinside-flash', '1');
      el.classList.remove('cinside-pick-flash');
      void el.offsetWidth;
      el.classList.add('cinside-pick-flash');
      var onEnd = function() {
        el.classList.remove('cinside-pick-flash');
        el.removeAttribute('data-cinside-flash');
        el.removeEventListener('animationend', onEnd);
      };
      el.addEventListener('animationend', onEnd);
      // 兜底：animationend 可能不触发（页面隐藏等情况）
      setTimeout(onEnd, 500);
    } catch(e) {}
  }

  var lastPickTime = 0;
  // 判断元素是否为输入类元素
  function isInputEl(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.nodeName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    return false;
  }
  // 判断元素是否为小装饰元素（icon/span 等），其下的第一个 input 才可信
  function isDecorator(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = el.nodeName.toLowerCase();
    if (tag === 'svg' || tag === 'path' || tag === 'i' || tag === 'img' || tag === 'canvas') return true;
    if (tag === 'span' || tag === 'em' || tag === 'strong' || tag === 'b' || tag === 'small') {
      // 行内装饰元素，宽高通常小于单行 input
      var r = el.getBoundingClientRect();
      return r.width < 80 && r.height < 40;
    }
    return false;
  }
  // 从点击的元素向上/向下查找最近的输入类元素。
  // 传入点击坐标 x/y，使用 elementsFromPoint 精确命中，避免容器 querySelector 返回第一个子 input 导致点下一行选上一行。
  function findInputFromTarget(el, x, y) {
    if (!el || el.nodeType !== 1) return null;
    // 本身就是输入元素
    if (isInputEl(el)) return el;

    // 1. 用 elementsFromPoint 取点击位置下所有元素（从顶到底），遍历找第一个 input/label
    // 这是最精确的方式：不会被大容器（如 .field-grid）的 querySelector 误导
    try {
      var stack = document.elementsFromPoint(x, y) || [];
      for (var si = 0; si < stack.length; si++) {
        var se = stack[si];
        if (!se || se.nodeType !== 1) continue;
        // 跳过 cinside 自己注入的高亮层
        if (se.id === 'cinside-highlight-layer' || (se.className && typeof se.className === 'string' && se.className.indexOf('cinside') === 0)) continue;
        if (isInputEl(se)) return se;
        // label 指向控件
        if (se.nodeName === 'LABEL') {
          var forId = se.getAttribute && se.getAttribute('for');
          if (forId) {
            var labeled = se.ownerDocument.getElementById(forId);
            if (labeled) return labeled;
          }
          // label 紧后兄弟是 input
          var sib = se.nextElementSibling;
          for (var k = 0; k < 3 && sib; k++) {
            if (isInputEl(sib)) return sib;
            sib = sib.nextElementSibling;
          }
        }
      }
    } catch (_) {}

    // 2. label[for] 兜底
    var forId2 = el.getAttribute && el.getAttribute('for');
    if (forId2) {
      var labeled2 = document.getElementById(forId2);
      if (labeled2) return labeled2;
    }
    // 3. label 无 for：向后找兄弟 input
    if (el.nodeName === 'LABEL') {
      var sib2 = el.nextElementSibling;
      for (var k2 = 0; k2 < 3 && sib2; k2++) {
        if (isInputEl(sib2)) return sib2;
        sib2 = sib2.nextElementSibling;
      }
    }
    // 4. 仅当命中的是小装饰元素（icon/span），才向下找第一个 input；
    //    大容器（div/section/grid/form）不向下找，否则会返回第一个子 input 导致选错行
    if (isDecorator(el)) {
      var decoChild = el.querySelector('input, textarea, select, [contenteditable], [role="textbox"]');
      if (decoChild) return decoChild;
    }
    // 5. 点在字段容器非输入区域：用 closest 取最近的字段容器，再在容器内找 input
    //    但为了避免跨行错选，要求容器面积不超过 500x80（单行字段尺寸）
    var group = el.closest && el.closest('.field, .form-group, .input-group, [data-field], .ant-form-item, .el-form-item, .form-item');
    if (group) {
      var gr = group.getBoundingClientRect();
      if (gr.width < 800 && gr.height < 120) {
        var gInput = group.querySelector('input, textarea, select, [contenteditable], [role="textbox"]');
        if (gInput) return gInput;
      }
    }
    // 6. 向上仅查 1 层父元素（点击在 input 内部装饰元素上的情况）
    var parent = el.parentElement;
    if (parent && isInputEl(parent)) return parent;

    // 7. 字段标题（如"申请单号"）点击兜底：标题元素本身非输入，但同一字段容器/同一行内必有真实输入框。
    //    常见结构：<td>标题</td><td><input></td>、<label>标题</label><input>、或 div.label + div.value。
    //    仅当元素是"文本标题/单元格/标签"且文本不长时才向上找输入框，避免把整块大容器误配对。
    try {
      var elTag = el.nodeName.toLowerCase();
      var elText = (el.innerText || el.textContent || '').trim();
      var cls = (typeof el.className === 'string' ? el.className : '');
      var isFieldTitle = elTag === 'label' || elTag === 'td' || elTag === 'th' || elTag === 'dt' ||
        (elTag === 'div' && elText.length > 0 && elText.length <= 30) ||
        /field|label|title|form|input|td|th/i.test(cls);
      if (isFieldTitle) {
        // a. label[for] 已在前面处理过；再试 label 紧后兄弟
        if (elTag === 'label') {
          var lbSib = el.nextElementSibling;
          for (var lbI = 0; lbI < 3 && lbSib; lbI++) {
            if (isInputEl(lbSib)) return lbSib;
            lbSib = lbSib.nextElementSibling;
          }
        }
        // b. 从元素向上找"字段一行"：最近的含 input 的祖先（限制层级，避免跑到整表）
        var scope = el.parentElement;
        var up = 0;
        while (scope && scope !== document.body && up < 3) {
          var scInput = scope.querySelector && scope.querySelector('input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"], [role="searchbox"]');
          if (scInput) {
            var scRect = scope.getBoundingClientRect();
            // 仅在"单行字段"尺度内配对，避免误选整表/整表单里第一个 input
            if (scRect.width < 900 && scRect.height < 160) return scInput;
          }
          // 若这才是真的字段行（一行标题+输入），直接返回该行内的 input
          var rowInput = scope.querySelector && scope.querySelector('td input, th input, .field input, .form-group input, .input-group input, [data-field] input, .ant-form-item input, .el-form-item input');
          if (rowInput) return rowInput;
          scope = scope.parentElement;
          up++;
        }
      }
    } catch (_) {}

    return null;
  }
  function onPick(e) {
    // 拾取完成后的指针已 handled，紧随其后的 click 会穿透到网页再触发一次控件
    // （下拉/日历被二次点击 → 打开又关闭 → 快照永远找不到面板）。此处吞掉该 click。
    if (window.__cinsideJustPicked && e.type === 'click') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      window.__cinsideJustPicked = false;
      return;
    }
    if (!window.__cinsidePickerActive) return;
    // 右键不走拾取：绑定输入的右键要弹 Excel 列菜单（onContextMenu）。
    // 旧逻辑不区分按键，右键 pointerdown 被当成一次"拾取"吞掉并停用 picker，
    // 随后的 contextmenu 因 pickerActive=false 直接 return → 右键选列菜单永远弹不出来。
    if (typeof e.button === 'number' && e.button !== 0) return;
    // click 事件的 button 恒为 0，右键还需按 type 兜底排除（contextmenu 由 onContextMenu 处理）
    if (e.type === 'contextmenu') return;
    // Excel 列菜单内的点击不是拾取：onPick 注册早于菜单自己的监听器，
    // 若不跳过会先 stopImmediatePropagation 把菜单项 click 吞掉 → 点列没反应。
    try {
      var cpMenu = e.composedPath ? e.composedPath() : null;
      if (cpMenu) {
        for (var mi = 0; mi < cpMenu.length; mi++) {
          if (cpMenu[mi] && cpMenu[mi].id === 'cinside-ctx-menu') return;
        }
      } else if (e.target && e.target.closest && e.target.closest('#cinside-ctx-menu')) {
        return;
      }
    } catch (_) {}
    var now = Date.now();
    if (now - lastPickTime < 200) return;
    lastPickTime = now;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    // shadow DOM 事件会重定向到 host，用 composedPath 取最深的真实目标
    var rawTarget = null;
    try {
      var cp = e.composedPath ? e.composedPath() : null;
      if (cp && cp.length) {
        for (var ci = 0; ci < cp.length; ci++) {
          if (cp[ci] && cp[ci].nodeType === 1) { rawTarget = cp[ci]; break; }
        }
      }
    } catch (_) {}
    if (!rawTarget) rawTarget = e.target;
    if (!rawTarget || rawTarget.nodeType !== 1) return;
    // 自动查找最近的输入类元素（处理点击在 input 外层容器上的情况）
    var el = findInputFromTarget(rawTarget, e.clientX, e.clientY) || rawTarget;
    // 诊断日志：点击坐标 vs 命中元素坐标，用于定位"点 A 选 B"的偏移问题
    var rawRect = rawTarget.getBoundingClientRect ? rawTarget.getBoundingClientRect() : null;
    var elRect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    console.log('[onPick] click=(' + e.clientX + ',' + e.clientY + ')',
      'rawTarget=', rawTarget.nodeName, rawRect ? ('rect=(' + Math.round(rawRect.left) + ',' + Math.round(rawRect.top) + ',' + Math.round(rawRect.width) + 'x' + Math.round(rawRect.height) + ')') : '',
      '→ el=', el.nodeName, elRect ? ('rect=(' + Math.round(elRect.left) + ',' + Math.round(elRect.top) + ',' + Math.round(elRect.width) + 'x' + Math.round(elRect.height) + ')') : '',
      'isInput=', /^(input|textarea|select)$/i.test(el.nodeName), 'selector=', buildSelector(el));
    // 先取消picking模式（移除:hover !important outline），避免和闪光动画冲突
    window.__cinsidePickerActive = false;
    document.body.classList.remove('cinside-picking');
    removeFrameArms();
    // 标记本次拾取已完成，接下来吞掉紧随其后的 click（避免它穿透网页二次触发控件）
    window.__cinsideJustPicked = true;
    setTimeout(function () { window.__cinsideJustPicked = false; }, 350);
    highlight(el, '#6366f1');
    // 文档提取：收集元素的链接/图片地址（PDF、图片等）
    var linkEl = (el.closest && el.closest('a')) || (el.tagName === 'A' ? el : null);
    var imgEl = (el.tagName === 'IMG') ? el : (el.querySelector ? el.querySelector('img') : null);
    // 文件上传：探测关联的 file input（自身是 file input，或点击上传按钮/label/容器时附近隐藏的 file input）
    var fileInputEl = null;
    try {
      if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'file') {
        fileInputEl = el;
      } else {
        // 1. label[for] 指向 file input
        var lbl = (el.tagName === 'LABEL') ? el : (el.closest ? el.closest('label') : null);
        if (lbl) {
          var lfor = lbl.getAttribute('for');
          if (lfor) {
            var lEl = lbl.ownerDocument.getElementById(lfor);
            if (lEl && lEl.tagName === 'INPUT' && (lEl.getAttribute('type') || '').toLowerCase() === 'file') fileInputEl = lEl;
          }
          if (!fileInputEl) {
            var inLbl = lbl.querySelector('input[type="file"]');
            if (inLbl) fileInputEl = inLbl;
          }
        }
        // 2. 上传容器内找 file input（按钮 + 隐藏 input 的常见结构）
        if (!fileInputEl && el.closest) {
          var upBox = el.closest('[class*="upload"], [class*="Upload"], [data-upload], .el-upload, .ant-upload, .file-upload, form, .form-item, .el-form-item, .ant-form-item, .field, .form-group');
          if (upBox) {
            var inBox = upBox.querySelector('input[type="file"]');
            if (inBox) fileInputEl = inBox;
          }
        }
        // 3. 临近兄弟节点兜底（按钮后跟隐藏 input）
        if (!fileInputEl) {
          var p = el.parentElement;
          for (var depth2 = 0; depth2 < 2 && p; depth2++) {
            var cand = p.querySelector(':scope > input[type="file"]');
            if (cand) { fileInputEl = cand; break; }
            p = p.parentElement;
          }
        }
      }
    } catch (_) {}
    var payload = {
      kind: 'element-picked',
      selector: buildSelector(el),
      label: getLabel(el),
      value: el.value || el.getAttribute('value') || (el.isContentEditable ? (el.innerText || '').trim() : ''),
      tag: el.nodeName.toLowerCase(),
      type: el.getAttribute && el.getAttribute('type') || '',
      accept: (el.getAttribute && el.getAttribute('accept')) || '',
      isContentEditable: !!el.isContentEditable,
      role: (el.getAttribute && el.getAttribute('role')) || '',
      rect: getRect(el),
      text: (el.innerText || '').trim().slice(0, 120),
      href: linkEl && linkEl.href ? linkEl.href : (el.href || ''),
      src: imgEl && imgEl.src ? imgEl.src : (el.src || ''),
      fileInputSelector: fileInputEl ? buildSelector(fileInputEl) : '',
      fileInputAccept: (fileInputEl && fileInputEl.getAttribute && fileInputEl.getAttribute('accept')) || '',
    };
    console.log('[onPick] payload=', JSON.stringify({ tag: payload.tag, selector: payload.selector, isContentEditable: payload.isContentEditable, value: payload.value }));
    window.__cinsidePostMessage(payload);
  }

  // ============ 右键菜单：绑定输入时右键点输入框 → 弹出 Excel 列选择菜单 ============
  // 两种开启方式（由主进程通过 executeJavaScript 设置）：
  // 1. __cinsideBindInputMode=true：「绑定输入框」模式，picker 激活时生效
  // 2. __cinsideLoopBindArmed=true：已选好 LOOP 列后的常驻武装——无需进入任何模式，
  //    右键输入框即可把 LOOP 列的值绑定进去（循环起点）。此标记独立于 picker 生命周期。
  window.__cinsideBindInputMode = false;
  var _cinsideCtxMenu = null; // 当前显示的右键菜单 DOM

  function _removeCtxMenu() {
    if (_cinsideCtxMenu && _cinsideCtxMenu.parentNode) {
      _cinsideCtxMenu.parentNode.removeChild(_cinsideCtxMenu);
    }
    _cinsideCtxMenu = null;
  }

  // ============ CINSIDEmini 左键拖框候选选择 ============
  // 与站外受控 Chrome 的 mini_service 脚本保持同一交互：拖框 → 编号高光 → 点选确认。
  if (!window.__cinsideStartMarquee) {
    (function installMiniMarquee() {
      var layer = null, dragBox = null, tip = null;
      var dragging = false, startX = 0, startY = 0, candidates = [];
      function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cleanup(); } }
      function cleanup() {
        if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
        layer = null; dragBox = null; tip = null; dragging = false; candidates = [];
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('resize', cleanup, true);
        window.removeEventListener('scroll', cleanup, true);
      }
      function setTip(text) { if (tip) tip.textContent = text; }
      function startMarquee() {
        cleanup();
        layer = document.createElement('div');
        layer.id = 'cinside-mini-marquee-layer';
        layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:crosshair;background:transparent;font-family:system-ui,sans-serif;';
        tip = document.createElement('div');
        tip.style.cssText = 'position:fixed;left:50%;top:14px;transform:translateX(-50%);padding:7px 12px;border-radius:8px;' +
          'background:rgba(49,46,129,.96);color:#fff;font-size:12px;box-shadow:0 6px 20px rgba(49,46,129,.28);white-space:nowrap;';
        tip.textContent = '左键长按拖框选择元素 · Esc 取消';
        dragBox = document.createElement('div');
        dragBox.style.cssText = 'position:fixed;display:none;border:1.5px solid #6366f1;background:rgba(99,102,241,.10);' +
          'box-shadow:0 0 0 1px rgba(255,255,255,.7) inset;pointer-events:none;border-radius:3px;';
        layer.appendChild(tip); layer.appendChild(dragBox);
        layer.addEventListener('pointerdown', onDown, true);
        layer.addEventListener('pointermove', onMove, true);
        layer.addEventListener('pointerup', onUp, true);
        layer.addEventListener('pointercancel', cleanup, true);
        layer.addEventListener('contextmenu', function (e) { e.preventDefault(); e.stopPropagation(); cleanup(); }, true);
        document.body.appendChild(layer);
        window.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', cleanup, true);
        window.addEventListener('scroll', cleanup, true);
      }
      function onDown(e) {
        if (e.button !== 0) return;
        if (candidates.length) return;
        e.preventDefault(); e.stopPropagation();
        dragging = true; startX = e.clientX; startY = e.clientY;
        dragBox.style.display = 'block';
        dragBox.style.left = startX + 'px'; dragBox.style.top = startY + 'px';
        dragBox.style.width = '0px'; dragBox.style.height = '0px';
        try { layer.setPointerCapture(e.pointerId); } catch (_) {}
      }
      function onMove(e) {
        if (!dragging) return;
        e.preventDefault(); e.stopPropagation();
        dragBox.style.left = Math.min(startX, e.clientX) + 'px';
        dragBox.style.top = Math.min(startY, e.clientY) + 'px';
        dragBox.style.width = Math.abs(e.clientX - startX) + 'px';
        dragBox.style.height = Math.abs(e.clientY - startY) + 'px';
      }
      function onUp(e) {
        if (!dragging) return;
        e.preventDefault(); e.stopPropagation(); dragging = false;
        var x = Math.min(startX, e.clientX), y = Math.min(startY, e.clientY);
        var w = Math.abs(e.clientX - startX), h = Math.abs(e.clientY - startY);
        if (w < 8 || h < 8) { dragBox.style.display = 'none'; setTip('框选范围太小，请重新拖框 · Esc 取消'); return; }
        collect(x, y, w, h);
      }
      function collect(x, y, w, h) {
        var right = x + w, bottom = y + h, found = [];
        var all = document.querySelectorAll('body *');
        var vw = innerWidth || document.documentElement.clientWidth;
        var vh = innerHeight || document.documentElement.clientHeight;
        for (var i = 0; i < all.length; i++) {
          var el = all[i];
          if (!el || (el.closest && el.closest('#cinside-mini-marquee-layer'))) continue;
          var tag = (el.nodeName || '').toLowerCase();
          if (tag === 'script' || tag === 'style' || tag === 'link' || tag === 'meta' || tag === 'noscript') continue;
          var r = el.getBoundingClientRect();
          if (!r || r.width < 3 || r.height < 3 || r.bottom < y || r.top > bottom || r.right < x || r.left > right) continue;
          var st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
          var ix = Math.max(0, Math.min(r.right, right) - Math.max(r.left, x));
          var iy = Math.max(0, Math.min(r.bottom, bottom) - Math.max(r.top, y));
          if (ix * iy <= 0) continue;
          var area = r.width * r.height;
          var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          var centerInside = cx >= x && cx <= right && cy >= y && cy <= bottom;
          if (!centerInside && (ix * iy) / area < 0.18) continue;
          if (tag === 'html' || tag === 'body' || area > vw * vh * 0.82) continue;
          found.push({ el: el, rect: r, area: area });
        }
        found.sort(function (a, b) { return a.area - b.area; });
        candidates = found.slice(0, 30);
        if (!candidates.length) { dragBox.style.display = 'none'; setTip('框内没有可选元素，请重新拖框 · Esc 取消'); return; }
        dragBox.style.display = 'none';
        layer.style.pointerEvents = 'none';
        if (candidates.length === 1) { choose(0); return; }
        setTip('发现 ' + candidates.length + ' 个元素，点击编号确认 · Esc 取消');
        candidates.forEach(drawCandidate);
      }
      function drawCandidate(c, idx) {
        var r = c.rect;
        var frame = document.createElement('div');
        frame.style.cssText = 'position:fixed;left:' + r.left + 'px;top:' + r.top + 'px;width:' + Math.max(2, r.width) +
          'px;height:' + Math.max(2, r.height) + 'px;border:1.5px solid rgba(99,102,241,.95);border-radius:3px;' +
          'background:rgba(99,102,241,.055);pointer-events:auto;cursor:pointer;box-sizing:border-box;';
        frame.title = '选择第 ' + (idx + 1) + ' 个元素';
        frame.onclick = function (e) { e.preventDefault(); e.stopPropagation(); choose(idx); };
        var num = document.createElement('button');
        num.textContent = String(idx + 1);
        num.title = '选择第 ' + (idx + 1) + ' 个元素';
        num.style.cssText = 'position:fixed;left:' + Math.max(2, r.left + 2) + 'px;top:' + Math.max(2, r.top + 2) +
          'px;min-width:18px;height:18px;padding:0 4px;border:none;border-radius:5px;background:#4f46e5;color:#fff;' +
          'font:700 11px/18px system-ui,sans-serif;cursor:pointer;pointer-events:auto;box-shadow:0 2px 7px rgba(49,46,129,.35);';
        num.onclick = function (e) { e.preventDefault(); e.stopPropagation(); choose(idx); };
        layer.appendChild(frame); layer.appendChild(num);
      }
      function choose(idx) {
        var c = candidates[idx];
        if (!c || !c.el) return;
        var el = c.el, tag = el.nodeName ? el.nodeName.toLowerCase() : '';
        var payload = {
          kind: 'mini-action', action: 'pick', selector: buildSelector(el),
          label: getLabel(el), tag: tag, value: el.value || el.innerText || '', source: 'marquee',
        };
        cleanup();
        window.__cinsidePostMessage(payload);
      }
      window.__cinsideStartMarquee = startMarquee;
      window.__cinsideCancelMarquee = cleanup;
    })();
  }

  // ============ CINSIDEmini 动作菜单 ============
  // 开启 mini 后右键任意网页元素：输入框可选「输入」（进入列选择），
  // 按钮/链接可选「点击」，所有元素可选「选中此元素」（记录为步骤）。
  // 输入项点击后复用绑定输入的列选择流程（context-menu-request/response）。
  function buildMiniCtxMenu(e, el, selector, menuDoc, menuWin) {
    var elTag = el.nodeName ? el.nodeName.toLowerCase() : '';
    var isBtnLink = elTag === 'button' || elTag === 'a' ||
      (el.getAttribute && /^(button|link)$/i.test(el.getAttribute('role') || '')) ||
      (el.closest && el.closest('button, a'));
    var isInput = isInputEl(el);
    var kindText = isInput ? '输入框' : (isBtnLink ? '按钮 / 链接' : '网页元素 ' + (elTag || '').toUpperCase());

    _removeCtxMenu();
    var menu = menuDoc.createElement('div');
    menu.id = 'cinside-ctx-menu';
    menu.style.cssText = 'position:fixed;z-index:999999;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.15);padding:4px 0;min-width:190px;max-height:300px;overflow-y:auto;font-size:13px;font-family:system-ui,-apple-system,sans-serif;';
    menu.style.left = e.clientX + 'px';
    menu.style.top = e.clientY + 'px';

    var title = menuDoc.createElement('div');
    title.style.cssText = 'padding:6px 14px 5px;font-size:11px;color:#6366f1;font-weight:700;border-bottom:1px solid #eef2ff;margin-bottom:3px;';
    title.textContent = '⚡ CINSIDEmini · ' + kindText;
    menu.appendChild(title);

    var closeHandler = function (ev) {
      if (_cinsideCtxMenu && !_cinsideCtxMenu.contains(ev.target)) {
        _removeCtxMenu();
        menuDoc.removeEventListener('pointerdown', closeHandler, true);
      }
    };
    menuDoc.addEventListener('pointerdown', closeHandler, true);

    var done = function () {
      _removeCtxMenu();
      menuDoc.removeEventListener('pointerdown', closeHandler, true);
    };

    // keep=true：点击后不关菜单（用于「输入」——菜单要原地切换为列列表，
    // 此时菜单已被 loading 占位，response 回调还要往同一个容器里填充列）
    function addItem(text, primary, onClick, keep) {
      var it = menuDoc.createElement('div');
      it.style.cssText = 'padding:7px 14px;cursor:pointer;display:flex;align-items:center;gap:7px;transition:background .1s;' +
        (primary ? 'color:#6366f1;font-weight:600;' : 'color:#334155;');
      it.textContent = text;
      it.addEventListener('mouseenter', function () { it.style.background = '#f1f5f9'; });
      it.addEventListener('mouseleave', function () { it.style.background = ''; });
      it.addEventListener('click', function () { if (!keep) done(); onClick(); });
      menu.appendChild(it);
    }

    // 动作一：输入（仅输入类元素）→ 切换为列选择菜单（复用绑定输入通道）
    if (isInput) {
      addItem('✍️ 输入（绑定 Excel 列）', true, function () {
        menu.innerHTML = '';
        var loading = menuDoc.createElement('div');
        loading.style.cssText = 'padding:8px 14px;color:#94a3b8;font-size:12px;';
        loading.textContent = '加载列列表…';
        menu.appendChild(loading);
        window.__cinsidePostMessage({
          kind: 'context-menu-request',
          selector: selector,
          label: getLabel(el),
        });
      }, true);
    }
    // 动作二：点击
    addItem(isBtnLink ? '🖱️ 点击此按钮' : '🖱️ 点击此处', false, function () {
      window.__cinsidePostMessage({
        kind: 'mini-action',
        action: 'click',
        selector: selector,
        label: getLabel(el),
        tag: elTag,
        value: el.value || '',
      });
    });
    // 动作三：选中
    var pickItem = addItem('📌 选中此元素', false, function () {
      window.__cinsidePostMessage({
        kind: 'mini-action',
        action: 'pick',
        selector: selector,
        label: getLabel(el),
        tag: elTag,
        value: el.value || el.innerText || '',
      });
    });
    var marqueeBtn = menuDoc.createElement('span');
    marqueeBtn.textContent = '框选';
    marqueeBtn.title = '长按左键拖框，再从高亮候选元素中选择';
    marqueeBtn.style.cssText = 'margin-left:auto;flex:none;border:1px solid #c7d2fe;background:#eef2ff;color:#4f46e5;' +
      'font:700 10px/18px system-ui,sans-serif;padding:0 7px;border-radius:5px;cursor:pointer;';
    marqueeBtn.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation(); done();
      if (typeof window.__cinsideStartMarquee === 'function') window.__cinsideStartMarquee();
    });
    pickItem.appendChild(marqueeBtn);

    menuDoc.body.appendChild(menu);
    _cinsideCtxMenu = menu;
    // 防出视口（iframe 内用 iframe 自己的视口尺寸）
    var rect = menu.getBoundingClientRect();
    if (rect.right > menuWin.innerWidth) menu.style.left = (menuWin.innerWidth - rect.width - 8) + 'px';
    if (rect.bottom > menuWin.innerHeight) menu.style.top = (menuWin.innerHeight - rect.height - 8) + 'px';
  }

  function onContextMenu(e) {
    // 同一事件可能被多个常驻监听器（picker 本体 / LOOP / mini）重复投递：只处理一次
    try { if (e.__cinsideCtxDone) return; } catch (_) {}
    var inBindMode = !!(window.__cinsidePickerActive && window.__cinsideBindInputMode);
    // CINSIDEmini：显式开启后任意网页元素可弹「点击/输入/选中」菜单（优先于 LOOP 常驻）
    var miniMode = !!window.__cinsideMiniArmed && !inBindMode;
    // LOOP 常驻武装：不依赖 picker/绑定模式；mini 未接管时生效
    var loopMode = !!window.__cinsideLoopBindArmed && !inBindMode && !miniMode;
    if (!inBindMode && !miniMode && !loopMode) return;
    // 找到目标元素（同 onPick 逻辑）
    var rawTarget = null;
    try {
      var cp = e.composedPath ? e.composedPath() : null;
      if (cp && cp.length) {
        for (var ci = 0; ci < cp.length; ci++) {
          if (cp[ci] && cp[ci].nodeType === 1) { rawTarget = cp[ci]; break; }
        }
      }
    } catch (_) {}
    if (!rawTarget) rawTarget = e.target;
    if (!rawTarget || rawTarget.nodeType !== 1) return;

    var el = findInputFromTarget(rawTarget, e.clientX, e.clientY) || rawTarget;
    var elTag = el.nodeName ? el.nodeName.toLowerCase() : '';
    var isBtnLink = elTag === 'button' || elTag === 'a' ||
      (el.getAttribute && /^(button|link)$/i.test(el.getAttribute('role') || '')) ||
      (el.closest && el.closest('button, a'));
    // 绑定/LOOP 模式：只对输入类元素弹菜单，按钮/链接放行给浏览器默认右键；
    // mini 模式：任意元素都接管右键（识别失败的输入框容器也一并兜底）。
    if (!miniMode) {
      if (isBtnLink) return;
      if (!isInputEl(el) && !inBindMode) return;
    }

    // 确认接管后才拦截右键并打事件去重标记
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    try { e.__cinsideCtxDone = true; } catch (_) {}

    // 先移除旧菜单
    _removeCtxMenu();

    // 菜单挂在目标所在文档（iframe 内右键时挂主文档会错位/不可见）
    var menuDoc = el.ownerDocument || document;
    var menuWin = menuDoc.defaultView || window;

    // 向主进程请求 Excel 列列表（通过 IPC，携带目标元素选择器）
    var selector = buildSelector(el);

    // CINSIDEmini：动作选择菜单（「输入」项点击后复用下面的列选择流程）
    if (miniMode) {
      buildMiniCtxMenu(e, el, selector, menuDoc, menuWin);
      return;
    }
    var menuId = 'ctx-' + Date.now();

    // 创建悬浮菜单容器（loading 状态）
    var menu = menuDoc.createElement('div');
    menu.id = 'cinside-ctx-menu';
    menu.style.cssText = 'position:fixed;z-index:999999;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.15);padding:4px 0;min-width:160px;max-height:280px;overflow-y:auto;font-size:13px;font-family:system-ui,-apple-system,sans-serif;';
    // 定位：鼠标位置，但避免超出视口
    var x = e.clientX, y = e.clientY;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    // loading 提示
    var loading = menuDoc.createElement('div');
    loading.style.cssText = 'padding:8px 14px;color:#94a3b8;font-size:12px;';
    loading.textContent = '加载列列表…';
    menu.appendChild(loading);
    menuDoc.body.appendChild(menu);
    _cinsideCtxMenu = menu;

    // 点击菜单外部时关闭。菜单内的 pointerdown/click 由 onPick 的
    // #cinside-ctx-menu 白名单放行（onPick 注册更早，会先执行），
    // 菜单项自己的 click 监听器才能收到事件完成选列。
    var closeHandler = function(ev) {
      if (_cinsideCtxMenu && !_cinsideCtxMenu.contains(ev.target)) {
        _removeCtxMenu();
        menuDoc.removeEventListener('pointerdown', closeHandler, true);
      }
    };
    menuDoc.addEventListener('pointerdown', closeHandler, true);

    // 通知主进程：请求 Excel 列列表，附带目标元素选择器
    window.__cinsidePostMessage({
      kind: 'context-menu-request',
      menuId: menuId,
      selector: selector,
      label: getLabel(el),
    });

    // 监听主进程回传的列列表（通过 __cinsideCtxMenuResponse 回调）
    window.__cinsideCtxMenuResponse = function(columns, currentField) {
      if (!_cinsideCtxMenu) return;
      _cinsideCtxMenu.innerHTML = '';
      if (!columns || !columns.length) {
        var empty = menuDoc.createElement('div');
        empty.style.cssText = 'padding:8px 14px;color:#94a3b8;font-size:12px;';
        empty.textContent = '无可用列';
        _cinsideCtxMenu.appendChild(empty);
        return;
      }
      // 标题
      var title = menuDoc.createElement('div');
      title.style.cssText = 'padding:6px 14px 4px;font-size:11px;color:#94a3b8;border-bottom:1px solid #f1f5f9;margin-bottom:2px;';
      title.textContent = '选择输入源列';
      _cinsideCtxMenu.appendChild(title);
      // 「LOOP 列」快捷项：常驻武装（未进绑定模式）时置顶，点它直接用当前 LOOP 列绑定——
      // 用户流程"选好 LOOP 后右键输入框"最常见意图就是绑 LOOP 列本身
      var inBindModeNow = !!(window.__cinsidePickerActive && window.__cinsideBindInputMode);
      if (!inBindModeNow && window.__cinsideLoopCol) {
        var loopItem = menuDoc.createElement('div');
        loopItem.style.cssText = 'padding:6px 14px;cursor:pointer;color:#6366f1;font-weight:600;display:flex;align-items:center;gap:6px;border-bottom:1px solid #f1f5f9;';
        loopItem.textContent = '⚡ LOOP 列「' + window.__cinsideLoopCol + '」';
        loopItem.addEventListener('mouseenter', function() { loopItem.style.background = '#eef2ff'; });
        loopItem.addEventListener('mouseleave', function() { loopItem.style.background = ''; });
        loopItem.addEventListener('click', function() {
          _removeCtxMenu();
          menuDoc.removeEventListener('pointerdown', closeHandler, true);
          window.__cinsidePostMessage({
            kind: 'context-menu-select',
            selector: selector,
            field: window.__cinsideLoopCol,
          });
        });
        _cinsideCtxMenu.appendChild(loopItem);
      }
      columns.forEach(function(col) {
        var item = menuDoc.createElement('div');
        item.style.cssText = 'padding:6px 14px;cursor:pointer;color:#334155;display:flex;align-items:center;gap:6px;transition:background .1s;';
        if (col === currentField) {
          item.style.color = '#6366f1';
          item.style.fontWeight = '600';
          item.textContent = '✓ ' + col;
        } else {
          item.textContent = col;
        }
        item.addEventListener('mouseenter', function() { item.style.background = '#f1f5f9'; });
        item.addEventListener('mouseleave', function() { item.style.background = ''; });
        item.addEventListener('click', function() {
          _removeCtxMenu();
          menuDoc.removeEventListener('pointerdown', closeHandler, true);
          window.__cinsidePostMessage({
            kind: 'context-menu-select',
            selector: selector,
            field: col,
          });
        });
        _cinsideCtxMenu.appendChild(item);
      });
      // 确保菜单不超出视口（iframe 内用 iframe 自己的视口尺寸）
      var rect = _cinsideCtxMenu.getBoundingClientRect();
      if (rect.right > menuWin.innerWidth) _cinsideCtxMenu.style.left = (menuWin.innerWidth - rect.width - 8) + 'px';
      if (rect.bottom > menuWin.innerHeight) _cinsideCtxMenu.style.top = (menuWin.innerHeight - rect.height - 8) + 'px';
    };
  }

  // 拾取模式下阻止 Enter 触发表单提交/页面跳转，并把 Enter 回传给主窗口执行 commitInput
  window.__cinsideBlockEnter = true;
  function onEnter(e) {
    if (!window.__cinsideBlockEnter) return;
    if (e.key === 'Enter' || e.code === 'Enter' || e.keyCode === 13) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      window.__cinsidePostMessage({ kind: 'enter-pressed', key: 'Enter' });
    }
  }

  // ============ iframe 武装：把拾取监听器挂到可访问的 iframe 文档上 ============
  // webSecurity=false 时跨域 iframe 的 contentDocument 通常也可访问；
  // 实在不可访问的计数并上报，提醒用户该区域内元素无法拾取
  function armOneDoc(doc) {
    if (!doc || doc.__cinsideArmed) return true;
    try {
      doc.addEventListener('pointerdown', window.__cinsideOnPick, true);
      doc.addEventListener('click', window.__cinsideOnPick, true);
      doc.addEventListener('keydown', window.__cinsideOnEnter, true);
      doc.addEventListener('contextmenu', window.__cinsideOnContextMenu, true);
      doc.__cinsideArmed = true;
      (window.__cinsideArmedDocs = window.__cinsideArmedDocs || []).push(doc);
      return true;
    } catch (_) { return false; }
  }
  function armFramesIn(doc, stats) {
    var frames = [];
    try { frames = doc.querySelectorAll('iframe, frame'); } catch (_) {}
    for (var i = 0; i < frames.length; i++) {
      var fd = null;
      try { fd = frames[i].contentDocument; } catch (_) { fd = null; }
      if (!fd) { stats.blocked++; continue; }
      if (armOneDoc(fd)) armFramesIn(fd, stats); else stats.blocked++;
    }
  }
  function armAllFrames() {
    if (!window.__cinsidePickerActive) return 0;
    var stats = { blocked: 0 };
    try { armFramesIn(document, stats); } catch (_) {}
    if (stats.blocked > 0 && !window.__cinsideFrameWarned) {
      window.__cinsideFrameWarned = true;
      console.log('[onPick] ' + stats.blocked + ' iframe(s) blocked (cross-origin), elements inside cannot be picked');
      try { window.__cinsidePostMessage({ kind: 'pick-warning', message: stats.blocked + ' 个 iframe 内的元素无法拾取（跨域受限）' }); } catch (_) {}
    }
    return stats.blocked;
  }
  function removeFrameArms() {
    if (window.__cinsideArmTimers) {
      window.__cinsideArmTimers.forEach(clearTimeout);
      window.__cinsideArmTimers = null;
    }
    window.__cinsideFrameWarned = false;
    var docs = window.__cinsideArmedDocs || [];
    for (var i = 0; i < docs.length; i++) {
      var d = docs[i];
      try { d.removeEventListener('pointerdown', window.__cinsideOnPick, true); } catch (_) {}
      try { d.removeEventListener('click', window.__cinsideOnPick, true); } catch (_) {}
      try { d.removeEventListener('keydown', window.__cinsideOnEnter, true); } catch (_) {}
      try { d.removeEventListener('contextmenu', window.__cinsideOnContextMenu, true); } catch (_) {}
      try { d.__cinsideArmed = false; } catch (_) {}
    }
    window.__cinsideArmedDocs = [];
  }

  if (needsInstall) {
    // ============ 框选模式（日格子多选）：拖拽画矩形框，松开时批量选中矩形内所有日格子元素 ============
    // 通过设置 window.__cinsidePickerMarqueeMode = true 启用（日格子引导步骤）；false 还原为单点模式
    window.__cinsidePickerMarqueeMode = false;
    var _marqueeOverlay = null;
    var _marqueeStart = null;
    var _marqueeMoveListener = null;
    var _marqueeUpListener = null;
    var _marqueeCancelListener = null;
    function _clearMarquee() {
      if (_marqueeOverlay && _marqueeOverlay.parentNode) _marqueeOverlay.parentNode.removeChild(_marqueeOverlay);
      _marqueeOverlay = null;
      _marqueeStart = null;
      if (_marqueeMoveListener) { window.removeEventListener('pointermove', _marqueeMoveListener, true); _marqueeMoveListener = null; }
      if (_marqueeUpListener) { window.removeEventListener('pointerup', _marqueeUpListener, true); _marqueeUpListener = null; }
      if (_marqueeCancelListener) { window.removeEventListener('pointercancel', _marqueeCancelListener, true); _marqueeCancelListener = null; }
    }
    // 判断元素是否像日格子：叶子级可见元素，可见文本为 1-31 的纯数字
    function _isDayCellLike(el) {
      if (!el || el.nodeType !== 1) return false;
      var tag = el.nodeName.toLowerCase();
      // 排除脚本/样式/不可见容器
      if (tag === 'script' || tag === 'style' || tag === 'br' || tag === 'wbr') return false;
      if (el.disabled) return false;
      var r;
      try { r = el.getBoundingClientRect(); } catch(e) { return false; }
      if (r.width < 8 || r.height < 8 || r.width > 120 || r.height > 120) return false;
      // 可见性
      var st;
      try { st = (el.ownerDocument.defaultView || window).getComputedStyle(el); } catch(e) { return false; }
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0) return false;
      // 文本：用 innerText 取可见文本（兼容含 sr-only 隐藏文本的日格子）
      var txt = (el.innerText || el.textContent || '').trim();
      if (!/^([1-9]|[12]\d|3[01])$/.test(txt)) return false;
      // 叶子检测：不含更深层同文本子元素
      var kids = el.children;
      for (var i = 0; i < kids.length; i++) {
        if ((kids[i].textContent || '').trim() === txt) return false;
      }
      return true;
    }
    // 为单个元素构建拾取 payload（与 onPick 中单点拾取的 payload 结构一致）
    function _buildPickPayload(el) {
      return {
        selector: buildSelector(el),
        label: getLabel(el),
        value: el.value || el.getAttribute('value') || (el.isContentEditable ? (el.innerText || '').trim() : ''),
        tag: el.nodeName.toLowerCase(),
        type: el.getAttribute && el.getAttribute('type') || '',
        accept: (el.getAttribute && el.getAttribute('accept')) || '',
        isContentEditable: !!el.isContentEditable,
        role: (el.getAttribute && el.getAttribute('role')) || '',
        rect: getRect(el),
        text: (el.innerText || '').trim().slice(0, 120),
        href: el.href || '',
        src: el.src || '',
        fileInputSelector: '',
        fileInputAccept: '',
      };
    }
    function _onMarqueeDown(e) {
      if (!window.__cinsidePickerActive || !window.__cinsidePickerMarqueeMode) return;
      // 只响应主键
      if (e.button !== 0) return;
      _marqueeStart = { x: e.clientX, y: e.clientY };
      // 阻止默认的单点 onPick 触发（onPick 也在 pointerdown capture 阶段）
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      // 创建矩形遮罩
      _marqueeOverlay = document.createElement('div');
      _marqueeOverlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483646;'
        + 'border:2px dashed #3b82f6;background:rgba(59,130,246,0.12);'
        + 'border-radius:2px;box-shadow:0 0 0 1px rgba(255,255,255,.5);';
      document.body.appendChild(_marqueeOverlay);
      var moved = false;
      _marqueeMoveListener = function(ev) {
        if (!_marqueeStart) return;
        var dx = ev.clientX - _marqueeStart.x;
        var dy = ev.clientY - _marqueeStart.y;
        if (!moved && Math.hypot(dx, dy) < 4) return;
        moved = true;
        _marqueeOverlay.style.left = Math.min(_marqueeStart.x, ev.clientX) + 'px';
        _marqueeOverlay.style.top = Math.min(_marqueeStart.y, ev.clientY) + 'px';
        _marqueeOverlay.style.width = Math.abs(dx) + 'px';
        _marqueeOverlay.style.height = Math.abs(dy) + 'px';
      };
      _marqueeUpListener = function(ev) {
        if (!_marqueeStart) return;
        var dx = ev.clientX - _marqueeStart.x;
        var dy = ev.clientY - _marqueeStart.y;
        var dist = Math.hypot(dx, dy);
        var marqueeRect = {
          left: Math.min(_marqueeStart.x, ev.clientX),
          top: Math.min(_marqueeStart.y, ev.clientY),
          right: Math.max(_marqueeStart.x, ev.clientX),
          bottom: Math.max(_marqueeStart.y, ev.clientY),
        };
        // 清理遮罩与监听器（先清，再处理结果）
        _clearMarquee();
        // 吞掉随后的 click 事件，避免穿透到网页
        window.__cinsideJustPicked = true;
        setTimeout(function() { window.__cinsideJustPicked = false; }, 350);
        if (dist < 5) {
          // 单击（无拖拽）：对点击位置的元素执行一次单点拾取
          // （用 elementsFromPoint 精确定位；日格子不是 input，跳过 findInputFromTarget）
          var stack = document.elementsFromPoint(marqueeRect.left, marqueeRect.top) || [];
          var target = null;
          for (var si = 0; si < stack.length; si++) {
            var se = stack[si];
            if (!se || se.nodeType !== 1) continue;
            if (se.id === 'cinside-highlight-layer') continue;
            if (se.className && typeof se.className === 'string' && se.className.indexOf('cinside') === 0) continue;
            target = se; break;
          }
          if (target) {
            highlight(target, '#6366f1');
            window.__cinsidePostMessage(Object.assign({ kind: 'element-picked' }, _buildPickPayload(target)));
          }
        } else {
          // 拖拽：收集矩形内所有日格子元素
          var candSelectors = 'td, li, span, div, a, button, [role="gridcell"], [role="button"], [class*="day"], [class*="date"], [class*="cell"]';
          var all;
          try { all = document.querySelectorAll(candSelectors); } catch(e) { all = []; }
          var picked = [];
          var seenSet = {};
          for (var i = 0; i < all.length; i++) {
            var el = all[i];
            if (!_isDayCellLike(el)) continue;
            var er;
            try { er = el.getBoundingClientRect(); } catch(e2) { continue; }
            // 元素中心需在矩形内部（边缘擦到不算，避免误选）
            var cx = er.left + er.width / 2;
            var cy = er.top + er.height / 2;
            if (cx < marqueeRect.left || cx > marqueeRect.right || cy < marqueeRect.top || cy > marqueeRect.bottom) continue;
            var key = buildSelector(el);
            if (seenSet[key]) continue;
            seenSet[key] = true;
            picked.push(el);
          }
          // 采样点兜底（覆盖非典型标签/类名的日格子）
          var stepX = Math.max(8, Math.floor((marqueeRect.right - marqueeRect.left) / 12));
          var stepY = Math.max(8, Math.floor((marqueeRect.bottom - marqueeRect.top) / 8));
          for (var sx = marqueeRect.left + stepX / 2; sx < marqueeRect.right; sx += stepX) {
            for (var sy = marqueeRect.top + stepY / 2; sy < marqueeRect.bottom; sy += stepY) {
              var stack2 = document.elementsFromPoint(sx, sy) || [];
              for (var k = 0; k < stack2.length; k++) {
                var e2 = stack2[k];
                if (!e2 || e2.nodeType !== 1) continue;
                if (!_isDayCellLike(e2)) continue;
                var k2 = buildSelector(e2);
                if (seenSet[k2]) continue;
                seenSet[k2] = true;
                picked.push(e2);
              }
            }
          }
          if (picked.length > 0) {
            picked.forEach(function(el) { highlight(el, '#6366f1'); });
            var payloads = picked.map(_buildPickPayload);
            window.__cinsidePostMessage({ kind: 'multi-element-picked', elements: payloads });
          } else {
            window.__cinsidePostMessage({ kind: 'pick-warning', message: '框内未发现日格子（应为 1-31 数字的可见单元格）' });
          }
        }
      };
      _marqueeCancelListener = function() { _clearMarquee(); };
      window.addEventListener('pointermove', _marqueeMoveListener, true);
      window.addEventListener('pointerup', _marqueeUpListener, true);
      window.addEventListener('pointercancel', _marqueeCancelListener, true);
    }
    window.__cinsideOnMarqueeDown = _onMarqueeDown;
    window.__cinsideClearMarquee = _clearMarquee;
    document.addEventListener('pointerdown', _onMarqueeDown, true);
    // pointerdown 比 click 更早触发，能更好捕获 input 等会抢占焦点的元素
    document.addEventListener('pointerdown', onPick, true);
    document.addEventListener('click', onPick, true);
    document.addEventListener('contextmenu', onContextMenu, true);
  } else {
    // 重复注入：清掉旧武装，下面会用新闭包重新武装
    try { removeFrameArms(); } catch (_) {}
    // 重复注入时若有未完成的框选，清理掉
    try { if (window.__cinsideClearMarquee) window.__cinsideClearMarquee(); } catch (_) {}
    // 更新全局引用（主文档首次注册的监听器通过这些引用调到最新闭包）
    if (window.__cinsideOnMarqueeDown) {
      // 替换为新的闭包：通过 listener 无法替换，这里用全局包装让下次调用走新逻辑
      // （实际上因为主 doc listener 只添加一次，调用旧闭包 _onMarqueeDown；
      //  但它依赖的 buildSelector/getLabel/highlight 等都是旧闭包中的版本，功能一致，无状态冲突）
    }
  }
  // 清理旧的 Enter 监听器并添加新的，避免重复或引用错乱
  var oldEnterHandler = window.__cinsideEnterHandler;
  if (oldEnterHandler) {
    document.removeEventListener('keydown', oldEnterHandler, true);
  }
  document.addEventListener('keydown', onEnter, true);
  window.__cinsideEnterHandler = onEnter;

  window.__cinsideOnPick = onPick;
  window.__cinsideOnEnter = onEnter;
  window.__cinsideOnContextMenu = onContextMenu;
  window.__cinsideRemoveFrameArms = removeFrameArms;
  window.__cinsidePickerActive = true;
  document.body.classList.add('cinside-picking');
  // 武装已加载的 iframe，并延迟补武装（iframe 异步加载完成后再挂）
  armAllFrames();
  window.__cinsideArmTimers = [setTimeout(armAllFrames, 600), setTimeout(armAllFrames, 1800)];
  return 'activated';
})();
`;

const ELEMENT_PICKER_DEACTIVATE_SCRIPT = `
(function () {
  window.__cinsidePickerActive = false;
  window.__cinsideBlockEnter = false;
  window.__cinsideBindInputMode = false;
  window.__cinsidePickerMarqueeMode = false;
  document.body.classList.remove('cinside-picking');
  // 清理右键菜单
  var ctxMenu = document.getElementById('cinside-ctx-menu');
  if (ctxMenu && ctxMenu.parentNode) ctxMenu.parentNode.removeChild(ctxMenu);
  // 清理未完成的框选
  if (window.__cinsideClearMarquee) {
    try { window.__cinsideClearMarquee(); } catch (_) {}
  }
  if (window.__cinsideEnterHandler) {
    document.removeEventListener('keydown', window.__cinsideEnterHandler, true);
    window.__cinsideEnterHandler = null;
  }
  if (window.__cinsideRemoveFrameArms) {
    try { window.__cinsideRemoveFrameArms(); } catch (_) {}
  }
  return 'deactivated';
})();
`;

// 高亮指定选择器：根据 match 状态着色（green=match, red=mismatch, amber=missing/pending）
// 滚动/resize 时通过 rAF 重新计算每个 box 的位置，确保高亮框始终绑定到元素
function buildHighlightScript(boxes) {
  // boxes: [{ selector, status: 'match'|'mismatch'|'missing'|'pending', label }]
  const colorMap = {
    match: "#10b981",
    mismatch: "#f43f5e",
    missing: "#f59e0b",
    partial: "#f59e0b",
    pending: "#38bdf8",
    entry: "#8b5cf6",
    review: "#f59e0b",
    unknown: "#94a3b8",
  };
  const entries = boxes
    .map((b) => {
      const color = colorMap[b.status] || colorMap.unknown;
      const label = (b.label || b.selector || "").replace(/'/g, "\\'").slice(0, 60);
      const sel = (b.selector || "").replace(/'/g, "\\'");
      return `{ sel: '${sel}', color: '${color}', label: '${label}' }`;
    })
    .join(",");
  return `
(function () {
  // 清理旧的监听器和高亮层
  if (window.__cinsideHighlightCleanup) {
    window.__cinsideHighlightCleanup();
    window.__cinsideHighlightCleanup = null;
  }
  var old = document.getElementById('cinside-highlight-layer');
  if (old) old.remove();
  var boxes = [${entries}];
  var layer = document.createElement('div');
  layer.id = 'cinside-highlight-layer';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
  document.body.appendChild(layer);
  // 为每个 box 创建 DOM 元素，box 使用 position:fixed 直接定位到视口坐标
  var boxInfos = [];
  boxes.forEach(function (b) {
    var box = document.createElement('div');
    box.style.cssText = 'position:fixed;'
      + 'border:2px solid ' + b.color + ';'
      + 'background:' + b.color + '1a;'
      + 'box-shadow:0 0 0 4px ' + b.color + '33, 0 0 16px ' + b.color + '66;'
      + 'border-radius:4px;pointer-events:none;display:none;';
    var tag = document.createElement('span');
    tag.style.cssText = 'position:absolute;left:0;top:-20px;'
      + 'background:' + b.color + ';color:#fff;'
      + 'padding:1px 6px;font-size:11px;font-family:inherit;'
      + 'border-radius:3px 3px 0 0;white-space:nowrap;max-width:200px;'
      + 'overflow:hidden;text-overflow:ellipsis;';
    tag.textContent = b.label;
    box.appendChild(tag);
    layer.appendChild(box);
    boxInfos.push({ el: box, sel: b.sel, color: b.color });
  });
  // deep query：支持 ' >>> ' 分段穿透 shadowRoot / iframe contentDocument
  function deepQuery(sel) {
    if (!sel) return null;
    if (sel.indexOf('>>>') === -1) {
      try { return document.querySelector(sel); } catch (e) { return null; }
    }
    var segs = sel.split('>>>');
    var ctx = document;
    var el = null;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i].trim();
      if (!s) return null;
      try { el = ctx.querySelector(s); } catch (e) { return null; }
      if (!el) return null;
      if (i < segs.length - 1) {
        var next = null;
        try { if (el.shadowRoot) next = el.shadowRoot; } catch (e) {}
        if (!next) { try { if (el.contentDocument) next = el.contentDocument; } catch (e) {} }
        if (!next) return null;
        ctx = next;
      }
    }
    return el;
  }
  // 元素矩形：iframe 内元素累加各层 frame 偏移，统一到主视口坐标
  function frameRect(el) {
    var r = el.getBoundingClientRect();
    var x = r.left, y = r.top;
    try {
      var doc = el.ownerDocument;
      while (doc && doc !== document) {
        var fe = doc.defaultView && doc.defaultView.frameElement;
        if (!fe) break;
        var fr = fe.getBoundingClientRect();
        x += fr.left + (fe.clientLeft || 0);
        y += fr.top + (fe.clientTop || 0);
        doc = fe.ownerDocument;
      }
    } catch (_) {}
    return { left: x, top: y, width: r.width, height: r.height };
  }
  // 重新计算每个 box 的位置（视口坐标）
  function reposition() {
    boxInfos.forEach(function (info) {
      var target = deepQuery(info.sel);
      if (!target) { info.el.style.display = 'none'; return; }
      var r = frameRect(target);
      info.el.style.display = 'block';
      info.el.style.left = r.left + 'px';
      info.el.style.top = r.top + 'px';
      info.el.style.width = r.width + 'px';
      info.el.style.height = r.height + 'px';
    });
  }
  // 保存被高亮元素原始 outline/boxShadow/transition，cleanup 时恢复
  var outlinedElements = [];
  function applyOutline() {
    boxInfos.forEach(function (info) {
      try {
        var el = deepQuery(info.sel);
        if (el) {
          outlinedElements.push({
            el: el,
            outline: el.style.outline,
            offset: el.style.outlineOffset,
            shadow: el.style.boxShadow,
            trans: el.style.transition,
          });
          el.style.transition = 'outline 0.15s ease-out, box-shadow 0.15s ease-out';
          el.style.outline = '2px solid ' + info.color;
          el.style.outlineOffset = '1px';
          el.style.boxShadow = '0 0 0 4px ' + info.color + '33';
        }
      } catch (e) {}
    });
  }
  function restoreOutline() {
    outlinedElements.forEach(function (o) {
      try {
        o.el.style.outline = o.outline || '';
        o.el.style.outlineOffset = o.offset || '';
        o.el.style.boxShadow = o.shadow || '';
        o.el.style.transition = o.trans || '';
      } catch (e) {}
    });
    outlinedElements = [];
  }
  reposition();
  applyOutline();
  // 持续 rAF 追踪：每帧重新计算位置，保证 smooth scroll / 动画 / DOM 变化时不脱节
  var rafId = null;
  function trackLoop() {
    reposition();
    rafId = requestAnimationFrame(trackLoop);
  }
  trackLoop();
  window.__cinsideHighlightCleanup = function () {
    if (rafId != null) cancelAnimationFrame(rafId);
    rafId = null;
    restoreOutline();
  };
})();
`;
}

const CLEAR_HIGHLIGHT_SCRIPT = `
(function () {
  if (window.__cinsideHighlightCleanup) {
    window.__cinsideHighlightCleanup();
    window.__cinsideHighlightCleanup = null;
  }
  var old = document.getElementById('cinside-highlight-layer');
  if (old) old.remove();
})();
`;

// ============ 后端进程 ============
// 端口占用自愈：启动后端前先检测 BACKEND_PORT 是否被残留/重复的 CINSIDE 后端占用。
// 若占用者是本项目后端（python.exe / cinside-backend.exe），先递归杀掉再启动，
// 保证前端永远只连到一个干净的、代码最新的后端，避免"多后端抢端口打到旧代码"。
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findPidOnPort(port) {
  return new Promise((resolve) => {
    execFile("netstat", ["-ano"], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const lines = String(stdout).split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^\s*TCP\s+[^:]+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
        if (m && Number(m[1]) === port) {
          const pid = Number(m[2]);
          if (pid > 0) return resolve(pid);
        }
      }
      resolve(null);
    });
  });
}

function getProcessName(pid) {
  return new Promise((resolve) => {
    execFile("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve("");
      const line = String(stdout).split(/\r?\n/).find((l) => l.includes(String(pid)));
      if (!line) return resolve("");
      resolve((line.trim().split(/\s+/)[0] || "").toLowerCase());
    });
  });
}

function killProcessTree(pid) {
  return new Promise((resolve) => {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      resolve(!err);
    });
  });
}

async function cleanupStaleBackend() {
  const holder = await findPidOnPort(BACKEND_PORT);
  if (!holder) return;
  const name = await getProcessName(holder);
  const isOurs = name === "python.exe" || name === "python"
    || name === "cinside-backend.exe" || name === "cinside-backend-mini.exe";
  if (!isOurs) {
    debugLog(`[backend] port ${BACKEND_PORT} occupied by unrelated process "${name}" (PID ${holder}), skip killing`);
    return;
  }
  debugLog(`[backend] port ${BACKEND_PORT} occupied by stale backend "${name}" (PID ${holder}), killing before start`);
  await killProcessTree(holder);
  await sleep(500);
}

function startBackend() {
  if (backendProcess) return;

  let backendExe;
  let backendCwd;
  let backendArgs;

  if (isDev) {
    // 开发环境：使用虚拟环境中的 Python
    const backendDir = path.join(__dirname, "../../backend");
    backendExe = path.join(backendDir, ".venv", "Scripts", "python.exe");
    // mini 用 run_mini.py（只挂 mini 路由 + 分享码取卡），与主程序全量入口分开
    backendArgs = forceMini
      ? ["run_mini.py", "--port", String(BACKEND_PORT)]
      : ["-m", "uvicorn", "app.main:app", "--port", String(BACKEND_PORT)];
    backendCwd = backendDir;
  } else {
    // 生产环境：使用 PyInstaller 打包后的可执行文件
    // electron-builder extraResources 会把文件放到 process.resourcesPath 下
    const resourcesPath = process.resourcesPath || path.join(__dirname, "../..");
    // mini 包里的后端是 cinside-backend-mini.exe（轻量版，约 1/6 体积）
    backendExe = path.join(
      resourcesPath, "backend",
      forceMini ? "cinside-backend-mini.exe" : "cinside-backend.exe"
    );
    backendArgs = ["--port", String(BACKEND_PORT)];
    backendCwd = path.join(resourcesPath, "backend");
  }

  debugLog(`[backend] starting: ${backendExe} ${backendArgs.join(" ")}`);
  backendProcess = spawn(backendExe, backendArgs, {
    cwd: backendCwd,
    stdio: "pipe",
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1", // 让解释器所有默认编码（含文件读写/open()）都用 UTF-8，避免 charmap 编码错误
      // dev 的 CDP 在 9223、受控 Chrome 在 9224（与正式版的 9222/9223 错开，可并存）
      BROWSER_USE_CDP_URL: "http://localhost:" + CDP_PORT,
      CINSIDE_PLUGIN_CDP_URL: "http://localhost:" + PLUGIN_CHROME_PORT,
      // 进程间接口鉴权：令牌 + 模式（见文件顶部说明）
      CINSIDE_API_TOKEN: API_TOKEN,
      CINSIDE_API_AUTH: API_AUTH_MODE,
    },
  });

  // uvicorn 的日志（包括 "Uvicorn running on" / "Application startup complete"）走 stderr
  const detectReady = (data) => {
    const line = data.toString();
    if (line.includes("Application startup complete") || line.includes("Uvicorn running on")) {
      backendReady = true;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("backend-ready");
      }
    }
  };

  backendProcess.stdout.on("data", (data) => {
    console.log("[backend]", data.toString().trim());
    detectReady(data);
  });

  backendProcess.stderr.on("data", (data) => {
    const line = data.toString();
    console.error("[backend err]", line.trim());
    detectReady(data);
  });

  backendProcess.on("exit", (code) => {
    console.log("[backend] exited with code", code);
    backendProcess = null;
    backendReady = false;
  });
}

function stopBackend() {
  if (backendProcess) {
    const pid = backendProcess.pid;
    backendProcess.kill(); // 先发 SIGTERM 给 launcher
    backendProcess = null;
    backendReady = false;
    // venv launcher 会派生实际解释器子进程（也占用端口），递归杀掉进程树，
    // 确保退出后不残留后端继续占着 8000 端口。
    if (pid) {
      killProcessTree(pid);
    }
  }
}

// ============ 启动阶段拦截：Windows「重启应用」会在 app ready 前后陆续恢复残留窗口 ============
// 这些恢复的分离窗口可能在 destroyDetachedPanels() 首次扫描之后才创建出来，
// 用 browser-window-created 事件在启动窗口期内（主窗口显示前）立即拦截销毁。
// 注意：必须在 app.whenReady() 之前注册，才能捕获 ready 前后最早一批恢复的窗口。
let startupPhase = true;
const detachTitlesEarly = [
  "CINSIDE · 数据源", "CINSIDE · 数据源网页", "CINSIDE · 学校系统",
  "CINSIDE · Excel 视图", "CINSIDE · 核验结果",
  "数据源", "数据源网页", "学校系统", "Excel 视图", "核验结果"
];
function startupWindowHandler(_e, w) {
  if (!startupPhase) return;
  // 给窗口两帧时间加载 URL/标题，再判断是否为分离窗口
  setTimeout(() => {
    if (!w || w.isDestroyed()) return;
    // 白名单：启动阶段只允许主窗口、启动页、dock 窗口存在
    // 任何其他窗口都视为 Windows 会话恢复出来的残留分离窗口，立即销毁
    if (w === mainWindow || w === splashWindow || w === dockWindow) return;

    let isDetach = false;
    try {
      const url = w.webContents.getURL() || "";
      if (/[?&]detach=/.test(url)) isDetach = true;
    } catch (_) {}
    if (!isDetach) {
      try {
        const t = w.getTitle() || "";
        if (detachTitlesEarly.some((dt) => t === dt || t.startsWith(dt))) isDetach = true;
      } catch (_) {}
    }
    // 即使标题/URL都识别不出，只要出现在启动阶段且不是白名单窗口，也强制销毁
    // 这是为了兜住 Windows 恢复窗口 URL/标题延迟极慢或恢复的是空窗口壳的情况
    // 注意：`|| true` 使上面的 isDetach 探测成为死代码，此处恒为真。
    // 疑似调试期留下的"一律强杀"逻辑，建议后续确认是否应恢复为只杀 isDetach 窗口。
    // eslint-disable-next-line no-constant-condition
    if (isDetach || true) {
      try {
        debugLog(`[startup-intercept] 拦截并销毁非白名单窗口 title=${w.getTitle()} url=${w.webContents.getURL().slice(0, 80)}`);
        w.destroy();
      } catch (_) {}
    }
  }, 100);
}
app.on("browser-window-created", startupWindowHandler);

app.whenReady().then(async () => {
  // 单实例锁失败时 app.quit() 在 ready 后才生效，whenReady 仍会触发——
  // 必须立刻返回，否则 startBackend 的端口清理会杀掉第一实例的后端
  if (!gotSingleInstanceLock) return;

  // ============ 启动兜底清理：销毁上一次异常退出残留的孤儿分离窗口 ============
  // 异常退出（崩溃/任务管理器结束/关机强制结束）不会走 closed/before-quit，
  // Windows「重启应用」功能甚至可能把分离窗口单独恢复出来——必须在创建任何新窗口前扫一遍，
  // 否则残留窗口会让用户看到「启动就自动分离面板」的诡异现象。
  destroyDetachedPanels();

  // 清空 Windows 任务栏跳转列表，移除默认的 "Electron" 分类
  try { app.setJumpList([]); } catch (e) { debugLog(`[jumplist] clear failed: ${e.message}`); }

  // 确保对 localhost / 127.0.0.1 的请求不走系统代理（企业 VPN/代理会导致 fetch 后端超时）
  try {
    await session.defaultSession.setProxy({ proxyBypassRules: "localhost,127.0.0.1,<local>" });
    debugLog("[proxy] bypass rules set for localhost/127.0.0.1");
  } catch (e) { debugLog(`[proxy] setProxy failed: ${e.message}`); }

  // 注册会话级 preload：document_start 即注入屏蔽 CSS + 折叠 JS，消除跳转/刷新时侧边栏闪现
  try {
    const bp = path.join(__dirname, "preload-blockcss.cjs");
    const ses = session.defaultSession;
    if (typeof ses.registerPreloadScript === "function") {
      // Electron 35+：frame preload 需要明确类型；省略 matches 表示所有 URL。
      const existing = ses.getPreloadScripts();
      const alreadyRegistered = existing.some((script) => script.type === "frame" && script.filePath === bp);
      if (!alreadyRegistered) ses.registerPreloadScript({ type: "frame", filePath: bp });
      debugLog(`[blockcss] preload registered: ${bp} (total=${ses.getPreloadScripts().length})`);
    } else {
      const existing = ses.getPreloads();
      if (!existing.includes(bp)) ses.setPreloads([...existing, bp]);
      debugLog(`[blockcss] preload registered: ${bp} (total=${ses.getPreloads().length})`);
    }
  } catch (e) { debugLog(`[blockcss] register preload failed: ${e.message}`); }

  // CINSIDEmini 独立入口不弹启动页：dock 侧边栏是本地文件秒开，无需等待本体页面
  if (!forceMini) createSplashWindow();
  // 清理历史下载临时文件(>24h)
  try {
    const dlDir = path.join(app.getPath("temp"), "cinside-downloads");
    if (fs.existsSync(dlDir)) {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const f of fs.readdirSync(dlDir)) {
        try {
          const p = path.join(dlDir, f);
          if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
        } catch (e) { /* 单个文件失败不影响其他清理 */ }
      }
    }
  } catch (e) { debugLog(`[download] 清理历史临时文件失败: ${e && e.message}`); }
  await cleanupStaleBackend();
  startBackend();
  startSkillInboxWatcher();
  createWindow();
  createBrowserViews();

  // CINSIDEmini 独立入口：不把本体大窗口拉到前台，直接把屏幕边缘的 dock 侧边栏挂出来。
  // dock.html 是本地文件，无需等主窗口页面加载完成，秒开。
  if (forceMini) createDockWindow();

  // 主窗口加载完成后：通知前端所有面板均已吸附（复位 detached 状态），
  // 并再做两次延迟清理（300ms + 2000ms），兜住 Windows 恢复窗口晚到的边界情况。
  // startupPhase 保留到最终清理完成前，确保这段时间内创建的异常窗口仍被拦截。
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.once("did-finish-load", () => {
      debugLog("[startup] 主窗口加载完成，发送 panel-reattached 复位前端状态");
      setTimeout(flushSkillInboxToMain, 800);
      setTimeout(flushPendingSkillsFromMini, 1800);
      setTimeout(flushSharedDataToMain, 1000);
      const sides = ["left", "bottom", "browser-left", "browser-right", "browser-excel"];
      for (const s of sides) {
        try { mainWindow.webContents.send("panel-reattached", s); } catch (_) {}
      }
      setTimeout(() => { destroyDetachedPanels(); }, 300);
      setTimeout(() => {
        destroyDetachedPanels();
        startupPhase = false;
        debugLog("[startup] 启动清理全部完成，关闭拦截");
      }, 2000);
    });
  }

  // ============ 下载拦截：文件提取模式下捕获网页下载的文件 ============
  // downloadCapture[side] = true 时，该 side 的 BrowserView 触发的下载会被拦截
  const downloadCapture = { left: false, right: false };

  session.defaultSession.on("will-download", (event, item, webContents) => {
    // 判断下载来自哪个 BrowserView
    let side = null;
    if (rightBrowserView && webContents === rightBrowserView.webContents) side = "right";
    else if (leftBrowserView && webContents === leftBrowserView.webContents) side = "left";
    // 弹窗 view 的下载也要识别归属（webContents 不属于 left/right 主 view）
    let popupSide = null;
    if (!side) {
      for (const s of ["left", "right"]) {
        const p = popupViews[s];
        if (p && p.view && !p.view.webContents.isDestroyed() && webContents === p.view.webContents) { popupSide = s; break; }
      }
    }

    // 全量日志：任何下载事件都记录，便于诊断"点击了但没捕获"的问题
    try {
      debugLog(`[download] will-download: url=${String(item.getURL() || "").slice(0, 200)} filename=${item.getFilename()} side=${side || "null"} popupSide=${popupSide || "null"} capture=${side ? downloadCapture[side] : (popupSide ? downloadCapture[popupSide] : "-")}`);
    } catch (e) {}

    // 弹窗里的下载归属到父 side：父侧捕获开启时，弹窗触发的下载同样捕获
    if (!side && popupSide) side = popupSide;

    if (!side || !downloadCapture[side]) {
      // 不在捕获模式，阻止默认下载行为
      event.preventDefault();
      return;
    }

    // 创建下载目录
    const dlDir = path.join(app.getPath("temp"), "cinside-downloads");
    try { fs.mkdirSync(dlDir, { recursive: true }); } catch (e) {}

    const filename = item.getFilename() || `download-${Date.now()}.bin`;
    const savePath = path.join(dlDir, filename);
    item.setSavePath(savePath);

    // 一次性捕获：下载开始后立即关闭标志，避免重复捕获
    downloadCapture[side] = false;
    debugLog(`[download] 捕获下载: ${filename} → ${savePath} (side=${side})`);

    // 通知渲染进程：下载已开始
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("download-started", { side, filename });
    }

    // 下载进度更新
    item.on("updated", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        const received = item.getReceivedBytes();
        const total = item.getTotalBytes();
        mainWindow.webContents.send("download-progress", {
          side, filename, received, total,
          percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : -1,
        });
      }
    });

    item.once("done", (e, state) => {
      if (state === "completed") {
        try {
          const buffer = fs.readFileSync(savePath);
          const ext = path.extname(filename).toLowerCase();
          const mimeMap = {
            ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".png": "image/png", ".pdf": "application/pdf",
            ".gif": "image/gif", ".bmp": "image/bmp",
            ".webp": "image/webp",
          };
          const mime = mimeMap[ext] || "application/octet-stream";
          const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;

          debugLog(`[download] 下载完成: ${filename} (${buffer.length} bytes, ${mime})`);

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("download-captured", {
              side, filename, dataUrl, size: buffer.length, mime, path: savePath,
            });
          }
        } catch (err) {
          debugLog(`[download] 读取下载文件失败: ${err.message}`);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("download-failed", { side, filename, error: err.message });
          }
        }
      } else {
        debugLog(`[download] 下载失败: state=${state}`);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("download-failed", { side, filename, state });
        }
      }
    });
  });

  // IPC: 开启/关闭某 side 的下载捕获
  ipcMain.handle("set-download-capture", (_event, side, enabled) => {
    downloadCapture[side] = !!enabled;
    debugLog(`[download] set-download-capture side=${side}, enabled=${enabled}`);
    return { ok: true };
  });

  // ============ LOOP 运行时阻止息屏 ============
  // powerSaveBlocker：prevent-display-sleep 同时阻止息屏与系统休眠
  let powerSaveBlockerId = null;
  ipcMain.handle("set-power-save", (_event, enabled) => {
    const active = powerSaveBlockerId != null && powerSaveBlocker.isStarted(powerSaveBlockerId);
    if (enabled && !active) {
      powerSaveBlockerId = powerSaveBlocker.start("prevent-display-sleep");
      debugLog(`[power-save] 已阻止息屏 (id=${powerSaveBlockerId})`);
    } else if (!enabled && active) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      powerSaveBlockerId = null;
      debugLog(`[power-save] 已恢复息屏`);
    }
    return { ok: true, active: enabled ? (powerSaveBlockerId != null) : false };
  });

  // ============ 文件提取保底机制 ============
  // IPC: 获取页面上所有可下载的文件链接（<a>标签指向pdf/jpg/png等文件，或带download属性）
  ipcMain.handle("view-get-downloadable-links", async (_event, side) => {
    const view = side === "left" ? leftBrowserView : rightBrowserView;
    if (!view || !view.webContents) {
      return { ok: false, error: `${side} view 不存在` };
    }
    try {
      const script = `
        (function() {
          const fileExts = ['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx'];
          const links = [];
          const seen = new Set();

          function checkAndAdd(href, text, downloadAttr) {
            if (!href || href.startsWith('javascript:') || href.startsWith('#') || seen.has(href)) return;
            let hasExt = false;
            let filename = '';
            try {
              const url = new URL(href, window.location.href);
              const pathname = decodeURIComponent(url.pathname);
              const lowerPath = pathname.toLowerCase();
              for (const ext of fileExts) {
                if (lowerPath.endsWith(ext)) {
                  hasExt = true;
                  filename = pathname.split('/').pop() || '';
                  break;
                }
              }
              // URL参数中包含download/file等关键词也尝试
              if (!hasExt) {
                const search = url.search.toLowerCase();
                if (search.includes('download=') || search.includes('file=')) {
                  hasExt = true;
                  filename = downloadAttr || 'download';
                }
              }
            } catch(e) {}
            if (downloadAttr && !hasExt) {
              hasExt = true;
              filename = downloadAttr;
            }
            if (hasExt) {
              seen.add(href);
              links.push({ url: href, text: (text || '').trim().substring(0, 100), filename: filename });
            }
          }

          // 1. 扫描所有 <a> 标签
          document.querySelectorAll('a[href]').forEach(a => {
            checkAndAdd(a.href, a.textContent, a.getAttribute('download'));
          });

          // 2. 扫描 <area> 标签（图片热区）
          document.querySelectorAll('area[href]').forEach(area => {
            checkAndAdd(area.href, area.alt, area.getAttribute('download'));
          });

          // 3. 扫描 onclick 中的 URL（JavaScript 触发的下载）
          document.querySelectorAll('[onclick], [data-href], [data-url], [data-download]').forEach(el => {
            const onclick = el.getAttribute('onclick') || '';
            const dataHref = el.getAttribute('data-href') || el.getAttribute('data-url') || el.getAttribute('data-download') || '';
            const combined = onclick + ' ' + dataHref;
            // 提取 onclick 中的 URL
            const urlMatches = combined.match(/https?:\\/\\/[^\\s'"<>]+/gi) || [];
            urlMatches.forEach(u => {
              checkAndAdd(u, el.textContent, el.getAttribute('download'));
            });
          });

          return { ok: true, links: links };
        })();
      `;
      const result = await view.webContents.executeJavaScript(script);
      if (result && result.ok) {
        debugLog(`[fallback] ${side} 找到 ${result.links.length} 个可下载链接`);
        return { ok: true, links: result.links };
      }
      return { ok: false, error: "获取链接失败" };
    } catch (e) {
      debugLog(`[fallback] view-get-downloadable-links 失败: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  // 辅助函数：下载单个URL并返回buffer（带BrowserView session的cookie）
  async function downloadUrl(url, timeoutMs, side) {
    // 从BrowserView对应session获取cookie
    const view = side === "left" ? leftBrowserView : rightBrowserView;
    const ses = view ? view.webContents.session : session.defaultSession;
    let cookieHeader = "";
    try {
      const parsedUrl = new URL(url);
      const cookies = await ses.cookies.get({ url: parsedUrl.origin });
      if (cookies.length > 0) {
        cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join("; ");
      }
    } catch (e) {
      debugLog(`[fallback] 获取cookie失败: ${e.message}`);
    }

    return new Promise((resolve, reject) => {
      try {
        const parsedUrl = new URL(url);
        const lib = parsedUrl.protocol === "https:" ? https : http;
        const options = {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (parsedUrl.protocol === "https:" ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          method: "GET",
          timeout: timeoutMs || 15000,
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            ...(cookieHeader ? { "Cookie": cookieHeader } : {}),
          }
        };

        const req = lib.request(options, (res) => {
          // 处理重定向
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            const redirectUrl = new URL(res.headers.location, url).toString();
            res.resume();
            downloadUrl(redirectUrl, timeoutMs, side).then(resolve).catch(reject);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const buffer = Buffer.concat(chunks);
            const filename = (() => {
              // 从Content-Disposition获取文件名
              const cd = res.headers["content-disposition"];
              if (cd) {
                const match = cd.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
                if (match) {
                  try { return decodeURIComponent(match[1].replace(/['"]/g, '')); } catch(e) {}
                }
              }
              // 从URL获取文件名
              try {
                const p = decodeURIComponent(parsedUrl.pathname);
                const n = p.split("/").filter(Boolean).pop() || "";
                return n.includes(".") ? n : "download.bin";
              } catch { return "download.bin"; }
            })();
            const ext = path.extname(filename).toLowerCase();
            const mimeMap = {
              ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
              ".png": "image/png", ".pdf": "application/pdf",
              ".gif": "image/gif", ".bmp": "image/bmp",
              ".webp": "image/webp",
              ".doc": "application/msword",
              ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            };
            const mime = res.headers["content-type"] || mimeMap[ext] || "application/octet-stream";
            resolve({ url, filename, buffer, size: buffer.length, mime });
          });
        });
        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy();
          reject(new Error("下载超时"));
        });
        req.end();
      } catch (e) {
        reject(e);
      }
    });
  }

  // IPC: 批量下载URL列表并返回文件数据（base64 dataUrl）
  ipcMain.handle("view-batch-download-urls", async (_event, side, urls, timeoutMs) => {
    if (!Array.isArray(urls) || urls.length === 0) {
      return { ok: false, error: "URL列表为空" };
    }
    const view = side === "left" ? leftBrowserView : rightBrowserView;
    const timeout = timeoutMs || 20000;
    const files = [];
    const errors = [];

    debugLog(`[fallback] 开始批量下载 ${urls.length} 个文件, timeout=${timeout}ms`);

    // 并发下载，最多3个同时
    const concurrency = 3;
    for (let i = 0; i < urls.length; i += concurrency) {
      const batch = urls.slice(i, i + concurrency);
      const results = await Promise.allSettled(batch.map(url => downloadUrl(url, timeout, side)));
      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        if (result.status === "fulfilled") {
          const { url, filename, buffer, size, mime } = result.value;
          const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
          files.push({ url, filename, dataUrl, size, mime });
          debugLog(`[fallback] 下载成功: ${filename} (${size} bytes)`);
        } else {
          errors.push({ url: batch[j], error: result.reason?.message || String(result.reason) });
          debugLog(`[fallback] 下载失败: ${batch[j]} - ${result.reason?.message}`);
        }
      }
    }

    if (files.length === 0) {
      return { ok: false, error: "所有文件下载失败", errors };
    }
    debugLog(`[fallback] 批量下载完成: 成功 ${files.length} 个, 失败 ${errors.length} 个`);
    return { ok: true, files, errors: errors.length > 0 ? errors : undefined };
  });

  // IPC: 下载单个URL并返回文件数据（图片直览页抓取：点击后页面直接预览图片、无下载按钮的场景）
  ipcMain.handle("view-download-single-url", async (_event, side, url, timeoutMs) => {
    if (!url || typeof url !== "string") return { ok: false, error: "URL为空" };
    try {
      const { filename, buffer, size, mime } = await downloadUrl(url, timeoutMs || 20000, side);
      const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
      debugLog(`[download] 直览页抓取成功: ${filename} (${size} bytes, ${mime})`);
      return { ok: true, filename, dataUrl, size, mime };
    } catch (e) {
      debugLog(`[download] 直览页抓取失败: ${url} - ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  // ============ 本地文件提取：选择目录 + 读取文件 ============
  // 选择本地文件夹，递归扫描所有文件，返回根目录绝对路径 + 文件相对路径列表
  ipcMain.handle("pick-local-directory", async () => {
    const { dialog } = require("electron");
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择包含学号子文件夹的根目录",
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, rootPath: "", files: [] };
    }
    const rootPath = result.filePaths[0];
    // 递归扫描目录，收集所有支持的文件类型
    const supportedExts = [".jpg", ".jpeg", ".png", ".pdf", ".webp", ".bmp", ".gif", ".tif", ".tiff",
      ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx"];
    const files = [];
    function scanDir(dir, depth) {
      if (depth > 6) return; // 限制递归深度
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (supportedExts.indexOf(ext) < 0) continue;
          let stat;
          try { stat = fs.statSync(fullPath); } catch (e) { continue; }
          // 相对路径（用 / 分隔，跨平台一致）
          const relativePath = path.relative(rootPath, fullPath).replace(/\\/g, "/");
          files.push({
            relativePath: relativePath,
            name: entry.name,
            size: stat.size,
            ext: ext,
          });
        }
      }
    }
    scanDir(rootPath, 0);
    debugLog(`[local-doc] picked directory: ${rootPath}, ${files.length} files`);
    return { canceled: false, rootPath: rootPath, files: files };
  });

  // 本地文件提取：直接多选文件（不限定在根目录内），由渲染层推导根目录 + 路径模板
  ipcMain.handle("pick-local-doc-files", async () => {
    const { dialog } = require("electron");
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择文件或压缩包（可多选，自动识别其中 PDF/图片）",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "所有支持的文件", extensions: ["pdf", "jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff", "zip", "tar", "gz", "tgz", "bz2", "xz"] },
        { name: "PDF / 图片", extensions: ["pdf", "jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"] },
        { name: "压缩包（自动展开取其中文档）", extensions: ["zip", "tar", "gz", "tgz", "bz2", "xz"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, files: [] };
    }
    const files = result.filePaths.map((fp) => {
      let size = 0;
      try { size = fs.statSync(fp).size; } catch (e) { /* ignore */ }
      return {
        file_path: fp,
        file_name: path.basename(fp),
        size: size,
        ext: path.extname(fp).toLowerCase(),
      };
    });
    debugLog(`[local-doc] picked ${files.length} files directly`);
    return { canceled: false, files: files };
  });

  // 本地文件提取：把「文件夹 / tar·zip 压缩包 / 散文件」混合输入展开为具体文件列表
  // 只收集 PDF 与图片格式（用户明确要求只识别这些相关格式）；压缩包解压到临时目录后扫描
  const DOC_DOC_EXTS = [".pdf", ".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif", ".tif", ".tiff"];
  const DOC_ARCHIVE_EXTS = [".zip", ".tar", ".tar.gz", ".tgz", ".tar.bz2", ".tar.xz"];
  ipcMain.handle("expand-local-doc-paths", async (_e, rawPaths) => {
    const paths = (Array.isArray(rawPaths) ? rawPaths : []).map((p) => String(p || "").trim()).filter(Boolean);
    if (paths.length === 0) {
      return { ok: false, files: [], extractedArchives: 0, warnings: [], message: "没有收到文件路径" };
    }
    const collected = [];
    const warnings = [];
    let extractedArchives = 0;
    const { spawnSync } = require("child_process");
    const scanDirInto = (dir, depth) => {
      if (depth > 6) return; // 与 pick-local-directory 同样的深度限制
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanDirInto(full, depth + 1);
        else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (DOC_DOC_EXTS.includes(ext)) collected.push(full);
        }
      }
    };
    const extractArchive = (archPath) => {
      const base = path.basename(archPath).replace(/\.(zip|tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i, "");
      const dest = path.join(app.getPath("temp"), "cinside-doc-extract", `${base || "archive"}-${Date.now()}`);
      try { fs.mkdirSync(dest, { recursive: true }); } catch (e) {
        warnings.push(`无法创建解压目录：${path.basename(archPath)}`);
        return;
      }
      // Windows 10+ 自带 bsdtar（System32\tar.exe，可解 zip/tar/tar.gz/tgz/tar.bz2）；macOS 自带 tar
      const tarExe = process.platform === "win32"
        ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
        : "tar";
      let res = spawnSync(tarExe, ["-xf", archPath, "-C", dest], { encoding: "utf8" });
      if (res.status !== 0 && process.platform === "win32" && /\.zip$/i.test(archPath)) {
        // 回退：PowerShell Expand-Archive（仅 zip）
        const psPath = archPath.replace(/'/g, "''");
        const psDest = dest.replace(/'/g, "''");
        res = spawnSync("powershell.exe", ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${psPath}' -DestinationPath '${psDest}' -Force`], { encoding: "utf8" });
      }
      if (res.status !== 0) {
        warnings.push(`解压失败：${path.basename(archPath)}`);
        debugLog(`[local-doc] extract failed: ${archPath} → ${(res.stderr || res.error || "").toString().slice(0, 200)}`);
        return;
      }
      extractedArchives++;
      scanDirInto(dest, 0);
    };
    for (const p of paths) {
      let st = null;
      try { st = fs.statSync(p); } catch (e) { warnings.push(`无法访问：${path.basename(p)}`); continue; }
      if (st.isDirectory()) {
        scanDirInto(p, 0);
      } else {
        const lower = p.toLowerCase();
        if (DOC_ARCHIVE_EXTS.some((ext) => lower.endsWith(ext))) extractArchive(p);
        else if (DOC_DOC_EXTS.includes(path.extname(lower))) collected.push(p);
        else warnings.push(`跳过不支持的文件：${path.basename(p)}`);
      }
    }
    debugLog(`[local-doc] expand: ${paths.length} 项 → ${collected.length} 个文档（解压 ${extractedArchives} 个压缩包，警告 ${warnings.length} 条）`);
    return {
      ok: collected.length > 0,
      files: collected,
      extractedArchives,
      warnings,
      message: collected.length === 0 ? "未在所选内容中找到 PDF/JPG/JPEG/PNG 等文档格式" : "",
    };
  });

  // 幻灯片任务：选择多个 PPT 文件
  ipcMain.handle("pick-ppt-files", async () => {
    const { dialog } = require("electron");
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择 PPT 文件",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "PowerPoint 文件", extensions: ["ppt", "pptx"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, files: [] };
    }
    const files = result.filePaths.map((fp) => {
      let size = 0;
      try { size = fs.statSync(fp).size; } catch (e) { /* ignore */ }
      return {
        file_path: fp,
        file_name: path.basename(fp),
        size: size,
      };
    });
    debugLog(`[ppt] picked ${files.length} PPT files`);
    return { canceled: false, files: files };
  });

  // 幻灯片任务：选择文件夹（递归扫描 PPT）
  ipcMain.handle("pick-ppt-directory", async () => {
    const { dialog } = require("electron");
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择包含 PPT 文件的文件夹",
      properties: ["openDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, rootPath: "", files: [] };
    }
    const rootPath = result.filePaths[0];
    const files = [];
    function scanDir(dir, depth) {
      if (depth > 6) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(fullPath, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (ext !== ".ppt" && ext !== ".pptx") continue;
          let stat;
          try { stat = fs.statSync(fullPath); } catch (e) { continue; }
          const relativePath = path.relative(rootPath, fullPath).replace(/\\/g, "/");
          files.push({
            relativePath: relativePath,
            name: entry.name,
            size: stat.size,
            ext: ext,
            file_path: fullPath,
          });
        }
      }
    }
    scanDir(rootPath, 0);
    debugLog(`[ppt] picked directory: ${rootPath}, ${files.length} PPT files`);
    return { canceled: false, rootPath: rootPath, files: files };
  });

  // 参考资料：选择 PPT/PDF 文件（多选）
  ipcMain.handle("pick-reference-files", async () => {
    const { dialog } = require("electron");
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "选择参考文件（PPT / PDF / 图片）",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "所有支持的文件", extensions: ["ppt", "pptx", "pdf", "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] },
        { name: "PowerPoint", extensions: ["ppt", "pptx"] },
        { name: "PDF", extensions: ["pdf"] },
        { name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] },
      ],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, files: [] };
    }
    const files = result.filePaths.map((fp) => {
      let size = 0;
      try { size = fs.statSync(fp).size; } catch (e) { /* ignore */ }
      return {
        file_path: fp,
        file_name: path.basename(fp),
        size,
        ext: path.extname(fp).toLowerCase().replace(/^\./, ""),
      };
    });
    debugLog(`[ref] picked ${files.length} reference files`);
    return { canceled: false, files };
  });

  // 读取本地文件，返回 dataUrl（base64）+ 文件名 + mime
  // 参数: rootPath(根目录绝对路径), relativePath(相对路径，用 / 分隔)
  ipcMain.handle("read-local-doc-file", (_event, rootPath, relativePath) => {
    if (!rootPath || !relativePath) return { ok: false, error: "缺少路径参数" };
    // 安全校验：拼接路径必须在 rootPath 下（防止路径遍历攻击）
    const fullPath = path.resolve(rootPath, relativePath);
    const normalizedRoot = path.resolve(rootPath);
    if (!fullPath.startsWith(normalizedRoot + path.sep) && fullPath !== normalizedRoot) {
      return { ok: false, error: "路径越界" };
    }
    if (!fs.existsSync(fullPath)) return { ok: false, error: "文件不存在" };
    try {
      const buffer = fs.readFileSync(fullPath);
      const ext = path.extname(fullPath).toLowerCase();
      const mimeMap = {
        ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
        ".pdf": "application/pdf", ".webp": "image/webp", ".bmp": "image/bmp",
        ".gif": "image/gif", ".tif": "image/tiff", ".tiff": "image/tiff",
        ".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      };
      const mime = mimeMap[ext] || "application/octet-stream";
      const dataUrl = `data:${mime};base64,${buffer.toString("base64")}`;
      const filename = path.basename(fullPath);
      debugLog(`[local-doc] read file: ${relativePath} (${buffer.length} bytes)`);
      return { ok: true, dataUrl: dataUrl, filename: filename, mime: mime, size: buffer.length };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  });

  // 检查文件是否存在（用于 LOOP 执行时按多扩展名尝试）
  // 参数: rootPath, relativePath
  ipcMain.handle("check-local-file-exists", (_event, rootPath, relativePath) => {
    if (!rootPath || !relativePath) return { exists: false };
    const fullPath = path.resolve(rootPath, relativePath);
    const normalizedRoot = path.resolve(rootPath);
    if (!fullPath.startsWith(normalizedRoot + path.sep) && fullPath !== normalizedRoot) {
      return { exists: false };
    }
    return { exists: fs.existsSync(fullPath) };
  });

  // 导出文件：弹保存对话框 → 写入磁盘
  // 参数: defaultName(默认文件名), base64(文件内容 base64，可带 data: 前缀)
  ipcMain.handle("save-exported-file", async (_event, defaultName, base64) => {
    const { dialog } = require("electron");
    const path = require("path");

    // 从默认文件名解析扩展名，用于构建文件类型过滤器
    const parsedExt = (defaultName && defaultName.includes(".")
      ? defaultName.slice(defaultName.lastIndexOf(".") + 1).toLowerCase()
      : ""
    );

    // 根据扩展名构建过滤器（让对话框默认选中正确类型，Windows 会自动追加扩展名）
    const filterMap = {
      jpg: { name: "JPEG 图片", extensions: ["jpg", "jpeg"] },
      jpeg: { name: "JPEG 图片", extensions: ["jpg", "jpeg"] },
      png: { name: "PNG 图片", extensions: ["png"] },
      pdf: { name: "PDF 文档", extensions: ["pdf"] },
      webp: { name: "WebP 图片", extensions: ["webp"] },
      bmp: { name: "BMP 图片", extensions: ["bmp"] },
      gif: { name: "GIF 图片", extensions: ["gif"] },
    };

    const extFilters = [];
    if (parsedExt && filterMap[parsedExt]) {
      extFilters.push(filterMap[parsedExt]);
    } else if (parsedExt) {
      // 未知扩展名：以该扩展名自身作为过滤器
      extFilters.push({ name: `${parsedExt.toUpperCase()} 文件`, extensions: [parsedExt] });
    }
    extFilters.push({ name: "所有文件", extensions: ["*"] });

    const result = await dialog.showSaveDialog(mainWindow, {
      title: "导出文件",
      defaultPath: defaultName || "export.bin",
      filters: extFilters,
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };

    // 兜底：用户手动删了扩展名时，自动补回正确扩展名
    let finalPath = result.filePath;
    if (parsedExt) {
      const userExt = path.extname(finalPath).slice(1).toLowerCase();
      // 仅在用户完全没写扩展名时追加，不覆盖用户主动输入的扩展名
      if (!userExt) {
        finalPath = finalPath + "." + parsedExt;
      }
    }

    try {
      let raw = String(base64 || "");
      if (raw.startsWith("data:") && raw.indexOf(",") >= 0) raw = raw.slice(raw.indexOf(",") + 1);
      const buffer = Buffer.from(raw, "base64");
      fs.writeFileSync(finalPath, buffer);
      debugLog(`[export] saved: ${finalPath} (${buffer.length} bytes)`);
      return { ok: true, path: finalPath, size: buffer.length };
    } catch (e) {
      debugLog(`[export] save failed: ${e.message}`);
      return { ok: false, error: String(e) };
    }
  });

  // ============ 一键直传：直接把文件填入网页 file input ============
  // 参数: side, fileInputSelector, filename, mime, base64Data
  // 流程：分块传输 base64 → 在 view 中解码为 File → DataTransfer 填入 input → 触发 input/change 事件
  const DEEP_QUERY_FN = `function __cquickDeepQuery(sel) {
    if (!sel) return null;
    if (sel.indexOf('>>>') === -1) { try { return document.querySelector(sel); } catch (e) { return null; } }
    var segs = sel.split('>>>');
    var ctx = document;
    var el = null;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i].trim();
      if (!s) return null;
      try { el = ctx.querySelector(s); } catch (e) { return null; }
      if (!el) return null;
      if (i < segs.length - 1) {
        var next = null;
        try { if (el.shadowRoot) next = el.shadowRoot; } catch (e) {}
        if (!next) { try { if (el.contentDocument) next = el.contentDocument; } catch (e) {} }
        if (!next) return null;
        ctx = next;
      }
    }
    return el;
  }`;

  ipcMain.handle("view-quick-upload", async (_event, side, fileInputSelector, filename, mime, base64Data) => {
    const view = side === "left" ? leftBrowserView : rightBrowserView;
    if (!view || view.webContents.isDestroyed()) {
      return { ok: false, error: "浏览器视图不存在" };
    }
    try {
      // 1. 分块传输 base64，避免单次 IPC 消息过大
      await view.webContents.executeJavaScript(`window.__cquickUploadB64='';'init'`);
      const CHUNK = 2 * 1024 * 1024;
      for (let i = 0; i < base64Data.length; i += CHUNK) {
        const part = base64Data.slice(i, i + CHUNK);
        await view.webContents.executeJavaScript(`window.__cquickUploadB64+=${JSON.stringify(part)};'ok'`);
      }
      // 2. 在页面中解码并填入 file input
      const fillScript = `
        ${DEEP_QUERY_FN}
        (function() {
          var el = null;
          try { el = __cquickDeepQuery(${JSON.stringify(fileInputSelector)}); } catch(e) { el = null; }
          if (!el) return { ok: false, reason: 'file_input_not_found' };
          var tag = (el.tagName || '').toLowerCase();
          var type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
          if (tag !== 'input' || type !== 'file') return { ok: false, reason: 'not_file_input', tag: tag, type: type };
          try {
            var bstr = atob(window.__cquickUploadB64 || '');
            var n = bstr.length;
            var u8 = new Uint8Array(n);
            for (var i = 0; i < n; i++) u8[i] = bstr.charCodeAt(i);
            var file = new File([u8], ${JSON.stringify(filename)}, { type: ${JSON.stringify(mime)} });
            var dt = new DataTransfer();
            // 检查是否 multiple
            var isMultiple = el.hasAttribute('multiple');
            dt.items.add(file);
            el.files = dt.files;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            window.__cquickUploadB64 = '';
            return { ok: true, name: file.name, size: file.size, multiple: isMultiple };
          } catch (e) {
            return { ok: false, reason: 'fill_error:' + String(e) };
          }
        })();
      `;
      const result = await view.webContents.executeJavaScript(fillScript);
      debugLog(`[quick-upload] side=${side}, sel=${fileInputSelector}, result=${JSON.stringify(result)}`);
      return result || { ok: false, reason: "no_result" };
    } catch (e) {
      debugLog(`[quick-upload] error: ${e.message}`);
      return { ok: false, error: String(e) };
    }
  });

  // === 更新检查 ===
  if (!isDev) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    // 本地开发/自编译运行（win-unpacked 直接跑）没有发布到 GitHub Releases，
    // 自动检查必然失败——后台静默，只有用户手动点「检查更新」才向前端报错
    let autoCheckInFlight = false;

    autoUpdater.on("update-available", (info) => {
      debugLog(`[updater] update available: ${info.version}`);
      autoCheckInFlight = false;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update-available", info);
      }
    });
    autoUpdater.on("update-not-available", (info) => {
      debugLog(`[updater] update not available`);
      autoCheckInFlight = false;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update-not-available", info);
      }
    });
    autoUpdater.on("download-progress", (progress) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update-download-progress", progress);
      }
    });
    autoUpdater.on("update-downloaded", (info) => {
      debugLog(`[updater] update downloaded: ${info.version}`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update-downloaded", info);
      }
    });
    autoUpdater.on("error", (err) => {
      debugLog(`[updater] error: ${err.message}`);
      // 自动检查失败（本地构建无 release / 网络不通）：只记日志，不打扰用户
      if (autoCheckInFlight) {
        autoCheckInFlight = false;
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update-error", { message: err.message });
      }
    });

    // 启动 3 秒后自动检查（失败静默）
    setTimeout(() => {
      autoCheckInFlight = true;
      autoUpdater.checkForUpdates().catch((e) => {
        autoCheckInFlight = false;
        debugLog(`[updater] check failed: ${e.message}`);
      });
    }, 3000);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  // 主窗口关闭后 dock 可能仍在运行：不能退出整个应用、停掉后端，
  // 否则侧边栏会变成无法请求数据的空壳。真正退出由托盘「退出 CINSIDE」触发。
  if (dockWindow && !dockWindow.isDestroyed()) return;
  destroyDetachedPanels();
  destroyBrowserViews();
  stopBackend();
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  isQuitting = true;
  destroyDetachedPanels();
  destroyBrowserViews();
  stopBackend();
});

// ============ IPC ============

// === ???? IPC ===
ipcMain.handle("get-app-version", () => app.getVersion());
ipcMain.handle("update-check-now", async () => {
  if (isDev) return { ok: false, message: "?????????" };
  try {
    const result = await autoUpdater.checkForUpdates();
    return { ok: true, result };
  } catch (e) {
    return { ok: false, message: e.message };
  }
});
ipcMain.handle("update-download", async () => {
  if (isDev) return { ok: false };
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e.message };
  }
});
ipcMain.handle("update-quit-install", () => {
  if (!isDev) {
    autoUpdater.quitAndInstall(false, true);
  }
  return { ok: true };
});

// 前端询问后端是否就绪
ipcMain.handle("backend-status", () => backendReady);

// 把接口令牌交给自家 preload（preload 用 sendSync 同步取，供 contextBridge 直接暴露）。
// 注意：第三方网页所在的 BrowserView 没有挂 preload，因此拿不到这个令牌 ——
// 这正是它能挡住第三方页面读取后端数据的原因。
ipcMain.on("get-api-token", (event) => {
  event.returnValue = API_TOKEN;
  debugLog(`[api-auth] 已向渲染进程下发令牌（模式 ${API_AUTH_MODE}，长度 ${API_TOKEN.length}）`);
});

ipcMain.on("get-backend-port", (event) => {
  event.returnValue = BACKEND_PORT;
});

// 在文件管理器中显示文件
// 原 open-external 通道已删除：无任何渲染进程调用方（仅 d.ts 里声明过），
// 却把渲染进程传来的 url 未做任何协议校验地交给 shell.openExternal。
// 删除该通道即消除这一面攻击面；窗口内 window.open 的链路见 setWindowOpenHandler。
ipcMain.on("show-item-in-folder", (_event, filePath) => {
  if (typeof filePath !== "string" || !filePath) return;
  try {
    if (!fs.existsSync(filePath)) {
      debugLog(`[show-item-in-folder] 路径不存在，忽略: ${filePath}`);
      return;
    }
    shell.showItemInFolder(filePath);
  } catch (e) {
    debugLog(`[show-item-in-folder] 失败: ${e}`);
  }
});

// === 无边框窗口控制 ===
ipcMain.on("window-minimize", () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.on("window-maximize", () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.on("window-close", () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle("window-is-maximized", () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

// === 防误关控制 ===
ipcMain.on("set-prevent-close", (_event, enabled) => {
  preventAccidentalClose = Boolean(enabled);
  // 开启时确保托盘存在；关闭时也可保留托盘，不影响使用
  if (preventAccidentalClose && !tray && mainWindow) {
    createTray();
  }
});

// 真正退出应用（绕过防误关拦截）
ipcMain.on("app-quit", () => {
  isQuitting = true;
  app.quit();
});

// === 左右 BrowserView 通用控制 ===
ipcMain.handle("view-load", (_event, side, url) => {
  loadView(side, url);
});

ipcMain.handle("view-show", (_event, side, bounds, url) => {
  if (modalOverlayDepth > 0) { console.log(`[modal] BLOCKED view-show(${side}) depth=${modalOverlayDepth}`); return; } // 模态覆盖期间禁止重新添加 BrowserView，防止原生层遮挡 HTML
  showView(side, bounds, url);
});

ipcMain.handle("view-hide", (_event, side) => {
  hideView(side);
});

ipcMain.handle("view-hide-all", () => {
  hideAllViews();
});

// === 模态覆盖层：临时隐藏所有原生 BrowserView（防止穿模），关闭后恢复 ===
// 使用引用计数支持多层模态框嵌套（如：设置面板 → 流程图编辑器 → 子LOOP选择器）
function hideAllBrowserViews() {
  // 1. 隐藏主窗口的 left/right 及弹窗
  hideAllViews();
  // 2. 隐藏所有脱离面板中的 BrowserView 及弹窗
  for (const key of Object.keys(detachedPanels)) {
    const w = detachedPanels[key];
    const v = detachedPanels[key + "_view"];
    if (w && !w.isDestroyed() && v) {
      if (w.getBrowserViews().includes(v)) {
        w.removeBrowserView(v);
      }
      // 脱离面板上的弹窗（popup）也要移除
      for (const side of Object.keys(popupViews)) {
        const pp = popupViews[side];
        if (pp && pp.win === w && w.getBrowserViews().includes(pp.view)) {
          w.removeBrowserView(pp.view);
        }
      }
    }
  }
}
ipcMain.handle("modal-overlay-enter", () => {
  if (modalOverlayDepth === 0) {
    // 第一次进入：隐藏所有原生视图
    hideAllBrowserViews();
    // 临时隐藏 dock 悬浮窗（如果可见）
    if (dockWindow && !dockWindow.isDestroyed() && dockWindow.isVisible()) {
      dockWasVisibleForModal = true;
      dockWindow.hide();
    } else {
      dockWasVisibleForModal = false;
    }
  }
  modalOverlayDepth++;
  console.log(`[modal] enter -> depth=${modalOverlayDepth}`);
});

ipcMain.handle("modal-overlay-exit", () => {
  if (modalOverlayDepth <= 0) return;
  modalOverlayDepth--;
  console.log(`[modal] exit -> depth=${modalOverlayDepth}`);
  if (modalOverlayDepth > 0) return; // 还有外层模态框，保持隐藏

  // 最后一层退出：恢复 dock
  if (dockWasVisibleForModal && dockWindow && !dockWindow.isDestroyed()) {
    dockWindow.show();
  }
  dockWasVisibleForModal = false;

  // BrowserView 的恢复交由前端处理：监听 modal-overlay-exited 事件后触发 window resize，
  // BrowserPane 的 IntersectionObserver/ResizeObserver 会自动重新 sync()
  // 调用 viewShow() 重新 addBrowserView + setBounds，脱离面板同理。
  function notifyWindow(win) {
    if (win && !win.isDestroyed()) {
      win.webContents.send("modal-overlay-exited");
    }
  }
  notifyWindow(mainWindow);
  for (const key of Object.keys(detachedPanels)) {
    notifyWindow(detachedPanels[key]);
  }
});

// 设置 BrowserView 缩放因子（0.5 ~ 3.0）
ipcMain.handle("view-set-zoom", (_event, side, factor) => {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!view || !view.webContents || view.webContents.isDestroyed()) return;
  const clamped = Math.max(0.5, Math.min(3.0, Number(factor) || 1.0));
  try {
    view.webContents.setZoomFactor(clamped);
  } catch (_) {}
});

// 设置 BrowserView 网页亮度（0.3 ~ 2.0，1.0=原始）
ipcMain.handle("view-set-brightness", (_event, side, value) => {
  const clamped = Math.max(0.3, Math.min(2.0, Number(value) || 1.0));
  browserBrightness[side] = clamped;
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  applyBrightness(view, side);
  // 同步应用到脱离窗口
  const detKey = side === "left" ? "browser-left" : "browser-right";
  const detView = detachedPanels[detKey + "_view"];
  if (detView && !detView.webContents.isDestroyed()) applyBrightness(detView, side);
});

// 在指定 view 中执行 JS（元素选择脚本等）
ipcMain.handle("view-execute-js", (_event, side, script) => {
  return executeInView(side, script);
});

// 在指定 view 中插入 CSS
ipcMain.handle("view-insert-css", (_event, side, css) => {
  return insertCSSInView(side, css);
});

// 激活元素选择模式
ipcMain.handle("view-start-picking", (_event, side) => {
  pickingActive[side] = true;
  debugLog(`[main] view-start-picking side=${side}`);
  // picker 脚本每次注入都会把 __cinsideBindInputMode 重置为 false：
  // 绑定流程中每拾取一次就重新 viewStartPicking，若不补回标记，右键选 Excel 列会在第一次绑定后静默失效
  return executeInView(side, ELEMENT_PICKER_SCRIPT).then((r) => {
    if (bindInputModeActive[side]) {
      return executeInView(side, "window.__cinsideBindInputMode = true;").then(() => r);
    }
    return r;
  });
});

// 取消元素选择模式
ipcMain.handle("view-stop-picking", (_event, side) => {
  pickingActive[side] = false;
  debugLog(`[main] view-stop-picking side=${side}`);
  return executeInView(side, ELEMENT_PICKER_DEACTIVATE_SCRIPT);
});

// Electron 32+ 将历史导航迁移到 webContents.navigationHistory。
function viewHistory(view) {
  return view && view.webContents ? (view.webContents.navigationHistory || view.webContents) : null;
}

// 浏览器回退（用于网页提取时点错元素撤销）
ipcMain.handle("view-go-back", (_event, side) => {
  debugLog(`[main] view-go-back side=${side}`);
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  const history = viewHistory(view);
  if (history && history.canGoBack()) {
    // 回退前保持picking状态，did-navigate/did-finish-load后会自动重注入picker
    history.goBack();
    return { ok: true };
  }
  return { ok: false, reason: "cannot-go-back" };
});

ipcMain.handle("view-go-forward", (_event, side) => {
  debugLog(`[main] view-go-forward side=${side}`);
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  const history = viewHistory(view);
  if (history && history.canGoForward()) {
    history.goForward();
    return { ok: true };
  }
  return { ok: false, reason: "cannot-go-forward" };
});

// 设置元素屏蔽规则（side, rules[{selector, mode}], host?）—— 立即注入 CSS/JS，导航后自动重注入
ipcMain.handle("view-set-block-rules", (_event, side, rules, hostArg) => {
  blockRulesBySide[side] = Array.isArray(rules) ? rules : [];
  // 按 host 持久化规则：preload 在下次导航的 document_start 直接读取，
  // 不等前端推送，消除侧边栏闪现。host 由前端显式传入（view URL 时序不可靠）；
  // 缺省时回退从 view 当前 URL 推导
  try {
    let host = typeof hostArg === "string" && hostArg ? hostArg : "";
    if (!host) {
      const view = side === "left" ? leftBrowserView : rightBrowserView;
      const u = view ? view.webContents.getURL() : "";
      host = u ? new URL(u).hostname : "";
    }
    if (host) {
      if (blockRulesBySide[side].length > 0) {
        persistedBlockRules[host] = blockRulesBySide[side].map((r) => ({ selector: r.selector, mode: r.mode }));
      } else {
        delete persistedBlockRules[host];
      }
      schedulePersistBlockRules();
      debugLog(`[blockcss] persist host=${host} rules=${blockRulesBySide[side].length}`);
    }
  } catch (_) {}
  applyBlockRules(side);
  return { ok: true };
});

// preload 在 document_start 同步查询该 host 的屏蔽 CSS + 折叠 JS（无规则返回空）
ipcMain.on("cinside-block-css-sync", (event, host) => {
  try {
    // 防误伤自身：dev 下主窗口(localhost:5173)与目标站点(localhost:8000)同 host，
    // 折叠脚本会把应用左侧栏当网页侧边栏去点击（清空/脱离按钮被合成点击）。
    // 应用自身页面（主窗口、脱离面板）一律不注入，只服务 BrowserView 里的目标网页。
    const senderUrl = event.sender && event.sender.getURL ? event.sender.getURL() : "";
    const appUrl = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : "";
    if (appUrl && senderUrl && senderUrl.split("?")[0] === appUrl.split("?")[0]) {
      event.returnValue = null;
      return;
    }
    const rules = typeof host === "string" ? persistedBlockRules[host] : null;
    if (!rules || !rules.length) {
      event.returnValue = null;
      return;
    }
    const computed = computeBlockCss(rules);
    const js = computed.collapseSelectors.length > 0
      ? buildCollapseJs(computed.manualCollapseSels, computed.autoSidebarDetect)
      : "";
    debugLog(`[blockcss] early-inject host=${host} css=${computed.css.length}B js=${js.length}B`);
    event.returnValue = { css: computed.css, js };
  } catch (e) {
    event.returnValue = null;
  }
});

// ============ 账号密码两段式粘贴 ============
// 状态：{ active, side, username, password, step }
// step: 0 = 待粘贴用户名，1 = 待粘贴密码
// 拦截 BrowserView 的 Ctrl+V：第一次填入 username，第二次填入 password，第二次后自动结束
const twoStepPaste = { active: false, side: null, username: "", password: "", step: 0 };

function notifyPasteProgress(done) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("two-step-paste-progress", {
      side: twoStepPaste.side,
      step: twoStepPaste.step,
      done: !!done,
    });
  }
}

// 在 BrowserView 中找当前 focus 的输入元素并设置值（不污染剪贴板）
function pasteIntoFocusedElement(view, value) {
  if (!view || view.webContents.isDestroyed()) return Promise.resolve(false);
  return view.webContents.executeJavaScript(`
    (function() {
      var el = document.activeElement;
      if (!el) return false;
      var tag = el.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') {
        var type = (el.type || '').toLowerCase();
        if (type === 'checkbox' || type === 'radio' || type === 'submit' || type === 'button' || type === 'file' || type === 'image' || type === 'reset') return false;
        // 用原生 setter 触发 React/Vue 等框架响应
        var proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value');
        if (setter && setter.set) setter.set.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      if (el.isContentEditable) {
        el.textContent = ${JSON.stringify(value)};
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(value)} }));
        return true;
      }
      return false;
    })()
  `).catch(() => false);
}

function setupTwoStepPasteInterceptor(view, side) {
  if (!view) return;
  view.webContents.on("before-input-event", (event, input) => {
    if (!twoStepPaste.active || twoStepPaste.side !== side) return;
    // 只拦截 Ctrl+V（或 Cmd+V on mac）
    const isPaste = (input.control || input.meta) && input.key.toLowerCase() === "v";
    if (!isPaste) return;
    event.preventDefault();
    const currentStep = twoStepPaste.step;
    const value = currentStep === 0 ? twoStepPaste.username : twoStepPaste.password;
    pasteIntoFocusedElement(view, value).then((ok) => {
      if (!ok) {
        debugLog("[two-step-paste] 目标元素不可写入，side=" + side + " step=" + currentStep);
      }
      if (currentStep === 0) {
        twoStepPaste.step = 1;
        notifyPasteProgress(false);
      } else {
        // 完成第二次粘贴，自动结束
        const finishedSide = twoStepPaste.side;
        twoStepPaste.active = false;
        twoStepPaste.side = null;
        twoStepPaste.username = "";
        twoStepPaste.password = "";
        twoStepPaste.step = 0;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("two-step-paste-progress", { side: finishedSide, step: 1, done: true });
        }
      }
    });
  });
}

ipcMain.handle("two-step-paste-start", (_event, side, username, password) => {
  twoStepPaste.active = true;
  twoStepPaste.side = side;
  twoStepPaste.username = String(username || "");
  twoStepPaste.password = String(password || "");
  twoStepPaste.step = 0;
  return { ok: true };
});

ipcMain.handle("two-step-paste-cancel", () => {
  twoStepPaste.active = false;
  twoStepPaste.side = null;
  twoStepPaste.username = "";
  twoStepPaste.password = "";
  twoStepPaste.step = 0;
  return { ok: true };
});

ipcMain.handle("two-step-paste-state", () => {
  return {
    active: twoStepPaste.active,
    step: twoStepPaste.step,
    side: twoStepPaste.side,
  };
});

// 高亮指定 view 中的若干元素（boxes: [{selector, status, label}]）
ipcMain.handle("view-highlight-boxes", (_event, side, boxes) => {
  return executeInView(side, buildHighlightScript(boxes || []));
});

// 清除高亮
ipcMain.handle("view-clear-highlight", (_event, side) => {
  return executeInView(side, CLEAR_HIGHLIGHT_SCRIPT);
});

// 设置绑定输入模式（右键菜单开关）：true=开启右键菜单，false=关闭
ipcMain.handle("view-set-bind-input-mode", (_event, side, enabled) => {
  bindInputModeActive[side] = !!enabled;
  return executeInView(side, `window.__cinsideBindInputMode = ${enabled ? "true" : "false"};`);
});

// LOOP 常驻右键绑定武装：选好 LOOP 列后由前端开启。
// 开启后无需进入「绑定输入框」模式，右键网页输入框即弹 Excel 列菜单完成绑定（循环起点）。
// loopCol：当前 LOOP 列名，菜单置顶提供「⚡ LOOP 列」一键绑定项。
ipcMain.handle("view-set-loop-bind-armed", (_event, side, enabled, loopCol) => {
  if (side !== "left" && side !== "right") return { ok: false };
  loopBindArmed[side] = !!enabled;
  loopBindCol[side] = typeof loopCol === "string" ? loopCol : "";
  debugLog(`[main] loop-bind-armed side=${side} enabled=${!!enabled} col=${loopBindCol[side]}`);
  if (enabled) {
    syncLoopBindArming(side);
    return { ok: true };
  }
  // 关闭：主 view / 脱离 view / 弹窗都清标记（监听器留着但 handler 首行判断标记，无副作用）
  const off = "window.__cinsideLoopBindArmed = false;";
  const mainView = side === "left" ? leftBrowserView : rightBrowserView;
  if (mainView && !mainView.webContents.isDestroyed()) mainView.webContents.executeJavaScript(off).catch(() => {});
  const detached = detachedPanels[`browser-${side}_view`];
  if (detached && !detached.webContents.isDestroyed()) detached.webContents.executeJavaScript(off).catch(() => {});
  const popup = popupViews[side];
  if (popup && popup.view && !popup.view.webContents.isDestroyed()) popup.view.webContents.executeJavaScript(off).catch(() => {});
  return { ok: true };
});

// CINSIDEmini 开关：开启后网页侧常驻右键菜单，直接对任意元素选择「点击 / 输入 / 选中」
ipcMain.handle("view-set-mini-mode", (_event, side, enabled) => {
  if (side !== "left" && side !== "right") return { ok: false };
  miniArmed[side] = !!enabled;
  debugLog(`[main] mini-mode side=${side} enabled=${!!enabled}`);
  if (enabled) {
    syncMiniArming(side);
    return { ok: true };
  }
  // 关闭：主 view / 脱离 view / 弹窗都清标记（监听器留着但 handler 首行判断标记，无副作用）
  const off = "window.__cinsideMiniArmed = false;";
  const mainView = side === "left" ? leftBrowserView : rightBrowserView;
  if (mainView && !mainView.webContents.isDestroyed()) mainView.webContents.executeJavaScript(off).catch(() => {});
  const detached = detachedPanels[`browser-${side}_view`];
  if (detached && !detached.webContents.isDestroyed()) detached.webContents.executeJavaScript(off).catch(() => {});
  const popup = popupViews[side];
  if (popup && popup.view && !popup.view.webContents.isDestroyed()) popup.view.webContents.executeJavaScript(off).catch(() => {});
  return { ok: true };
});

// 启用/禁用框选模式（日格子多选：拖拽画矩形批量选中矩形内所有日格子元素）
ipcMain.handle("view-set-marquee-mode", (_event, side, enabled) => {
  return executeInView(side, `
    window.__cinsidePickerMarqueeMode = ${enabled ? "true" : "false"};
    if (window.__cinsideClearMarquee && !${enabled ? "true" : "false"}) {
      try { window.__cinsideClearMarquee(); } catch (_) {}
    }
  `);
});

// 回传 Excel 列列表到 picker 脚本（右键菜单响应）
ipcMain.handle("view-ctx-menu-response", (_event, side, columns, currentField) => {
  const colsJson = JSON.stringify(columns || []);
  const curField = JSON.stringify(currentField || "");
  const script = `if (window.__cinsideCtxMenuResponse) window.__cinsideCtxMenuResponse(${colsJson}, ${curField});`;
  // 弹窗内右键的菜单：回调挂在弹窗 view 上，主 view 里没有 → 两边都送达（没有回调的一侧是 no-op）
  const popup = popupViews[side];
  if (popup && popup.view && !popup.view.webContents.isDestroyed()) {
    popup.view.webContents.executeJavaScript(script).catch(() => {});
  }
  return executeInView(side, script);
});

// 截图指定 view 中的元素区域，返回 base64 PNG（用于头像提取）
ipcMain.handle("view-capture-element", async (_event, side, rect) => {
  const view = side === "left" ? leftBrowserView : side === "right" ? rightBrowserView : null;
  if (!view) return { ok: false, error: "view not found" };
  try {
    const image = await view.webContents.capturePage({
      x: Math.round(rect.x || 0),
      y: Math.round(rect.y || 0),
      width: Math.round(rect.width || 100),
      height: Math.round(rect.height || 100),
    });
    const dataUrl = image.toDataURL(); // data:image/png;base64,...
    return { ok: true, dataUrl };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

// ============ HARNESS（双对象 Computer Use） ============
// 后端通过 CDP 直接操控 BrowserView；这里只提供「接线信息」和「实时预览」，
// 让前端不需要自己知道 CDP 端口，也不会误连到 Electron 自己的 UI 页面。

ipcMain.handle("harness-cdp-info", () => ({
  port: CDP_PORT,
  endpoint: `http://127.0.0.1:${CDP_PORT}`,
}));

// 当前左右 BrowserView 的真实地址/标题（HARNESS 绑定时用来锁定要操控的页面）
ipcMain.handle("harness-pages", () => {
  const out = [];
  for (const side of ["left", "right"]) {
    const view = side === "left" ? leftBrowserView : rightBrowserView;
    const detached = detachedPanels[`browser-${side}_view`];
    const target = view || detached;
    if (!target || !target.webContents || target.webContents.isDestroyed()) {
      out.push({ side, alive: false, url: "", title: "" });
      continue;
    }
    let url = "";
    let title = "";
    try { url = target.webContents.getURL() || ""; } catch (_) {}
    try { title = target.webContents.getTitle() || ""; } catch (_) {}
    out.push({
      side,
      alive: true,
      detached: !view && !!detached,
      url,
      title,
      visible: view ? !!(mainWindow && mainWindow.getBrowserViews().includes(view)) : true,
    });
  }
  return out;
});

// 选择要交给 HARNESS 操控的表格 / 文档 / 图片文件（不复制、不改动，后端用工作副本读写）
ipcMain.handle("harness-pick-excel", async () => {
  const { dialog } = require("electron");
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "选择文件（表格进 Excel 对象；文档/图片直接开进浏览器面板）",
    properties: ["openFile"],
    filters: [
      { name: "表格 / 文档 / 图片", extensions: ["xlsx", "xlsm", "csv", "doc", "docx", "pdf", "md", "txt", "jpg", "jpeg", "png"] },
      { name: "表格文件", extensions: ["xlsx", "xlsm", "csv"] },
      { name: "文档与图片", extensions: ["doc", "docx", "pdf", "md", "txt", "jpg", "jpeg", "png"] },
      { name: "所有文件", extensions: ["*"] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return { canceled: true, file: null };
  const filePath = result.filePaths[0];
  let size = 0;
  try { size = fs.statSync(filePath).size; } catch (_) {}
  return {
    canceled: false,
    file: {
      file_path: filePath,
      file_name: path.basename(filePath),
      size,
      ext: path.extname(filePath).toLowerCase(),
    },
  };
});

// 实时预览：截当前 view 的可视区（面板里给用户看「对象现在长什么样」）
ipcMain.handle("harness-preview", async (_event, side) => {
  const view = side === "left" ? leftBrowserView : rightBrowserView;
  if (!view || view.webContents.isDestroyed()) return { ok: false, error: "view not ready" };
  try {
    const image = await view.webContents.capturePage();
    return { ok: true, dataUrl: image.toDataURL() };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
});

// 元素选择消息转发：前端订阅 view-message 事件
ipcMain.on("subscribe-view-messages", (event) => {
  // 由前端通过 ipcRenderer.on('view-message', cb) 接收
  // 这里只做 ack
  event.returnValue = "ok";
});

// ============ 脱离面板（可拖拽到其他屏幕） ============

// 脱离视图的拾取模式状态跟踪
const detachedPickingActive = {};

// 为脱离的浏览器面板创建独立的 BrowserView（含完整消息中继）
function createDetachedBrowserView(win, side) {
  const view = new BrowserView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
    },
  });
  // 禁用默认 Ctrl+滚轮缩放（与主 view 一致）
  try {
    view.webContents.setLayoutZoomResizingEnabled(false);
    view.webContents.setVisualZoomResizingEnabled(false);
  } catch (_) {}
  view.webContents.loadURL("about:blank");

  // 页面加载完成后注入滚动条样式 + 拾取模式光标 CSS
  view.webContents.on("did-finish-load", () => {
    view.webContents.insertCSS(`
      ::-webkit-scrollbar { width: 4px; height: 4px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(148,163,184,.30); border-radius: 4px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(99,102,241,.45); }
      ::-webkit-scrollbar-corner { background: transparent; }
      .cinside-picking, .cinside-picking * { cursor: crosshair !important; }
      .cinside-picking *:hover { outline: 2px dashed #6366f1 !important; outline-offset: 1px !important; box-shadow: 0 0 0 4px rgba(99,102,241,.15) !important; }
      @keyframes cinside-pick-flash { 0% { outline: 3px solid #6366f1; outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0.30); } 70% { outline: 3px solid rgba(99,102,241,0.4); outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0.10); } 100% { outline: 3px solid rgba(99,102,241,0); outline-offset: 1px; box-shadow: 0 0 0 6px rgba(99,102,241,0); } }
      .cinside-pick-flash { animation: cinside-pick-flash 0.28s ease-out forwards; }
    `).catch(() => {});
    // 页面重载后若拾取模式仍激活，重新注入拾取脚本
    if (detachedPickingActive[side]) {
      const actualSide = side === "browser-left" ? "left" : "right";
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[actualSide]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
    // LOOP 常驻右键绑定：脱离窗口整页加载后同样补武装
    const actualSideArm = side === "browser-left" ? "left" : "right";
    if (loopBindArmed[actualSideArm]) syncLoopBindArming(actualSideArm);
  });

  // dom-ready：注入 relay 桥接
  view.webContents.on("dom-ready", () => {
    view.webContents.executeJavaScript(SCROLL_ASSIST_SCRIPT).catch(() => {});
    view.webContents.executeJavaScript(`
      (function () {
        if (window.__cinsideRelayInstalled) return;
        window.__cinsideRelayInstalled = true;
        window.__cinsidePostMessage = function (payload) {
          try { console.log('[cinside-relay]', JSON.stringify(payload)); } catch (e) {}
        };
        // Ctrl+滚轮缩放：passive:true 不阻塞页面正常滚动
        window.addEventListener('wheel', function (e) {
          if (e.ctrlKey) {
            console.log('[cinside-relay]', JSON.stringify({ kind: 'ctrl-wheel', deltaY: e.deltaY }));
          }
        }, { passive: true });
      })();
    `).catch(() => {});
  });

  // 页面内导航后重注入拾取脚本
  view.webContents.on("did-navigate", () => {
    // 父页面导航时关闭弹窗
    const actualSide = side === "browser-left" ? "left" : "right";
    closePopupView(actualSide);
    if (detachedPickingActive[side]) {
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[actualSide]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
  });
  view.webContents.on("did-navigate-in-page", () => {
    if (detachedPickingActive[side]) {
      const actualSide = side === "browser-left" ? "left" : "right";
      view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT)
        .then(() => {
          if (bindInputModeActive[actualSide]) {
            return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
          }
        })
        .catch(() => {});
    }
  });

  // 加载状态变化：通知前端 loading 开始/结束
  const actualSideForMsg = side === "browser-left" ? "left" : "right";
  view.webContents.on("did-start-loading", () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send("view-message", { side: actualSideForMsg, payload: { kind: "view-loading", loading: true } });
    }
  });
  view.webContents.on("did-stop-loading", () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send("view-message", { side: actualSideForMsg, payload: { kind: "view-loading", loading: false } });
    }
  });
  view.webContents.on("did-fail-load", (_e, errorCode, _errorDesc, validatedURL) => {
    if (errorCode !== -3 && win && !win.isDestroyed()) {
      win.webContents.send("view-message", { side: actualSideForMsg, payload: { kind: "view-loading", loading: false, error: errorCode, url: validatedURL } });
    }
  });

// 监听 console message，把 [cinside-relay] 前缀的日志解析后转发到脱离窗口
view.webContents.on("console-message", (details, _level, legacyMessage) => {
  const message = details && typeof details.message === "string" ? details.message : legacyMessage;
  if (typeof message !== "string") return;
  if (message.startsWith("[onPick]") || message.startsWith("[BrowserPane")) {
    debugLog(`[detach:${side}] ${message}`);
  }
  const tag = "[cinside-relay]";
  if (message.startsWith(tag)) {
    try {
      const payload = JSON.parse(message.slice(tag.length).trim());
      if (win && !win.isDestroyed()) {
        win.webContents.send("view-message", { side: side === "browser-left" ? "left" : "right", payload });
      }
    } catch (_) {}
  }
});

  // 拦截 window.open()：在脱离窗口创建覆盖弹窗 BrowserView
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url && url !== "about:blank") {
      const actualSide = side === "browser-left" ? "left" : "right";
      createPopupView(actualSide, url, win);
    }
    return { action: "deny" };
  });

  win.addBrowserView(view);
  // addBrowserView 会把 webContents 焦点抢给网页层：面板窗口处于激活态时收回焦点到面板页面
  //（与主窗口 showView 同款修复，避免挂载后第一次点击 HTML 被吞）
  try {
    if (win.isFocused() && !win.webContents.isFocused()) win.webContents.focus();
  } catch (_) {}
  // 通知分离窗口的渲染进程：BrowserView 已就绪，可以重新触发 sync 和 loadURL
  // 解决 view 创建晚于渲染进程首次 sync 的时序竞态（分离后不显示内容）
  if (win && !win.isDestroyed()) {
    win.webContents.send("detached-view-ready", side);
  }
  return view;
}

// 前端日志转发到主进程日志文件
ipcMain.on("renderer-log", (_event, msg) => {
  debugLog(`[renderer] ${msg}`);
});

ipcMain.handle("panel-detach", (event, side) => {
  if (detachedPanels[side] && !detachedPanels[side].isDestroyed()) {
    detachedPanels[side].focus();
    return true;
  }

  const isLeftPanel = side === "left";
  const isBrowser = side === "browser-left" || side === "browser-right";
  const isExcel = side === "browser-excel";
  const width = isLeftPanel ? 340 : (isBrowser || isExcel) ? 900 : 720;

  const win = new BrowserWindow({
    width,
    height: 600,
    minWidth: 280,
    minHeight: 360,
    title: isLeftPanel ? "CINSIDE · 数据源" : side === "browser-left" ? "CINSIDE · 数据源网页" : side === "browser-right" ? "CINSIDE · 学校系统" : isExcel ? "CINSIDE · Excel 视图" : "CINSIDE · 核验结果",
    icon: path.join(__dirname, "../../assets/app-icon.ico"),
    frame: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: false,
    },
  });

  // 禁用脱离窗口原生 Ctrl+滚轮缩放（与主窗口一致）
  try {
    win.webContents.setLayoutZoomResizingEnabled(false);
    win.webContents.setVisualZoomResizingEnabled(false);
  } catch (_) {}

  if (isDev) {
    win.loadURL(`http://localhost:5173?detach=${side}`);
  } else {
    win.loadFile(path.join(__dirname, "../dist/index.html"), { query: { detach: side } });
  }

  // 浏览器脱离面板需要自己的 BrowserView
  if (isBrowser) {
    win.webContents.on("did-finish-load", () => {
      detachedPanels[side + "_view"] = createDetachedBrowserView(win, side);
    });
  }

  detachedPanels[side] = win;

  // 与主窗口同款焦点修复：切回该面板窗口时把 webContents 焦点收回面板页面，
  // 避免从其他应用切回来后第一次点击被焦点转移吞掉
  win.on("focus", () => {
    try {
      if (!win.webContents.isFocused()) win.webContents.focus();
    } catch (_) {}
  });

  // 监听窗口关闭事件：确保关闭时正确通知主窗口并清理资源
  win.on("close", (e) => {
    // 非浏览器面板（left/bottom）的 BrowserView 不存在，不需要处理
    // 浏览器面板的 BrowserView 需要先从窗口移除，避免关闭时出错
    const v = detachedPanels[side + "_view"];
    if (v && !win.isDestroyed()) {
      try { win.removeBrowserView(v); } catch (_) {}
    }
  });

  win.on("closed", () => {
    debugLog(`[detach-closed] 分离窗口关闭: side=${side}`);
    // 关闭该 side 的弹窗（如果有）——只有浏览器/Excel面板才有弹窗
    let popupSide = null;
    if (side === "browser-left") popupSide = "left";
    else if (side === "browser-right") popupSide = "right";
    else if (side === "browser-excel") popupSide = "left";
    if (popupSide) {
      try { closePopupView(popupSide); } catch (_) {}
    }
    // 清理关联的 BrowserView
    const v = detachedPanels[side + "_view"];
    if (v) {
      try {
        if (!v.webContents.isDestroyed()) v.webContents.destroy();
      } catch (_) {}
      detachedPanels[side + "_view"] = null;
      delete detachedPanels[side + "_view"];
    }
    detachedPanels[side] = null;
    delete detachedPanels[side];
    // 通知主窗口重新吸附面板
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("panel-reattached", side);
    }
  });

  return true;
});

// 脱离的浏览器面板：控制其 BrowserView
ipcMain.handle("detached-view-show", (_event, side, bounds, _url) => {
  if (modalOverlayDepth > 0) return; // 模态覆盖期间禁止重新添加 BrowserView
  // 同 showView：不在此处自动 loadURL，避免无限刷新
  const view = detachedPanels[side + "_view"];
  const win = detachedPanels[side];
  if (!view || !win || win.isDestroyed()) return;
  view.setBounds(bounds);
  if (!win.getBrowserViews().includes(view)) {
    win.addBrowserView(view);
  }
  try { win.setTopBrowserView(view); } catch (_) {}
  // 强制重绘：与 showView 一致，通过 setBounds 再次触发 Chromium 合成器刷新
  // 使用版本号防止旧 setTimeout 的 bounds 覆盖新的 setBounds
  if (bounds) {
    view._cinsideBoundsVer = (view._cinsideBoundsVer || 0) + 1;
    const ver = view._cinsideBoundsVer;
    setTimeout(() => {
      if (ver === view._cinsideBoundsVer && !view.webContents.isDestroyed()) {
        try { view.setBounds(bounds); } catch (_) {}
        // 补一次强制重绘（与 addBrowserView 后的 invalidate 同理）
        try { view.webContents.invalidate(); } catch (_) {}
      }
    }, 100);
  }
  // 同步弹窗 view 的 bounds（居中于父 view）
  const actualSide = side === "browser-left" ? "left" : "right";
  const popup = popupViews[actualSide];
  if (popup && popup.win === win && bounds) {
    popup.view.setBounds(computePopupBounds(bounds));
    if (!win.getBrowserViews().includes(popup.view)) {
      win.addBrowserView(popup.view);
    }
    try { win.setTopBrowserView(popup.view); } catch (_) {}
  }
});

ipcMain.handle("detached-view-hide", (_event, side) => {
  const view = detachedPanels[side + "_view"];
  const win = detachedPanels[side];
  if (!view || !win || win.isDestroyed()) return;
  if (win.getBrowserViews().includes(view)) {
    win.removeBrowserView(view);
  }
  // 同时隐藏弹窗
  const actualSide = side === "browser-left" ? "left" : "right";
  const popup = popupViews[actualSide];
  if (popup && popup.win === win && win.getBrowserViews().includes(popup.view)) {
    win.removeBrowserView(popup.view);
  }
});

ipcMain.handle("detached-view-load", (_event, side, url) => {
  const view = detachedPanels[side + "_view"];
  if (!view || !url) return;
  view.webContents.loadURL(url);
});

ipcMain.handle("detached-view-execute-js", (_event, side, script) => {
  const view = detachedPanels[side + "_view"];
  if (!view) return Promise.resolve(undefined);
  return view.webContents.executeJavaScript(script).catch((e) => {
    console.error(`[detached-view:${side}]`, e);
    return undefined;
  });
});

// 脱离视图：激活/取消元素选择模式
ipcMain.handle("detached-view-start-picking", (_event, side) => {
  detachedPickingActive[side] = true;
  const view = detachedPanels[side + "_view"];
  if (!view) return Promise.resolve(undefined);
  const actualSide = side === "browser-left" ? "left" : "right";
  return view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT).then(() => {
    if (bindInputModeActive[actualSide]) {
      return view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
    }
  }).catch((e) => {
    console.error(`[detached-view-picking:${side}]`, e);
    return undefined;
  });
});

ipcMain.handle("detached-view-stop-picking", (_event, side) => {
  detachedPickingActive[side] = false;
  const view = detachedPanels[side + "_view"];
  if (!view) return Promise.resolve(undefined);
  return view.webContents.executeJavaScript(ELEMENT_PICKER_DEACTIVATE_SCRIPT).catch((e) => {
    console.error(`[detached-view-picking:${side}]`, e);
    return undefined;
  });
});

// 脱离视图：高亮元素
ipcMain.handle("detached-view-highlight-boxes", (_event, side, boxes) => {
  const view = detachedPanels[side + "_view"];
  if (!view) return Promise.resolve(undefined);
  return view.webContents.executeJavaScript(buildHighlightScript(boxes || [])).catch((e) => {
    console.error(`[detached-view-highlight:${side}]`, e);
    return undefined;
  });
});

// 脱离视图：清除高亮
ipcMain.handle("detached-view-clear-highlight", (_event, side) => {
  const view = detachedPanels[side + "_view"];
  if (!view) return Promise.resolve(undefined);
  return view.webContents.executeJavaScript(CLEAR_HIGHLIGHT_SCRIPT).catch((e) => {
    console.error(`[detached-view-highlight:${side}]`, e);
    return undefined;
  });
});

// 脱离视图：插入 CSS
ipcMain.handle("detached-view-insert-css", (_event, side, css) => {
  const view = detachedPanels[side + "_view"];
  if (!view) return Promise.resolve(undefined);
  return view.webContents.insertCSS(css).catch((e) => {
    console.error(`[detached-view-css:${side}]`, e);
    return undefined;
  });
});

// ============ 弹窗（popup）IPC 处理器 ============

// 关闭弹窗
ipcMain.handle("popup-close", (_event, side) => {
  closePopupView(side);
});

// 弹窗：激活元素选择
ipcMain.handle("popup-start-picking", (_event, side) => {
  const popup = popupViews[side];
  if (!popup) return Promise.resolve(undefined);
  return popup.view.webContents.executeJavaScript(ELEMENT_PICKER_SCRIPT).then(() => {
    if (bindInputModeActive[side]) {
      return popup.view.webContents.executeJavaScript("window.__cinsideBindInputMode = true;");
    }
  }).catch((e) => {
    console.error(`[popup-picking:${side}]`, e);
    return undefined;
  });
});

// 弹窗：取消元素选择
ipcMain.handle("popup-stop-picking", (_event, side) => {
  const popup = popupViews[side];
  if (!popup) return Promise.resolve(undefined);
  return popup.view.webContents.executeJavaScript(ELEMENT_PICKER_DEACTIVATE_SCRIPT).catch((e) => {
    console.error(`[popup-picking:${side}]`, e);
    return undefined;
  });
});

// 弹窗：高亮元素
ipcMain.handle("popup-highlight-boxes", (_event, side, boxes) => {
  const popup = popupViews[side];
  if (!popup) return Promise.resolve(undefined);
  return popup.view.webContents.executeJavaScript(buildHighlightScript(boxes || [])).catch((e) => {
    console.error(`[popup-highlight:${side}]`, e);
    return undefined;
  });
});

// 弹窗：清除高亮
ipcMain.handle("popup-clear-highlight", (_event, side) => {
  const popup = popupViews[side];
  if (!popup) return Promise.resolve(undefined);
  return popup.view.webContents.executeJavaScript(CLEAR_HIGHLIGHT_SCRIPT).catch((e) => {
    console.error(`[popup-highlight:${side}]`, e);
    return undefined;
  });
});

// 弹窗：执行任意 JS
ipcMain.handle("popup-execute-js", (_event, side, script) => {
  const popup = popupViews[side];
  if (!popup) return Promise.resolve(undefined);
  return popup.view.webContents.executeJavaScript(script).catch((e) => {
    console.error(`[popup-js:${side}]`, e);
    return undefined;
  });
});

// 弹窗一键直传：把文件直接填入弹窗中的 file input
ipcMain.handle("popup-quick-upload", async (_event, side, fileInputSelector, filename, mime, base64Data) => {
  const popup = popupViews[side];
  if (!popup || !popup.view || popup.view.webContents.isDestroyed()) {
    return { ok: false, error: "弹窗视图不存在" };
  }
  try {
    await popup.view.webContents.executeJavaScript(`window.__cquickUploadB64='';'init'`);
    const CHUNK = 2 * 1024 * 1024;
    for (let i = 0; i < base64Data.length; i += CHUNK) {
      const part = base64Data.slice(i, i + CHUNK);
      await popup.view.webContents.executeJavaScript(`window.__cquickUploadB64+=${JSON.stringify(part)};'ok'`);
    }
    const fillScript = `
      ${DEEP_QUERY_FN}
      (function() {
        var el = null;
        try { el = __cquickDeepQuery(${JSON.stringify(fileInputSelector)}); } catch(e) { el = null; }
        if (!el) return { ok: false, reason: 'file_input_not_found' };
        var tag = (el.tagName || '').toLowerCase();
        var type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
        if (tag !== 'input' || type !== 'file') return { ok: false, reason: 'not_file_input', tag: tag, type: type };
        try {
          var bstr = atob(window.__cquickUploadB64 || '');
          var n = bstr.length;
          var u8 = new Uint8Array(n);
          for (var i = 0; i < n; i++) u8[i] = bstr.charCodeAt(i);
          var file = new File([u8], ${JSON.stringify(filename)}, { type: ${JSON.stringify(mime)} });
          var dt = new DataTransfer();
          var isMultiple = el.hasAttribute('multiple');
          dt.items.add(file);
          el.files = dt.files;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          window.__cquickUploadB64 = '';
          return { ok: true, name: file.name, size: file.size, multiple: isMultiple };
        } catch (e) {
          return { ok: false, reason: 'fill_error:' + String(e) };
        }
      })();
    `;
    const result = await popup.view.webContents.executeJavaScript(fillScript);
    debugLog(`[popup-quick-upload] side=${side}, sel=${fileInputSelector}, result=${JSON.stringify(result)}`);
    return result || { ok: false, reason: "no_result" };
  } catch (e) {
    debugLog(`[popup-quick-upload] error: ${e.message}`);
    return { ok: false, error: String(e) };
  }
});

// 主窗口 → 脱离窗口：广播状态
ipcMain.on("panel-state-broadcast", (_event, side, state) => {
  const win = detachedPanels[side];
  if (win && !win.isDestroyed()) {
    win.webContents.send("panel-state", state);
  }
});

// 脱离窗口 → 主窗口：用户操作回传
ipcMain.on("panel-action", (_event, action, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("panel-action", { action, payload });
  }
});

// ============ 外挂插件：屏幕边缘悬浮条（dock） ============
// 独立于主窗口的小条，挂到屏幕边缘；两个按钮「提取源」「操作页」，
// AI 通过后端体外循环从提取源抓数据并自动填写操作页。

let dockMode = "strip"; // 'strip' | 'picker' | 'collapsed' | 'mini'
let dockEdge = "right"; // 'left' | 'right'
const DOCK_STRIP = { w: 240, h: 520 };
const DOCK_PICKER = { w: 360, h: 520 };
// 窄条模式：只显示 edgeTabRail（网页图标列），隐藏整个面板
const DOCK_MINI = { w: 30, h: 520 };
// 固定舞台：240px 面板 + 18px 外侧收起柄；窗口不随动画逐帧 resize。
const DOCK_STAGE = { w: 258, h: 520 };

function dockBoundsForMode(mode, edge, keepPos) {
  const { screen } = require("electron");
  let x, y;
  const size = mode === "picker" ? DOCK_PICKER : (mode === "mini" ? DOCK_MINI : DOCK_STAGE);
  if (keepPos && dockWindow && !dockWindow.isDestroyed()) {
    // 形态切换时保持靠边的内侧边缘不动
    const b = dockWindow.getBounds();
    const disp = screen.getDisplayMatching(b).workArea;
    x = edge === "right" ? disp.x + disp.width - size.w : disp.x;
    y = Math.min(Math.max(b.y, disp.y), disp.y + disp.height - size.h);
  } else {
    const disp = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    x = edge === "right" ? disp.x + disp.width - size.w : disp.x;
    y = disp.y + Math.round((disp.height - size.h) / 2);
  }
  return { x, y, width: size.w, height: size.h };
}

// 主窗口被关闭后可从 dock / 托盘重新创建；后端与 dock 在这期间保持运行。
function showOrCreateMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow._showRequested = true;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    try { mainWindow.webContents.focus(); } catch (_) {}
    return mainWindow;
  }
  createWindow();
  createBrowserViews();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow._showRequested = true;
  return mainWindow;
}

function createDockWindow() {
  if (dockWindow && !dockWindow.isDestroyed()) {
    dockWindow.show();
    dockWindow.focus();
    return dockWindow;
  }
  dockMode = "strip";
  dockWindow = new BrowserWindow({
    ...dockBoundsForMode("strip", dockEdge, false),
    frame: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    transparent: true,
    backgroundColor: "#00000000",
    title: "CINSIDEmini",
    icon: path.join(__dirname, "../../assets/app-icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "dock-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  dockWindow.setAlwaysOnTop(true, "screen-saver");
  // 独立入口带 mini=1，dock 设置页据此隐藏“创建桌面快捷方式”；
  // 从原版 CINSIDE 打开的 dock 不带参数，仍可在没有快捷方式时提示创建。
  dockWindow.loadFile(
    path.join(__dirname, "dock.html"),
    forceMini ? { query: { mini: "1" } } : undefined
  );
  dockWindow.setMenu(null);
  dockWindow.webContents.once("did-finish-load", () => {
    try { dockWindow.webContents.send("dock-edge", dockEdge); } catch (_) {}
  });

  // dock 一打开就自动拉起受控 Chrome：用户不必先手点「启动受控 Chrome」，
  // 否则「站外网页」永远 0 个标签、一直转圈。启动失败不阻塞 dock 使用
  // （dock.html 仍会显示引导，用户可手动重试）。
  setTimeout(() => {
    Promise.resolve(launchControlledChrome()).catch((e) => {
      debugLog(`[dock] auto launch controlled browser failed: ${e && e.message ? e.message : e}`);
    });
  }, 600);

  // 站外 mini 回传：受控 Chrome 页面里 console.log('[cinside-mini]', ...)
  // 由后端 CDP 事件通道转发到主进程，再投递给 mini 窗口（见 mini-relay 转发）
  dockWindow.webContents.on("console-message", (details, _level, legacyMessage) => {
    const message = details && typeof details.message === "string" ? details.message : legacyMessage;
    if (typeof message !== "string") return;
    const tag = "[cinside-mini]";
    if (message.startsWith(tag)) {
      try {
        const payload = JSON.parse(message.slice(tag.length).trim());
        debugLog(`[mini-relay] ${JSON.stringify(payload)}`);
      } catch (_) {}
    }
  });

  // 拖动结束后吸附到最近的左右边缘
  dockWindow.on("moved", () => {
    if (!dockWindow || dockWindow.isDestroyed()) return;
    const { screen } = require("electron");
    const b = dockWindow.getBounds();
    const disp = screen.getDisplayMatching(b).workArea;
    const centerX = b.x + b.width / 2;
    dockEdge = centerX < disp.x + disp.width / 2 ? "left" : "right";
    try {
      if (dockWindow && !dockWindow.isDestroyed()) {
        dockWindow.webContents.send("dock-edge", dockEdge);
      }
    } catch (_) {}
    const x = dockEdge === "right" ? disp.x + disp.width - b.width : disp.x;
    const y = Math.min(Math.max(b.y, disp.y), disp.y + disp.height - b.height);
    dockWindow.setBounds({ x, y, width: b.width, height: b.height });
  });

  dockWindow.on("closed", () => {
    dockWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("dock-state", { open: false });
    }
  });

  // === Ctrl+Tab 切换 dock 收起/展开 ===
  // 注册全局快捷键：Ctrl+Tab 在悬浮球 / 窄条之间切换（等价于浮球下方水滴按钮）。
  if (forceMini) {
    const ret = globalShortcut.register("Ctrl+Tab", () => {
      if (!dockWindow || dockWindow.isDestroyed()) return;
      // collapsed（浮球）→ mini（窄条），其他 → collapsed（浮球）
      const nextMode = (dockMode === "collapsed") ? "mini" : "collapsed";
      try {
        dockWindow.webContents.send("dock-toggle-mode", nextMode);
      } catch (_) {}
    });
    if (!ret) debugLog("[dock] Ctrl+Tab 全局快捷键注册失败（可能被其他程序占用）");

    // === Alt+1/2/3/4 切换执行页里的子项（网页标签 / Excel 条目）===
    // 1=第 1 个标签 2=第 2 个 3=第 3 个 4=第 4 个（超出数量时循环）
    const tabMap = { "Alt+1": 1, "Alt+2": 2, "Alt+3": 3, "Alt+4": 4 };
    Object.entries(tabMap).forEach(([key, idx]) => {
      const r = globalShortcut.register(key, () => {
        if (!dockWindow || dockWindow.isDestroyed()) return;
        try {
          dockWindow.webContents.send("dock-goto-tab", idx);
        } catch (_) {}
      });
      if (!r) debugLog(`[dock] ${key} 全局快捷键注册失败（可能被其他程序占用）`);
    });
  }

  dockWindow.webContents.on("did-finish-load", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("dock-state", { open: true });
    }
  });
  return dockWindow;
}

function destroyDockWindow() {
  // dock 关闭后不再接管 Chrome 顶部右键；重新打开时由 mini-native-status 恢复。
  try { stopMiniNativeHost(); } catch (_) {}
  if (miniMenuAnchor && !miniMenuAnchor.isDestroyed()) {
    try { miniMenuAnchor.destroy(); } catch (_) {}
  }
  miniMenuAnchor = null;
  if (dockWindow && !dockWindow.isDestroyed()) {
    dockWindow.destroy();
  }
  dockWindow = null;
}

// 销毁所有脱离面板窗口：主窗口关闭时必须一并销毁，否则 detach 窗口残留会
// 阻止 window-all-closed 触发，导致程序无法真正退出、下次启动出现「侧边栏自动分离」。
function destroyDetachedPanels() {
  debugLog(`[detach-destroy] 开始销毁分离面板, keys=[${Object.keys(detachedPanels).join(",")}]`);

  // 第一步：先把所有 BrowserView 从父窗口移除，避免带 view 的窗口 destroy 失败
  for (const key of Object.keys(detachedPanels)) {
    if (!key.endsWith("_view")) continue;
    const v = detachedPanels[key];
    if (!v) continue;
    const parentKey = key.slice(0, -5); // 去掉 "_view" 后缀
    const parentWin = detachedPanels[parentKey];
    if (parentWin && !parentWin.isDestroyed()) {
      try { parentWin.removeBrowserView(v); } catch (_) {}
    }
    try {
      if (!v.webContents.isDestroyed()) v.webContents.destroy();
    } catch (_) {}
    detachedPanels[key] = null;
    delete detachedPanels[key];
  }

  // 第二步：销毁所有分离面板窗口
  for (const key of Object.keys(detachedPanels)) {
    if (key.endsWith("_view")) continue; // 已在第一步清理
    const w = detachedPanels[key];
    // 立即清除引用，防止窗口关闭过程中被意外 focus 或重复创建
    detachedPanels[key] = null;
    delete detachedPanels[key];

    if (w && !w.isDestroyed()) {
      // 关闭该 side 的弹窗（如果有）
      let popupSide = null;
      if (key === "browser-left") popupSide = "left";
      else if (key === "browser-right") popupSide = "right";
      else if (key === "browser-excel") popupSide = "left";
      if (popupSide) {
        try { closePopupView(popupSide); } catch (_) {}
      }
      try {
        // 启动兜底清理时直接 destroy()，避免 close() 异步、被事件阻止或恢复窗口死灰复燃
        w.destroy();
      } catch (e) {
        debugLog(`[detach-destroy] destroy() 失败: side=${key} err=${e}`);
      }
    }
  }

  // 兜底：扫描所有窗口，销毁所有不是主窗口/启动页/托盘窗口的 CINSIDE 窗口。
  // 识别方式（双重保险）：
  //   1) URL 包含 ?detach= 或 &detach= 参数（最可靠，分离窗口统一用这个参数标识）
  //   2) 标题匹配分离窗口标题（兼容页面还没加载完、URL 拿不到的极端情况）
  //   3) 标题为空或 "CINSIDE"（Windows 恢复的窗口壳可能还没加载 URL 标题）
  // 异常退出（崩溃/任务管理器结束/关机强制结束）不会走 closed/before-quit，
  // Windows「重启应用」功能甚至可能把分离窗口单独恢复出来——这里必须全部扫掉，
  // 否则残留窗口会让用户看到「启动就自动分离面板」的诡异现象。
  const detachTitles = [
    "CINSIDE · 数据源", "CINSIDE · 数据源网页", "CINSIDE · 学校系统",
    "CINSIDE · Excel 视图", "CINSIDE · 核验结果",
    // 分离窗口加载后 document.title 会被改成短标题，也要匹配
    "数据源", "数据源网页", "学校系统", "Excel 视图", "核验结果"
  ];
  for (const w of BrowserWindow.getAllWindows()) {
    if (w === mainWindow) continue;
    if (w === splashWindow) continue;
    if (w === dockWindow) continue;
    if (w.isDestroyed()) continue;

    // 忽略 DevTools 窗口（标题为 "DevTools" 或以 "DevTools - " 开头）
    try {
      const title = w.getTitle() || "";
      if (title === "DevTools" || title.startsWith("DevTools - ") || title.startsWith("Developer Tools")) continue;
    } catch (_) {}

    let isDetachWindow = false;
    try {
      // 方式1：检查URL是否包含detach参数（最可靠）
      const url = w.webContents.getURL() || "";
      if (/[?&]detach=/.test(url)) {
        isDetachWindow = true;
      }
    } catch (_) {}
    if (!isDetachWindow) {
      try {
        // 方式2：标题匹配（兜底）
        const t = w.getTitle() || "";
        if (detachTitles.some((dt) => t === dt || t.startsWith(dt))) {
          isDetachWindow = true;
        }
      } catch (_) {}
    }
    // 方式3：启动阶段如果窗口标题为空或仅显示默认 "CINSIDE"，大概率是恢复出来的空壳
    if (!isDetachWindow) {
      try {
        const t = w.getTitle() || "";
        if (t === "" || t === "CINSIDE") isDetachWindow = true;
      } catch (_) {}
    }
    if (isDetachWindow) {
      try {
        const t = w.getTitle();
        const u = w.webContents.getURL();
        debugLog(`[detach-destroy] 销毁孤儿分离窗口 title=${t} url=${u.slice(0, 100)}`);
      } catch (_) {}
      // 孤儿窗口直接 destroy() 而不是 close()：
      // close() 是异步的、会触发 close 事件可能被阻止，且给窗口机会执行 unload 逻辑；
      // 这些是异常退出残留的窗口，没有需要保存的状态，直接强制销毁最可靠。
      try { w.destroy(); } catch (e) { debugLog(`[detach-destroy] destroy() 失败: ${e}`); }
    }
  }
  debugLog(`[detach-destroy] 销毁完成, 残留=${Object.keys(detachedPanels).join(",") || "无"}`);
}


ipcMain.handle("dock-toggle", () => {
  if (dockWindow && !dockWindow.isDestroyed()) {
    destroyDockWindow();
    return { open: false };
  }
  createDockWindow();
  return { open: true };
});

ipcMain.handle("dock-is-open", () => !!(dockWindow && !dockWindow.isDestroyed()));

// 原版结果区读取 mini 步骤：优先当前后端数据目录，再兼容独立 mini / dev 目录。
// 按当前运行形态的固定优先级读取 mini 步骤，避免 dev/prod 数据目录互相抢占。
ipcMain.handle("mini-steps-snapshot", () => {
  try {
    const appData = app.getPath("appData");
    const sharedProd = path.join(appData, "CINSIDE", "_mini", "steps.json");
    const sharedDev = path.join(__dirname, "../../backend/_mini/steps.json");
    // 顺序即优先级：当前形态使用的后端数据目录必须优先，不能按 mtime 被另一个
    // 测试实例刚清空的文件抢走；否则正式版结果区会突然显示 0 条。
    const candidates = isDev
      ? [
          sharedDev,
          path.join(appData, "CINSIDE-dev", "_mini", "steps.json"),
          sharedProd,
          path.join(appData, "CINSIDEmini", "_mini", "steps.json"),
          path.join(appData, "CINSIDE-mini-dev", "_mini", "steps.json"),
        ]
      : [
          sharedProd,
          path.join(appData, "CINSIDEmini", "_mini", "steps.json"),
          path.join(appData, "CINSIDE-dev", "_mini", "steps.json"),
          path.join(appData, "CINSIDE-mini-dev", "_mini", "steps.json"),
          sharedDev,
        ];
    const file = candidates.find((p) => {
      try { return fs.existsSync(p); } catch (_) { return false; }
    });
    if (!file) return { ok: true, steps: [], mtime: 0 };
    const stat = fs.statSync(file);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      ok: true,
      steps: Array.isArray(parsed) ? parsed : [],
      mtime: stat.mtimeMs,
      source: file,
    };
  } catch (e) {
    return { ok: false, steps: [], error: e && e.message ? e.message : String(e) };
  }
});

// ============ 桌面 CINSIDEmini 快捷方式 ============
// 原版 CINSIDE：CINSIDE.exe --cinside-mini（独立 userData / 端口）。
// 便携版：必须指向 PORTABLE_EXECUTABLE_FILE（用户下载的原始 exe），
// 不能指向 process.execPath —— 那是每次启动解压出来的 %TEMP% 副本，退出后可能失效。
const MINI_LNK_DESCRIPTION = "CINSIDEmini · 站外网页右键直选";
function miniDesktopShortcutPath() {
  // 自动化测试可指定独立目录；正式运行始终使用当前 Windows 用户桌面。
  const overrideDir = process.env.CINSIDE_MINI_DESKTOP_DIR;
  const desktopDir = overrideDir ? path.resolve(overrideDir) : app.getPath("desktop");
  try { fs.mkdirSync(desktopDir, { recursive: true }); } catch (_) {}
  return path.join(desktopDir, "CINSIDEmini.lnk");
}

function readMiniShortcutState(lnk) {
  const exists = fs.existsSync(lnk);
  if (!exists) return { exists: false, managed: false };
  try {
    const info = shell.readShortcutLink(lnk);
    // 只把带本功能描述的快捷方式视为“我们创建的”。
    // 用户已有的启动脚本 / 安装版快捷方式即使同名，也不能在取消勾选时误删。
    const managed = info.description === MINI_LNK_DESCRIPTION || info.appUserModelId === "com.cinside.mini";
    return { exists: true, managed, target: info.target || "" };
  } catch (_) {
    return { exists: true, managed: false };
  }
}

function miniShortcutLaunchSpec() {
  let target = process.execPath;
  const portableFile = process.env.PORTABLE_EXECUTABLE_FILE;
  if (portableFile && fs.existsSync(portableFile)) target = portableFile;
  const args = [];
  if (isDev) {
    args.push(`"${app.getAppPath()}"`, "--cinside-mini");
  } else if (!forceMini) {
    args.push("--cinside-mini");
  }
  let icon = target;
  const iconCandidates = [
    path.join(__dirname, "../../assets/app-icon.ico"),
    path.join(process.resourcesPath || "", "assets", "app-icon.ico"),
    path.join(app.getAppPath(), "assets", "app-icon.ico"),
  ];
  for (const p of iconCandidates) {
    try { if (p && fs.existsSync(p)) { icon = p; break; } } catch (_) {}
  }
  return { target, args: args.join(" "), icon };
}

ipcMain.handle("mini-desktop-shortcut", (_event, payload) => {
  if (process.platform !== "win32") {
    return { ok: false, error: "桌面快捷方式目前仅支持 Windows" };
  }
  const action = payload && payload.action;
  const lnk = miniDesktopShortcutPath();
  try {
    if (action === "status") {
      const st = readMiniShortcutState(lnk);
      return {
        ok: true,
        // 任意来源的同名快捷方式都算“已有入口”，设置区无需再劝用户创建。
        exists: st.exists,
        managed: st.managed,
        otherExists: st.exists && !st.managed,
        path: lnk,
      };
    }
    if (action === "remove") {
      const st = readMiniShortcutState(lnk);
      if (st.exists && !st.managed) {
        return { ok: true, exists: true, otherExists: true, protected: true, path: lnk };
      }
      if (st.exists) fs.unlinkSync(lnk);
      return { ok: true, exists: false, path: lnk };
    }
    if (action !== "create") return { ok: false, error: "未知的快捷方式操作" };
    const spec = miniShortcutLaunchSpec();
    shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? "replace" : "create", {
      target: spec.target,
      args: spec.args,
      icon: spec.icon,
      iconIndex: 0,
      description: MINI_LNK_DESCRIPTION,
      workingDirectory: path.dirname(spec.target),
      appUserModelId: "com.cinside.mini",
    });
    return { ok: true, exists: true, path: lnk };
  } catch (e) {
    debugLog(`[mini-shortcut] ${action} failed: ${e && e.message ? e.message : e}`);
    return { ok: false, error: (e && e.message) || "快捷方式操作失败", path: lnk };
  }
});

// mini 读取账号/收藏：共享文件与运行中的主程序 localStorage 合并（主程序优先，按 id/url 去重）
ipcMain.handle("mini-sync-read", async (_event, keys) => {
  const wanted = (Array.isArray(keys) ? keys : []).filter((k) => SYNC_KEYS.has(k));
  const shared = readSharedData();
  const mainData = await readMainLocalData(wanted).catch(() => null);
  const out = {};
  wanted.forEach((k) => {
    out[k] = (mainData && mainData[k] != null) ? mainData[k] : (shared[k] != null ? shared[k] : null);
  });
  if (mainData) {
    // 顺手把主程序数据回写共享文件，主程序未运行时 mini 也能读到最新值
    const merged = { ...shared };
    wanted.forEach((k) => { if (mainData[k] != null) merged[k] = mainData[k]; });
    writeSharedData(merged);
  }
  return { ok: true, data: out };
});

// mini 写入账号/收藏：更新共享文件，并尽量直写运行中的主程序 localStorage
ipcMain.handle("mini-sync-write", async (_event, payload) => {
  const tombAdd = payload && payload.__tomb_add;
  const entries = (payload && typeof payload === "object") ? Object.entries(payload) : [];
  const valid = entries.filter(([k, v]) => SYNC_KEYS.has(k) && (v == null || typeof v === "string"));
  if (!valid.length && !tombAdd) return { ok: false, error: "没有可同步的数据" };
  const shared = readSharedData();
  valid.forEach(([k, v]) => { shared[k] = v; });
  if (tombAdd && typeof tombAdd === "object") {
    const t = shared.__tombstones || { credIds: [], favUrls: [] };
    if (Array.isArray(tombAdd.credIds)) t.credIds = [...new Set([...(t.credIds || []), ...tombAdd.credIds.map(String)])].slice(-500);
    if (Array.isArray(tombAdd.favUrls)) t.favUrls = [...new Set([...(t.favUrls || []), ...tombAdd.favUrls.map(String)])].slice(-500);
    shared.__tombstones = t;
  }
  writeSharedData(shared);
  // 直写主程序（兼容旧版无 IPC）：整键覆盖，并通知主界面刷新
  const expr = `(function(){var p=${JSON.stringify(Object.fromEntries(valid))};var tomb=${JSON.stringify(tombAdd || {})};` +
    `Object.keys(p).forEach(function(k){try{if(p[k]==null)localStorage.removeItem(k);else localStorage.setItem(k,p[k]);}catch(e){}});` +
    `try{` +
    `  if (tomb.credIds && tomb.credIds.length) { var c=JSON.parse(localStorage.getItem('cinside_credentials')||'{}'); tomb.credIds.forEach(function(id){delete c[id];}); localStorage.setItem('cinside_credentials',JSON.stringify(c)); }` +
    `  if (tomb.favUrls && tomb.favUrls.length) { ['cinside-favorite-sites-left','cinside-favorite-sites-right'].forEach(function(k){ var f=JSON.parse(localStorage.getItem(k)||'[]'); if(Array.isArray(f)){ f=f.filter(function(s){return !s||!s.url||tomb.favUrls.indexOf(s.url)<0;}); localStorage.setItem(k,JSON.stringify(f)); } }); }` +
    `}catch(e){}` +
    `try{window.dispatchEvent(new CustomEvent('cinside-mini-data-changed',{detail:{keys:Object.keys(p)}}));}catch(e){}return true;})()`;
  let pushed = false;
  const ports = [...new Set([process.env.CINSIDE_MAIN_CDP_PORT, isDev ? "9223" : "9222", "9222", "9223"].filter(Boolean).map(String))];
  for (const port of ports) {
    if (pushed) break;
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(600) });
      if (!resp.ok) continue;
      const list = await resp.json();
      const target = (Array.isArray(list) ? list : []).find((t) => {
        const u = String(t.url || "");
        return t.type === "page" && t.webSocketDebuggerUrl && !/[?&]mini=1/.test(u) &&
          (u.includes("dist/index.html") || u.includes("localhost:5173") || u.includes("127.0.0.1:5173"));
      });
      if (!target) continue;
      pushed = await new Promise((resolve) => {
        let done = false; let ws;
        const fin = (v) => { if (done) return; done = true; try { if (ws) ws.close(); } catch (_) {} resolve(v); };
        const timer = setTimeout(() => fin(false), 3500);
        try {
          ws = new WebSocket(target.webSocketDebuggerUrl);
          ws.addEventListener("error", () => { clearTimeout(timer); fin(false); });
          ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true } })));
          ws.addEventListener("message", (ev) => {
            const m = JSON.parse(ev.data);
            if (m.id !== 1) return;
            clearTimeout(timer); fin(true);
          });
        } catch (_) { clearTimeout(timer); fin(false); }
      });
    } catch (_) {}
  }
  return { ok: true, pushed };
});

// 切换 dock 贴靠屏幕左/右侧（dock 外侧的左右切换按钮）
ipcMain.handle("dock-set-edge", (_event, edge) => {
  dockEdge = edge === "left" ? "left" : "right";
  if (dockWindow && !dockWindow.isDestroyed()) {
    try {
      const { screen } = require("electron");
      const b = dockWindow.getBounds();
      const disp = screen.getDisplayMatching(b).workArea;
      const x = dockEdge === "right" ? disp.x + disp.width - b.width : disp.x;
      const y = Math.min(Math.max(b.y, disp.y), disp.y + disp.height - b.height);
      dockWindow.setBounds({ x, y, width: b.width, height: b.height });
      dockWindow.webContents.send("dock-edge", dockEdge);
    } catch (_) {}
  }
  return { ok: true, edge: dockEdge };
});

ipcMain.on("dock-show-main", () => {
  showOrCreateMainWindow();
});

ipcMain.on("dock-close", () => {
  destroyDockWindow();
});

// mini 导入 LOOP 密钥卡片：解析后写入主程序共享收件箱。
ipcMain.handle("mini-import-skill", async (_event, rawCode) => {
  try {
    const code = String(rawCode || "").trim();
    let template;
    if (/^CSL1:/i.test(code)) {
      template = decodeOfflineSkillCode(code);
    } else if (/^CSG:/i.test(code) || /^[0-9a-f]{20,}$/i.test(code)) {
      template = await fetchOnlineSkillCode(code);
    } else {
      return { ok: false, error: "无法识别的密钥格式（应以 CSG: 或 CSL1: 开头）" };
    }
    const items = readSkillInbox().filter((x) => x && x.id !== template.id);
    items.push(template);
    if (!writeSkillInbox(items)) return { ok: false, error: "卡片已解析，但写入主程序卡片库失败" };
    let delivered = deliverSkillToMain(template);
    let legacyInjected = false;
    if (!delivered) {
      legacyInjected = await injectSkillIntoRunningMain(template);
      delivered = legacyInjected;
    }
    if (legacyInjected) {
      // 已经直接写进运行中主程序的 localStorage，无需再留待新 IPC 确认。
      writeSkillInbox(readSkillInbox().filter((x) => x && x.id !== template.id));
    }
    return { ok: true, name: template.name, delivered, pending: !delivered };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// 主程序渲染层确认已把卡片写入 localStorage 后，才从收件箱移除。
ipcMain.handle("mini-skill-ack", (_event, ids) => {
  const done = new Set(Array.isArray(ids) ? ids.map(String) : []);
  if (!done.size) return { ok: true };
  const left = readSkillInbox().filter((tpl) => !done.has(String(tpl.id)));
  writeSkillInbox(left);
  return { ok: true, left: left.length };
});

ipcMain.handle("mini-skill-pending", () => ({ ok: true, templates: readSkillInbox() }));

// mini 常驻期间定期重试：导入时主程序未启动，之后启动也能自动补写。
ipcMain.handle("mini-skill-retry", async () => {
  try {
    await flushPendingSkillsFromMini();
    return { ok: true, left: readSkillInbox().length };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});

let dockTransitionSeq = 0;

ipcMain.handle("mini-focus-dock", () => {
  if (!dockWindow || dockWindow.isDestroyed()) return { ok: false };
  try {
    if (dockWindow.isMinimized()) dockWindow.restore();
    dockWindow.show();
    dockWindow.moveTop();
    dockWindow.focus();
    try { dockWindow.webContents.focus(); } catch (_) {}
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

ipcMain.on("dock-set-mode", (event, mode) => {
  const nextMode = (mode === "picker" || mode === "collapsed" || mode === "mini") ? mode : "strip";
  if (!dockWindow || dockWindow.isDestroyed()) return;
  const seq = ++dockTransitionSeq;
  dockMode = nextMode;
  const sender = event.sender;
  const sendPhase = (phase) => {
    try {
      if (sender && !sender.isDestroyed()) sender.send("dock-mode-phase", { mode: nextMode, phase, seq });
    } catch (_) {}
  };

  // 窗口尺寸恒定，仅用阶段事件驱动渲染层 transform 动画。
  if (nextMode === "collapsed") {
    sendPhase("collapse-up");
    setTimeout(() => { if (seq === dockTransitionSeq) sendPhase("collapse-side"); }, 190);
    setTimeout(() => { if (seq === dockTransitionSeq) sendPhase("collapse-ball"); }, 380);
    setTimeout(() => { if (seq === dockTransitionSeq) sendPhase("done"); }, 720);
  } else {
    sendPhase("expand-line");
    setTimeout(() => { if (seq === dockTransitionSeq) sendPhase("expand-down"); }, 180);
    setTimeout(() => { if (seq === dockTransitionSeq) sendPhase("done"); }, 470);
  }
});

// 透明舞台默认穿透；渲染层根据鼠标是否位于面板/球上来切换。
// 否则收起后 240×520 的不可见窗口会挡住后面的 Chrome。
ipcMain.on("dock-set-mouse-through", (_event, through) => {
  if (!dockWindow || dockWindow.isDestroyed()) return;
  try {
    if (through) dockWindow.setIgnoreMouseEvents(true, { forward: true });
    else dockWindow.setIgnoreMouseEvents(false);
  } catch (e) {
    debugLog(`[dock] setIgnoreMouseEvents failed: ${e && e.message ? e.message : e}`);
  }
});

// CINSIDEmini 窗口访问后端 mini API 的代理（避免 CORS 与端口耦合）
ipcMain.handle("mini-api", async (_event, req) => {
  const { path: apiPath, method = "GET", body, query } = req || {};
  try {
    const qs = query && typeof query === "object"
      ? "?" + Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&")
      : "";
    const resp = await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/mini/${String(apiPath || "").replace(/^\//, "")}${qs}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        // 主进程发起的请求也必须带令牌（这条不走渲染进程，拦不到就不通了）
        "X-CINSIDE-Token": API_TOKEN,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try { data = await resp.json(); } catch (e) {}
    return { ok: resp.ok, status: resp.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: `后端未连接: ${e && e.message ? e.message : e}` } };
  }
});

// 启动带 CDP 调试端口的受控 Chrome（独立 profile，端口与后端 CINSIDE_PLUGIN_CDP_URL 一致）
// 抽成函数供 dock 自动启动与手动按钮复用。
let controlledChromeLaunching = false;
let controlledChromeLastLaunchAt = 0;

async function controlledChromeReady() {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 900);
    const resp = await fetch(`http://127.0.0.1:${PLUGIN_CHROME_PORT}/json/version`, {
      signal: controller.signal,
      cache: "no-store",
    });
    clearTimeout(timer);
    return !!resp.ok;
  } catch (_) {
    return false;
  }
}

async function localTcpPortOpen(host, port, timeoutMs = 700) {
  const net = require("net");
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (_) {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    try { socket.connect(Number(port), host); } catch (_) { finish(false); }
  });
}

async function chromeProxyArgs() {
  // 读取 Windows 系统代理。VPN/Clash 退出后 ProxyEnable 可能仍为 1，
  // 但 127.0.0.1:7890 已无人监听，Chrome 会把所有网页都报成代理错误。
  let proxyServer = "";
  let proxyEnable = 0;
  if (process.platform === "win32") {
    try {
      const out = await new Promise((resolve) => {
        execFile("reg", [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
          "/v", "ProxyServer",
        ], { windowsHide: true, timeout: 1500 }, (_err, stdout) => resolve(String(stdout || "")));
      });
      const m = out.match(/ProxyServer\s+REG_(?:SZ|EXPAND_SZ)\s+([^\r\n]+)/i);
      if (m) proxyServer = m[1].trim();
      const enableOut = await new Promise((resolve) => {
        execFile("reg", [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
          "/v", "ProxyEnable",
        ], { windowsHide: true, timeout: 1500 }, (_err, stdout) => resolve(String(stdout || "")));
      });
      const em = enableOut.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
      if (em) proxyEnable = parseInt(em[1], 16);
    } catch (_) {}
  }
  if (!proxyEnable || !proxyServer) return [];

  // 形如 127.0.0.1:7890 / http=127.0.0.1:7890;https=...
  const candidate = proxyServer.split(";").map((x) => x.replace(/^(http|https|socks|socks5)=/i, "")).find(Boolean) || "";
  const pm = candidate.match(/([a-z0-9.-]+):(\d+)/i);
  if (!pm) return [];
  const host = pm[1];
  const port = pm[2];
  const reachable = await localTcpPortOpen(host, port);
  if (reachable) {
    debugLog(`[dock] system proxy reachable: ${host}:${port}, keep it`);
    return [];
  }
  debugLog(`[dock] system proxy ${host}:${port} is dead, launch Chrome with direct connection`);
  return ["--no-proxy-server", "--proxy-bypass-list=<-loopback>"];
}

async function launchControlledChrome() {
  // 已经在运行就不要再 spawn：否则每点一次/每次自动启动都会多开标签。
  if (await controlledChromeReady()) return { ok: true, alreadyRunning: true };
  if (controlledChromeLaunching || Date.now() - controlledChromeLastLaunchAt < 5000) {
    return { ok: true, starting: true };
  }
  const candidates = [
    path.join(process.env["PROGRAMFILES"] || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env["LOCALAPPDATA"] || "", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(process.env["PROGRAMFILES"] || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
  ];
  const exe = candidates.find((p) => p && fs.existsSync(p));
  if (!exe) {
    return { ok: false, error: "未找到 Chrome / Edge 浏览器，请手动安装" };
  }
  const profileDir = path.join(app.getPath("userData"), "plugin-chrome-profile");
  try { fs.mkdirSync(profileDir, { recursive: true }); } catch (e) {}
  controlledChromeLaunching = true;
  controlledChromeLastLaunchAt = Date.now();
  try {
    const proxyArgs = await chromeProxyArgs();
    const child = spawn(exe, [
      "--remote-debugging-port=" + PLUGIN_CHROME_PORT,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate",
      ...proxyArgs,
      // Google 在未开 VPN 的网络下无法直连，首启打开可直连的 Bing。
      "https://www.bing.com/",
    ], { detached: true, stdio: "ignore" });
    child.unref();
    debugLog(`[dock] launched controlled browser: ${exe} (port ${PLUGIN_CHROME_PORT}, proxyArgs=${proxyArgs.length})`);
    // 给浏览器几秒启动时间，期间 dock 的自动重试不会重复拉起。
    setTimeout(() => { controlledChromeLaunching = false; }, 4000);
    return { ok: true };
  } catch (e) {
    controlledChromeLaunching = false;
    return { ok: false, error: String(e) };
  }
}

ipcMain.handle("dock-launch-chrome", async () => launchControlledChrome());

// ============ 受控 Chrome 顶部原生区域（标签栏/地址栏）右键入口 ============
// 网页 DOM 脚本无法进入 Chrome 自带 UI；由无窗口 PowerShell 低级钩子上报，
// Electron 显示原生菜单。坐标点击只在用户明确记录/执行步骤时发生。
let miniNativeHost = null;
let miniNativeChromePid = 0;
let miniNativeBuffer = "";
let miniNativeMenu = null;
let miniNativeMenuOpen = false;
let miniExcelLastColumn = null;
const miniNativeWaiters = new Map();
let miniNativeSeq = 0;

function miniNativeScriptPath() {
  // asarUnpack 后位于 app.asar.unpacked/electron；开发环境直接读源码。
  const unpacked = path.join(process.resourcesPath || "", "app.asar.unpacked", "electron", "mini-native-host.ps1");
  if (app.isPackaged && fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, "mini-native-host.ps1");
}

// Excel 单元格换算脚本：右键事件后按屏幕坐标问 Excel 自己在哪一列
function miniExcelInfoScriptPath() {
  const unpacked = path.join(process.resourcesPath || "", "app.asar.unpacked", "electron", "excel-cell-info.ps1");
  if (app.isPackaged && fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, "excel-cell-info.ps1");
}

function excelCellInfo(x, y, activeOnly) {
  return new Promise((resolve) => {
    const script = miniExcelInfoScriptPath();
    if (!fs.existsSync(script)) return resolve({ ok: false, error: "缺少 Excel 坐标组件" });
    const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", script, "-X", String(x || 0), "-Y", String(y || 0),
    ];
    if (activeOnly) args.push("-Active");
    execFile(powershell, args, { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err) return resolve({ ok: false, error: err.message });
      const line = String(stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
      try { return resolve(JSON.parse(line)); } catch (_) { return resolve({ ok: false, error: "解析 Excel 坐标失败" }); }
    });
  });
}

function stopMiniNativeHost() {
  closeMiniNativeMenu();
  const child = miniNativeHost;
  miniNativeHost = null;
  miniNativeChromePid = 0;
  if (!child) return;
  try { child.stdin.write(JSON.stringify({ cmd: "quit" }) + "\n"); } catch (_) {}
  setTimeout(() => { try { child.kill(); } catch (_) {} }, 400);
}

function miniNativeRelativePoint(x, y, ox, oy) {
  // 保存相对 Chrome 客户区原点的坐标；窗口移动后由 helper 重新换算屏幕坐标。
  const originX = Number(ox);
  const originY = Number(oy);
  if (Number.isFinite(originX) && Number.isFinite(originY)) {
    return { x, y, rx: Math.round(x - originX), ry: Math.round(y - originY) };
  }
  return { x, y };
}

function sendMiniNativeCommand(cmd, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    if (!miniNativeHost || miniNativeHost.killed) return reject(new Error("原生坐标入口未运行"));
    const id = `n${++miniNativeSeq}`;
    const timer = setTimeout(() => {
      miniNativeWaiters.delete(id);
      reject(new Error("原生坐标操作超时"));
    }, timeoutMs);
    miniNativeWaiters.set(id, { resolve, reject, timer, child: miniNativeHost });
    try {
      miniNativeHost.stdin.write(JSON.stringify({ ...cmd, id }) + "\n", "utf8");
    } catch (e) {
      clearTimeout(timer);
      miniNativeWaiters.delete(id);
      reject(e);
    }
  });
}

// 菜单收起时通知钩子停止键盘轮询，并清掉引用
function setMiniNativeMenuOpen(open) {
  miniNativeMenuOpen = !!open;
  if (open) {
    try { miniNativeHost?.stdin.write(JSON.stringify({ cmd: "menu-open" }) + "\n", "utf8"); } catch (_) {}
  } else {
    try { miniNativeHost?.stdin.write(JSON.stringify({ cmd: "menu-close" }) + "\n", "utf8"); } catch (_) {}
    miniNativeMenu = null;
  }
}

function closeMiniNativeMenu() {
  const m = miniNativeMenu;
  if (!m) { setMiniNativeMenuOpen(false); return; }
  miniNativeMenu = null;
  try { m.closePopup(); } catch (_) {}
  setMiniNativeMenuOpen(false);
}

// 原生菜单的 x/y 在 Windows 上相对“锚点窗口”解释。不能省略 window：
// Electron 会拿当前聚焦的 dock 当锚点，导致在 Excel 右键时菜单跳到 mini 面板。
function ensureMiniMenuAnchor() {
  if (miniMenuAnchor && !miniMenuAnchor.isDestroyed()) return miniMenuAnchor;
  miniMenuAnchor = new BrowserWindow({
    width: 1,
    height: 1,
    x: 0,
    y: 0,
    frame: false,
    show: false,
    skipTaskbar: true,
    focusable: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    transparent: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  miniMenuAnchor.loadURL("data:text/html,<body></body>").catch(() => {});
  miniMenuAnchor.on("closed", () => { miniMenuAnchor = null; });
  return miniMenuAnchor;
}

// 在鼠标位置弹出原生菜单。钩子给物理屏幕坐标，先转 DIP，再减去锚点窗口原点。
function popupMiniNativeMenu(menu, x, y) {
  if (!menu) return;
  closeMiniNativeMenu();
  miniNativeMenu = menu;
  const pt = screen.getCursorScreenPoint(); // DIP
  const hasRawPoint = Number.isFinite(Number(x)) && Number.isFinite(Number(y));
  let rawPoint;
  try {
    rawPoint = hasRawPoint
      ? { x: Math.round(Number(x)), y: Math.round(Number(y)) }
      : screen.dipToScreenPoint(pt);
  } catch (_) {
    const sf0 = screen.getDisplayNearestPoint(pt).scaleFactor || 1;
    rawPoint = hasRawPoint
      ? { x: Math.round(Number(x)), y: Math.round(Number(y)) }
      : { x: Math.round(pt.x * sf0), y: Math.round(pt.y * sf0) };
  }
  let screenDip;
  try { screenDip = screen.screenToDipPoint(rawPoint); }
  catch (_) {
    const sf0 = screen.getDisplayNearestPoint(pt).scaleFactor || 1;
    screenDip = { x: Math.round(rawPoint.x / sf0), y: Math.round(rawPoint.y / sf0) };
  }
  const display = screen.getDisplayNearestPoint(screenDip);
  const sf = display.scaleFactor || 1;
  const anchor = ensureMiniMenuAnchor();
  const ab = anchor.getBounds();
  const dx = Math.round(screenDip.x - ab.x);
  const dy = Math.round(screenDip.y - ab.y);
  debugLog(`[mini-native] popup screen=${screenDip.x},${screenDip.y} dip anchor=${ab.x},${ab.y} relative=${dx},${dy} raw=${rawPoint.x},${rawPoint.y} sf=${sf} items=${menu.items.length}`);
  menu.on("menu-will-show", () => {
    debugLog("[mini-native] menu-will-show");
    // 通知钩子菜单已打开：之后点菜单外任意位置都由钩子收起。
    if (miniNativeMenu === menu) setMiniNativeMenuOpen(true);
  });
  menu.on("menu-will-close", () => {
    if (miniNativeMenu === menu) {
      miniNativeMenu = null;
      setMiniNativeMenuOpen(false);
    }
  });
  // 切到其他应用时收起（前 500ms 忽略，避免菜单自身激活造成的 blur 误关）
  const openedAt = Date.now();
  const onBlur = () => {
    if (Date.now() - openedAt < 500) return;
    if (miniNativeMenu === menu) closeMiniNativeMenu();
  };
  app.on("browser-window-blur", onBlur);
  menu.on("menu-will-close", () => app.removeListener("browser-window-blur", onBlur));
  // 使用独立隐藏锚点，不绑定未聚焦的 dock；相对坐标已在上面换算完成，
  // 系统仍会在靠近屏幕边缘时自动翻转菜单，避免超出工作区。
  try {
    menu.popup({ window: anchor, x: dx, y: dy, sourceType: "mouse" });
    debugLog("[mini-native] popup() returned");
    if (miniNativeMenu === menu && !miniNativeMenuOpen) setMiniNativeMenuOpen(true);
  } catch (e) {
    debugLog(`[mini-native] popup failed: ${e && e.stack || e}`);
    try { menu.popup({ window: anchor }); } catch (e2) { debugLog(`[mini-native] popup fallback failed: ${e2 && e2.message}`); }
    if (miniNativeMenu === menu && !miniNativeMenuOpen) setMiniNativeMenuOpen(true);
  }
}

async function findControlledChromeBrowserPid() {
  try {
    const resp = await fetch(`http://127.0.0.1:${PLUGIN_CHROME_PORT}/json/version`, {
      signal: AbortSignal.timeout(1200),
      cache: "no-store",
    });
    if (!resp.ok) return 0;
    const info = await resp.json();
    const wsUrl = String(info.webSocketDebuggerUrl || "");
    if (!wsUrl) return 0;
    return await new Promise((resolve) => {
      let done = false;
      const finish = (pid) => { if (done) return; done = true; try { ws.close(); } catch (_) {} resolve(pid || 0); };
      const timer = setTimeout(() => finish(0), 2500);
      let ws;
      try {
        ws = new WebSocket(wsUrl);
        ws.addEventListener("error", () => { clearTimeout(timer); finish(0); });
        ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "SystemInfo.getProcessInfo" })));
        ws.addEventListener("message", (ev) => {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.id !== 1) return;
            clearTimeout(timer);
            const procs = msg.result?.processInfo || [];
            const browser = procs.find((p) => p.type === "browser");
            finish(Number(browser?.id) || 0);
          } catch (_) { finish(0); }
        });
      } catch (_) { clearTimeout(timer); finish(0); }
    });
  } catch (_) { return 0; }
}

async function ensureMiniNativeHost() {
  if (process.platform !== "win32") return { ok: false, unsupported: true };
  const pid = await findControlledChromeBrowserPid();
  // 没有受控 Chrome 也要跑：Excel 里的右键菜单不依赖 Chrome，-ChromePid 0 表示跳过头顶区域判定
  if (miniNativeHost && miniNativeChromePid === pid) return { ok: true, running: true, started: false };
  stopMiniNativeHost();
  const script = miniNativeScriptPath();
  if (!fs.existsSync(script)) return { ok: false, error: "缺少原生坐标组件" };
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(powershell, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", script, "-ChromePid", String(pid || 0), "-CdpPort", String(PLUGIN_CHROME_PORT),
    "-MainPid", String(process.pid),
  ], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  miniNativeHost = child;
  miniNativeChromePid = pid;
  miniNativeBuffer = "";
  debugLog(`[mini-native] host started chromePid=${pid || 0}`);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", async (chunk) => {
    miniNativeBuffer += chunk;
    let idx;
    while ((idx = miniNativeBuffer.indexOf("\n")) >= 0) {
      const line = miniNativeBuffer.slice(0, idx).trim();
      miniNativeBuffer = miniNativeBuffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { continue; }
      if (msg.kind === "excel-active") {
        // 钩子已在常驻进程内取到工作簿信息，无需再启动 PowerShell
        const win = dockWindow && !dockWindow.isDestroyed() ? dockWindow : null;
        if (!win) continue;
        let workbooks = [];
        try { workbooks = msg.workbooks ? JSON.parse(msg.workbooks) : []; } catch (_) {}
        win.webContents.send("mini-excel-active", {
          file: msg.file || "",
          name: msg.name || "",
          sheet: msg.sheet || "",
          workbooks: Array.isArray(workbooks) ? workbooks : [],
        });
        continue;
      }
      if (msg.kind === "excel-closed") {
        // 原生钩子巡检到没有可见的 Excel 窗口（进程退出或只剩后台 EXCEL.EXE）：通知执行页收掉 Excel 条目
        debugLog("[mini-native] excel-closed → dock");
        const win = dockWindow && !dockWindow.isDestroyed() ? dockWindow : null;
        if (win) win.webContents.send("mini-excel-closed");
        continue;
      }
      if (msg.kind === "menu-close") {
        // 钩子检测到点击别处 / 打字：立即收起菜单
        debugLog(`[mini-native] menu-close from hook reason=${msg.reason || ""}`);
        closeMiniNativeMenu();
        continue;
      }
      if (msg.kind === "excel-menu") {
        debugLog(`[mini-native] excel-menu received ok=${msg.ok} col=${msg.col} comMs=${msg.comMs}${msg.error ? " err=" + msg.error : ""}${msg.selErr ? " selErr=" + msg.selErr : ""}`);
        const win = dockWindow && !dockWindow.isDestroyed() ? dockWindow : null;
        if (!win) { debugLog("[mini-native] excel-menu ignored: no dock window"); continue; }
        const info = {
          ok: String(msg.ok) === "1" || msg.ok === true,
          col: msg.col || "",
          colName: msg.colName || "",
          sheet: msg.sheet || "",
          file: msg.file || "",
          name: msg.name || "",
          row: Number(msg.row) || 0,
        };
        const menu = new Menu();
        const px = Number(msg.x), py = Number(msg.y);
        if (info.ok) {
          const previousColumn = miniExcelLastColumn && (
            // 同一本工作簿：不能是同一列，且要同一工作表；另一本工作簿：任意列都能当「上次右键的列」
            (!miniExcelLastColumn.file || !info.file || miniExcelLastColumn.file !== info.file)
              ? true
              : (miniExcelLastColumn.col !== info.col &&
                 (!miniExcelLastColumn.sheet || !info.sheet || miniExcelLastColumn.sheet === info.sheet) &&
                 (!miniExcelLastColumn.name || !info.name || miniExcelLastColumn.name === info.name))
          ) ? miniExcelLastColumn : null;
          const prevIsOtherBook = !!(previousColumn && previousColumn.file && info.file && previousColumn.file !== info.file);
          miniExcelLastColumn = { ...info };
          menu.append(new MenuItem({
            label: "Excel 列 " + info.col + (info.colName ? "（" + info.colName + "）" : "") + (info.sheet ? " · " + info.sheet : ""),
            enabled: false,
            toolTip: "Ctrl + 右键 = Excel 原生菜单",
          }));
          let sources = { web: [], cols: [] };
          try {
            const r = await win.webContents.executeJavaScript(
              "({web: (window.__cinsideMiniPickedEls || []), cols: (window.__cinsideMiniWorkbookCols || window.__cinsideMiniExcelCols || [])})"
            );
            if (r && typeof r === "object") sources = {
              web: Array.isArray(r.web) ? r.web.slice(0, 30) : [],
              cols: Array.isArray(r.cols) ? r.cols.slice(0, 80) : [],
            };
          } catch (_) {}
          const basePayload = () => ({
            col: info.col || "",
            colName: info.colName || "",
            sheet: info.sheet || "",
            file: info.file || "",
            name: info.name || "",
            row: info.row || 0,
          });
          const send = (action, extra) => () => {
            if (!win || win.isDestroyed()) return;
            win.webContents.send("mini-excel-action", {
              action, ...basePayload(), ...(extra || {}),
            });
          };
          const webLabel = (el) => String(el.label || el.selector || "网页元素").slice(0, 42);
          const colLabel = (c) => "列 " + c.col + (c.name ? " · " + String(c.name).slice(0, 28) : " · 未命名");
          const addWebItems = (submenu, action) => {
            if (!sources.web.length) {
              submenu.append(new MenuItem({ label: "还没有可用的网页元素", enabled: false }));
              submenu.append(new MenuItem({ label: "先在网页右键「选中此元素」", enabled: false }));
              return;
            }
            sources.web.forEach((el) => {
              submenu.append(new MenuItem({
                label: (el.recent ? "最近 · " : "") + webLabel(el),
                click: send(action, { webEl: el }),
              }));
            });
          };
          const wbShort = (c) => String(c.wb || c.file || "").split(/[\\/]/).pop() || "另一工作簿";
          const isOtherBook = (c) => !!(c.file && info.file && c.file !== info.file);
          const addColumnItems = (submenu, action) => {
            const others = sources.cols.filter((c) => c.col && (isOtherBook(c) || c.col !== info.col));
            if (!others.length) {
              submenu.append(new MenuItem({ label: "还没有其他可用列", enabled: false }));
              return;
            }
            others.forEach((c) => {
              const label = colLabel(c) + (isOtherBook(c) ? "（" + wbShort(c) + "）" : "");
              submenu.append(new MenuItem({
                label,
                click: send(action, {
                  targetCol: { col: c.col, name: c.name || "", file: c.file || "", sheet: c.sheet || "" },
                }),
              }));
            });
          };

          // 写入此列 = 网页元素 → 当前 Excel 列；悬停直接选择来源。
          const writeMenu = new Menu();
          addWebItems(writeMenu, "extract");
          menu.append(new MenuItem({ label: "写入此列", submenu: writeMenu }));

          // 提取此列 = 选定当前 Excel 列（供网页输入框的「EXCEL」子菜单使用），本身不展开子菜单。
          menu.append(new MenuItem({ label: "提取此列", click: send("entry") }));

          // 审查：当前列可与另一 Excel 列对比，也可与之前选中的网页元素对比。
          const checkMenu = new Menu();
          if (previousColumn) {
            const prevBookTag = prevIsOtherBook
              ? "（" + (String(previousColumn.name || previousColumn.file || "").split(/[\\/]/).pop()) + "）" : "";
            checkMenu.append(new MenuItem({
              label: "与上次右键的列 " + previousColumn.col + (previousColumn.colName ? " · " + previousColumn.colName : "") + prevBookTag + " 对比",
              click: send("check-excel", {
                targetCol: {
                  col: previousColumn.col, name: previousColumn.colName || "",
                  file: previousColumn.file || "", sheet: previousColumn.sheet || "",
                },
              }),
            }));
            checkMenu.append(new MenuItem({ type: "separator" }));
          }
          const checkWeb = new Menu();
          addWebItems(checkWeb, "check-web");
          checkMenu.append(new MenuItem({ label: "网页元素", submenu: checkWeb }));
          const checkExcel = new Menu();
          addColumnItems(checkExcel, "check-excel");
          checkMenu.append(new MenuItem({ label: "另一 Excel 列", submenu: checkExcel }));
          menu.append(new MenuItem({ label: "审查对比", submenu: checkMenu }));
        } else {
          // 取不到光标列（Excel 正忙/COM 不可用）：列出现有工作簿的列名兜底
          menu.append(new MenuItem({ label: "CINSIDEmini · 选择 Excel 列", enabled: false }));
          let cols = [];
          try {
            const r = await win.webContents.executeJavaScript("(window.__cinsideMiniExcelCols || [])");
            cols = Array.isArray(r) ? r.slice(0, 12) : [];
          } catch (_) {}
          const sendCol = (c, action) => () => {
            if (!win || win.isDestroyed()) return;
            win.webContents.send("mini-excel-action", {
              action, col: c.col, colName: c.name || "", sheet: "", file: "", row: 0,
            });
          };
          if (!cols.length) {
            menu.append(new MenuItem({ label: "未取到列 · 请先在文件页选择 Excel", enabled: false }));
          } else {
            cols.forEach((c) => {
              menu.append(new MenuItem({ label: "列 " + c.col + (c.name ? " · " + c.name : "") + " → 提取", click: sendCol(c, "extract") }));
            });
          }
        }
        // 底部不再放整行快捷键提示（系统菜单字号过大）；提示移到列标题的悬停说明。
        // COM 取列在常驻进程内只需 10~30ms；延迟 120ms 仅用于避开同一次右键的输入队列。
        setTimeout(() => {
          if (win.isDestroyed()) return;
          popupMiniNativeMenu(menu, px, py);
        }, 120);
        continue;
      }
      if (msg.kind === "native-menu") {
        const win = dockWindow && !dockWindow.isDestroyed() ? dockWindow : null;
        if (!win) continue;
        const menu = new Menu();
        menu.append(new MenuItem({ label: "CINSIDEmini · Chrome 顶部区域", enabled: false }));
        menu.append(new MenuItem({
          label: "点击并记录",
          click: async () => {
            const point = miniNativeRelativePoint(Number(msg.x), Number(msg.y), msg.ox, msg.oy);
            win.webContents.send("mini-native-action", { action: "click", ...point });
          },
        }));
        menu.append(new MenuItem({
          label: "输入并记录",
          click: async () => {
            const point = miniNativeRelativePoint(Number(msg.x), Number(msg.y), msg.ox, msg.oy);
            win.webContents.send("mini-native-action", { action: "input", ...point });
          },
        }));
        menu.append(new MenuItem({ type: "separator" }));
        menu.append(new MenuItem({ label: "取消" }));
        popupMiniNativeMenu(menu, Number(msg.x), Number(msg.y));
      } else if ((msg.kind === "clicked" || msg.kind === "typed" || msg.kind === "focused" || msg.kind === "excel-result") && msg.id && miniNativeWaiters.has(msg.id)) {
        const w = miniNativeWaiters.get(msg.id);
        clearTimeout(w.timer);
        miniNativeWaiters.delete(msg.id);
        if (msg.kind === "focused") w.resolve({ ok: true, focused: msg.extra === "1" });
        else if (msg.kind === "excel-result") {
          w.resolve({
            ok: String(msg.ok) === "1",
            value: msg.value || "",
            error: msg.error || "",
            row: Number(msg.row) || 0,
            col: msg.col || "",
          });
        } else w.resolve({ ok: true });
      } else if (msg.kind === "excel-data" && msg.id && miniNativeWaiters.has(msg.id)) {
        const w = miniNativeWaiters.get(msg.id);
        clearTimeout(w.timer);
        miniNativeWaiters.delete(msg.id);
        w.resolve(msg.data || { ok: false, error: "读取 Excel 数据失败" });
      } else if (msg.kind === "error") {
        debugLog(`[mini-native] ${msg.error || "unknown error"}`);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (s) => { if (String(s).trim()) debugLog(`[mini-native] stderr: ${String(s).trim().slice(0, 500)}`); });
  child.on("exit", (code) => {
    debugLog(`[mini-native] host exited code=${code}`);
    if (miniNativeHost === child) { miniNativeHost = null; miniNativeChromePid = 0; }
    for (const [id, w] of miniNativeWaiters) {
      if (w.child !== child) continue;
      clearTimeout(w.timer);
      miniNativeWaiters.delete(id);
      w.reject(new Error("原生坐标入口已退出"));
    }
  });
  return { ok: true, pid, started: true };
}

ipcMain.handle("mini-native-status", async () => {
  // 钩子启动时会自行上报当前活动 Excel，不需要主进程再查询
  const r = await ensureMiniNativeHost();
  return { ...r, running: !!miniNativeHost };
});

ipcMain.handle("mini-native-click", async (_event, payload) => {
  const x = Math.round(Number(payload?.x));
  const y = Math.round(Number(payload?.y));
  const rx = payload?.rx == null ? null : Math.round(Number(payload.rx));
  const ry = payload?.ry == null ? null : Math.round(Number(payload.ry));
  const hasRelative = rx != null && ry != null && Number.isFinite(rx) && Number.isFinite(ry);
  const validAbsolute = Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 20000 && Math.abs(y) <= 20000;
  const validRelative = hasRelative && Math.abs(rx) <= 20000 && Math.abs(ry) <= 20000;
  if (!validAbsolute && !validRelative) return { ok: false, error: "坐标无效" };
  const ready = await ensureMiniNativeHost();
  if (!ready.ok) return ready;
  try {
    const cmd = { cmd: "click", x: validAbsolute ? x : 0, y: validAbsolute ? y : 0 };
    if (validRelative) Object.assign(cmd, { rx, ry });
    return await sendMiniNativeCommand(cmd);
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("mini-native-type", async (_event, payload) => {
  const text = String(payload?.text ?? "");
  if (text.length > 10000) return { ok: false, error: "输入内容过长" };
  const ready = await ensureMiniNativeHost();
  if (!ready.ok) return ready;
  try { return await sendMiniNativeCommand({ cmd: "type", text }); }
  catch (e) { return { ok: false, error: e.message }; }
});

// ===== 直接读写当前打开的 Excel（COM，经常驻钩子）=====
// 与后端 openpyxl 的区别：未保存的新工作簿也能用，且写入立即显示在 Excel 里。
ipcMain.handle("mini-excel-com", async (_event, payload) => {
  const op = String(payload?.op || "");
  if (!["read", "write", "data", "mark"].includes(op)) return { ok: false, error: "未知 Excel 操作" };
  const ready = await ensureMiniNativeHost();
  if (!ready.ok) return ready;
  const cmd = op === "read" ? "excel-read" : op === "write" ? "excel-write" : op === "mark" ? "excel-mark" : "excel-data";
  try {
    return await sendMiniNativeCommand({
      cmd,
      path: String(payload?.path || ""),
      sheet: String(payload?.sheet || ""),
      col: String(payload?.col || ""),
      row: Math.round(Number(payload?.row) || 0),
      value: payload?.value == null ? "" : String(payload.value),
      color: String(payload?.color || ""),
      font: String(payload?.font || ""),
      limit: Math.round(Number(payload?.limit) || 300),
    }, 20000);
  } catch (e) {
    return { ok: false, error: e.message, unavailable: true };
  }
});

// 把受控 Chrome 窗口提到系统最上层。
// Page.bringToFront 只切 Chrome 内部标签，Chrome 不在前台时 Windows 前台锁会拦下
// 它的 SetForegroundWindow；改由处于前台的 Electron 进程经原生入口代为置前。
ipcMain.handle("mini-focus-chrome", async (_event, payload) => {
  if (process.platform !== "win32") return { ok: false, focused: false, unsupported: true };
  const title = String(payload?.title || "").slice(0, 200);
  const ready = await ensureMiniNativeHost();
  if (!ready.ok) return { ok: false, focused: false, error: ready.error || "原生窗口入口不可用" };
  try {
    const res = await sendMiniNativeCommand({ cmd: "focus", title });
    debugLog(`[mini-focus-chrome] title=${title.slice(0, 60)} foregroundConfirmed=${!!res.focused}`);
    return { ok: true, focused: !!res.focused };
  } catch (e) {
    debugLog(`[mini-focus] failed: ${e && e.message ? e.message : e}`);
    return { ok: false, focused: false, error: e && e.message ? e.message : String(e) };
  }
});

ipcMain.handle("mini-focus-excel", async () => {
  if (process.platform !== "win32") return { ok: false, focused: false, unsupported: true };
  const ready = await ensureMiniNativeHost();
  if (!ready.ok) return { ok: false, focused: false, error: ready.error || "原生窗口入口不可用" };
  try {
    const res = await sendMiniNativeCommand({ cmd: "focus-excel" });
    debugLog(`[mini-focus-excel] foregroundConfirmed=${!!res.focused}`);
    return { ok: true, focused: !!res.focused };
  } catch (e) {
    return { ok: false, focused: false, error: e && e.message ? e.message : String(e) };
  }
});

app.on("before-quit", () => { try { stopMiniNativeHost(); } catch (_) {} });

// CINSIDEmini：原生文件选择框（选站外 Excel 文件）
ipcMain.handle("mini-pick-excel", async () => {
  const { dialog } = require("electron");
  const win = dockWindow && !dockWindow.isDestroyed() ? dockWindow : undefined;
  const result = await dialog.showOpenDialog(win, {
    title: "选择站外 Excel 文件",
    filters: [
      { name: "Excel / CSV", extensions: ["xlsx", "xlsm", "csv"] },
    ],
    properties: ["openFile"],
  });
  if (result.canceled || !result.filePaths || !result.filePaths.length) {
    return { ok: false, canceled: true };
  }
  return { ok: true, path: result.filePaths[0] };
});

// CINSIDEmini：用系统默认程序打开文件（执行页里点 Excel 条目 → 打开 Excel 窗口）
ipcMain.handle("mini-open-file", async (_e, payload) => {
  const target = String((payload && payload.path) || "");
  if (!target) return { ok: false, error: "路径为空" };
  try {
    if (!fs.existsSync(target)) return { ok: false, error: "文件不存在" };
    const err = await shell.openPath(target);
    if (err) return { ok: false, error: err };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
});

// CINSIDEmini：选择「文件页」的素材目录（按关键词找 PDF/JPG/PNG/Word）
ipcMain.handle("mini-pick-folder", async () => {
  const { dialog } = require("electron");
  const win = dockWindow && !dockWindow.isDestroyed() ? dockWindow : undefined;
  const result = await dialog.showOpenDialog(win, {
    title: "选择文件目录",
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths || !result.filePaths.length) {
    return { ok: false, canceled: true };
  }
  return { ok: true, path: result.filePaths[0] };
});
