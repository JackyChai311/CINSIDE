"use strict";

// CINSIDEmini 悬浮窗（dock.html）的隔离预加载脚本
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dockAPI", {
  // 代理访问后端 mini API（避免 CORS / 端口问题）
  miniApi: (path, method, body, query) => ipcRenderer.invoke("mini-api", { path, method, body, query }),
  // 唤回主窗口
  showMain: () => ipcRenderer.send("dock-show-main"),
  // 关闭悬浮窗
  closeDock: () => ipcRenderer.send("dock-close"),
  // 切换窗口形态：'strip' 侧边栏 / 'collapsed' 悬浮球
  setMode: (mode) => ipcRenderer.send("dock-set-mode", mode),
  // Excel 右键后需要在 mini 里输入新列名：展开并把窗口提到前台
  focusDock: () => ipcRenderer.invoke("mini-focus-dock"),
  // 主进程驱动的两阶段过渡：leave / enter / done
  onModePhase: (callback) => {
    const handler = (_event, data) => callback(data || {});
    ipcRenderer.on("dock-mode-phase", handler);
    return () => ipcRenderer.removeListener("dock-mode-phase", handler);
  },
  // 切换 dock 贴靠屏幕左/右侧
  setEdge: (edge) => ipcRenderer.invoke("dock-set-edge", edge),
  onEdge: (callback) => {
    const handler = (_event, edge) => callback(edge);
    ipcRenderer.on("dock-edge", handler);
    return () => ipcRenderer.removeListener("dock-edge", handler);
  },
  // 透明舞台：指针不在面板/球上时点击穿透到后面的 Chrome
  setMouseThrough: (through) => ipcRenderer.send("dock-set-mouse-through", !!through),
  // 账号 / 网页收藏跨进程同步（与 CINSIDE 本体共用 localStorage 数据）
  syncRead: (keys) => ipcRenderer.invoke("mini-sync-read", keys),
  syncWrite: (payload) => ipcRenderer.invoke("mini-sync-write", payload),
  // 启动带 CDP 调试端口的受控 Chrome
  launchChrome: () => ipcRenderer.invoke("dock-launch-chrome"),
  // 把受控 Chrome 窗口提到系统最上层（CDP 只能切标签，窗口置前走原生入口）
  focusChrome: (title) => ipcRenderer.invoke("mini-focus-chrome", { title: String(title || "") }),
  // 边缘栏 Excel 图标：只把已打开的 Excel 置前，不展开 mini 面板
  focusExcel: () => ipcRenderer.invoke("mini-focus-excel"),
  // Chrome 标签栏/地址栏等原生区域的坐标步骤
  nativeStatus: () => ipcRenderer.invoke("mini-native-status"),
  nativeClick: (point) => ipcRenderer.invoke("mini-native-click", point),
  nativeType: (text) => ipcRenderer.invoke("mini-native-type", { text }),
  // 直接读写当前打开的 Excel（未保存工作簿也可用）
  excelCom: (op, payload) => ipcRenderer.invoke("mini-excel-com", { op, ...(payload || {}) }),
  onNativeAction: (callback) => {
    const handler = (_event, data) => callback(data || {});
    ipcRenderer.on("mini-native-action", handler);
    return () => ipcRenderer.removeListener("mini-native-action", handler);
  },
  // 导入 LOOP 分享密钥卡片（CSG: / CSL1:），由主进程解析并同步到主程序
  importSkill: (code) => ipcRenderer.invoke("mini-import-skill", code),
  retrySkillSync: () => ipcRenderer.invoke("mini-skill-retry"),
  // 原生文件选择框（选站外 Excel 文件）
  pickExcelFile: () => ipcRenderer.invoke("mini-pick-excel"),
  pickFolder: () => ipcRenderer.invoke("mini-pick-folder"),
  openFile: (path) => ipcRenderer.invoke("mini-open-file", { path }),
  onExcelAction: (callback) => {
    const handler = (_event, data) => callback(data || {});
    ipcRenderer.on("mini-excel-action", handler);
    return () => ipcRenderer.removeListener("mini-excel-action", handler);
  },
  // 用户手动把 Excel 切到前台：执行页自动出现这本工作簿
  onExcelActive: (callback) => {
    const handler = (_event, data) => callback(data || {});
    ipcRenderer.on("mini-excel-active", handler);
    return () => ipcRenderer.removeListener("mini-excel-active", handler);
  },
  // Excel 进程全部退出：执行页收掉 Excel 条目
  onExcelClosed: (callback) => {
    const handler = () => callback();
    ipcRenderer.on("mini-excel-closed", handler);
    return () => ipcRenderer.removeListener("mini-excel-closed", handler);
  },
  // 桌面「CINSIDEmini」快捷方式：原版用 --cinside-mini，便携版指向原始 exe
  getDesktopShortcut: () => ipcRenderer.invoke("mini-desktop-shortcut", { action: "status" }),
  setDesktopShortcut: (enabled) => ipcRenderer.invoke("mini-desktop-shortcut", { action: enabled ? "create" : "remove" }),
  // Ctrl+Tab 全局快捷键：主进程通知切换 dock 收起/展开
  onToggleMode: (callback) => {
    const handler = (_event, nextMode) => callback(nextMode);
    ipcRenderer.on("dock-toggle-mode", handler);
    return () => ipcRenderer.removeListener("dock-toggle-mode", handler);
  },
  // Alt+1/2/3/4 全局快捷键：主进程通知切换到执行页第 N 个子项（网页标签/Excel 条目）
  onGotoTab: (callback) => {
    const handler = (_event, idx) => callback(idx);
    ipcRenderer.on("dock-goto-tab", handler);
    return () => ipcRenderer.removeListener("dock-goto-tab", handler);
  },
});
