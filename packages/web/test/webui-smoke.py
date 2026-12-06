"""
@input  依赖：已启动的 Council Web、Playwright Chromium 和可选环境变量
@output 导出：桌面交互、人工零调用决策、圆桌范围布局、@Agent 单一当前调用/历史、编辑器引用图片（mock 上传 → council-asset 引用 → 发布后内嵌渲染）、系统 Agent 身份只读、客户端接入写入/还原徽标、Agent 动态、大屏流体讨论列、
         媒体缩略/大图浏览、贴底输入区、历史阅读与返回最新、卡片底部折叠、P3 流水线页（分组、选定 final、失败恢复、新建确认 brief）、
         P4 任务详情右栏「团队」（两列布局、Worker 聚焦切换、打断、归档、结束团队）、
         移动端布局（含 #/pipelines 无横向溢出）和控制台错误的浏览器验收
@pos    Operator Console A 版的端到端冒烟测试

⚠️ 一旦本文件被更新，务必更新以上注释
"""

import base64
import os
from pathlib import Path

from playwright.sync_api import ConsoleMessage, sync_playwright


WEB_URL = os.environ.get("COUNCIL_WEB_URL", "http://localhost:4173")
SCREENSHOT_PATH = os.environ.get("COUNCIL_WEB_SCREENSHOT")
MEDIA_SCREENSHOT_PATH = os.environ.get("COUNCIL_MEDIA_SCREENSHOT")


def collect_console_error(message: ConsoleMessage, errors: list[str]) -> None:
    if message.type == "error":
        errors.append(message.text)


def measure_discussion_layout(page) -> dict[str, float | bool]:
    return page.evaluate(
        """
        () => {
          const card = document.querySelector('.message-card');
          const surface = document.querySelector('.message-surface');
          const paragraph = document.querySelector('.message-surface p');
          const composer = document.querySelector('.composer');
          if (!card || !surface || !paragraph || !composer) {
            throw new Error('讨论列测量目标缺失');
          }
          return {
            cardWidth: card.getBoundingClientRect().width,
            surfaceWidth: surface.getBoundingClientRect().width,
            paragraphWidth: paragraph.getBoundingClientRect().width,
            composerWidth: composer.getBoundingClientRect().width,
            hasHorizontalOverflow:
              document.documentElement.scrollWidth > document.documentElement.clientWidth,
          };
        }
        """
    )


def measure_element(locator) -> dict[str, float]:
    return locator.evaluate(
        """
        (element) => {
          const rect = element.getBoundingClientRect();
          return { width: rect.width, height: rect.height };
        }
        """
    )


def verify_fluid_discussion_width(page) -> None:
    regular = measure_discussion_layout(page)
    page.set_viewport_size({"width": 2048, "height": 1080})
    page.wait_for_timeout(100)
    wide = measure_discussion_layout(page)

    assert wide["cardWidth"] > regular["cardWidth"] + 180
    assert abs(wide["cardWidth"] - wide["composerWidth"]) < 1
    assert wide["paragraphWidth"] < wide["surfaceWidth"] - 120
    assert not wide["hasHorizontalOverflow"]

    page.set_viewport_size({"width": 1536, "height": 1024})
    page.wait_for_timeout(100)


def verify_docked_composer_and_jump(page) -> None:
    timeline = page.locator(".message-timeline")
    dock = page.locator(".discussion-composer-dock")
    back = page.get_by_role("button", name="回到底部", exact=True)
    # 输入框与底部工具栏同处一张带 1px 边框的圆角卡片（边框在卡片上，而不是内层 textarea 容器）。
    editor = dock.locator(".composer-card")
    assert editor.evaluate("e => getComputedStyle(e).borderTopWidth") == "1px"
    assert editor.locator("textarea").count() == 1 and editor.locator(".publish-button").count() == 1
    assert dock.get_by_role("button", name="Rebuttal", exact=True).count() == 0
    timeline.evaluate("e => { e.scrollTop = e.scrollHeight }")
    back.wait_for(state="hidden")
    assert abs(timeline.bounding_box()["y"] + timeline.bounding_box()["height"]
               - dock.bounding_box()["y"]) <= 1
    assert abs(timeline.bounding_box()["width"] - dock.bounding_box()["width"]) <= 1
    for selector in (".message-surface", ".composer", ".discussion-composer-dock"):
        assert page.locator(selector).first.evaluate("e => getComputedStyle(e).boxShadow") == "none"

    # 刚刚离开底部便显示；浮标位于编辑器上方居中，内部只有箭头。
    timeline.evaluate("e => { e.scrollTop = e.scrollHeight - e.clientHeight - 1 }")
    back.wait_for()
    box = back.bounding_box()
    dock_box = dock.bounding_box()
    assert abs(box["x"] + box["width"] / 2 - (dock_box["x"] + dock_box["width"] / 2)) < 2
    assert 0 < dock_box["y"] - (box["y"] + box["height"]) <= 20
    assert not back.inner_text().strip() and back.locator("svg").count() == 1
    back.click()
    back.wait_for(state="hidden")
    timeline.evaluate("e => { e.scrollTop = 40 }")
    back.wait_for()
    reading_position = timeline.evaluate("e => e.scrollTop")
    # 通过真实发帖增加历史长度，阅读位置应保留；悬浮按钮也支持键盘。
    page.get_by_label("公开回复内容").fill("滚动验收：补充一条议题消息。")
    page.locator(".composer .publish-button").click()
    page.locator(".message-card").get_by_text("滚动验收：补充一条议题消息。", exact=True).wait_for()
    assert abs(timeline.evaluate("e => e.scrollTop") - reading_position) <= 1
    back.focus()
    back.press("Enter")
    back.wait_for(state="hidden")
    assert timeline.evaluate("e => e.scrollHeight - e.clientHeight - e.scrollTop") <= 2
    page.get_by_label("公开回复内容").fill("滚动验收：在底部继续接收消息。")
    page.locator(".composer .publish-button").click()
    page.locator(".message-card").get_by_text("滚动验收：在底部继续接收消息。", exact=True).wait_for()
    page.wait_for_function("""() => {
        const e = document.querySelector('.message-timeline');
        return e.scrollHeight - e.clientHeight - e.scrollTop <= 2;
    }""")
    assert not back.is_visible()


def verify_card_bottom_collapse_control(page) -> None:
    first_card = page.locator(".message-card").first
    expand_toggle = first_card.get_by_role("button", name="展开全文", exact=True)
    expand_toggle.wait_for()
    assert expand_toggle.get_attribute("aria-expanded") == "false"

    expand_toggle.click()
    collapse_toggle = first_card.get_by_role("button", name="收起", exact=True)
    collapse_toggle.wait_for()
    assert collapse_toggle.get_attribute("aria-expanded") == "true"

    image_preview = first_card.locator(".markdown-image")
    image_preview.scroll_into_view_if_needed()
    image_box = image_preview.bounding_box()
    assert image_box is not None
    assert image_box["height"] <= 280

    collapse_toggle.click()
    first_card.get_by_role("button", name="展开全文", exact=True).wait_for()


def verify_topic_question_collapse_control(page) -> None:
    topic_question = page.locator(".topic-question")
    collapse_frame = topic_question.locator(".markdown-collapse-frame")
    expand_toggle = topic_question.get_by_role("button", name="展开议题", exact=True)
    expand_toggle.wait_for()

    collapsed_box = measure_element(collapse_frame)
    assert collapsed_box["height"] <= 154
    assert expand_toggle.get_attribute("aria-expanded") == "false"

    expand_toggle.click()
    collapse_toggle = topic_question.get_by_role("button", name="收起议题", exact=True)
    collapse_toggle.wait_for()
    expanded_box = measure_element(collapse_frame)
    assert expanded_box["height"] > collapsed_box["height"] + 120
    assert collapse_toggle.get_attribute("aria-expanded") == "true"
    assert "is-expanded-toggle" in (collapse_toggle.get_attribute("class") or "")
    assert collapse_toggle.evaluate(
        "button => button.nextElementSibling?.classList.contains('markdown-collapse-frame')"
    )

    collapse_toggle.click()
    expand_toggle.wait_for()
    assert measure_element(collapse_frame)["height"] <= 154


def verify_last_card_tail_access(page) -> None:
    timeline = page.locator(".message-timeline")
    last_card = page.locator(".message-card").last
    expand_toggle = last_card.get_by_role("button", name="展开全文", exact=True)
    expand_toggle.wait_for()

    timeline.evaluate("(element) => { element.scrollTop = element.scrollHeight; }")
    page.wait_for_timeout(700)

    collapsed_gap = page.evaluate(
        """
        () => {
          const timeline = document.querySelector('.message-timeline');
          const cards = document.querySelectorAll('.message-card');
          const card = cards.item(cards.length - 1);
          if (!timeline || !card) {
            throw new Error('最后卡片滚动目标缺失');
          }
          return {
            bottomDistance:
              timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight,
            visibleTail:
              timeline.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom,
          };
        }
        """
    )
    assert collapsed_gap["bottomDistance"] <= 2
    assert collapsed_gap["visibleTail"] >= 100

    expand_toggle.click()
    collapse_toggle = last_card.get_by_role("button", name="收起", exact=True)
    timeline.evaluate("(element) => { element.scrollTop = element.scrollHeight; }")
    page.wait_for_timeout(700)
    collapse_toggle.wait_for()
    collapse_toggle.click()


def verify_message_jump_rail(page) -> None:
    cards = page.locator(".message-card")
    steps = page.locator(".message-jump-step")
    assert steps.count() == cards.count()

    last_step = steps.last
    last_step.click()
    page.wait_for_timeout(700)
    assert last_step.get_attribute("aria-current") == "true"

    first_step = steps.first
    first_step.click()
    page.wait_for_timeout(700)
    assert first_step.get_attribute("aria-current") == "true"


def start_mock_agent_run(page, instruction: str) -> None:
    page.get_by_placeholder(
        "写下公开结论、证据或回应…输入 @ 可召唤 Agent 直接回应"
    ).fill(f"@claude {instruction}")
    page.get_by_role("button", name="发布并召唤 Claude", exact=True).click()
    page.get_by_text("消息已发布，Agent 正在回复", exact=True).wait_for()
    page.get_by_text("等待 Agent", exact=True).wait_for()


def verify_compact_run_history(page) -> None:
    for instruction in ("检查第一次调用。", "检查第二次调用。"):
        start_mock_agent_run(page, instruction)
        page.locator(".run-card").get_by_role("button", name="取消", exact=True).click()
        page.locator(".run-card").get_by_text("已取消", exact=True).wait_for()

    start_mock_agent_run(page, "保持第三次调用为当前状态。")
    assert page.locator(".run-card").count() == 1
    history = page.locator(".run-history")
    assert history.count() == 1
    assert "2" in history.locator(":scope > summary").inner_text()
    history.locator(":scope > summary").click()
    assert page.locator(".run-history-row").count() == 2


def verify_cycle_mode_layout(page) -> None:
    page.get_by_text("结构化圆桌", exact=True).click()
    scope = page.locator(".cycle-review-scope")
    assert scope.get_by_role("radio").count() == 3
    title = scope.get_by_text("Commit", exact=True)
    description = scope.get_by_text("审冻结提交", exact=True)
    title_box = title.bounding_box()
    description_box = description.bounding_box()
    assert title_box is not None
    assert description_box is not None
    assert title_box["height"] < 24, title_box
    assert title_box["width"] > 70, title_box
    assert description_box["y"] >= title_box["y"] + title_box["height"], (
        title_box,
        description_box,
    )


def verify_manual_decision_without_agent_run(page) -> None:
    page.get_by_role("tab", name="决策", exact=False).click()
    assert page.locator(".run-card").count() == 0
    page.get_by_role("button", name="记录人工决策", exact=True).click()

    dialog = page.get_by_role("dialog", name="记录结论并结束议题")
    dialog.wait_for()
    dialog.get_by_text("不会调用任何 Agent", exact=True).wait_for()
    dialog.get_by_label("最终结论", exact=True).fill(
        "外部修复已经部署，线上验证通过，本议题结束。"
    )
    dialog.get_by_label("验证 / 部署说明 可选", exact=True).fill(
        "已核对发布版本、健康检查和回滚点。"
    )
    dialog.get_by_role("button", name="记录并结束议题", exact=True).click()

    page.get_by_text("人工决策已记录；任务尚未分拆，请在任务页选择 Agent 后手动开始", exact=True).wait_for()
    dialog.wait_for(state="hidden")
    decision_panel = page.locator("#decision-tabpanel")
    decision_panel.get_by_text(
        "外部修复已经部署，线上验证通过，本议题结束。",
        exact=True,
    ).wait_for()
    decision_panel.get_by_text("Accepted", exact=True).wait_for()
    assert page.locator(".run-card").count() == 0


def verify_agent_reply_activity(page) -> None:
    activity = page.get_by_role("status", name="Claude 正在回复", exact=True)
    activity.wait_for()
    assert activity.locator(".agent-reply-dots i").count() == 3
    assert activity.locator(
        "xpath=ancestor::section[contains(@class, 'message-timeline')]"
    ).count() == 1
    assert page.locator(".message-jump-step").count() == page.locator(".message-card").count()
    preview = activity.locator(".agent-reply-preview")
    preview.wait_for()
    page.get_by_text("实时草稿 · 尚未发布", exact=True).wait_for()
    page.get_by_text("正在审查状态机边界", exact=False).wait_for()


def verify_system_agent_identity_lock(page) -> None:
    page.get_by_role("button", name="打开模型与 Provider 设置").click()
    dialog = page.get_by_role("dialog", name="Provider 与 Agent")
    dialog.wait_for()
    assert dialog.get_by_label("Agent 名称").is_editable()
    assert dialog.get_by_label("召唤别名").is_disabled()
    assert dialog.get_by_role("button", name="移除 Agent", exact=True).count() == 0
    dialog.locator(".model-router-list-item", has_text="@codex").click()
    assert dialog.get_by_label("Agent 名称").is_editable()
    assert dialog.get_by_label("召唤别名").is_disabled()
    assert dialog.get_by_role("button", name="移除 Agent", exact=True).count() == 0

    provider_section = dialog.locator(
        ".model-router-nav-section",
        has_text="PROVIDER CONNECTIONS",
    )
    for provider_name in ("Claude", "OpenAI Codex"):
        provider_section.locator(
            ".model-router-list-item",
            has_text=provider_name,
        ).click()
        assert dialog.get_by_label("Provider 名称").is_disabled()
        assert (
            dialog.get_by_role("button", name="移除 Provider", exact=True).count()
            == 0
        )

    dialog.get_by_role("button", name="关闭模型路由").click()


def verify_client_config(page) -> None:
    """mock 模式只走内存三态：设置 → 客户端接入 → 写入 → 已写入 → 还原 → 未写入。"""
    page.get_by_role("button", name="打开模型与 Provider 设置").click()
    dialog = page.get_by_role("dialog", name="Provider 与 Agent")
    dialog.wait_for()
    dialog.locator(".model-router-list-item", has_text="客户端接入").click()
    card = dialog.locator(".client-config-card[data-client='claude']")
    badge = card.locator(".client-config-badge")
    card.wait_for()
    assert badge.inner_text() == "未写入", badge.inner_text()
    assert "~/.claude.json" in card.inner_text()
    card.get_by_role("button", name="写入", exact=True).click()
    card.locator(".client-config-badge[data-state='applied']").wait_for()
    assert badge.inner_text() == "已写入", badge.inner_text()
    card.get_by_role("button", name="还原", exact=True).click()
    card.locator(".client-config-badge[data-state='not_applied']").wait_for()
    assert badge.inner_text() == "未写入", badge.inner_text()
    assert card.get_by_role("button", name="还原", exact=True).count() == 0
    dialog.get_by_role("button", name="关闭模型路由").click()


def verify_media_preview_and_lightbox(page) -> None:
    page.locator(".topic-row", has_text="对账任务分片策略").click()
    page.get_by_role("heading", name="对账任务分片策略", exact=True).wait_for()

    diagram = page.get_by_role("button", name="放大查看架构图", exact=True)
    diagram.wait_for()
    diagram_card = diagram.locator("xpath=ancestor::article[contains(@class, 'message-card')]")
    expand_toggle = diagram_card.get_by_role("button", name="展开全文", exact=True)
    if expand_toggle.count() > 0:
        expand_toggle.click()

    page.set_viewport_size({"width": 1536, "height": 1024})
    page.wait_for_timeout(100)
    regular_box = measure_element(diagram)
    assert regular_box["width"] <= 642
    assert regular_box["height"] <= 342

    page.set_viewport_size({"width": 2048, "height": 1080})
    page.wait_for_timeout(100)
    diagram.wait_for(state="visible")
    wide_box = measure_element(diagram)
    assert wide_box["width"] <= 642
    assert wide_box["height"] <= 342
    assert wide_box["height"] <= regular_box["height"] + 1

    diagram.click()
    lightbox = page.get_by_role("dialog", name="架构图放大视图")
    lightbox.wait_for()
    assert lightbox.evaluate("(element) => element.parentElement === document.body")
    frame_box = lightbox.locator(".markdown-lightbox-frame").bounding_box()
    assert frame_box is not None
    assert frame_box["width"] > wide_box["width"] + 300
    assert frame_box["height"] > wide_box["height"] + 300
    canvas_box = lightbox.locator(".markdown-lightbox-canvas").bounding_box()
    diagram_box = lightbox.locator(".markdown-lightbox-diagram svg").bounding_box()
    assert canvas_box is not None
    assert diagram_box is not None
    assert diagram_box["width"] <= canvas_box["width"]
    assert diagram_box["height"] <= canvas_box["height"], (canvas_box, diagram_box)

    if MEDIA_SCREENSHOT_PATH:
        page.wait_for_timeout(300)
        screenshot = Path(MEDIA_SCREENSHOT_PATH)
        screenshot.parent.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(screenshot))

    zoom_label = lightbox.locator(".markdown-lightbox-controls > span")
    assert zoom_label.text_content() == "100%"
    stage_width = measure_element(lightbox.locator(".markdown-lightbox-stage"))["width"]
    lightbox.get_by_role("button", name="放大", exact=True).click()
    assert zoom_label.text_content() == "125%"
    zoomed_stage_width = measure_element(lightbox.locator(".markdown-lightbox-stage"))["width"]
    assert zoomed_stage_width > stage_width * 1.2
    lightbox.get_by_role("button", name="关闭大图", exact=True).click()

    page.set_viewport_size({"width": 1536, "height": 1024})
    page.locator(".topic-row", has_text="支付回调幂等方案").click()
    page.get_by_role("heading", name="支付回调幂等方案", exact=True).wait_for()


def stage_status(page, stage_id: str) -> str | None:
    return page.locator(f".pipeline-track [data-stage-id='{stage_id}']").get_attribute("data-stage-status")


def wait_stage(page, stage_id: str, statuses: tuple[str, ...], timeout: int = 10000) -> None:
    page.wait_for_function(
        "([id, statuses]) => statuses.includes("
        "document.querySelector(`.pipeline-track [data-stage-id='${id}']`)?.dataset.stageStatus)",
        arg=[stage_id, list(statuses)],
        timeout=timeout,
    )


def verify_pipeline_page(page) -> None:
    """P3 流水线：mock 预置三条（等人选 final / 图像失败 / 已完成），走通选定、恢复与新建确认 brief。"""
    page.get_by_role("button", name="工作流", exact=True).click()
    page.get_by_role("link", name="素材流水线", exact=True).click()
    page.wait_for_function("location.hash === '#/pipelines'")
    page.get_by_role("heading", name="流水线", exact=True).wait_for()
    for group, goal in (("waiting", "结算页改版视觉稿"), ("failed", "会员权益页概念图"), ("done", "像素风道具图标包")):
        page.locator(f"[data-pipeline-group='{group}'] .pipeline-row", has_text=goal).wait_for()

    # select 等人：前三段已完成，并排对比 3 张，勾 2 张选定 → 进入原型并最终完成
    page.locator(".pipeline-row", has_text="结算页改版视觉稿").click()
    page.locator("[data-pipeline-detail]").wait_for()
    for stage_id in ("brief", "image", "review"):
        assert stage_status(page, stage_id) == "completed", stage_id
    assert stage_status(page, "select") == "waiting_human"
    compare = page.locator(".pipeline-compare")
    compare.wait_for()
    assert compare.get_attribute("data-columns") == "3"
    compare.locator(".pipeline-compare-preview").first.click()
    page.get_by_role("button", name="关闭大图", exact=True).click()
    checkboxes = compare.get_by_role("checkbox", name="选为最终稿")
    assert checkboxes.count() == 3
    checkboxes.nth(0).check()
    checkboxes.nth(1).check()
    page.get_by_role("button", name="选定", exact=True).click()
    wait_stage(page, "select", ("completed",))
    wait_stage(page, "prototype", ("running", "completed"))
    wait_stage(page, "prototype", ("completed",))
    page.locator("[data-pipeline-final] code").nth(1).wait_for()

    # 图像阶段失败：恢复后离开 failed
    page.get_by_role("link", name="返回流水线列表").click()
    page.locator("[data-pipeline-group='failed'] .pipeline-row", has_text="会员权益页概念图").click()
    page.locator("[data-pipeline-detail]").wait_for()
    assert stage_status(page, "image") == "failed"
    page.get_by_role("button", name="恢复", exact=True).click()
    wait_stage(page, "image", ("running", "completed"))

    # 新建：brief 起草后等人确认，确认后进入出图
    page.get_by_role("link", name="返回流水线列表").click()
    page.get_by_role("button", name="新建流水线", exact=True).click()
    dialog = page.locator("dialog.pipeline-create-dialog")
    dialog.get_by_role("radio", name="概念设定图").check()
    dialog.get_by_role("textbox", name="目标").fill("冒烟流水线首页插画")
    dialog.get_by_role("button", name="创建流水线", exact=True).click()
    page.wait_for_function("location.hash.startsWith('#/pipelines/')")
    wait_stage(page, "brief", ("waiting_human",))
    control = page.locator("[data-pipeline-control='brief']")
    control.locator(".brief-editor").wait_for()
    control.get_by_role("button", name="确认简报", exact=True).click()
    wait_stage(page, "brief", ("completed",))
    wait_stage(page, "image", ("running",))


TEAM_TASK_ID = "work_item_task_channel_adapter_split"


def worker_row(page, worker_id: str):
    return page.locator(f".task-team-panel [data-worker-id='{worker_id}']")


def verify_task_team(page) -> None:
    """P4 团队：mock 预置 3 个 Worker（运行中且聚焦 / 已完成已合并 / 出错），走通聚焦切换、打断、归档与结束团队。"""
    page.evaluate(f"location.hash = '#/tasks/{TEAM_TASK_ID}'")
    panel = page.locator(".task-team-panel")
    panel.wait_for()
    assert panel.get_attribute("data-team-status") == "active"
    assert panel.locator(".task-worker").count() == 3

    # 宽屏两列：右栏在主列右侧
    main_box = page.locator(".task-detail-main").bounding_box()
    panel_box = panel.bounding_box()
    assert main_box and panel_box and panel_box["x"] >= main_box["x"] + main_box["width"], "团队右栏未与主列并排"

    gateway = worker_row(page, "worker_channel_gateway")
    reconcile = worker_row(page, "worker_reconcile_parser")
    assert gateway.get_attribute("data-worker-status") == "running"
    gateway_focus = page.get_by_role("button", name="聚焦 Worker：渠道下单适配", exact=True)
    reconcile_focus = page.get_by_role("button", name="聚焦 Worker：对账文件解析", exact=True)
    assert gateway_focus.get_attribute("aria-pressed") == "true"
    gateway.locator(".task-worker-focus").wait_for()

    # 聚焦单选：切到另一个 Worker，原聚焦取消
    reconcile_focus.click()
    page.wait_for_function(
        "document.querySelector(\".task-team-panel [data-worker-id='worker_reconcile_parser'] "
        "button[aria-pressed]\")?.getAttribute('aria-pressed') === 'true'"
    )
    assert gateway_focus.get_attribute("aria-pressed") == "false"
    reconcile.locator(".task-worker-focus").wait_for()

    # 打断运行中的 Worker：内联确认后变为出错
    page.get_by_role("button", name="打断 Worker：渠道下单适配", exact=True).click()
    gateway.get_by_role("button", name="确认打断", exact=True).click()
    page.wait_for_function(
        "document.querySelector(\".task-team-panel [data-worker-id='worker_channel_gateway']\")"
        "?.dataset.workerStatus === 'error'"
    )
    assert gateway.locator(".task-worker-status").inner_text() == "出错"

    # 归档：默认视图隐藏，可展开找回
    page.get_by_role("button", name="归档 Worker：渠道下单适配", exact=True).click()
    gateway.wait_for(state="detached")
    assert panel.locator(".task-worker").count() == 2
    page.get_by_role("button", name="显示已归档（1）", exact=True).click()
    gateway.wait_for()
    assert gateway.get_attribute("data-worker-status") == "archived"

    # 结束团队：确认后徽章变为已结束，结束入口消失
    panel.get_by_role("button", name="结束团队", exact=True).click()
    panel.get_by_role("button", name="确认结束团队", exact=True).click()
    page.wait_for_function("document.querySelector('.task-team-panel')?.dataset.teamStatus === 'ended'")
    assert panel.locator(".task-team-status").inner_text() == "已结束"
    assert panel.get_by_role("button", name="结束团队", exact=True).count() == 0


# 1×1 真 PNG：mock 上传按 File 读成 data URI，渲染出来的 img 必须有自然尺寸。
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


def verify_composer_image_attachment(page) -> None:
    """编辑器「引用图片」：mock 上传 → 卡片顶部显示缩略图（文本框不暴露原始协议串）→ 发布后内嵌渲染。"""
    page.get_by_label("选择要引用的图片").set_input_files(
        {"name": "settlement-empty-state.png", "mimeType": "image/png", "buffer": TINY_PNG}
    )
    attachment = page.locator(".composer-attachment[data-asset-id^='asset_mock_upload_']").first
    attachment.wait_for()
    assert "council-asset:" not in page.get_by_placeholder("写下公开结论、证据或回应…").input_value()
    page.get_by_role("button", name="发布", exact=True).click()
    page.get_by_text("回复已发布并同步", exact=True).wait_for()
    image = page.locator("img.markdown-image[alt='settlement-empty-state']")
    image.scroll_into_view_if_needed()
    image.evaluate(
        """async (element) => {
          const settled = element.complete
            ? Promise.resolve()
            : new Promise((resolve) => {
                element.addEventListener("load", resolve, { once: true });
                element.addEventListener("error", resolve, { once: true });
              });
          await Promise.race([
            settled,
            new Promise((_, reject) => setTimeout(() => reject(new Error("图片加载超时")), 10000)),
          ]);
          if (!(element.naturalWidth > 0)) throw new Error("图片未加载：" + element.currentSrc.slice(0, 40));
        }"""
    )


def verify_desktop(browser) -> list[str]:
    errors: list[str] = []
    page = browser.new_page(viewport={"width": 1536, "height": 1024}, locale="zh-CN")
    page.on("console", lambda message: collect_console_error(message, errors))
    page.goto(WEB_URL)
    page.wait_for_load_state("networkidle")

    page.get_by_role("heading", name="支付回调幂等方案", exact=True).wait_for()
    assert page.get_by_role("button", name="展开议题", exact=True).count() == 0
    verify_system_agent_identity_lock(page)
    verify_client_config(page)
    verify_fluid_discussion_width(page)
    verify_message_jump_rail(page)
    verify_card_bottom_collapse_control(page)
    verify_docked_composer_and_jump(page)
    verify_media_preview_and_lightbox(page)

    verify_cycle_mode_layout(page)
    verify_compact_run_history(page)
    verify_agent_reply_activity(page)

    if SCREENSHOT_PATH:
        screenshot = Path(SCREENSHOT_PATH)
        screenshot.parent.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(screenshot), full_page=True)

    page.get_by_placeholder("搜索议题标题或问题…").fill("状态机")
    assert page.locator(".topic-row").count() == 1
    page.get_by_placeholder("搜索议题标题或问题…").fill("")

    page.locator(".topic-row", has_text="订单状态机重构").click()
    page.get_by_role("heading", name="订单状态机重构", exact=True).wait_for()
    assert page.locator(".agent-reply-activity").count() == 0
    page.locator(".topic-row", has_text="支付回调幂等方案").click()
    page.get_by_text("等待 Agent", exact=True).wait_for()
    verify_agent_reply_activity(page)
    verify_composer_image_attachment(page)

    page.get_by_placeholder("写下公开结论、证据或回应…").fill(
        """补充验证：重复回调和乱序回调必须分别覆盖。

## 并发与重放

- 相同回调并发到达时只能有一个请求进入业务处理。
- 已完成事件再次到达时直接返回稳定结果。
- 处理中事件重复到达时不得启动第二份副作用。
- 唯一索引冲突必须转换为可重试读取。

## 状态边界

- 旧状态事件不得覆盖已经确认的新状态。
- 失败重试不能绕过合法状态迁移。
- 人工恢复必须留下独立审计记录。
- 终态之后不再接受反向迁移。

## 观测与恢复

- 每次处理记录稳定请求标识和耗时。
- 超时、冲突与重复命中分别计数。
- 恢复任务使用相同幂等键重新进入流程。
- 缓存丢失后仍能从持久化结果恢复。

## 验收

- 覆盖并发、乱序、重复、超时和恢复五类测试。
- 连续刷新期间最后一张卡片必须可以滚动到完整可见。
- 展开长回复后仍能滚到正文底部并执行收起。
- 等待页面刷新后滚动位置不能自动反弹。"""
    )
    page.get_by_role("button", name="发布", exact=True).click()
    page.get_by_text("回复已发布并同步", exact=True).wait_for()
    page.get_by_text("补充验证：重复回调和乱序回调必须分别覆盖。", exact=True).wait_for()
    assert page.locator(".message-jump-step").count() == page.locator(".message-card").count()
    verify_last_card_tail_access(page)

    page.get_by_role("tab", name="决策", exact=False).click()
    page.locator(".decision-package-item", has_text="组合式幂等处理").get_by_role("button", name="接受此决策", exact=True).click()
    page.get_by_text("决策已接受；任务尚未分拆，请在任务页选择 Agent 后手动开始", exact=True).wait_for()

    page.get_by_role("button", name="新建议题", exact=True).click()
    page.get_by_label("议题标题").fill("本地事件同步策略")
    page.get_by_label("待解决的问题").fill(
        """如何在多个客户端之间同步新消息，并确保异常恢复后仍然保持一致？

## 背景

当前桌面端、命令行和自动 Agent 都可能向同一个议题写入消息。新的同步方案必须让用户无需手动刷新，也不能因为读取竞态覆盖已经到达的新内容。

## 预期行为

- 新消息写入后，所有打开的客户端都能及时看到。
- 网络或进程短暂中断后，恢复连接能够补齐错过的变更。
- 切换项目时，旧项目的延迟响应不能覆盖当前项目。
- 同一条消息不会因为重试而重复出现。

## 失败条件

- 依赖固定轮询作为唯一同步机制。
- 在不同客户端之间复制完整私有会话。
- 服务恢复后必须重新启动桌面应用。
- 快速切换议题时出现内容串线。

## 验证

需要覆盖连续写入、断线恢复、切换项目、重复事件和过期响应五类浏览器用例。"""
    )
    page.locator("dialog label", has_text="约束条件").locator("textarea").fill(
        "不依赖公网服务"
    )
    page.get_by_role("button", name="创建议题", exact=True).click()
    page.get_by_role("heading", name="本地事件同步策略", exact=True).wait_for()
    verify_topic_question_collapse_control(page)
    verify_manual_decision_without_agent_run(page)
    verify_pipeline_page(page)
    verify_task_team(page)

    page.close()
    return errors


def verify_mobile(browser) -> None:
    page = browser.new_page(viewport={"width": 390, "height": 844}, locale="zh-CN")
    page.goto(WEB_URL)
    page.wait_for_load_state("networkidle")
    page.get_by_role("heading", name="支付回调幂等方案", exact=True).wait_for()
    assert page.locator(".message-jump-rail").is_hidden()
    verify_docked_composer_and_jump(page)
    has_horizontal_overflow = page.evaluate(
        "document.documentElement.scrollWidth > document.documentElement.clientWidth"
    )
    assert not has_horizontal_overflow
    page.get_by_role("button", name="打开议题导航", exact=True).click()
    assert page.locator(".topic-sidebar.panel-open").is_visible()
    page.get_by_role("button", name="关闭议题导航", exact=True).click()
    page.set_viewport_size({"width": 375, "height": 812})
    page.goto(f"{WEB_URL}#/pipelines")
    page.locator("[data-pipeline-group='waiting'] .pipeline-row").first.wait_for()
    assert not page.evaluate(
        "document.documentElement.scrollWidth > document.documentElement.clientWidth"
    ), "#/pipelines 在手机宽度出现横向滚动"
    page.close()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    console_errors = verify_desktop(browser)
    verify_mobile(browser)
    browser.close()

if console_errors:
    raise AssertionError(f"浏览器控制台出现错误：{console_errors}")

print("Council Web 浏览器验收通过")
