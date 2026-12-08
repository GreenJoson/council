/**
 * @input  依赖：Node 原生 child_process / net / WebSocket / fetch、本机真实 Chrome/Edge/Chromium 与持久化目录 browser-profiles/
 * @output 导出：BrowserDriverError、CdpPageClient、PersistentBrowserDriver（按平台隔离 userDataDir 启动真实可见浏览器，
 *         提供登录态探测、DOM.setFileInputFiles 传本地文件、Input.insertText 填表、多选择器/Shadow DOM 穿透）
 * @pos    不引入 playwright-core 等重型原生二进制依赖，100% 兼容 Council Node SEA 单可执行打包；
 *         使用真实浏览器指纹（不传 --enable-automation），遇安全验证一律停在可见窗口交由用户处理
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { logger } from "../logger.js";
import type { PublishPlatformId } from "./publish-catalog.js";

export class BrowserDriverError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "BrowserDriverError";
  }
}

const MACOS_BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];

const LINUX_BROWSERS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

let cachedBrowserKey: string | undefined;
let cachedBrowserPath: string | undefined;

export function resolveInstalledBrowser(): string | undefined {
  const configured = process.env.COUNCIL_PUBLISH_BROWSER_COMMAND?.trim() ?? "";
  if (cachedBrowserKey === configured) {
    return cachedBrowserPath;
  }
  cachedBrowserKey = configured;
  if (configured && existsSync(configured)) {
    cachedBrowserPath = configured;
    return cachedBrowserPath;
  }
  const list = process.platform === "darwin" ? MACOS_BROWSERS : process.platform === "linux" ? LINUX_BROWSERS : [];
  for (const candidate of list) {
    if (existsSync(candidate)) {
      cachedBrowserPath = candidate;
      return cachedBrowserPath;
    }
  }
  cachedBrowserPath = undefined;
  return undefined;
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("无法分配本地调试端口。")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface CdpPending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class CdpPageClient {
  readonly #ws: WebSocket;
  readonly #pending = new Map<number, CdpPending>();
  #nextId = 1;
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof frame.id === "number") {
        const waiter = this.#pending.get(frame.id);
        if (!waiter) return;
        this.#pending.delete(frame.id);
        clearTimeout(waiter.timer);
        if (frame.error && typeof frame.error === "object") {
          const msg = String((frame.error as { message?: unknown }).message ?? "CDP 调用失败");
          waiter.reject(new Error(msg));
        } else {
          waiter.resolve((frame.result as Record<string, unknown>) ?? {});
        }
      }
    });
    ws.addEventListener("close", () => {
      this.#closed = true;
      for (const waiter of this.#pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("浏览器连接已断开。"));
      }
      this.#pending.clear();
    });
  }

  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpPageClient> {
    return await new Promise<CdpPageClient>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new BrowserDriverError(504, "连接浏览器页面超时。"));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpPageClient(ws));
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new BrowserDriverError(502, "无法连接本地浏览器调试通道。"));
      }, { once: true });
    });
  }

  close(): void {
    if (!this.#closed) {
      this.#closed = true;
      this.#ws.close();
    }
  }

  async send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    if (this.#closed) throw new BrowserDriverError(502, "浏览器页面已关闭。");
    const id = this.#nextId++;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BrowserDriverError(504, `浏览器操作超时：${method}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async enableDomains(): Promise<void> {
    await Promise.all([
      this.send("Page.enable"),
      this.send("Runtime.enable"),
      this.send("DOM.enable"),
    ]);
  }

  async bringToFront(): Promise<void> {
    await this.send("Page.bringToFront").catch(() => undefined);
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
    await this.waitForLoad(15_000);
  }

  async waitForLoad(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.evaluate<string>("document.readyState").catch(() => "loading");
      if (state === "complete" || state === "interactive") {
        await sleep(800);
        return;
      }
      await sleep(250);
    }
  }

  async currentUrl(): Promise<string> {
    return (await this.evaluate<string>("location.href")) ?? "";
  }

  async evaluate<T = unknown>(expression: string): Promise<T | undefined> {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) return undefined;
    const remote = result.result as { value?: T } | undefined;
    return remote?.value;
  }

  /**
   * 递归穿透主文档与同源 iframe / Shadow DOM 查找匹配的文件输入框并通过 CDP DOM.setFileInputFiles 注入本机文件。
   * 返回 true 表示成功绑定文件。
   */
  async setFilesBySelectors(selectors: readonly string[], files: readonly string[]): Promise<boolean> {
    if (files.length === 0) return false;
    const doc = await this.send("DOM.getDocument", { depth: -1, pierce: true });
    const root = doc.root as DomNode | undefined;
    if (!root) return false;

    const fileInputs = collectFileInputs(root);
    if (fileInputs.length === 0) return false;

    // 按优先级匹配 accept / selector 关键词，优先命中带对应 accept 的 input，否则回落到首个可用 file input。
    for (const selector of selectors) {
      const target = fileInputs.find((node) => matchesInputHint(node, selector));
      if (target) {
        await this.send("DOM.setFileInputFiles", {
          nodeId: target.nodeId,
          files: [...files],
        });
        return true;
      }
    }
    const fallback = fileInputs[0]!;
    await this.send("DOM.setFileInputFiles", {
      nodeId: fallback.nodeId,
      files: [...files],
    });
    return true;
  }

  /**
   * 兼容 React/Vue `<input>`、`<textarea>` 与 `contenteditable` 富文本输入框的填表函数：
   * 聚焦元素 → 触发清空 → 用 CDP `Input.insertText` 模拟真实输入（最稳触发框架双向绑定）。
   */
  async fillText(selectors: readonly string[], text: string): Promise<boolean> {
    if (!text.trim()) return false;
    const focused = await this.evaluate<boolean>(`(() => {
      const selectors = ${JSON.stringify(selectors)};
      function queryDeep(root, sel) {
        const direct = root.querySelector(sel);
        if (direct) return direct;
        const all = root.querySelectorAll("*");
        for (const el of all) {
          if (el.shadowRoot) {
            const found = queryDeep(el.shadowRoot, sel);
            if (found) return found;
          }
          if (el.tagName === "IFRAME") {
            try {
              if (el.contentDocument) {
                const found = queryDeep(el.contentDocument, sel);
                if (found) return found;
              }
            } catch {}
          }
        }
        return null;
      }
      function isVisible(el) {
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 10;
      }
      let target = null;
      for (const sel of selectors) {
        const el = queryDeep(document, sel);
        if (el && isVisible(el)) { target = el; break; }
      }
      if (!target) return false;
      target.scrollIntoView({ block: "center" });
      target.focus();
      if (target.isContentEditable || target.getAttribute("contenteditable") === "true") {
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(target);
        selection?.removeAllRanges();
        selection?.addRange(range);
        document.execCommand("delete");
      } else if ("value" in target) {
        const proto = Object.getPrototypeOf(target);
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(target, "");
        else target.value = "";
        target.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return true;
    })()`);
    if (!focused) return false;
    await sleep(120);
    await this.send("Input.insertText", { text });
    await sleep(150);
    await this.evaluate(`(() => {
      const el = document.activeElement;
      if (!el) return;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    })()`).catch(() => undefined);
    return true;
  }

  /** 在可见页面上按文案查找并点击按钮（仅在用户显式选择「保存草稿」时使用）。 */
  async clickButtonByLabels(labels: readonly string[]): Promise<boolean> {
    const clicked = await this.evaluate<boolean>(`(() => {
      const labels = ${JSON.stringify(labels)};
      function walk(root, out) {
        for (const el of root.querySelectorAll("button, [role='button']")) out.push(el);
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) walk(el.shadowRoot, out);
          if (el.tagName === "IFRAME") {
            try { if (el.contentDocument) walk(el.contentDocument, out); } catch {}
          }
        }
      }
      const buttons = [];
      walk(document, buttons);
      for (const label of labels) {
        const btn = buttons.find((el) => {
          const text = (el.innerText || el.textContent || "").trim();
          const rect = el.getBoundingClientRect();
          return !el.disabled && rect.width > 10 && rect.height > 10 && text === label;
        });
        if (btn) {
          btn.click();
          return true;
        }
      }
      return false;
    })()`);
    return Boolean(clicked);
  }
}

interface DomNode {
  nodeId: number;
  nodeName?: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

function getAttr(node: DomNode, name: string): string | undefined {
  const attrs = node.attributes;
  if (!attrs) return undefined;
  for (let i = 0; i + 1 < attrs.length; i += 2) {
    if (attrs[i]?.toLowerCase() === name.toLowerCase()) return attrs[i + 1];
  }
  return undefined;
}

function collectFileInputs(root: DomNode): DomNode[] {
  const result: DomNode[] = [];
  const visit = (node: DomNode): void => {
    if (node.nodeName?.toUpperCase() === "INPUT" && getAttr(node, "type")?.toLowerCase() === "file") {
      result.push(node);
    }
    for (const child of node.children ?? []) visit(child);
    for (const shadow of node.shadowRoots ?? []) visit(shadow);
    if (node.contentDocument) visit(node.contentDocument);
  };
  visit(root);
  return result;
}

function matchesInputHint(node: DomNode, hint: string): boolean {
  const accept = (getAttr(node, "accept") ?? "").toLowerCase();
  const cls = (getAttr(node, "class") ?? "").toLowerCase();
  const id = (getAttr(node, "id") ?? "").toLowerCase();
  if (hint === "video") return accept.includes("video") || accept.includes(".mp4");
  if (hint === "image") return accept.includes("image") || accept.includes(".png") || accept.includes(".jpg");
  return cls.includes(hint.toLowerCase()) || id.includes(hint.toLowerCase()) || accept.includes(hint.toLowerCase());
}

interface ManagedBrowserInstance {
  platformId: PublishPlatformId;
  port: number;
  child?: ChildProcess;
}

export class PersistentBrowserDriver {
  readonly #profilesRoot: string;
  readonly #instances = new Map<PublishPlatformId, ManagedBrowserInstance>();

  constructor(dataDir: string) {
    this.#profilesRoot = path.join(dataDir, "browser-profiles");
  }

  profileDir(platformId: PublishPlatformId): string {
    return path.join(this.#profilesRoot, platformId);
  }

  browserAvailable(): { available: boolean; executablePath?: string } {
    const executablePath = resolveInstalledBrowser();
    return executablePath ? { available: true, executablePath } : { available: false };
  }

  readonly #profileStatusCache = new Map<
    PublishPlatformId,
    { expiresAt: number; value: { hasProfile: boolean; sessionRunning: boolean; lastUpdatedAt?: string } }
  >();

  /** 根据持久目录中是否已有非空 Cookies 文件估算平台是否已保存过登录态。 */
  getBrowserExecutable(): string | undefined {
    return resolveInstalledBrowser();
  }

  async getProfileStatus(platformId: PublishPlatformId): Promise<{
    hasProfile: boolean;
    sessionRunning: boolean;
    lastUpdatedAt?: string;
  }> {
    const cached = this.#profileStatusCache.get(platformId);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const dir = this.profileDir(platformId);
    const cookieCandidates = [
      path.join(dir, "Default", "Network", "Cookies"),
      path.join(dir, "Default", "Cookies"),
    ];
    let hasProfile = false;
    let lastUpdatedAt: string | undefined;
    for (const file of cookieCandidates) {
      const info = await stat(file).catch(() => undefined);
      if (info?.isFile() && info.size > 4096) {
        hasProfile = true;
        lastUpdatedAt = info.mtime.toISOString();
        break;
      }
    }
    const instance = this.#instances.get(platformId);
    const sessionRunning = instance ? await this.#isPortAlive(instance.port) : false;
    if (!sessionRunning && instance) {
      this.#instances.delete(platformId);
    }
    const value = { hasProfile, sessionRunning, ...(lastUpdatedAt ? { lastUpdatedAt } : {}) };
    this.#profileStatusCache.set(platformId, { expiresAt: Date.now() + 2_000, value });
    return value;
  }

  async #isPortAlive(port: number): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${String(port)}/json/version`, {
        signal: AbortSignal.timeout(1200),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async #ensureBrowser(platformId: PublishPlatformId, initialUrl: string): Promise<number> {
    const existing = this.#instances.get(platformId);
    if (existing && (await this.#isPortAlive(existing.port))) {
      return existing.port;
    }
    const browser = resolveInstalledBrowser();
    if (!browser) {
      throw new BrowserDriverError(
        503,
        "未检测到本机 Chrome / Edge / Chromium 浏览器。请先安装 Google Chrome，或在环境变量 COUNCIL_PUBLISH_BROWSER_COMMAND 中指定路径。",
      );
    }
    const dir = this.profileDir(platformId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const port = await allocateFreePort();
    const args = [
      `--user-data-dir=${dir}`,
      `--remote-debugging-port=${String(port)}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1320,900",
      initialUrl,
    ];
    logger.info("publish-browser", `启动持久浏览器：platform=${platformId} port=${String(port)}`);
    const child = spawn(browser, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    child.once("exit", () => {
      if (this.#instances.get(platformId)?.port === port) {
        this.#instances.delete(platformId);
      }
    });
    this.#instances.set(platformId, { platformId, port, child });

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (await this.#isPortAlive(port)) return port;
      await sleep(250);
    }
    throw new BrowserDriverError(504, "启动本地浏览器超时，请检查 Chrome 是否正常启动。");
  }

  /** 打开平台窗口供用户扫码登录（持久保存 Cookie）。 */
  async openPlatformWindow(platformId: PublishPlatformId, url: string): Promise<void> {
    this.#profileStatusCache.delete(platformId);
    const existed = this.#instances.get(platformId);
    const alreadyRunning = existed ? await this.#isPortAlive(existed.port) : false;
    const port = await this.#ensureBrowser(platformId, url);
    if (alreadyRunning) {
      const page = await this.connectToActivePage(platformId, url, port);
      try {
        await page.enableDomains();
        await page.bringToFront();
        await page.navigate(url);
      } finally {
        page.close();
      }
    }
  }

  /** 连接指定平台的活动页面（若未启动则自动拉起），供适配器自动上传和填表。 */
  async openPageForAutomation(platformId: PublishPlatformId, targetUrl: string): Promise<CdpPageClient> {
    const port = await this.#ensureBrowser(platformId, targetUrl);
    return await this.connectToActivePage(platformId, targetUrl, port);
  }

  private async connectToActivePage(platformId: PublishPlatformId, fallbackUrl: string, port: number): Promise<CdpPageClient> {
    const deadline = Date.now() + 8_000;
    let target: CdpTarget | undefined;
    while (Date.now() < deadline) {
      const res = await fetch(`http://127.0.0.1:${String(port)}/json/list`, {
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
      if (res?.ok) {
        const list = (await res.json()) as CdpTarget[];
        target = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl && !item.url.startsWith("devtools://"));
        if (target?.webSocketDebuggerUrl) break;
      }
      await sleep(250);
    }
    if (!target?.webSocketDebuggerUrl) {
      // 窗口已无标签页时新建一个页面目标
      const created = await fetch(
        `http://127.0.0.1:${String(port)}/json/new?${encodeURIComponent(fallbackUrl)}`,
        { method: "PUT", signal: AbortSignal.timeout(3000) },
      ).catch(() => undefined);
      if (created?.ok) {
        target = (await created.json()) as CdpTarget;
      }
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new BrowserDriverError(502, `无法连接 ${platformId} 浏览器标签页，请重试。`);
    }
    return await CdpPageClient.connect(target.webSocketDebuggerUrl);
  }
}
