/**
 * @input  依赖：window.__TAURI_INTERNALS__（Tauri 2 桌面端 IPC 桥）与 @tauri-apps/api/event
 * @output 导出：isEmbeddedBrowserAvailable、openEmbeddedBrowser、setEmbeddedBrowserBounds、
 *         hideAllEmbeddedBrowsers、navigateEmbeddedBrowser、reloadEmbeddedBrowser、
 *         goBackEmbeddedBrowser、evalEmbeddedBrowser、getEmbeddedBrowserUrl、
 *         automateEmbeddedBrowserPublish、listenEmbeddedBrowserUrl
 * @pos    右侧可收缩边栏原生内嵌浏览器（Tauri 2 Child WKWebView）的前端 IPC 封装，
 *         支持桌面端原地上传素材与自动填表、地址同步，纯浏览器模式自动降级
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
  viewportHeight?: number;
}

export interface EmbeddedMediaFileInput {
  path: string;
  name: string;
  mimeType: string;
}

export interface EmbeddedPublishPayloadInput {
  platformId: string;
  platformName: string;
  mode: string;
  submitMode: string;
  targetUrl: string;
  loginUrlHints: string[];
  mediaFiles: EmbeddedMediaFileInput[];
  title: string;
  shortTitle?: string;
  description: string;
  tags: string[];
  collectionHint?: string;
  titleMaxChars?: number;
  shortTitleMaxChars?: number;
  descriptionMaxChars: number;
}

export interface EmbeddedPublishResult {
  status: "needs_login" | "ready_to_publish" | "draft_saved" | "failed";
  url: string;
  uploadedFiles: number;
  filledFields: string[];
  message: string;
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

export async function getEmbeddedBrowserUrl(platformId: string): Promise<string | undefined> {
  const invoke = getTauriInvoke();
  if (!invoke) return undefined;
  const result = await invoke<string | null>("embedded_browser_get_url", { platformId });
  return result ?? undefined;
}

export async function automateEmbeddedBrowserPublish(
  payload: EmbeddedPublishPayloadInput,
): Promise<EmbeddedPublishResult> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    throw new Error("当前环境未启用桌面右侧内置浏览器。");
  }
  return invoke<EmbeddedPublishResult>("embedded_browser_automate_publish", { payload });
}

export function listenEmbeddedBrowserUrl(
  handler: (event: { platformId: string; url: string }) => void,
): () => void {
  if (!isEmbeddedBrowserAvailable()) {
    return () => {};
  }
  let cancelled = false;
  let unlisten: (() => void) | undefined;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<{ platformId: string; url: string }>("embedded-browser-url", (ev) => {
        if (!cancelled && ev.payload) {
          handler(ev.payload);
        }
      }),
    )
    .then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => undefined);

  return () => {
    cancelled = true;
    unlisten?.();
  };
}
