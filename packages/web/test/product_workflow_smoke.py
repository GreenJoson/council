"""用现有项目和真实 HTTP/SSE 验收候选、议题决策、构建回执和反馈回流。"""
from urllib.parse import urlencode


def verify_product_workflow(page, web_url, project, api_request, api_expect_error):
    def click(name):
        page.get_by_role("button", name=name, exact=True).click()

    def fill(label, value):
        page.get_by_label(label, exact=True).fill(value)

    def snapshot():
        return api_request("GET", "/api/v1/workflows?" + urlencode({"project": project}))

    page.goto(web_url + "/#/workflows", wait_until="domcontentloaded")
    page.get_by_role("button", name="需求候选池").click()
    click("添加需求")
    fill("需求摘要", "单手拼图工作流验收")
    fill("用户原话或假设来源", "玩家希望第一局有旋转提示")
    click("加入候选池")
    click("立项")
    fill("目标版本", "试玩 0.1")
    fill("负责人", "玩法组")
    fill("本轮验证", "玩家能否独立完成首局")
    fill("通过条件与观察窗口", "首轮十人试玩结束后复盘")
    click("创建版本")
    page.get_by_role("link", name="单手拼图工作流验收 · 试玩 0.1", exact=False).click()
    page.get_by_role("heading", name="议题工作流").wait_for()
    round_data = next(r for r in snapshot()["rounds"] if r["product"] == "单手拼图工作流验收")
    round_id, topic = round_data["id"], round_data["topicIds"][0]
    decision = api_request("POST", f"/api/v1/topics/{topic}/decisions", {
        "title": "实现试玩", "decision": "实现旋转后完成一局", "rationale": "以首局完成为目标", "status": "accepted",
    })
    page.get_by_label("已接受决策").select_option(decision["id"])
    click("进入制作")
    page.get_by_role("button", name="进入发布").wait_for()
    api_expect_error("POST", "/api/v1/workflows", 409, {"project": project, "command": {
        "type": "advance", "roundId": round_id, "expectedVersion": 1,
    }})
    def record(kind, title, evidence, parent=None):
        click("登记记录")
        page.get_by_label("记录类型").select_option(kind)
        form = page.locator("form.wf-form")
        form.locator("[name=title]").fill(title)
        if parent:
            form.locator("[name=reference]").select_option(label=parent)
        if kind == "build":
            form.locator("[name=fingerprint]").fill("a" * 64)
        if kind == "campaign":
            form.locator("[name=channel]").fill("短视频")
            form.locator("[name=destination]").fill("https://example.com/game")
        if kind == "metrics":
            form.locator("[name=value]").fill("2")
            form.locator("[name=metric]").select_option("subscribers")
        form.locator("[name=evidence]").fill(evidence)
        click("保存记录")
        form.wait_for(state="detached")

    record("build", "试玩构建", "测试设备已完成一局")
    record("package", "安装包回执", "build/game.apk", "试玩构建")
    record("video", "首发实录", "release/demo.mp4", "试玩构建")
    click("进入发布")
    record("published", "商店公开", "https://example.com/game", "试玩构建")
    click("进入推广复盘")
    record("campaign", "首发短片", "https://example.com/clip", "商店公开")
    record("metrics", "首周订阅", "产品全渠道，首发后一周")
    record("feedback", "增加左手模式", "试玩用户提到旋转按钮太远", "首发短片")
    click("转为需求候选")
    page.get_by_role("button", name="已进入候选池").wait_for()
    record("review", "试玩结案", "观察期结束，继续投入")
    board = snapshot()
    feedback = next(c for c in board["candidates"] if c.get("roundId") == round_id)
    api_request("POST", "/api/v1/workflows", {"project": project, "command": {
        "type": "capture", "roundId": round_id, "feedbackId": feedback["feedbackId"],
    }})
    assert len([c for c in snapshot()["candidates"] if c.get("roundId") == round_id]) == 1
    page.reload(wait_until="domcontentloaded")
    page.get_by_text("已结案", exact=True).first.wait_for()
    page.get_by_role("link", name="工作流总览").click()
    page.get_by_role("button", name="需求候选池").click()
    page.get_by_text("增加左手模式", exact=True).wait_for()
    page.get_by_role("link", name="来源活动", exact=False).click()
    page.get_by_text("首发短片", exact=True).first.wait_for()
    print("产品工作流真实 HTTP/SSE 闭环通过")
