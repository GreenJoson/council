/**
 * @input  依赖：Tauri、SettingsStore、sidecar ready/数据库身份与动态 Actor Rust Store
 * @output 导出：迁移 ready + 身份门后的 Actor alias 内容/议题关闭/决策包接受/实施项、只读任务查询（list_tasks/get_task）、只读资产查询（list_assets 与 REST 同参同形分页 / get_asset）、设置和编排服务命令
 * @pos    React 进入 Rust 桌面能力的 IPC 边界，禁止 Rust 抢先建表或连接错误日志库
 *
 * ⚠️ 一旦本文件被更新，务必更新以上注释
 */
mod embedded_browser;
mod orchestration;
mod settings;
mod validation;

use council_core::{
    AcceptDecisionsInput, Asset, AssetKind, AssetTargetFilter, ClaimWorkItemInput, CloseTopicInput,
    CouncilError, CouncilRevisions, CouncilStore, CreateTopicInput, CreateWorkItemEntry,
    CreateWorkItemsInput, Decision, DecisionStatus, MessageKind, PaginatedAssets, PaginatedTopics,
    PostMessageInput, RecordDecisionInput, Topic, TopicDetail, UpdateWorkItemInput, WorkItem,
    WorkItemKind, WorkItemStatus,
};
use serde::{Deserialize, Serialize};
use settings::{DesktopSettings, SettingsStore};
use std::path::PathBuf;
use std::process::Child;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

const DATABASE_FILE_NAME: &str = "council.sqlite3";
const SQLITE_BUSY_TIMEOUT_MS: u64 = 5_000;
const SERVICE_PROBE_TTL: std::time::Duration = std::time::Duration::from_secs(10);

struct AppState {
    inner: Mutex<DesktopState>,
}

struct DesktopState {
    settings: SettingsStore,
    database_path: Option<PathBuf>,
    store: Option<CouncilStore>,
    /// 最近一次核对本地 Agent Service 身份通过的时刻；短窗口内免去每次 IPC 都同步建连探测。
    last_service_probe: Option<std::time::Instant>,
    /// 由 autostart 托管的本地 Agent 服务子进程；退出时随应用一并终止。
    service_child: Option<Child>,
    /// sidecar 日志所在目录；服务起不来时唯一能说清原因的地方。
    log_directory: Option<PathBuf>,
    /// 本次拉起 sidecar 前日志文件的长度：日志跨启动追加，只有这之后的错误才属于本次启动。
    service_log_offset: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStatus {
    revision: u64,
    revisions: DesktopStatusRevisions,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStatusRevisions {
    content: u64,
    orchestration: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OrchestrationConfig {
    base_url: String,
    autostart_configured: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OrchestrationHealth {
    base_url: String,
    reachable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OrchestrationStartResult {
    /// "spawned"：本次拉起；"alreadyRunning"：托管子进程仍在运行。
    status: &'static str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordDecisionCommand {
    topic_id: String,
    title: String,
    decision: String,
    rationale: String,
    alternatives: Vec<String>,
    status: DecisionStatus,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcceptDecisionsCommand {
    topic_id: String,
    decision_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateWorkItemCommandEntry {
    title: String,
    #[serde(default)]
    details: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateWorkItemsCommand {
    topic_id: String,
    decision_id: Option<String>,
    /// 给了就挂成子任务；决策锚点继承自父任务。
    parent_id: Option<String>,
    items: Vec<CreateWorkItemCommandEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateWorkItemCommand {
    topic_id: String,
    work_item_id: String,
    status: WorkItemStatus,
    status_note: Option<String>,
    fix_commit: Option<String>,
    expected_version: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimWorkItemCommand {
    topic_id: String,
    work_item_id: String,
    status_note: Option<String>,
    expected_version: u32,
}

/// 用户主目录；只用于判断日志库是否落在系统隐私保护范围内。
fn home_directory() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

impl DesktopState {
    /// 服务不可用时给出真正的原因，而不是笼统猜一个「还在迁移」。
    ///
    /// 只有本次拉起的 sidecar 已经退出，才转述它在本次启动之后写下的最后一条错误；
    /// 子进程还活着说明服务只是还没就绪或探测抖动（例如启动期间），这时引用日志
    /// 只会把某次任务失败当成「未就绪」的原因。日志指向打不开数据库、而日志库又在
    /// 隐私保护目录下时，直接说清楚这是系统授权问题——这条路径上没有任何提示，
    /// 排查一次要翻日志、比对路径、再想到重建会让 ad-hoc 签名失去既有授权。
    fn service_unavailable_reason(&mut self) -> String {
        let exited = self
            .service_child
            .as_mut()
            .is_some_and(|child| matches!(child.try_wait(), Ok(Some(_))));
        let last_error = match (
            exited,
            self.log_directory.as_deref(),
            self.service_log_offset,
        ) {
            (true, Some(directory), Some(offset)) => {
                orchestration::last_service_error(directory, offset)
            }
            _ => None,
        };
        let library = self.settings.snapshot().log_library;
        let blocked_by_privacy = match (&last_error, &library, home_directory()) {
            (Some(error), Some(path), Some(home)) => {
                error.contains("unable to open database file")
                    && orchestration::is_privacy_protected(path, &home)
            }
            _ => false,
        };
        if blocked_by_privacy {
            return "本地 Agent Service 无法打开日志库：该目录位于 macOS 隐私保护范围内，\
                    应用没有访问权限。请在「系统设置 → 隐私与安全性 → 文件与文件夹」中\
                    为 Council 开启对应权限，或用「重选日志库」把日志库移到保护范围之外。"
                .to_string();
        }
        match last_error {
            Some(error) => format!("本地 Agent Service 未就绪：{error}"),
            None => "本地 Agent Service 尚未就绪，请稍候重试。".to_string(),
        }
    }

    fn ensure_store(&mut self) -> Result<&mut CouncilStore, String> {
        let snapshot = self.settings.snapshot();
        let database_path = snapshot
            .log_library
            .ok_or_else(|| "请先设置 Council 日志库".to_string())?
            .join(DATABASE_FILE_NAME);
        let child_alive = self
            .service_child
            .as_mut()
            .is_none_or(|child| matches!(child.try_wait(), Ok(None)));
        if self.database_path.as_ref() == Some(&database_path)
            && self.store.is_some()
            && child_alive
            && self
                .last_service_probe
                .is_some_and(|checked| checked.elapsed() < SERVICE_PROBE_TTL)
        {
            return self
                .store
                .as_mut()
                .ok_or_else(|| "Council 数据库未初始化".to_string());
        }
        let endpoint = validation::loopback_http_base_url(&snapshot.orchestration_base_url)?;
        let ready = orchestration::probe_http_service(&endpoint).ok_or_else(|| {
            self.last_service_probe = None;
            self.service_unavailable_reason()
        })?;
        if let Some(store) = self.store.as_ref()
            && store.database_instance_id() != ready.database_instance_id
        {
            self.last_service_probe = None;
            return Err(
                "本地 Agent Service 与桌面内容 Store 的数据库实例身份不一致，已停止访问。"
                    .to_string(),
            );
        }
        if self.database_path.as_ref() != Some(&database_path) || self.store.is_none() {
            let store = open_database_for_service(database_path.clone(), &ready)?;
            self.database_path = Some(database_path);
            self.store = Some(store);
        }
        self.last_service_probe = Some(std::time::Instant::now());
        self.store
            .as_mut()
            .ok_or_else(|| "Council 数据库未初始化".to_string())
    }
}

fn with_store<T>(
    state: &tauri::State<'_, AppState>,
    operation: impl FnOnce(&mut CouncilStore) -> Result<T, CouncilError>,
) -> Result<T, String> {
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "桌面状态锁已损坏".to_string())?;
    operation(inner.ensure_store()?).map_err(|error| error.to_string())
}

fn open_database(database_path: PathBuf) -> Result<CouncilStore, String> {
    let store = CouncilStore::open(&database_path, SQLITE_BUSY_TIMEOUT_MS)
        .map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(&database_path, permissions)
            .map_err(|error| format!("无法保护 Council 数据库权限：{error}"))?;
    }
    Ok(store)
}

fn open_database_for_service(
    database_path: PathBuf,
    ready: &orchestration::ReadyService,
) -> Result<CouncilStore, String> {
    let store = open_database(database_path)?;
    if store.database_instance_id() != ready.database_instance_id {
        return Err(
            "本地 Agent Service 与桌面内容 Store 的数据库实例身份不一致，已停止打开。".to_string(),
        );
    }
    Ok(store)
}

fn emit_content_changed(app: &tauri::AppHandle, revisions: CouncilRevisions) {
    let _ = app.emit(
        "council://changed",
        serde_json::json!({
            "revision": revisions.total,
            "content": revisions.content,
            "orchestration": revisions.orchestration,
        }),
    );
}

#[tauri::command]
fn get_desktop_settings(state: tauri::State<'_, AppState>) -> Result<DesktopSettings, String> {
    state
        .inner
        .lock()
        .map_err(|_| "桌面状态锁已损坏".to_string())
        .map(|inner| inner.settings.snapshot())
}

#[tauri::command]
fn configure_log_library(
    path: PathBuf,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<DesktopSettings, String> {
    validation::directory(&path, "日志库")?;
    let database_path = path.join(DATABASE_FILE_NAME);
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "桌面状态锁已损坏".to_string())?;
    // 先确认旧服务空闲并停止，再改变设置；失败时保留原数据源和任务。
    let old_endpoint =
        validation::loopback_http_base_url(&inner.settings.snapshot().orchestration_base_url)?;
    if orchestration::probe_http_service(&old_endpoint).is_some() {
        let identity = inner
            .store
            .as_ref()
            .ok_or_else(|| "无法核对原服务身份，请先恢复当前日志库连接。".to_string())?
            .database_instance_id()
            .to_string();
        orchestration::stop_idle_service(&old_endpoint, &identity)?;
    }
    let settings = inner
        .settings
        .configure_log_library(path)
        .map_err(|error| error.to_string())?;
    inner.database_path = None;
    inner.store = None;
    inner.last_service_probe = None;
    inner.service_child = None;
    // 日志库决定 sidecar 的 SQLite 路径；切换后必须重启，避免 UI 与 Agent 写入不同库。
    start_managed_service(&mut inner, &app)?;
    let endpoint = validation::loopback_http_base_url(&settings.orchestration_base_url)?;
    let ready = orchestration::wait_for_http_service(&endpoint)?;
    let store = open_database_for_service(database_path.clone(), &ready)?;
    inner.database_path = Some(database_path);
    inner.store = Some(store);
    inner.last_service_probe = Some(std::time::Instant::now());
    Ok(settings)
}

#[tauri::command]
fn list_topics(
    project_path: Option<String>,
    limit: u32,
    offset: u32,
    state: tauri::State<'_, AppState>,
) -> Result<PaginatedTopics, String> {
    validation::page(limit)?;
    if let Some(path) = project_path.as_deref() {
        validation::directory(std::path::Path::new(path), "项目目录")?;
    }
    with_store(&state, |store| {
        store.list_topics(project_path.as_deref(), limit, offset)
    })
}

#[tauri::command]
fn get_topic(
    topic_id: String,
    message_limit: u32,
    message_offset: u32,
    state: tauri::State<'_, AppState>,
) -> Result<TopicDetail, String> {
    validation::identifier(&topic_id, "topic_", "topicId")?;
    validation::page(message_limit)?;
    with_store(&state, |store| {
        store.get_topic(&topic_id, message_limit, message_offset)
    })
}

/// 按项目列任务（议题派生项与直接任务都在内）。桌面任务视图只读，写入走 Node HTTP。
#[tauri::command]
fn list_tasks(
    project_path: String,
    status: Option<WorkItemStatus>,
    kind: Option<WorkItemKind>,
    state: tauri::State<'_, AppState>,
) -> Result<Vec<WorkItem>, String> {
    validation::directory(std::path::Path::new(&project_path), "项目目录")?;
    with_store(&state, |store| {
        store.list_tasks(&project_path, status, kind)
    })
}

/// 按 id 取单个任务，不要求挂议题；不存在时返回 null 交给界面处理。
#[tauri::command]
fn get_task(id: String, state: tauri::State<'_, AppState>) -> Result<Option<WorkItem>, String> {
    validation::identifier(&id, "work_item_", "id")?;
    with_store(&state, |store| store.get_task(&id))
}

/// 按项目分页列资产元数据（不含已删除），参数与返回同 REST GET /api/v1/assets（`unlinked` 只看未挂任何目标的资产）。
/// 字节、缩略图与写入只走 Node HTTP /api/v1/assets。
#[tauri::command]
fn list_assets(
    project_path: String,
    kind: Option<AssetKind>,
    target: Option<String>,
    unlinked: Option<bool>,
    limit: Option<u32>,
    offset: Option<u32>,
    state: tauri::State<'_, AppState>,
) -> Result<PaginatedAssets, String> {
    validation::directory(std::path::Path::new(&project_path), "项目目录")?;
    let limit = validation::asset_page(limit)?;
    let target = match target.as_deref() {
        Some(value) => Some(
            AssetTargetFilter::parse(value)
                .ok_or_else(|| "target 必须形如 work_item|message|decision:<id>".to_string())?,
        ),
        None => None,
    };
    with_store(&state, |store| {
        store.list_assets(
            &project_path,
            kind,
            target.as_ref(),
            unlinked.unwrap_or(false),
            limit,
            offset.unwrap_or(0),
        )
    })
}

/// 按 id 取资产元数据与链接；不存在或已删除返回 null。
#[tauri::command]
fn get_asset(id: String, state: tauri::State<'_, AppState>) -> Result<Option<Asset>, String> {
    validation::identifier(&id, "asset_", "id")?;
    with_store(&state, |store| store.get_asset(&id))
}

#[tauri::command]
fn create_topic(
    title: String,
    question: String,
    constraints: Vec<String>,
    project_path: Option<String>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Topic, String> {
    validation::non_blank(&title, validation::MAX_TITLE_CHARS, "title")?;
    validation::non_blank(&question, validation::MAX_QUESTION_CHARS, "question")?;
    validation::string_list(
        &constraints,
        validation::MAX_CONSTRAINT_COUNT,
        validation::MAX_CONSTRAINT_CHARS,
        "constraints",
    )?;
    if let Some(path) = project_path.as_deref() {
        validation::directory(std::path::Path::new(path), "项目目录")?;
    }
    let (topic, revisions) = with_store(&state, |store| {
        let topic = store.create_topic(CreateTopicInput {
            title,
            question,
            constraints,
            project_path,
            created_by_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((topic, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(topic)
}

#[tauri::command]
fn close_topic(
    topic_id: String,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Topic, String> {
    validation::identifier(&topic_id, "topic_", "topicId")?;
    let (topic, revisions) = with_store(&state, |store| {
        let topic = store.close_topic(CloseTopicInput {
            topic_id,
            actor_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((topic, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(topic)
}

#[tauri::command]
fn post_message(
    topic_id: String,
    kind: MessageKind,
    content: String,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<council_core::CouncilMessage, String> {
    validation::identifier(&topic_id, "topic_", "topicId")?;
    validation::non_blank(&content, validation::MAX_MESSAGE_CHARS, "content")?;
    let (message, revisions) = with_store(&state, |store| {
        let message = store.post_message(PostMessageInput {
            topic_id,
            actor_alias: "human".into(),
            kind,
            content,
            parent_message_id: None,
        })?;
        let revisions = store.get_revisions()?;
        Ok((message, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(message)
}

#[tauri::command]
fn record_decision(
    input: RecordDecisionCommand,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Decision, String> {
    validation::identifier(&input.topic_id, "topic_", "topicId")?;
    validation::non_blank(&input.title, validation::MAX_TITLE_CHARS, "title")?;
    validation::non_blank(&input.decision, validation::MAX_MESSAGE_CHARS, "decision")?;
    validation::non_blank(&input.rationale, validation::MAX_MESSAGE_CHARS, "rationale")?;
    validation::string_list(
        &input.alternatives,
        validation::MAX_ALTERNATIVE_COUNT,
        validation::MAX_CONSTRAINT_CHARS,
        "alternatives",
    )?;
    let (recorded, revisions) = with_store(&state, |store| {
        let recorded = store.record_decision(RecordDecisionInput {
            topic_id: input.topic_id,
            title: input.title,
            decision: input.decision,
            rationale: input.rationale,
            alternatives: input.alternatives,
            status: input.status,
            created_by_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((recorded, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(recorded)
}

#[tauri::command]
fn accept_decisions(
    input: AcceptDecisionsCommand,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Vec<Decision>, String> {
    validation::identifier(&input.topic_id, "topic_", "topicId")?;
    if input.decision_ids.is_empty() || input.decision_ids.len() > validation::MAX_DECISION_COUNT {
        return Err(format!(
            "decisionIds 数量必须在 1 到 {} 之间",
            validation::MAX_DECISION_COUNT
        ));
    }
    for decision_id in &input.decision_ids {
        validation::identifier(decision_id, "decision_", "decisionId")?;
    }
    let (accepted, revisions) = with_store(&state, |store| {
        let accepted = store.accept_decisions(AcceptDecisionsInput {
            topic_id: input.topic_id,
            decision_ids: input.decision_ids,
            actor_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((accepted, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(accepted)
}

#[tauri::command]
fn add_work_items(
    input: CreateWorkItemsCommand,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<Vec<WorkItem>, String> {
    validation::identifier(&input.topic_id, "topic_", "topicId")?;
    if let Some(decision_id) = input.decision_id.as_deref() {
        validation::identifier(decision_id, "decision_", "decisionId")?;
    }
    if let Some(parent_id) = input.parent_id.as_deref() {
        validation::identifier(parent_id, "work_item_", "parentId")?;
    }
    if input.items.is_empty() || input.items.len() > validation::MAX_WORK_ITEM_COUNT {
        return Err(format!(
            "items 数量必须在 1 到 {} 之间",
            validation::MAX_WORK_ITEM_COUNT
        ));
    }
    for item in &input.items {
        validation::non_blank(&item.title, validation::MAX_TITLE_CHARS, "items.title")?;
        if item.details.chars().count() > validation::MAX_WORK_ITEM_DETAILS_CHARS {
            return Err(format!(
                "items.details 不能超过 {} 个字符",
                validation::MAX_WORK_ITEM_DETAILS_CHARS
            ));
        }
    }
    let (items, revisions) = with_store(&state, |store| {
        let items = store.create_work_items(CreateWorkItemsInput {
            topic_id: input.topic_id,
            decision_id: input.decision_id,
            parent_id: input.parent_id,
            items: input
                .items
                .into_iter()
                .map(|item| CreateWorkItemEntry {
                    title: item.title,
                    details: item.details,
                })
                .collect(),
            actor_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((items, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(items)
}

#[tauri::command]
fn update_work_item(
    input: UpdateWorkItemCommand,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<WorkItem, String> {
    validation::identifier(&input.topic_id, "topic_", "topicId")?;
    validation::identifier(&input.work_item_id, "work_item_", "workItemId")?;
    if input.expected_version == 0 {
        return Err("expectedVersion 必须是正整数".into());
    }
    if let Some(note) = input.status_note.as_deref()
        && note.chars().count() > validation::MAX_WORK_ITEM_STATUS_NOTE_CHARS
    {
        return Err(format!(
            "statusNote 不能超过 {} 个字符",
            validation::MAX_WORK_ITEM_STATUS_NOTE_CHARS
        ));
    }
    let (item, revisions) = with_store(&state, |store| {
        let item = store.update_work_item(UpdateWorkItemInput {
            topic_id: input.topic_id,
            work_item_id: input.work_item_id,
            status: input.status,
            status_note: input.status_note,
            fix_commit: input.fix_commit,
            expected_version: input.expected_version,
            actor_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((item, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(item)
}

#[tauri::command]
fn claim_work_item(
    input: ClaimWorkItemCommand,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<WorkItem, String> {
    validation::identifier(&input.topic_id, "topic_", "topicId")?;
    validation::identifier(&input.work_item_id, "work_item_", "workItemId")?;
    if input.expected_version == 0 {
        return Err("expectedVersion 必须是正整数".into());
    }
    if let Some(note) = input.status_note.as_deref()
        && note.chars().count() > validation::MAX_WORK_ITEM_STATUS_NOTE_CHARS
    {
        return Err(format!(
            "statusNote 不能超过 {} 个字符",
            validation::MAX_WORK_ITEM_STATUS_NOTE_CHARS
        ));
    }
    let (item, revisions) = with_store(&state, |store| {
        let item = store.claim_work_item(ClaimWorkItemInput {
            topic_id: input.topic_id,
            work_item_id: input.work_item_id,
            status_note: input.status_note,
            expected_version: input.expected_version,
            actor_alias: "human".into(),
        })?;
        let revisions = store.get_revisions()?;
        Ok((item, revisions))
    })?;
    emit_content_changed(&app, revisions);
    Ok(item)
}

#[tauri::command]
fn get_status(state: tauri::State<'_, AppState>) -> Result<DesktopStatus, String> {
    let revisions = with_store(&state, |store| store.get_revisions())?;
    Ok(DesktopStatus {
        revision: revisions.total,
        revisions: DesktopStatusRevisions {
            content: revisions.content,
            orchestration: revisions.orchestration,
        },
    })
}

#[tauri::command]
fn select_project(
    path: PathBuf,
    state: tauri::State<'_, AppState>,
) -> Result<DesktopSettings, String> {
    state
        .inner
        .lock()
        .map_err(|_| "桌面状态锁已损坏".to_string())?
        .settings
        .select_project(path)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_orchestration_config(
    state: tauri::State<'_, AppState>,
) -> Result<OrchestrationConfig, String> {
    let snapshot = state
        .inner
        .lock()
        .map_err(|_| "桌面状态锁已损坏".to_string())?
        .settings
        .snapshot();
    validation::loopback_http_base_url(&snapshot.orchestration_base_url)?;
    Ok(OrchestrationConfig {
        base_url: snapshot.orchestration_base_url,
        autostart_configured: snapshot.log_library.is_some()
            || snapshot.orchestration_autostart.is_some(),
    })
}

#[tauri::command]
async fn check_orchestration_service(
    state: tauri::State<'_, AppState>,
) -> Result<OrchestrationHealth, String> {
    // 先取配置并立即释放锁，网络探测期间不得持有桌面状态锁。
    let (base_url, expected_database_instance_id) = {
        let inner = state
            .inner
            .lock()
            .map_err(|_| "桌面状态锁已损坏".to_string())?;
        (
            inner.settings.snapshot().orchestration_base_url,
            inner
                .store
                .as_ref()
                .map(|store| store.database_instance_id().to_string()),
        )
    };
    let endpoint = validation::loopback_http_base_url(&base_url)?;
    let ready =
        tauri::async_runtime::spawn_blocking(move || orchestration::probe_http_service(&endpoint))
            .await
            .map_err(|_| "本地 Agent 服务健康探测任务异常退出".to_string())?;
    let reachable = ready.is_some_and(|service| {
        expected_database_instance_id
            .as_deref()
            .is_none_or(|expected| expected == service.database_instance_id)
    });
    Ok(OrchestrationHealth {
        base_url,
        reachable,
    })
}

#[tauri::command]
fn start_managed_service(
    inner: &mut DesktopState,
    app: &tauri::AppHandle,
) -> Result<OrchestrationStartResult, String> {
    if let Some(child) = inner.service_child.as_mut() {
        match child.try_wait() {
            Ok(None) => {
                return Ok(OrchestrationStartResult {
                    status: "alreadyRunning",
                });
            }
            // 子进程已退出或状态不可读：清掉句柄后按新启动处理。
            _ => inner.service_child = None,
        }
    }
    let snapshot = inner.settings.snapshot();
    let endpoint = validation::loopback_http_base_url(&snapshot.orchestration_base_url)?;
    if let Some(ready) = orchestration::probe_http_service(&endpoint) {
        if inner
            .store
            .as_ref()
            .is_some_and(|store| store.database_instance_id() != ready.database_instance_id)
        {
            return Err("当前端口上的 Agent Service 使用了另一数据库实例，拒绝复用。".to_string());
        }
        return Ok(OrchestrationStartResult {
            status: "alreadyRunning",
        });
    }
    let autostart = if let Some(custom) = snapshot.orchestration_autostart {
        custom
    } else {
        let log_library = snapshot
            .log_library
            .as_deref()
            .ok_or_else(|| "请先设置 Council 日志库".to_string())?;
        orchestration::built_in_autostart(
            orchestration::bundled_service_binary()?,
            log_library,
            &endpoint,
        )?
    };
    let log_directory = app
        .path()
        .app_log_dir()
        .map_err(|error| format!("无法定位 Council 日志目录：{error}"))?;
    let log_path = orchestration::service_log_path(&log_directory);
    // 先记下当前长度再拉起：spawn 之后 sidecar 写入的内容才算本次启动的日志。
    inner.service_log_offset = Some(
        std::fs::metadata(&log_path)
            .map(|meta| meta.len())
            .unwrap_or(0),
    );
    let child = orchestration::spawn_service(&autostart, &log_path)?;
    inner.service_child = Some(child);
    Ok(OrchestrationStartResult { status: "spawned" })
}

#[tauri::command]
fn start_orchestration_service(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<OrchestrationStartResult, String> {
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "桌面状态锁已损坏".to_string())?;
    start_managed_service(&mut inner, &app)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let settings = SettingsStore::open(&config_dir)
                .map_err(|error| std::io::Error::other(error.to_string()))?;
            let mut desktop_state = DesktopState {
                settings,
                database_path: None,
                store: None,
                last_service_probe: None,
                service_child: None,
                log_directory: app.path().app_log_dir().ok(),
                service_log_offset: None,
            };
            if desktop_state.settings.snapshot().log_library.is_some() {
                // Node sidecar 是唯一 schema 迁移器；只有 ready 后 Rust 才能打开数据库。
                if start_managed_service(&mut desktop_state, app.handle()).is_ok() {
                    let snapshot = desktop_state.settings.snapshot();
                    if let Ok(endpoint) =
                        validation::loopback_http_base_url(&snapshot.orchestration_base_url)
                        && let Some(log_library) = snapshot.log_library
                    {
                        let database_path = log_library.join(DATABASE_FILE_NAME);
                        if let Ok(ready) = orchestration::wait_for_http_service(&endpoint)
                            && let Ok(store) =
                                open_database_for_service(database_path.clone(), &ready)
                        {
                            desktop_state.database_path = Some(database_path);
                            desktop_state.store = Some(store);
                            desktop_state.last_service_probe = Some(std::time::Instant::now());
                        }
                    }
                }
            }
            app.manage(AppState {
                inner: Mutex::new(desktop_state),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_desktop_settings,
            configure_log_library,
            select_project,
            list_topics,
            get_topic,
            list_tasks,
            get_task,
            list_assets,
            get_asset,
            create_topic,
            close_topic,
            post_message,
            record_decision,
            accept_decisions,
            add_work_items,
            update_work_item,
            claim_work_item,
            get_status,
            get_orchestration_config,
            check_orchestration_service,
            start_orchestration_service,
            embedded_browser::embedded_browser_open,
            embedded_browser::embedded_browser_set_bounds,
            embedded_browser::embedded_browser_hide_all,
            embedded_browser::embedded_browser_navigate,
            embedded_browser::embedded_browser_reload,
            embedded_browser::embedded_browser_go_back,
            embedded_browser::embedded_browser_eval,
            embedded_browser::embedded_browser_get_url,
            embedded_browser::embedded_browser_automate_publish
        ])
        .build(tauri::generate_context!())
        .expect("Council 桌面应用启动失败")
        // 后台服务自行管理活动任务和空闲退出；桌面只断开连接。
        .run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::{DesktopState, SettingsStore, open_database, open_database_for_service};
    use crate::orchestration::ReadyService;
    use rusqlite::Connection;
    use std::fs;
    use std::net::TcpListener;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::OnceLock;

    fn workspace_root() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .canonicalize()
            .expect("workspace root")
    }

    fn create_node_database(database_path: &Path) {
        static NODE_BUILD: OnceLock<()> = OnceLock::new();
        NODE_BUILD.get_or_init(|| {
            let root = workspace_root();
            if std::env::var_os("COUNCIL_NODE_BUILT").is_some()
                && root
                    .join("packages/mcp-server/dist/src/schema-migrator.js")
                    .is_file()
            {
                return;
            }
            let status = Command::new("npm")
                .args(["run", "build", "--prefix", "packages/mcp-server"])
                .current_dir(root)
                .status()
                .expect("build Node migrator");
            assert!(status.success(), "Node migrator build must succeed");
        });
        let status = Command::new("node")
            .arg("packages/mcp-server/scripts/create-rust-test-database.mjs")
            .arg("fresh")
            .arg(database_path)
            .current_dir(workspace_root())
            .status()
            .expect("run Node database generator");
        assert!(status.success(), "Node database generator must succeed");
    }

    #[test]
    fn refuses_rust_store_before_sidecar_reports_ready() {
        let root = tempfile::tempdir().expect("create temp root");
        let config = root.path().join("config");
        let log_library = root.path().join("logs");
        fs::create_dir_all(&log_library).expect("create log library");

        let mut settings = SettingsStore::open(&config).expect("open settings");
        settings
            .configure_log_library(log_library)
            .expect("configure log library");
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("reserve isolated port");
        let isolated_port = listener.local_addr().expect("isolated address").port();
        drop(listener);
        let settings_path = config.join("settings.json");
        let mut persisted: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(&settings_path).expect("read persisted settings"),
        )
        .expect("decode persisted settings");
        persisted["orchestrationBaseUrl"] =
            serde_json::Value::String(format!("http://127.0.0.1:{isolated_port}"));
        fs::write(
            &settings_path,
            serde_json::to_vec(&persisted).expect("encode isolated settings"),
        )
        .expect("write isolated settings");
        let settings = SettingsStore::open(&config).expect("reopen isolated settings");
        let mut state = DesktopState {
            settings,
            database_path: None,
            store: None,
            last_service_probe: None,
            service_child: None,
            log_directory: None,
            service_log_offset: None,
        };

        let error = match state.ensure_store() {
            Ok(_) => panic!("sidecar is not ready"),
            Err(error) => error,
        };
        assert!(error.contains("尚未就绪"));
        assert!(state.database_path.is_none());
        assert!(state.store.is_none());
    }

    #[test]
    fn rejects_ready_service_for_different_database_identity() {
        let root = tempfile::tempdir().expect("create temp root");
        let database_a = root.path().join("a.sqlite3");
        let database_b = root.path().join("b.sqlite3");
        for (path, instance_id) in [
            (&database_a, "00000000-0000-4000-8000-00000000000a"),
            (&database_b, "00000000-0000-4000-8000-00000000000b"),
        ] {
            create_node_database(path);
            let connection = Connection::open(path).expect("open fixture database");
            connection
                .execute(
                    "UPDATE council_identity SET instance_id = ?1 WHERE singleton = 1",
                    [instance_id],
                )
                .expect("set fixture identity");
        }
        let service_store = open_database(database_a).expect("open service database");
        let ready = ReadyService {
            database_instance_id: service_store.database_instance_id().to_string(),
        };
        let error = match open_database_for_service(database_b, &ready) {
            Ok(_) => panic!("different database identity must fail closed"),
            Err(error) => error,
        };
        assert!(error.contains("实例身份不一致"));
    }
}
