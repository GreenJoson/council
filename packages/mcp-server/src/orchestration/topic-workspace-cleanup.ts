/** 议题永久删除使用的目录凭据。只认委派实际登记的工作区，Git 检出用 Git 本身注销。 */
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { CouncilConflictError } from "../errors.js";

export interface TopicWorkspace {
  dest: string;
  basename: string;
  branch: string | null;
  kind: string;
}
export interface WorkspaceRemoval {
  basename: string;
  root: string;
  type: "image" | "standalone" | "linked";
  common?: string;
  branch: string | null;
  inode?: string;
}

function conflict(): never {
  throw new CouncilConflictError("无法核对工作区归属或 Git 注册信息，请检查委派工作树后重试。");
}
function git(command: string, cwd: string, args: string[]): string {
  try {
    return execFileSync(command, ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return conflict();
  }
}
function registrations(command: string, common: string) {
  return git(command, common, ["worktree", "list", "--porcelain", "-z"])
    .split("\0\0")
    .filter(Boolean)
    .map((record) => record.split("\0"));
}
function repository(command: string, cwd: string) {
  return realpathSync(git(command, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
}
const managedName = /^(?:delegation|worker)-[a-f0-9-]+$/u;

export function inspectWorkspaces(
  configRoot: string,
  project: string | null,
  rows: TopicWorkspace[],
  command: string,
): WorkspaceRemoval[] {
  if (!rows.length) return [];
  const root = realpathSync(configRoot);
  const projectPath = project && lstatSync(project, { throwIfNoEntry: false }) ? realpathSync(project) : project;
  const owned = new Set(rows.map((row) => path.join(root, row.basename)));
  const plans: WorkspaceRemoval[] = [];
  for (const row of rows) {
    if (
      !managedName.test(row.basename) ||
      path.basename(row.dest) !== row.basename ||
      realpathSync(path.dirname(row.dest)) !== root
    )
      conflict();
    const dest = path.join(root, row.basename);
    const dir = lstatSync(dest, { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) conflict();
    if (
      projectPath &&
      (path.resolve(projectPath) === dest || path.resolve(projectPath).startsWith(dest + path.sep))
    )
      conflict();
    const inode = dir ? String(dir.dev) + "/" + String(dir.ino) : undefined;
    const base = { root, basename: row.basename, branch: row.branch, inode };
    if (!row.branch && row.kind === "image") {
      if (dir && lstatSync(path.join(dest, ".git"), { throwIfNoEntry: false })) conflict();
      if (dir) plans.push({ ...base, type: "image" });
      continue;
    }
    if (!row.branch?.startsWith("codex/council-")) conflict();
    if (!dir) {
      // 已清理的旧记录可能还留有路径，也可能只剩 Git 注册。
      if (project && lstatSync(project, { throwIfNoEntry: false })) {
        let common: string | undefined;
        try {
          common = repository(command, project);
        } catch {
          /* 非 Git 项目的独立 Demo */
        }
        if (
          common &&
          registrations(command, common).some(
            (entry) => entry.includes("worktree " + dest) && entry.includes("branch refs/heads/" + row.branch),
          )
        )
          plans.push({ ...base, type: "linked", common });
      }
      continue;
    }
    const common = repository(command, dest);
    const entries = registrations(command, common);
    const entry = entries.find((item) => item.includes("worktree " + dest));
    if (!entry?.includes("branch refs/heads/" + row.branch) || entry.some((field) => field.startsWith("locked")))
      conflict();
    const marker = lstatSync(path.join(dest, ".git"));
    if (marker.isDirectory() && common === path.join(dest, ".git")) {
      if (entries.some((item) => !owned.has(item[0]!.slice("worktree ".length)))) {
        throw new CouncilConflictError("独立仓库仍被其他工作树使用，请先处理关联工作树。");
      }
      plans.push({ ...base, type: "standalone", common });
    } else {
      const main = path.dirname(common);
      const standalone =
        path.basename(common) === ".git" && path.dirname(main) === root && managedName.test(path.basename(main));
      if (!marker.isFile() || (!standalone && (!project || repository(command, project) !== common))) conflict();
      plans.push({ ...base, type: "linked", common });
    }
  }
  return plans.sort((a, b) => Number(a.type === "standalone") - Number(b.type === "standalone"));
}

export function removeTopicWorkspace(configRoot: string, plan: WorkspaceRemoval, command: string): void {
  if (!managedName.test(plan.basename) || realpathSync(configRoot) !== plan.root) conflict();
  const dest = path.join(plan.root, plan.basename);
  const dir = lstatSync(dest, { throwIfNoEntry: false });
  if (dir && (!dir.isDirectory() || String(dir.dev) + "/" + String(dir.ino) !== plan.inode)) conflict();
  if (plan.type === "linked" && plan.common) {
    // 断电重试时独立仓库及其子树可能都已成功移除。
    if (!dir && !lstatSync(plan.common, { throwIfNoEntry: false })) return;
    const entry = registrations(command, plan.common).find((item) => item.includes("worktree " + dest));
    if (!entry && !dir) return;
    if (!entry?.includes("branch refs/heads/" + plan.branch) || entry.some((field) => field.startsWith("locked")))
      conflict();
    if (dir && repository(command, dest) !== plan.common) conflict();
    git(command, plan.common, ["worktree", "remove", "--force", dest]);
  } else if (dir) {
    if (plan.type === "standalone") {
      if (!plan.common || repository(command, dest) !== plan.common) conflict();
      const entries = registrations(command, plan.common);
      if (
        entries.length !== 1 ||
        !entries[0]?.includes("worktree " + dest) ||
        !entries[0].includes("branch refs/heads/" + plan.branch) ||
        entries[0].some((field) => field.startsWith("locked"))
      )
        conflict();
    }
    if (plan.type === "image" && lstatSync(path.join(dest, ".git"), { throwIfNoEntry: false })) conflict();
    rmSync(dest, { recursive: true });
  }
}
