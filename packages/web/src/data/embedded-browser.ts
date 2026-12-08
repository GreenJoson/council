/**
 * @input  依赖：window.__TAURI_INTERNALS__（Tauri 2 桌面端 IPC 桥）
 * @output 导出：isEmbeddedBrowserAvailable、openEmbeddedBrowser、setEmbeddedBrowserBounds、
 *         hideAllEmbeddedBrowsers、navigateEmbeddedBrowser、reloadEmbeddedBrowser、
 *         goBackEmbeddedBrowser、evalEmbeddedBrowser
 * @pos    右侧可收缩边栏原生内嵌浏览器（Tauri 2 Child WKWebView）的前端 IPC 封装，纯浏览器模式自动降级
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

interface TauriInternals {
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInvoke(): TauriInternals["invoke"] | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (window as unknown as { __TAURI_INTERNALS__?: TauriInternals }).__TAURI_INTERNALS__;
  return typeof candidate?.invoke === "function" ? candidate.invoke.bind(candidate) : undefined;
}

export function isEmbeddedBrowserAvailable(): boolean {
  return Boolean(getTauriInvoke());
}

export interface EmbeddedBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function openEmbeddedBrowser(
  platformId: string,
  url: string,
  bounds: EmbeddedBrowserBounds,
  navigate = true,
): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  await invoke("embedded_browser_open", {
    platformId,
    url,
    navigate,
    bounds,
  });
  return true;
}

export async function setEmbeddedBrowserBounds(
  platformId: string,
  bounds: EmbeddedBrowserBounds,
): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke("embedded_browser_set_bounds", {
    platformId,
    bounds,
  });
}

export async function hideAllEmbeddedBrowsers(): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke("embedded_browser_hide_all");
}

export async function navigateEmbeddedBrowser(platformId: string, url: string): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke("embedded_browser_navigate", { platformId, url });
}

export async function reloadEmbeddedBrowser(platformId: string): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke("embedded_browser_reload", { platformId });
}

export async function goBackEmbeddedBrowser(platformId: string): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke("embedded_browser_go_back", { platformId });
}

export async function evalEmbeddedBrowser(platformId: string, script: string): Promise<void> {
  const invoke = getTauriInvoke();
  if (!invoke) return;
  await invoke("embedded_browser_eval", { platformId, script });
}
