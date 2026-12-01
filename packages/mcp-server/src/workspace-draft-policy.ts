/** 工作区编辑、草稿快照与交付共用的路径和内容规则。 */
import { CouncilConflictError } from "./errors.js";
import { isProtectedProjectRelativePath } from "./project-path-policy.js";

export const FORBIDDEN_STAGED_PATH = /(?:^|\/)(?:\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)|settings\.json|[^/]+\.(?:pem|p12|pfx|key|log|sqlite3?(?:-(?:wal|shm|journal))?|db(?:-(?:wal|shm|journal))?))$/iu;
export const SECRET_DIFF_PATTERN = /(?:BEGIN [A-Z ]*PRIVATE KEY|(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"']{8,})/iu;

export function checkDraftPath(name: string): void {
  if (!name || isProtectedProjectRelativePath(name) || FORBIDDEN_STAGED_PATH.test(name)
    || /(?:^|\/)(?:data|logs|backups|release-backups)(?:\/|$)/iu.test(name)) {
    throw new CouncilConflictError("恢复草稿包含私密配置、运行数据或不支持的路径，已保留原文件，请先人工检查。");
  }
}

export function checkDraftContent(content: string): void {
  if (content.includes("\0") || content.includes("\uFFFD") || SECRET_DIFF_PATTERN.test(content)) {
    throw new CouncilConflictError("恢复草稿包含二进制内容或疑似凭据，已保留原文件，请先人工检查。");
  }
}
