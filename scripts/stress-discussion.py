#!/usr/bin/env python3
"""给隔离的 Council 服务灌入长议题，测真实 SQLite/HTTP/压缩与进程 RSS。模型端使用确定性的 CLI 替身。"""
import argparse
import concurrent.futures as futures
import hashlib
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]


def model_fixture():
    args = sys.argv[2:]
    if "--version" in args:
        print("context-load-fixture 1.0")
    elif "status" in args:
        print(json.dumps({"loggedIn": True, "authMethod": "fixture"}))
    elif "--print" in args:
        prompt = sys.stdin.read()
        key = re.search(r"CURRENT-([0-9a-f]{12})", prompt).group(1)
        checks = {name: name + "-" + key in prompt for name in ("RULE", "RECENT", "MIDDLE")}
        # 给采样器一个可复现的并发观测窗口；端到端耗时包括这段等待。
        time.sleep(0.5)
        print(json.dumps({"type": "result", "session_id": str(uuid.uuid4()), "result": json.dumps(checks)}))
    else:
        sys.exit(0)


class Meter:
    def __init__(self, pid):
        self.pid, self.rows, self.stop = pid, [], threading.Event()
        self.thread = threading.Thread(target=self.sample, daemon=True)

    def sample(self):
        while not self.stop.is_set():
            lines = subprocess.check_output(["ps", "-axo", "pid=,ppid=,rss="], text=True).splitlines()
            procs = [tuple(map(int, line.split())) for line in lines if len(line.split()) == 3]
            owned = {self.pid}
            while True:
                children = {pid for pid, parent, _ in procs if parent in owned}
                if children <= owned:
                    break
                owned.update(children)
            own = [rss for pid, _, rss in procs if pid == self.pid]
            if own:
                self.rows.append((time.monotonic(), own[0] / 1024,
                                  sum(rss for pid, _, rss in procs if pid in owned) / 1024, len(owned) - 1))
            self.stop.wait(0.15)

    def window(self, start, end):
        part = [r for r in self.rows if start <= r[0] <= end]
        if not part:
            raise RuntimeError("采样窗口为空")
        return dict(service_peak_mib=round(max(r[1] for r in part), 1),
                    tree_peak_mib=round(max(r[2] for r in part), 1),
                    child_peak=max(r[3] for r in part), samples=len(part))


def measure(args):
    binary = Path(args.binary).resolve()
    if not binary.is_file():
        raise ValueError("请先构建桌面包，或通过 --binary 指定后台服务。")
    levels = [int(v) for v in args.levels.split(",")]
    if min(levels) < 1 or args.messages < 4 or not 80 <= args.width <= 30000 or args.repeat < 1:
        raise ValueError("无效的并发数、消息数、轮数或单条长度")
    results = []
    report = dict(message_count=args.messages, message_chars=args.width, history_budget_chars=args.budget // 4,
                  transport="HTTP + SQLite + Claude CLI 协议替身", fixture_wait_ms=500, rounds=results)
    with tempfile.TemporaryDirectory(prefix="council-context-stress-") as temporary:
        folder = Path(temporary).resolve()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = os.environ.copy()
        for line in (ROOT / "packages/mcp-server/.env.example").read_text().splitlines():
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k] = v
        env.update(COUNCIL_DATA_DIR=str(folder / "data"), COUNCIL_DELEGATION_WORKTREE_ROOT=str(folder / "trees"),
                   COUNCIL_HTTP_RATE_LIMIT_MAX=str(max(120, max(levels) * (args.messages + 160) * args.repeat * len(levels))),
                   COUNCIL_HTTP_PORT=str(port), COUNCIL_HTTP_HOST="127.0.0.1", COUNCIL_CLAUDE_COMMAND=sys.executable,
                   COUNCIL_CLAUDE_ARGS_JSON=json.dumps([str(Path(__file__).resolve()), "--fixture"]),
                   COUNCIL_CODEX_COMMAND=sys.executable,
                   COUNCIL_CLAUDE_MODEL="pressure-fixture", COUNCIL_MAX_CONTEXT_CHARS=str(args.budget),
                   COUNCIL_DEFAULT_MESSAGE_LIMIT=str(min(100, args.messages + 1)), COUNCIL_ORCHESTRATION_DEFAULT_MAX_ATTEMPTS="1")
        env["COUNCIL_CODEX_ARGS_JSON"] = env["COUNCIL_CLAUDE_ARGS_JSON"]
        def api(method, path, body=None):
            data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
            req = urllib.request.Request(f"http://127.0.0.1:{port}/api/v1/"+path, data=data, method=method,
                                         headers={"Content-Type": "application/json", "Origin": "http://localhost:5173"})
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=60) as res:
                return json.load(res)["data"]

        def seed(i):
            key = uuid.uuid4().hex[:12]
            topic = api("POST", "topics", {"title": f"长记录 {i}", "question": "恢复关键约束与近期证据", "projectPath": str(folder)})
            base = "topics/" + topic["id"]
            for j in range(args.messages):
                prefix = ("必须保留 RULE-" + key if j == 0 else "RECENT-" + key if j == args.messages - 1
                          else "MIDDLE-" + key if j == args.messages // 2 else f"记录 {j}")
                # 不使用同一行反复填充，防止仅测到重复行折叠。
                text = hashlib.shake_256(f"{key}.{j}".encode()).hexdigest(args.width)
                api("POST", base+"/messages", {"kind": "brief" if j == 0 else "note",
                                               "content": (prefix+" "+text)[:args.width]})
            return base, key

        def dispatch(entry):
            base, key = entry
            start = time.monotonic()
            request = api("POST", base+"/messages", {"kind": "note", "content": "CURRENT-" + key})
            run = api("POST", base+"/runs", {"confirmationBeforeCompletion": False, "plan": [
                {"adapterId": "claude", "messageKind": "proposal", "requestMessageId": request["id"]}]})
            route = "runs/" + run["id"]
            api("POST", route+"/actions/start", {})
            while time.monotonic() - start < 150:
                status = api("GET", route)["status"]
                if status == "completed":
                    break
                if status in ("failed", "cancelled"):
                    raise RuntimeError(status)
                time.sleep(.15)
            else:
                raise TimeoutError("运行超时")
            elapsed = time.monotonic() - start
            events = api("GET", base+"/runtime-audit?sourceKind=run&sourceId="+run["id"])["events"]
            size = next(e["data"] for e in events if e["kind"] == "context.compacted")
            response = next(m for m in reversed(api("GET", base)["messages"]) if m["actorId"] != "human")
            return dict(elapsed=elapsed, before=size["beforeChars"], after=size["afterChars"], **json.loads(response["content"]))

        log = (folder/"service.log").open("w")
        service = subprocess.Popen([str(binary)], cwd=folder, env=env, stdout=log, stderr=log, start_new_session=True)
        meter = Meter(service.pid)
        meter.thread.start()
        try:
            for _ in range(150):
                if service.poll() is not None:
                    raise RuntimeError("服务提前退出")
                try:
                    if api("GET", "status")["ready"]:
                        break
                except OSError:
                    pass
                time.sleep(.1)
            router = api("GET", "settings/model-router")
            agent = next(a for a in router["agents"] if a["mentionAlias"] == "claude")
            provider = next(p for p in router["providers"] if p["id"] == agent["providerId"])
            api("PUT", "settings/providers/"+provider["id"], dict(displayName=provider["displayName"],brandAssetId=provider["brandAssetId"],active=True))
            api("PUT", "settings/agents/"+agent["id"], dict(displayName=agent["displayName"],mentionAlias="claude",
                model="pressure-fixture",enabled=True,permissionProfile="read_only",executionRole="advisor"))
            time.sleep(1)
            report["baseline_mib"] = round(statistics.median(r[1] for r in meter.rows[-4:]),1)
            for _ in range(args.repeat):
                for level in levels:
                    begin = time.monotonic()
                    with futures.ThreadPoolExecutor(max_workers=level) as pool:
                        entries = list(pool.map(seed, range(level)))
                        dispatch_start = time.monotonic()
                        done, errors = [], []
                        for job in futures.as_completed([pool.submit(dispatch, entry) for entry in entries]):
                            try: done.append(job.result())
                            except Exception as exc: errors.append(type(exc).__name__ + ": " + str(exc)[:100])
                    end = time.monotonic()
                    time.sleep(2)
                    times = sorted(r["elapsed"] for r in done)
                    row = dict(concurrency=level, succeeded=len(done), errors=errors, **meter.window(dispatch_start,end),
                               seed_and_run_peak_mib=meter.window(begin,end)["service_peak_mib"],
                               settled_mib=round(statistics.median(r[1] for r in meter.rows[-4:]),1))
                    if done:
                        row.update(p50_s=round(statistics.median(times),2),p95_s=round(times[math.ceil(.95*len(times))-1],2),
                                   before_max=max(r["before"] for r in done),after_max=max(r["after"] for r in done),
                                   rules=sum(r["RULE"] for r in done),recent=sum(r["RECENT"] for r in done),middle=sum(r["MIDDLE"] for r in done))
                    results.append(row)
                    print(json.dumps(row), flush=True)
                    if args.output: Path(args.output).write_text(json.dumps(report,indent=2,ensure_ascii=False)+"\n")
        finally:
            meter.stop.set();meter.thread.join()
            if service.poll() is None:
                os.killpg(service.pid, signal.SIGTERM)
                try: service.wait(timeout=10)
                except subprocess.TimeoutExpired: os.killpg(service.pid, signal.SIGKILL);service.wait()
            log.close()
    return all(r["succeeded"] == r["concurrency"] and r["rules"] == r["recent"] == r["concurrency"]
               and r["after_max"] <= args.budget // 4 for r in results)


if __name__ == "__main__":
    if "--fixture" in sys.argv:
        model_fixture()
    else:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--binary", default=ROOT/"packages/desktop/src-tauri/target/release/bundle/macos/Council.app/Contents/MacOS/council-agent-service")
        parser.add_argument("--levels",default="1,4,8")
        parser.add_argument("--messages",type=int,default=60)
        parser.add_argument("--width",type=int,default=6000)
        parser.add_argument("--budget",type=int,default=60000)
        parser.add_argument("--repeat",type=int,default=1)
        parser.add_argument("--output")
        sys.exit(0 if measure(parser.parse_args()) else 1)
