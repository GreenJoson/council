/**
 * @input  依赖：node:dns/promises、node:http、node:https、node:net 与 CouncilValidationError
 * @output 导出：二进制级 IPv4/IPv6 非公网网段判定、DNS 解析固定连接（防重绑定）、流式限长 JSON 请求与流式限长媒体下载
 * @pos    多模态供应商 HTTP 调用与远程产物下载的统一安全网络边界（拦截 IPv4-mapped IPv6、fe80::/10、内网/元数据 IP、DNS 重绑定与超大响应）
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { CouncilValidationError } from "../errors.js";

const MAX_REDIRECTS = 3;
export const DEFAULT_MAX_JSON_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface ResolvedAddressRecord {
  address: string;
  family: number;
}

export type DnsLookupAllFn = (hostname: string) => Promise<readonly ResolvedAddressRecord[]>;

const defaultDnsLookupAll: DnsLookupAllFn = async (hostname: string) =>
  await dns.lookup(hostname, { all: true, verbatim: true });

function stripIpv6Brackets(hostname: string): string {
  const withoutBrackets = hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
  const zoneIndex = withoutBrackets.indexOf("%");
  return zoneIndex >= 0 ? withoutBrackets.slice(0, zoneIndex) : withoutBrackets;
}

export function parseIpv4Uint32(address: string): number | undefined {
  if (isIP(address) !== 4) return undefined;
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

export function parseIpv6Hextets(rawAddress: string): Uint16Array | undefined {
  const address = stripIpv6Brackets(rawAddress).toLowerCase();
  if (isIP(address) !== 6) return undefined;

  let working = address;
  // 处理末尾点分十进制 IPv4（如 ::ffff:169.254.169.254）
  const lastColon = working.lastIndexOf(":");
  if (lastColon >= 0 && working.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4Uint32(working.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    const high = (v4 >>> 16) & 0xffff;
    const low = v4 & 0xffff;
    working = `${working.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return undefined;
  const headTokens = doubleColonParts[0] ? doubleColonParts[0].split(":").filter(Boolean) : [];
  const tailTokens = doubleColonParts.length === 2 && doubleColonParts[1]
    ? doubleColonParts[1].split(":").filter(Boolean)
    : [];

  if (doubleColonParts.length === 1 && headTokens.length !== 8) return undefined;
  if (doubleColonParts.length === 2 && headTokens.length + tailTokens.length > 8) return undefined;

  const missing = 8 - headTokens.length - tailTokens.length;
  const full = [
    ...headTokens,
    ...(doubleColonParts.length === 2 ? Array.from({ length: missing }, () => "0") : []),
    ...tailTokens,
  ];
  if (full.length !== 8) return undefined;

  const hextets = new Uint16Array(8);
  for (let i = 0; i < 8; i += 1) {
    const value = Number.parseInt(full[i]!, 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined;
    hextets[i] = value;
  }
  return hextets;
}

function isLoopbackIpv4Uint32(ip: number): boolean {
  return (ip >>> 24) === 127;
}

function isNonPublicIpv4Uint32(ip: number): boolean {
  const a = (ip >>> 24) & 0xff;
  const b = (ip >>> 16) & 0xff;
  const c = (ip >>> 8) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && (b & 0xc0) === 64) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

export function isLoopbackIpAddress(rawIp: string): boolean {
  const clean = stripIpv6Brackets(rawIp);
  const v4 = parseIpv4Uint32(clean);
  if (v4 !== undefined) {
    return isLoopbackIpv4Uint32(v4);
  }
  const h = parseIpv6Hextets(clean);
  if (!h) return false;
  // ::1
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true;
  }
  // ::ffff:127.0.0.0/104
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const mappedV4 = (((h[6]! << 16) >>> 0) | h[7]!) >>> 0;
    return isLoopbackIpv4Uint32(mappedV4);
  }
  return false;
}

export function isNonPublicIpAddress(rawIp: string): boolean {
  const clean = stripIpv6Brackets(rawIp);
  const v4 = parseIpv4Uint32(clean);
  if (v4 !== undefined) {
    return isNonPublicIpv4Uint32(v4);
  }
  const h = parseIpv6Hextets(clean);
  if (!h) return true;

  const h0 = h[0]!;
  const h1 = h[1]!;
  const h2 = h[2]!;
  const h3 = h[3]!;
  const h4 = h[4]!;
  const h5 = h[5]!;
  const h6 = h[6]!;
  const h7 = h[7]!;

  // ::/128 unspecified or ::1/128 loopback or IPv4-compatible ::x.x.x.x
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    if (h6 === 0 && (h7 === 0 || h7 === 1)) return true;
    const compatV4 = (((h6 << 16) >>> 0) | h7) >>> 0;
    return isNonPublicIpv4Uint32(compatV4);
  }
  // ::ffff:0:0/96 IPv4-mapped IPv6（含 URL 归一化后的 ::ffff:a9fe:a9fe）
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const mappedV4 = (((h6 << 16) >>> 0) | h7) >>> 0;
    return isNonPublicIpv4Uint32(mappedV4);
  }
  // ::ffff:0:0:0/96 SIIT translated IPv4
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    const translatedV4 = (((h6 << 16) >>> 0) | h7) >>> 0;
    return isNonPublicIpv4Uint32(translatedV4);
  }
  // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
  if (h0 === 0x0064 && h1 === 0xff9b && (
    (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0)
    || h2 === 1
  )) {
    const nat64V4 = (((h6 << 16) >>> 0) | h7) >>> 0;
    return isNonPublicIpv4Uint32(nat64V4);
  }
  // 2002::/16 6to4
  if (h0 === 0x2002) {
    const v4In6to4 = (((h1 << 16) >>> 0) | h2) >>> 0;
    if (isNonPublicIpv4Uint32(v4In6to4)) return true;
  }
  // 100::/64 discard prefix
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
  // 2001:db8::/32 documentation & 2001:2::/48 benchmarking
  if (h0 === 0x2001 && (h1 === 0x0db8 || (h1 === 0x0002 && h2 === 0))) return true;
  // fc00::/7 Unique Local (fc00..fdff)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 Link-Local (fe80..febf，覆盖 fe90::1 等全段)
  if ((h0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 deprecated Site-Local
  if ((h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 Multicast
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

function isBlockedHostnameSyntax(hostLower: string): boolean {
  return (
    hostLower.endsWith(".local")
    || hostLower.endsWith(".internal")
    || hostLower.endsWith(".localhost")
    || hostLower === "metadata.google.internal"
    || hostLower === "metadata"
  );
}

export function isExplicitLoopbackHost(rawHost: string): boolean {
  const clean = stripIpv6Brackets(rawHost).toLowerCase();
  if (clean === "localhost") return true;
  return isLoopbackIpAddress(clean);
}

/**
 * 同步校验用户配置的供应商 Base URL：
 * - 禁止内嵌用户名/密码、query、hash；
 * - 允许 https:// 公网地址，或 http(s):// 本机显式回环地址（127.0.0.0/8, ::1, localhost）；
 * - 二进制网段完整拦截 ::ffff:169.254.169.254、fe80::/10（含 fe90::1）、私网与保留段。
 */
export function normalizeProviderBaseUrl(raw: string, label = "Base URL"): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) {
    throw new CouncilValidationError(`${label} 不能为空。`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CouncilValidationError(`${label} 不是合法的 URL。`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CouncilValidationError(`${label} 不能包含凭据、查询参数或片段。`);
  }
  const host = stripIpv6Brackets(parsed.hostname).toLowerCase();
  if (!host || isBlockedHostnameSyntax(host)) {
    throw new CouncilValidationError(`${label} 主机名不受允许。`);
  }
  const loopback = isExplicitLoopbackHost(host);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new CouncilValidationError(`${label} 必须使用 HTTPS（本机回环网关除外）。`);
  }
  const ipVer = isIP(host);
  if (ipVer !== 0 && !loopback && isNonPublicIpAddress(host)) {
    throw new CouncilValidationError(`${label} 不允许指向私网、链路本地或元数据地址。`);
  }
  return trimmed;
}

/**
 * 同步结构校验媒体下载 URL（在发起连接前还会执行 DNS 解析与 IP 固定校验）。
 */
export function assertSafeMediaDownloadUrl(rawUrl: string, configuredBaseUrl: string): URL {
  let target: URL;
  let configured: URL;
  try {
    target = new URL(rawUrl);
    configured = new URL(configuredBaseUrl);
  } catch {
    throw new Error("上游返回的媒体下载地址无效。");
  }
  if (target.username || target.password) {
    throw new Error("拒绝访问包含认证信息的媒体下载地址。");
  }
  const host = stripIpv6Brackets(target.hostname).toLowerCase();
  if (!host || isBlockedHostnameSyntax(host)) {
    throw new Error("拒绝从内网或受保护主机下载媒体产物。");
  }
  const sameLoopbackOrigin =
    target.origin === configured.origin
    && isExplicitLoopbackHost(stripIpv6Brackets(configured.hostname));
  if (sameLoopbackOrigin) {
    return target;
  }
  if (target.protocol !== "https:") {
    throw new Error("外部媒体下载地址必须使用 HTTPS。");
  }
  if (host === "localhost" || (isIP(host) !== 0 && isNonPublicIpAddress(host))) {
    throw new Error("拒绝从内网或受保护主机下载媒体产物。");
  }
  return target;
}

async function resolvePinnedAddresses(
  target: URL,
  options: { allowLoopback: boolean; dnsLookup?: DnsLookupAllFn },
): Promise<readonly ResolvedAddressRecord[]> {
  const host = stripIpv6Brackets(target.hostname).toLowerCase();
  if (!host || isBlockedHostnameSyntax(host)) {
    throw new Error("拒绝连接内网或受保护主机。");
  }
  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    const loopback = isLoopbackIpAddress(host);
    if (loopback && options.allowLoopback) {
      return [{ address: host, family: ipVersion }];
    }
    if (isNonPublicIpAddress(host)) {
      throw new Error("拒绝从内网或受保护主机下载媒体产物。");
    }
    return [{ address: host, family: ipVersion }];
  }

  if (host === "localhost" && !options.allowLoopback) {
    throw new Error("拒绝从内网或受保护主机下载媒体产物。");
  }

  const lookupFn = options.dnsLookup ?? defaultDnsLookupAll;
  const records = await lookupFn(host);
  if (records.length === 0) {
    throw new Error("无法解析目标主机地址。");
  }
  for (const record of records) {
    const loopback = isLoopbackIpAddress(record.address);
    if (loopback && options.allowLoopback) continue;
    if (isNonPublicIpAddress(record.address)) {
      throw new Error("拒绝连接解析到内网或受保护网段的主机。");
    }
  }
  return records;
}

export function joinEndpoint(baseUrl: string, suffix: string): string {
  const cleanBase = baseUrl.replace(/\/+$/u, "");
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  if (cleanBase.endsWith("/v1") && cleanSuffix.startsWith("/v1/")) {
    return `${cleanBase}${cleanSuffix.slice(3)}`;
  }
  return `${cleanBase}${cleanSuffix}`;
}

interface RawPinnedHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function sendPinnedHttpRequest(input: {
  url: URL;
  pinned: readonly ResolvedAddressRecord[];
  method: "GET" | "POST";
  headers?: Record<string, string>;
  bodyBytes?: Buffer;
  maxResponseBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<RawPinnedHttpResult> {
  const isHttps = input.url.protocol === "https:";
  const requestFn = isHttps ? https.request : http.request;
  const hostname = stripIpv6Brackets(input.url.hostname);
  const defaultPort = isHttps ? 443 : 80;
  const port = input.url.port ? Number(input.url.port) : defaultPort;

  return await new Promise<RawPinnedHttpResult>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(input.signal.reason instanceof Error ? input.signal.reason : new Error("请求已取消。"));
      return;
    }

    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) input.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };
    const finishOk = (result: RawPinnedHttpResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) input.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const req = requestFn(
      {
        protocol: input.url.protocol,
        hostname,
        port,
        method: input.method,
        path: `${input.url.pathname}${input.url.search}`,
        headers: {
          Host: input.url.host,
          ...(input.headers ?? {}),
          ...(input.bodyBytes ? { "Content-Length": String(input.bodyBytes.byteLength) } : {}),
        },
        ...(isHttps && isIP(hostname) === 0 ? { servername: hostname } : {}),
        lookup: (_lookupHost, options, callback) => {
          const cb = callback as unknown as (...args: unknown[]) => void;
          if (typeof options === "object" && options !== null && "all" in options && options.all) {
            cb(null, [...input.pinned]);
          } else {
            const first = input.pinned[0]!;
            cb(null, first.address, first.family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const declaredLength = Number(res.headers["content-length"] ?? "0");
        if (Number.isFinite(declaredLength) && declaredLength > input.maxResponseBytes) {
          res.destroy();
          req.destroy();
          finishError(new Error(`上游响应超过安全大小上限（${String(input.maxResponseBytes)} 字节）。`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > input.maxResponseBytes) {
            res.destroy();
            req.destroy();
            finishError(new Error(`上游响应超过安全大小上限（${String(input.maxResponseBytes)} 字节）。`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finishOk({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks, total),
          });
        });
        res.on("error", (err) => finishError(err));
      },
    );

    onAbort = (): void => {
      req.destroy();
      finishError(input.signal?.reason instanceof Error ? input.signal.reason : new Error("请求已取消。"));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      req.destroy();
      finishError(new Error(`上游请求超时（>${String(input.timeoutMs)}ms）。`));
    }, input.timeoutMs);

    req.on("error", (err) => finishError(err));
    if (input.bodyBytes) {
      req.write(input.bodyBytes);
    }
    req.end();
  });
}

export async function requestProviderJson(input: {
  url: string;
  method?: "GET" | "POST";
  apiKey?: string;
  body?: Record<string, unknown>;
  maxResponseBytes?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  dnsLookup?: DnsLookupAllFn;
}): Promise<{ status: number; data: Record<string, unknown> }> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.url);
  } catch {
    throw new CouncilValidationError("请求地址不是合法 URL。");
  }
  const host = stripIpv6Brackets(parsedUrl.hostname).toLowerCase();
  const allowLoopback = isExplicitLoopbackHost(host);
  if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && allowLoopback)) {
    throw new CouncilValidationError("多模态接口地址必须使用 HTTPS（本机回环网关除外）。");
  }
  const pinned = await resolvePinnedAddresses(parsedUrl, {
    allowLoopback,
    dnsLookup: input.dnsLookup,
  });

  const bodyBytes = input.body ? Buffer.from(JSON.stringify(input.body), "utf8") : undefined;
  const response = await sendPinnedHttpRequest({
    url: parsedUrl,
    pinned,
    method: input.method ?? (bodyBytes ? "POST" : "GET"),
    headers: {
      Accept: "application/json",
      ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
      ...(bodyBytes ? { "Content-Type": "application/json" } : {}),
    },
    bodyBytes,
    maxResponseBytes: input.maxResponseBytes ?? DEFAULT_MAX_JSON_RESPONSE_BYTES,
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  });

  const text = response.body.toString("utf8");
  let parsed: unknown = {};
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { rawText: text.slice(0, 400) };
    }
  }
  if (response.status < 200 || response.status >= 300) {
    const detail = extractUpstreamErrorMessage(parsed) ?? `HTTP ${String(response.status)}`;
    throw new Error(`上游接口返回错误（${String(response.status)}）：${detail}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("上游接口未返回 JSON 对象。");
  }
  return { status: response.status, data: parsed as Record<string, unknown> };
}

export async function probeProviderHttpStatus(input: {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  dnsLookup?: DnsLookupAllFn;
}): Promise<number> {
  const normalized = normalizeProviderBaseUrl(input.baseUrl);
  const target = new URL(joinEndpoint(normalized, "/models"));
  const allowLoopback = isExplicitLoopbackHost(stripIpv6Brackets(target.hostname));
  const pinned = await resolvePinnedAddresses(target, {
    allowLoopback,
    dnsLookup: input.dnsLookup,
  });
  const response = await sendPinnedHttpRequest({
    url: target,
    pinned,
    method: "GET",
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      Accept: "application/json",
    },
    maxResponseBytes: 262_144,
    timeoutMs: input.timeoutMs,
  });
  return response.status;
}

function extractUpstreamErrorMessage(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record.message === "string" && record.message.trim()) {
    return sanitizeErrorText(record.message);
  }
  if (typeof record.base_resp === "object" && record.base_resp !== null) {
    const msg = (record.base_resp as Record<string, unknown>).status_msg;
    if (typeof msg === "string" && msg.trim()) return sanitizeErrorText(msg);
  }
  if (typeof record.error === "string" && record.error.trim()) {
    return sanitizeErrorText(record.error);
  }
  if (typeof record.error === "object" && record.error !== null) {
    const errObj = record.error as Record<string, unknown>;
    if (typeof errObj.message === "string" && errObj.message.trim()) {
      return sanitizeErrorText(errObj.message);
    }
  }
  return undefined;
}

function sanitizeErrorText(value: string): string {
  return value
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]+)\b/giu, "[REDACTED]")
    .trim()
    .slice(0, 240);
}

/**
 * 流式限长下载远程媒体字节：每一跳重定向均重新执行 URL 安全校验 + DNS 公网校验 + IP 固定连接。
 */
export async function downloadMediaBytes(input: {
  url: string;
  configuredBaseUrl: string;
  apiKey?: string;
  includeAuthHeader?: boolean;
  maxBytes: number;
  timeoutMs: number;
  signal?: AbortSignal;
  dnsLookup?: DnsLookupAllFn;
}): Promise<Uint8Array> {
  const configured = new URL(normalizeProviderBaseUrl(input.configuredBaseUrl));
  const configuredIsLoopback = isExplicitLoopbackHost(stripIpv6Brackets(configured.hostname));
  let currentUrl = assertSafeMediaDownloadUrl(input.url, configured.toString());

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    const sameLoopbackOrigin = configuredIsLoopback && currentUrl.origin === configured.origin;
    const pinned = await resolvePinnedAddresses(currentUrl, {
      allowLoopback: sameLoopbackOrigin,
      dnsLookup: input.dnsLookup,
    });
    const sendAuth = Boolean(input.includeAuthHeader && input.apiKey && redirectCount === 0 && currentUrl.origin === configured.origin);
    const response = await sendPinnedHttpRequest({
      url: currentUrl,
      pinned,
      method: "GET",
      headers: sendAuth ? { Authorization: `Bearer ${input.apiKey}` } : undefined,
      maxResponseBytes: input.maxBytes,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const rawLocation = response.headers.location;
      const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
      if (!location || redirectCount === MAX_REDIRECTS) {
        throw new Error("媒体下载重定向过多或缺少目标地址。");
      }
      const resolved = new URL(location, currentUrl).toString();
      currentUrl = assertSafeMediaDownloadUrl(resolved, configured.toString());
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`媒体文件下载失败（HTTP ${String(response.status)}）。`);
    }
    if (response.body.byteLength === 0) {
      throw new Error("下载的媒体内容为空。");
    }
    return new Uint8Array(response.body.buffer, response.body.byteOffset, response.body.byteLength);
  }
  throw new Error("媒体下载失败。");
}
