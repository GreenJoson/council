/*!
 * @input  依赖：Tauri 2 Child WebView（unstable）、主窗口 main 与前端传入的逻辑像素视口坐标
 * @output 导出：embedded_browser_open / set_bounds / hide_all / navigate / reload / go_back / eval 命令
 * @pos    桌面端右侧可收缩边栏的原生内嵌浏览器引擎：按创作者平台隔离持久化 macOS WKWebsiteDataStore，
 *         彻底绕开 iframe 的 X-Frame-Options 限制，让微信视频号/小红书/抖音/B站/快手扫码与创作直接在右侧栏完成
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */

use serde::Deserialize;
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Url, WebviewBuilder, WebviewUrl,
};

const EMBEDDED_PREFIX: &str = "embedded-browser-";

#[derive(Deserialize)]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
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

/// 计算 macOS 标准标题栏高度（窗口化约 28pt，全屏自动为 0），修正 wry Child WKWebView 相对父视图的纵向基准差，
/// 确保内嵌浏览器精准落在地址栏下方，既不遮挡地址栏也不在底部留空。
fn macos_titlebar_offset(app: &AppHandle) -> f64 {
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
            let diff = (outer.height as f64 - inner.height as f64).max(0.0);
            return (diff / scale).min(48.0);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    0.0
}

fn hide_other_embedded(app: &AppHandle, keep_label: Option<&str>) {
    for (label, webview) in app.webviews() {
        if label.starts_with(EMBEDDED_PREFIX) && Some(label.as_str()) != keep_label {
            let _ = webview.hide();
        }
    }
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
    let y_offset = macos_titlebar_offset(&app);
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

    let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed_url))
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15");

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
    let y_offset = macos_titlebar_offset(&app);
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
