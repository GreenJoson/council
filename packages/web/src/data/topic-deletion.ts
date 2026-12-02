/** 删除预览与确认共用服务端范围指纹。桌面端也通过持有工作树和资产的服务执行。 */
import { createApiUrl, jsonRequest, requestApiData, type Fetcher } from "./http-client";
export interface TopicDeletionPreview {
  title: string;
  token: string;
  messages: number;
  decisions: number;
  tasks: number;
  assets: number;
  worktrees: number;
}
export function deletionPreview(fetcher: Fetcher, base: string, id: string) {
  return requestApiData(
    fetcher,
    createApiUrl(base, `/api/v1/topics/${encodeURIComponent(id)}/deletion`),
    (data) => {
      const p = data as TopicDeletionPreview | null;
      if (
        !p ||
        typeof p.token !== "string" ||
        typeof p.title !== "string" ||
        ![p.messages, p.decisions, p.tasks, p.assets, p.worktrees].every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        throw new Error("删除预览数据无效。");
      return p;
    },
  );
}
export async function deleteConfirmedTopic(fetcher: Fetcher, base: string, id: string, token: string) {
  await requestApiData(
    fetcher,
    createApiUrl(base, `/api/v1/topics/${encodeURIComponent(id)}`),
    (value) => {
      if (!(value as { deleted?: boolean })?.deleted) throw new Error("删除结果尚未确认。");
    },
    { ...jsonRequest({ token }), method: "DELETE" },
  );
}
