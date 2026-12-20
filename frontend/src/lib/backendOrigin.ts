// 后端服务地址。
// - 开发版（从 vite 加载）：普通入口 8001，mini 入口 8002
// - 打包版（file://）：普通入口 8000，mini 入口 8003
// 端口可由主进程通过 preload 的 backendPort 覆盖（多实例/调试）。
const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
/** 独立 CINSIDEmini 入口（?mini=1）：跳过原版启动环境检查等重功能。 */
export const IS_MINI_ENTRY = params?.get("mini") === "1";
const isDevLoad = typeof window !== "undefined" && !!window.location.hostname;
const fallbackPort = IS_MINI_ENTRY
  ? (isDevLoad ? "8002" : "8003")
  : (isDevLoad ? "8001" : "8000");
const runtimePort = typeof window !== "undefined" ? window.electronAPI?.backendPort : "";

export const BACKEND_PORT: string = runtimePort || fallbackPort;
export const BACKEND_ORIGIN: string = `http://localhost:${BACKEND_PORT}`;
