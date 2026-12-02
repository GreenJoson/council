/** 随项目和内容 revision 重读；写后同步本地结果，拒绝迟到的旧请求覆盖新状态。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkflowBoard, WorkflowCommand } from "council-orchestrator/product-workflow";
import { createWorkflowRepository } from "../../data/workflow-repository";
import { getErrorMessage } from "../../data/error-message";
import type { WorkspaceSnapshot } from "../../types/council";

export function useWorkflowBoard(workspace: WorkspaceSnapshot, projectPath?: string) {
  const repository = useMemo(
    () => createWorkflowRepository(projectPath, workspace.project.id),
    [projectPath, workspace.project.id],
  );
  const [board, setBoard] = useState<WorkflowBoard>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const sequence = useRef(0);
  const writing = useRef(false);
  const reload = useCallback(() => setRetry((v) => v + 1), []);
  useEffect(() => {
    const n = ++sequence.current;
    void repository
      .read(workspace)
      .then((result) => {
        if (n === sequence.current) {
          setBoard(result);
          setError("");
        }
      })
      .catch((reason) => {
        if (n === sequence.current) setError(getErrorMessage(reason));
      });
    return () => {
      sequence.current++;
    };
  }, [repository, workspace, retry]);
  async function apply(command: WorkflowCommand) {
    if (writing.current) return false;
    writing.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await repository.apply(command, workspace);
      sequence.current++;
      setBoard(result);
      return true;
    } catch (reason) {
      setError(getErrorMessage(reason));
      return false;
    } finally {
      setBusy(false);
      writing.current = false;
    }
  }
  return { board, busy, error, reload, apply };
}
