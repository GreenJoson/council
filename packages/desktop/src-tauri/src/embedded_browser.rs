/*!
 * @input  依赖：Tauri 2 Child WebView（unstable）、主窗口 main 与前端传入的逻辑像素视口坐标/发布任务载荷
 * @output 导出：embedded_browser_open / set_bounds / hide_all / navigate / reload / go_back / eval /
 *         get_url / automate_publish 命令
 * @pos    桌面端右侧可收缩边栏的原生内嵌浏览器引擎：按创作者平台隔离持久化 macOS WKWebsiteDataStore，
 *         彻底绕开 iframe 的 X-Frame-Options 限制，并支持直接在右侧已登录页面内自动上传本地视频/图文、
 *         填表与保存草稿，绝不另起外部 Chrome 窗口
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, WebviewBuilder,
    WebviewUrl,
};

const EMBEDDED_PREFIX: &str = "embedded-browser-";
const AUTO_RES_PREFIX: &str = "__COUNCIL_AUTO_RES__:";
const MAX_UPLOAD_FILE_BYTES: u64 = 512 * 1024 * 1024;
/// 1.5 MiB（3 的整数倍，base64 分片无填充错位，单次 JS 解码仅约 2~4ms）。
const UPLOAD_CHUNK_BYTES: usize = 1_572_864;

static CALL_SEQ: AtomicU64 = AtomicU64::new(1);

fn pending_callbacks() -> &'static Mutex<HashMap<String, mpsc::Sender<String>>> {
    static MAP: OnceLock<Mutex<HashMap<String, mpsc::Sender<String>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn register_callback(call_id: &str) -> mpsc::Receiver<String> {
    let (tx, rx) = mpsc::channel();
    if let Ok(mut map) = pending_callbacks().lock() {
        map.insert(call_id.to_string(), tx);
    }
    rx
}

fn unregister_callback(call_id: &str) {
    if let Ok(mut map) = pending_callbacks().lock() {
        map.remove(call_id);
    }
}

fn dispatch_title_callback(title: &str) {
    let Some(rest) = title.strip_prefix(AUTO_RES_PREFIX) else {
        return;
    };
    let Some((call_id, json_payload)) = rest.split_once(':') else {
        return;
    };
    let sender = pending_callbacks()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(call_id));
    if let Some(tx) = sender {
        let _ = tx.send(json_payload.to_string());
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub viewport_height: Option<f64>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct EmbeddedBrowserUrlEvent {
    platform_id: String,
    url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedMediaFile {
    pub path: String,
    pub name: String,
    pub mime_type: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedPublishPayload {
    pub platform_id: String,
    pub platform_name: String,
    pub mode: String,
    pub submit_mode: String,
    pub target_url: String,
    pub login_url_hints: Vec<String>,
    pub media_files: Vec<EmbeddedMediaFile>,
    pub title: String,
    #[serde(default)]
    pub short_title: Option<String>,
    pub description: String,
    pub tags: Vec<String>,
    #[serde(default)]
    pub collection_hint: Option<String>,
    #[serde(default)]
    pub title_max_chars: Option<usize>,
    #[serde(default)]
    pub short_title_max_chars: Option<usize>,
    pub description_max_chars: usize,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedPublishResult {
    pub status: String,
    pub url: String,
    pub uploaded_files: usize,
    pub filled_fields: Vec<String>,
    pub message: String,
}

fn sanitize_platform_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 32 {
        return Err("平台标识无效。".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err("平台标识只允许小写字母、数字和连字符。".to_string());
    }
    Ok(trimmed.to_string())
}

fn label_for(platform_id: &str) -> String {
    format!("{EMBEDDED_PREFIX}{platform_id}")
}

/// 为每个创作者平台生成稳定的 16 字节 macOS WKWebsiteDataStore 标识，使登录态跨重启持久保留。
fn data_store_id_for(platform_id: &str) -> [u8; 16] {
    match platform_id {
        "weixin-channels" => *b"council-wx-ch-01",
        "xiaohongshu" => *b"council-xhs---02",
        "douyin" => *b"council-dy----03",
        "bilibili" => *b"council-bili--04",
        "kuaishou" => *b"council-ks----05",
        _ => *b"council-web---00",
    }
}

fn parse_http_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|_| "请输入有效的网页地址（以 https:// 或 http:// 开头）。".to_string())?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        _ => Err("内嵌浏览器仅允许访问 http 或 https 网页。".to_string()),
    }
}

fn clamp_bounds(bounds: &BrowserBounds, y_offset: f64) -> Rect {
    let safe_x = if bounds.x.is_finite() {
        bounds.x.max(0.0)
    } else {
        0.0
    };
    let safe_y = if bounds.y.is_finite() {
        (bounds.y + y_offset).max(0.0)
    } else {
        y_offset.max(0.0)
    };
    let safe_w = if bounds.width.is_finite() {
        bounds.width.max(120.0)
    } else {
        420.0
    };
    let safe_h = if bounds.height.is_finite() {
        bounds.height.max(120.0)
    } else {
        600.0
    };
    Rect {
        position: LogicalPosition::new(safe_x, safe_y).into(),
        size: LogicalSize::new(safe_w, safe_h).into(),
    }
}

/// 计算 macOS 下父视图高度与主 WebView 内容视口高度的纵向差值，修正 Child WKWebView 基准偏移。
fn macos_y_offset(app: &AppHandle, bounds: &BrowserBounds) -> f64 {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_window("main")
            && let (Ok(outer), Ok(inner), Ok(scale)) = (
                window.outer_size(),
                window.inner_size(),
                window.scale_factor(),
            )
        {
            let scale = if scale.is_finite() && scale > 0.0 {
                scale
            } else {
                1.0
            };
            let inner_h = inner.height as f64 / scale;
            if let Some(vh) = bounds.viewport_height
                && vh.is_finite()
                && vh > 100.0
                && inner_h > vh + 1.0
            {
                return (inner_h - vh).clamp(0.0, 64.0);
            }
            let diff = (outer.height as f64 - inner.height as f64).max(0.0);
            return (diff / scale).clamp(0.0, 48.0);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, bounds);
    0.0
}

fn hide_other_embedded(app: &AppHandle, keep_label: Option<&str>) {
    for (label, webview) in app.webviews() {
        if label.starts_with(EMBEDDED_PREFIX) && Some(label.as_str()) != keep_label {
            let _ = webview.hide();
        }
    }
}

/// 轻量标准 Base64 编码器（无额外依赖，避免修改 Cargo.lock）。
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn url_matches_target(current: &str, target: &str) -> bool {
    let Ok(cur) = Url::parse(current) else {
        return false;
    };
    let Ok(tgt) = Url::parse(target) else {
        return false;
    };
    if cur.host_str() != tgt.host_str() {
        return false;
    }
    let cur_path = cur.path().trim_end_matches('/');
    let tgt_path = tgt.path().trim_end_matches('/');
    cur_path == tgt_path || cur_path.starts_with(tgt_path)
}

fn url_looks_like_login(current: &str, hints: &[String]) -> bool {
    let lower = current.to_ascii_lowercase();
    hints.iter().any(|hint| {
        let h = hint.trim().to_ascii_lowercase();
        !h.is_empty() && lower.contains(&h)
    })
}

fn stream_files_into_webview(
    webview: &tauri::Webview,
    files: &[EmbeddedMediaFile],
) -> Result<(), String> {
    webview
        .eval("window.__councilUploadState = { files: [], current: null };")
        .map_err(|e| format!("初始化右侧浏览器素材通道失败：{e}"))?;

    for file in files {
        let path = Path::new(&file.path);
        let meta = std::fs::metadata(path)
            .map_err(|e| format!("读取本地素材失败（{}）：{e}", file.name))?;
        if !meta.is_file() {
            return Err(format!("本地素材不是有效文件：{}", file.name));
        }
        if meta.len() > MAX_UPLOAD_FILE_BYTES {
            return Err(format!(
                "素材「{}」超过 512MB 内嵌注入上限，请直接拖入右侧浏览器上传。",
                file.name
            ));
        }

        let name_json =
            serde_json::to_string(&file.name).map_err(|e| format!("序列化文件名失败：{e}"))?;
        let mime_json =
            serde_json::to_string(&file.mime_type).map_err(|e| format!("序列化 MIME 失败：{e}"))?;

        webview
            .eval(format!(
                "window.__councilUploadState.current = {{ name: {name_json}, mime: {mime_json}, chunks: [] }};"
            ))
            .map_err(|e| format!("准备注入素材失败：{e}"))?;

        let fh = File::open(path).map_err(|e| format!("打开素材失败（{}）：{e}", file.name))?;
        let mut reader = BufReader::new(fh);
        let mut buf = vec![0u8; UPLOAD_CHUNK_BYTES];
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|e| format!("读取素材分片失败（{}）：{e}", file.name))?;
            if n == 0 {
                break;
            }
            let b64 = encode_base64(&buf[..n]);
            let script = format!(
                "(() => {{ const s = atob(\"{b64}\"); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); window.__councilUploadState.current.chunks.push(a); }})();"
            );
            webview
                .eval(script)
                .map_err(|e| format!("注入素材分片失败（{}）：{e}", file.name))?;
        }

        webview
            .eval(
                "(() => { const c = window.__councilUploadState.current; if (c) { window.__councilUploadState.files.push({ name: c.name, mime: c.mime, blob: new Blob(c.chunks, { type: c.mime }) }); c.chunks = []; } window.__councilUploadState.current = null; })();",
            )
            .map_err(|e| format!("组装素材 Blob 失败（{}）：{e}", file.name))?;
    }

    Ok(())
}

fn build_automation_script(
    call_id: &str,
    payload: &EmbeddedPublishPayload,
) -> Result<String, String> {
    let config_json = serde_json::to_string(&serde_json::json!({
        "callId": call_id,
        "prefix": AUTO_RES_PREFIX,
        "platformId": payload.platform_id,
        "platformName": payload.platform_name,
        "mode": payload.mode,
        "submitMode": payload.submit_mode,
        "loginUrlHints": payload.login_url_hints,
        "title": payload.title,
        "shortTitle": payload.short_title.clone().unwrap_or_default(),
        "description": payload.description,
        "tags": payload.tags,
        "collectionHint": payload.collection_hint.clone().unwrap_or_default(),
        "titleMaxChars": payload.title_max_chars,
        "shortTitleMaxChars": payload.short_title_max_chars,
        "descriptionMaxChars": payload.description_max_chars,
    }))
    .map_err(|e| format!("序列化发布配置失败：{e}"))?;

    Ok(format!(
        r###"(async () => {{
  const cfg = {config_json};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function report(res) {{
    try {{
      window.__councilUploadState = null;
      const prev = document.title || "";
      const marker = cfg.prefix + cfg.callId + ":" + JSON.stringify(res);
      document.title = marker;
      setTimeout(() => {{
        if (document.title === marker) document.title = prev;
      }}, 80);
    }} catch {{}}
  }}

  try {{
    const currentUrl = String(window.location.href || "");
    const lowerUrl = currentUrl.toLowerCase();
    const isLogin = (cfg.loginUrlHints || []).some((h) => h && lowerUrl.includes(String(h).toLowerCase()));
    if (isLogin) {{
      report({{
        status: "needs_login",
        url: currentUrl,
        uploadedFiles: 0,
        filledFields: [],
        message: cfg.platformName + " 当前未登录，请直接在右侧浏览器中扫码登录，登录完成后再点一次「执行」。",
      }});
      return;
    }}

    function walkRoots(root, visitor) {{
      if (!root) return;
      visitor(root);
      let all = [];
      try {{ all = root.querySelectorAll("*"); }} catch {{ return; }}
      for (const el of all) {{
        if (el.shadowRoot) {{
          walkRoots(el.shadowRoot, visitor);
        }}
        if (el.tagName === "IFRAME") {{
          try {{
            if (el.contentDocument) {{
              walkRoots(el.contentDocument, visitor);
            }}
          }} catch {{}}
        }}
      }}
    }}

    function queryAllDeep(selector) {{
      const out = [];
      walkRoots(document, (root) => {{
        try {{
          for (const el of root.querySelectorAll(selector)) out.push(el);
        }} catch {{}}
      }});
      return out;
    }}

    function isVisible(el) {{
      try {{
        const rect = el.getBoundingClientRect();
        return rect.width > 8 && rect.height > 8;
      }} catch {{
        return false;
      }}
    }}

    function pickFileInput(hints) {{
      const inputs = queryAllDeep("input[type='file']");
      if (inputs.length === 0) return null;
      for (const hint of hints) {{
        const low = String(hint).toLowerCase();
        const hit = inputs.find((inp) => {{
          const accept = (inp.getAttribute("accept") || "").toLowerCase();
          const cls = (inp.getAttribute("class") || "").toLowerCase();
          const name = (inp.getAttribute("name") || "").toLowerCase();
          return accept.includes(low) || cls.includes(low) || name.includes(low);
        }});
        if (hit) return hit;
      }}
      return inputs[0];
    }}

    function attachFilesToInput(input, stagedFiles) {{
      const win = input.ownerDocument?.defaultView || window;
      const FileCtor = win.File || File;
      const DataTransferCtor = win.DataTransfer || DataTransfer;
      const EventCtor = win.Event || Event;
      const dt = new DataTransferCtor();
      for (const f of stagedFiles) {{
        dt.items.add(new FileCtor([f.blob], f.name, {{ type: f.mime, lastModified: Date.now() }}));
      }}
      input.files = dt.files;
      if (input._valueTracker && typeof input._valueTracker.setValue === "function") {{
        input._valueTracker.setValue("");
      }}
      input.dispatchEvent(new EventCtor("input", {{ bubbles: true, composed: true }}));
      input.dispatchEvent(new EventCtor("change", {{ bubbles: true, composed: true }}));
      return input.files ? input.files.length : stagedFiles.length;
    }}

    function fillField(selectors, text) {{
      if (!text || !text.trim()) return false;
      let target = null;
      for (const sel of selectors) {{
        const matches = queryAllDeep(sel);
        const visible = matches.find(isVisible);
        if (visible) {{ target = visible; break; }}
      }}
      if (!target) return false;
      const doc = target.ownerDocument || document;
      const win = doc.defaultView || window;
      target.scrollIntoView({{ block: "center" }});
      target.focus();

      if (target.isContentEditable || target.getAttribute("contenteditable") === "true") {{
        try {{
          const sel = win.getSelection ? win.getSelection() : window.getSelection();
          if (sel) {{
            const range = doc.createRange();
            range.selectNodeContents(target);
            sel.removeAllRanges();
            sel.addRange(range);
          }}
        }} catch {{}}
        let ok = false;
        try {{ ok = doc.execCommand("insertText", false, text); }} catch {{}}
        const after = (target.innerText || target.textContent || "").trim();
        if (!ok || !after) {{
          target.textContent = text;
          const InputEv = win.InputEvent || win.Event || Event;
          target.dispatchEvent(new InputEv("input", {{ bubbles: true, composed: true, inputType: "insertText", data: text }}));
        }}
        target.dispatchEvent(new (win.Event || Event)("change", {{ bubbles: true, composed: true }}));
        return ((target.innerText || target.textContent || "").trim().length > 0);
      }}

      const isTextarea = target.tagName === "TEXTAREA";
      const proto = isTextarea
        ? (win.HTMLTextAreaElement || HTMLTextAreaElement).prototype
        : (win.HTMLInputElement || HTMLInputElement).prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, text);
      else target.value = text;
      if (target._valueTracker && typeof target._valueTracker.setValue === "function") {{
        target._valueTracker.setValue("");
      }}
      const InputEv = win.InputEvent || win.Event || Event;
      target.dispatchEvent(new InputEv("input", {{ bubbles: true, composed: true, inputType: "insertText", data: text }}));
      target.dispatchEvent(new (win.Event || Event)("change", {{ bubbles: true, composed: true }}));
      return String(target.value || "").trim().length > 0;
    }}

    function clickButtonByLabels(labels) {{
      const nodes = queryAllDeep("button, [role='button']");
      for (const el of nodes) {{
        if (!isVisible(el)) continue;
        const txt = (el.innerText || el.textContent || "").replace(/\s+/g, "").trim();
        if (labels.some((label) => txt === label || txt.includes(label))) {{
          el.click();
          return true;
        }}
      }}
      return false;
    }}

    const SELECTORS = {{
      "weixin-channels": {{
        fileHint: ["video", "image"],
        titleSelectors: [],
        shortTitleSelectors: [
          "input[placeholder*='短标题']",
          "input[placeholder*='6-16']",
          "input[placeholder*='获得更多流量']",
          "input[placeholder*='填写标题']",
        ],
        descriptionSelectors: [
          "[data-placeholder*='添加描述']",
          ".input-editor[contenteditable='true']",
          "[contenteditable='true'][placeholder*='描述']",
          "textarea[placeholder*='描述']",
          "[contenteditable='true']",
        ],
        draftButtonLabels: ["保存草稿"],
      }},
      "xiaohongshu": {{
        fileHint: ["image", "video", "upload-input"],
        titleSelectors: [
          "input[placeholder*='填写标题']",
          "input[placeholder*='标题']",
          "input.d-text",
        ],
        shortTitleSelectors: [],
        descriptionSelectors: [
          "#post-textarea",
          "[data-placeholder*='正文']",
          ".ql-editor[contenteditable='true']",
          "[contenteditable='true']",
          "textarea[placeholder*='正文']",
        ],
        draftButtonLabels: ["暂存离开", "存草稿"],
      }},
      "douyin": {{
        fileHint: ["video", "image"],
        titleSelectors: [
          "input[placeholder*='作品标题']",
          "input[placeholder*='填写作品标题']",
          "input[placeholder*='标题']",
        ],
        shortTitleSelectors: [],
        descriptionSelectors: [
          "[data-placeholder*='作品简介']",
          "[data-placeholder*='添加作品简介']",
          ".zone-container[contenteditable='true']",
          "[contenteditable='true']",
          "textarea",
        ],
        draftButtonLabels: ["存草稿", "保存草稿"],
      }},
      "bilibili": {{
        fileHint: ["video"],
        titleSelectors: [
          "input[placeholder*='请输入稿件标题']",
          "input[placeholder*='标题']",
        ],
        shortTitleSelectors: [],
        descriptionSelectors: [
          "textarea[placeholder*='简介']",
          ".ql-editor[contenteditable='true']",
          "[contenteditable='true']",
        ],
        draftButtonLabels: ["存草稿", "保存草稿"],
      }},
      "kuaishou": {{
        fileHint: ["video", "image"],
        titleSelectors: ["input[placeholder*='标题']"],
        shortTitleSelectors: [],
        descriptionSelectors: [
          "[placeholder*='作品描述']",
          "[data-placeholder*='描述']",
          "[contenteditable='true']",
          "textarea",
        ],
        draftButtonLabels: ["存草稿", "保存草稿"],
      }},
    }};

    const spec = SELECTORS[cfg.platformId] || SELECTORS["weixin-channels"];
    const staged = window.__councilUploadState?.files || [];
    const fileHints = cfg.mode === "video" ? ["video", ...spec.fileHint] : ["image", ...spec.fileHint];

    let uploadedFiles = 0;
    if (staged.length > 0) {{
      const uploadDeadline = Date.now() + 8000;
      while (Date.now() < uploadDeadline) {{
        const inp = pickFileInput(fileHints);
        if (inp) {{
          uploadedFiles = attachFilesToInput(inp, staged);
          break;
        }}
        await sleep(400);
      }}
    }}
    window.__councilUploadState = null;

    // 注入素材后稍等片刻让创作者 SPA 展开或刷新编辑表单
    await sleep(uploadedFiles > 0 ? 1800 : 400);

    const cleanTags = (cfg.tags || [])
      .map((t) => String(t).trim().replace(/^#+/u, ""))
      .filter(Boolean)
      .map((t) => "#" + t);
    const descBase = String(cfg.description || "").trim();
    const descSuffix = cleanTags.length > 0 ? "\n\n" + cleanTags.join(" ") : "";
    let descFull = (descBase + descSuffix).trim();
    if (cfg.descriptionMaxChars && descFull.length > cfg.descriptionMaxChars) {{
      descFull = descFull.slice(0, cfg.descriptionMaxChars);
    }}

    const filledFields = [];
    let triedTitle = !(spec.titleSelectors.length > 0 && String(cfg.title || "").trim());
    let triedShortTitle = !(spec.shortTitleSelectors.length > 0 && String(cfg.shortTitle || "").trim());
    let triedDesc = !descFull;

    const fillDeadline = Date.now() + 8000;
    while (Date.now() < fillDeadline) {{
      if (!triedTitle) {{
        const v = cfg.titleMaxChars ? String(cfg.title).trim().slice(0, cfg.titleMaxChars) : String(cfg.title).trim();
        if (fillField(spec.titleSelectors, v)) {{
          filledFields.push("标题");
          triedTitle = true;
        }}
      }}
      if (!triedShortTitle) {{
        const v = cfg.shortTitleMaxChars ? String(cfg.shortTitle).trim().slice(0, cfg.shortTitleMaxChars) : String(cfg.shortTitle).trim();
        if (fillField(spec.shortTitleSelectors, v)) {{
          filledFields.push("短标题");
          triedShortTitle = true;
        }}
      }}
      if (!triedDesc) {{
        if (fillField(spec.descriptionSelectors, descFull)) {{
          filledFields.push("描述与话题");
          triedDesc = true;
        }}
      }}
      if (triedTitle && triedShortTitle && triedDesc) break;
      await sleep(500);
    }}

    if (cfg.submitMode === "save_draft" && uploadedFiles > 0 && filledFields.length > 0) {{
      await sleep(600);
      if (clickButtonByLabels(spec.draftButtonLabels)) {{
        report({{
          status: "draft_saved",
          url: String(window.location.href || ""),
          uploadedFiles,
          filledFields,
          message: "已在右侧 " + cfg.platformName + " 页面上传 " + uploadedFiles + " 个素材、填入（" + filledFields.join(" / ") + "）并点击保存草稿。",
        }});
        return;
      }}
    }}

    const parts = [];
    if (uploadedFiles > 0) parts.push("已上传 " + uploadedFiles + " 个素材");
    else parts.push("未自动定位到上传控件（请直接在右侧页面点击「+」选择或拖入素材）");
    if (filledFields.length > 0) parts.push("已自动填入：" + filledFields.join("、"));
    if (cfg.collectionHint && String(cfg.collectionHint).trim()) {{
      parts.push("建议合集/备注：" + String(cfg.collectionHint).trim());
    }}

    report({{
      status: "ready_to_publish",
      url: String(window.location.href || ""),
      uploadedFiles,
      filledFields,
      message: cfg.platformName + "（右侧内置浏览器）" + parts.join("；") + "。已停在发表前，请核对封面/合集后点击发表。",
    }});
  }} catch (err) {{
    report({{
      status: "failed",
      url: String(window.location.href || ""),
      uploadedFiles: 0,
      filledFields: [],
      message: "右侧内置浏览器自动填表失败：" + (err && err.message ? err.message : String(err)),
    }});
  }}
}})();"###
    ))
}

#[tauri::command]
pub fn embedded_browser_open(
    app: AppHandle,
    platform_id: String,
    url: String,
    navigate: bool,
    bounds: BrowserBounds,
) -> Result<(), String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let parsed_url = parse_http_url(&url)?;
    let label = label_for(&pid);
    let y_offset = macos_y_offset(&app, &bounds);
    let rect = clamp_bounds(&bounds, y_offset);

    hide_other_embedded(&app, Some(&label));

    if let Some(existing) = app.get_webview(&label) {
        existing
            .set_bounds(rect)
            .map_err(|e| format!("调整内嵌浏览器位置失败：{e}"))?;
        if navigate {
            existing
                .navigate(parsed_url)
                .map_err(|e| format!("导航失败：{e}"))?;
        }
        existing
            .show()
            .map_err(|e| format!("显示内嵌浏览器失败：{e}"))?;
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "主窗口不可用，无法打开内嵌浏览器。".to_string())?;

    let app_for_load = app.clone();
    let pid_for_load = pid.clone();
    let app_for_new_win = app.clone();
    let label_for_new_win = label.clone();

    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed_url))
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")
        .accept_first_mouse(true)
        .enable_clipboard_access()
        .on_document_title_changed(|_webview, title| {
            dispatch_title_callback(&title);
        })
        .on_page_load(move |_webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let _ = app_for_load.emit(
                    "embedded-browser-url",
                    EmbeddedBrowserUrlEvent {
                        platform_id: pid_for_load.clone(),
                        url: payload.url().to_string(),
                    },
                );
            }
        })
        .on_new_window(move |target_url, _features| {
            if matches!(target_url.scheme(), "http" | "https")
                && let Some(wv) = app_for_new_win.get_webview(&label_for_new_win)
            {
                let _ = wv.navigate(target_url);
            }
            NewWindowResponse::Deny
        });

    #[cfg(target_os = "macos")]
    {
        builder = builder.data_store_identifier(data_store_id_for(&pid));
    }

    let pos = LogicalPosition::new(bounds.x.max(0.0), (bounds.y + y_offset).max(0.0));
    let size = LogicalSize::new(bounds.width.max(120.0), bounds.height.max(120.0));

    let webview = window
        .add_child(builder, pos, size)
        .map_err(|e| format!("创建右侧内嵌浏览器失败：{e}"))?;
    let _ = webview.show();
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_set_bounds(
    app: AppHandle,
    platform_id: String,
    bounds: BrowserBounds,
) -> Result<(), String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let label = label_for(&pid);
    let y_offset = macos_y_offset(&app, &bounds);
    if let Some(webview) = app.get_webview(&label) {
        webview
            .set_bounds(clamp_bounds(&bounds, y_offset))
            .map_err(|e| format!("调整内嵌浏览器尺寸失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_hide_all(app: AppHandle) -> Result<(), String> {
    hide_other_embedded(&app, None);
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_navigate(
    app: AppHandle,
    platform_id: String,
    url: String,
) -> Result<(), String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let parsed_url = parse_http_url(&url)?;
    let label = label_for(&pid);
    if let Some(webview) = app.get_webview(&label) {
        webview
            .navigate(parsed_url)
            .map_err(|e| format!("导航失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_reload(app: AppHandle, platform_id: String) -> Result<(), String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let label = label_for(&pid);
    if let Some(webview) = app.get_webview(&label) {
        webview
            .eval("window.location.reload()")
            .map_err(|e| format!("刷新页面失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_go_back(app: AppHandle, platform_id: String) -> Result<(), String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let label = label_for(&pid);
    if let Some(webview) = app.get_webview(&label) {
        webview
            .eval("window.history.back()")
            .map_err(|e| format!("返回上一页失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_eval(
    app: AppHandle,
    platform_id: String,
    script: String,
) -> Result<(), String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let label = label_for(&pid);
    if let Some(webview) = app.get_webview(&label) {
        webview
            .eval(script)
            .map_err(|e| format!("在右侧浏览器执行脚本失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn embedded_browser_get_url(
    app: AppHandle,
    platform_id: String,
) -> Result<Option<String>, String> {
    let pid = sanitize_platform_id(&platform_id)?;
    let label = label_for(&pid);
    let Some(webview) = app.get_webview(&label) else {
        return Ok(None);
    };
    let url = webview
        .url()
        .map_err(|e| format!("读取右侧浏览器地址失败：{e}"))?;
    Ok(Some(url.to_string()))
}

#[tauri::command]
pub async fn embedded_browser_automate_publish(
    app: AppHandle,
    payload: EmbeddedPublishPayload,
) -> Result<EmbeddedPublishResult, String> {
    let pid = sanitize_platform_id(&payload.platform_id)?;
    let target_url = parse_http_url(&payload.target_url)?;
    let label = label_for(&pid);

    tauri::async_runtime::spawn_blocking(move || {
        // 等待前端打开右侧边栏并完成子 WebView 挂载（最多 3 秒）
        let mount_deadline = Instant::now() + Duration::from_secs(3);
        let webview = loop {
            if let Some(wv) = app.get_webview(&label) {
                break wv;
            }
            if Instant::now() >= mount_deadline {
                return Err(format!(
                    "右侧 {} 浏览器尚未就绪，请先展开右侧边栏并切到对应平台后重试。",
                    payload.platform_name
                ));
            }
            std::thread::sleep(Duration::from_millis(120));
        };

        hide_other_embedded(&app, Some(&label));
        let _ = webview.show();

        // 若当前已经在目标发布页，直接原地上传填表，不刷新也不跳转
        let current_url = webview
            .url()
            .map(|u| u.to_string())
            .unwrap_or_default();

        if !url_matches_target(&current_url, target_url.as_str()) {
            // 若当前停在登录页，先直接提示在右侧扫码登录，避免强跳打断扫码二维码
            if url_looks_like_login(&current_url, &payload.login_url_hints) {
                return Ok(EmbeddedPublishResult {
                    status: "needs_login".to_string(),
                    url: current_url,
                    uploaded_files: 0,
                    filled_fields: Vec::new(),
                    message: format!(
                        "{} 当前停在登录页，请先直接在右侧浏览器中扫码登录，登录完成后再点一次「执行」。",
                        payload.platform_name
                    ),
                });
            }
            webview
                .navigate(target_url.clone())
                .map_err(|e| format!("右侧浏览器跳转到发布页失败：{e}"))?;

            // 等待页面导航稳定（最多 6 秒）
            let nav_deadline = Instant::now() + Duration::from_secs(6);
            while Instant::now() < nav_deadline {
                std::thread::sleep(Duration::from_millis(350));
                if let Ok(u) = webview.url() {
                    let s = u.to_string();
                    if url_looks_like_login(&s, &payload.login_url_hints) {
                        return Ok(EmbeddedPublishResult {
                            status: "needs_login".to_string(),
                            url: s,
                            uploaded_files: 0,
                            filled_fields: Vec::new(),
                            message: format!(
                                "{} 当前未登录，请直接在右侧浏览器中扫码登录，登录完成后再点一次「执行」。",
                                payload.platform_name
                            ),
                        });
                    }
                    if url_matches_target(&s, target_url.as_str()) {
                        std::thread::sleep(Duration::from_millis(900));
                        break;
                    }
                }
            }
        }

        // 流式注入本地素材字节到 WKWebView 内存（分片 1.5MB，零 CORS/CSP 限制）
        stream_files_into_webview(&webview, &payload.media_files)?;

        let call_id = format!("c{}", CALL_SEQ.fetch_add(1, Ordering::Relaxed));
        let rx = register_callback(&call_id);
        let script = build_automation_script(&call_id, &payload)?;
        if let Err(e) = webview.eval(script) {
            unregister_callback(&call_id);
            return Err(format!("在右侧浏览器执行上传填表脚本失败：{e}"));
        }

        let raw_json = match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(data) => data,
            Err(_) => {
                unregister_callback(&call_id);
                let fallback_url = webview.url().map(|u| u.to_string()).unwrap_or(current_url);
                return Ok(EmbeddedPublishResult {
                    status: "ready_to_publish".to_string(),
                    url: fallback_url,
                    uploaded_files: 0,
                    filled_fields: Vec::new(),
                    message: format!(
                        "已向右侧 {} 浏览器下发上传与填表指令（页面响应较慢），请在右侧页面核对素材与文案。",
                        payload.platform_name
                    ),
                });
            }
        };

        serde_json::from_str::<EmbeddedPublishResult>(&raw_json)
            .map_err(|e| format!("解析右侧浏览器执行结果失败：{e}"))
    })
    .await
    .map_err(|e| format!("右侧浏览器发布任务线程异常：{e}"))?
}
