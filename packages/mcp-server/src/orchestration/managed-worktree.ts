/** 委派、接续与 Worker 共用 Git 检出和回收规则。只回收已合并的关联工作树，保留分支。 */
import path from "node:path";
import { tmpdir } from "node:os";
import { lstat, realpath, mkdtemp, writeFile, rm } from "node:fs/promises";
import { CouncilConflictError } from "../errors.js";

type Git = (cwd: string, args: string[]) => Promise<unknown>;
export const withoutNodeModules = ":(exclude,glob)**/node_modules/**";

export async function addManagedWorktree(git: Git, repo: string, branch: string, dest: string, base: string) {
  await git(repo, ["worktree", "add", "--no-checkout", "-b", branch, dest, base]);
  try {
    // 在第一次检出前设规则；仓库已跟踪的依赖也不会先写到磁盘。
    await git(dest, ["sparse-checkout", "set", "--no-cone", "/*", "!**/node_modules/"]);
    await git(dest, ["reset", "--hard", base]);
  } catch (error) {
    // 只在本次新建工作树的初始化阶段回滚；分支保留。
    await git(repo, ["worktree", "remove", dest]).catch(() => undefined);
    throw error;
  }
}

export async function removeMergedWorktree(options: {
  managedRoot: string; project: string; dest: string; branch: string;
  git: (cwd: string, args: string[]) => Promise<string>;
  recheck: () => void;
}): Promise<void> {
  const { dest, project, branch, git } = options;
  const managed = await realpath(options.managedRoot);
  if (await realpath(path.dirname(dest)) !== managed || !/^(?:delegation|worker)-[a-f0-9-]+$/u.test(path.basename(dest))
    || !branch.startsWith("codex/council-")) throw new CouncilConflictError("目录不属于此项目的 Council 工作树。");
  const root = await realpath((await git(project, ["rev-parse", "--show-toplevel"])).trim());
  const canonical = path.join(managed, path.basename(dest));
  const registered = (await git(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0")
    .find(entry => entry.split("\0").includes("worktree " + canonical));
  const dir = await lstat(dest).catch((err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT") throw err; });
  if (!registered && !dir) return; // 兼容外部已清理，以及 Git 删除成功后进程退出的重试。
  if (!registered?.split("\0").includes("branch refs/heads/" + branch) || !dir?.isDirectory()
    || canonical === root || !(await lstat(path.join(dest, ".git"))).isFile()) {
    throw new CouncilConflictError("工作树注册信息或所属分支不匹配。");
  }
  const common = async (cwd: string) => realpath((await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
  if (await common(root) !== await common(dest)) throw new CouncilConflictError("工作树注册信息或所属分支不匹配。");
  const head = (await git(dest, ["rev-parse", "HEAD"])).trim();
  const mergedBase = (await git(root, ["merge-base", head, "HEAD"])).trim();
  if (mergedBase !== head) throw new CouncilConflictError("该分支的最新提交尚未合入项目当前分支。");
  // 不使用排除规则列出本地文件，连 .env 等被忽略的私有文件也一起保护。
  if ((await git(dest, ["status", "--porcelain=v1", "--untracked-files=no", "-z"])).length ||
    (await git(dest, ["ls-files", "--others", "-z", "--", ".", withoutNodeModules])).length) {
    throw new CouncilConflictError("工作树含未提交或需要保留的本地文件。");
  }
  // 某些项目未写 .gitignore。只对本次非强制移除忽略依赖，不改用户的 Git 配置。
  const temporary = await mkdtemp(path.join(tmpdir(), "council-git-ignore-"));
  try {
    const ignore = path.join(temporary, "exclude");
    await writeFile(ignore, "node_modules/\n");
    options.recheck();
    await git(root, ["-c", "core.excludesFile=" + ignore, "worktree", "remove", canonical]);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
