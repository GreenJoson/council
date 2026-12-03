/** 议题行操作。菜单使用点击的议题，永久删除先展示服务端计算的清理清单。 */
import { ArrowUpRight, Clipboard, Copy, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CouncilRepository } from "../data/repository";
import type { TopicDeletionPreview } from "../data/topic-deletion";
import { useI18n } from "../i18n/I18nProvider";
import type { TopicSummary } from "../types/council";
import "../styles/topic-context-menu.css";

export interface TopicMenuAnchor {
  topic: TopicSummary;
  x: number;
  y: number;
  trigger: HTMLElement;
}
interface Props {
  anchor: TopicMenuAnchor;
  repository: CouncilRepository;
  onOpen: (id: string) => void;
  onClose: () => void;
  notify: (message: string) => void;
}
export function TopicContextMenu({ anchor, repository, onOpen, onClose, notify }: Props) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const [preview, setPreview] = useState<TopicDeletionPreview>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const close = () => {
    onClose();
    if (anchor.trigger.isConnected) anchor.trigger.focus();
  };

  useLayoutEffect(() => {
    if (confirm) {
      if (dialog.current && !dialog.current.open) {
        dialog.current.showModal();
      }
      return;
    }
    const element = menu.current!;
    element.style.left = Math.max(4, Math.min(anchor.x, window.innerWidth - element.offsetWidth - 4)) + "px";
    element.style.top = Math.max(4, Math.min(anchor.y, window.innerHeight - element.offsetHeight - 4)) + "px";
    element.querySelector("button")?.focus();
    function outside(e: PointerEvent) {
      if (!element.contains(e.target as Node)) onClose();
    }
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [anchor, confirm]); // 外部点击不抢走新目标的焦点。
  useEffect(() => {
    if (!confirm) return;
    let active = true;
    repository
      .previewTopicDeletion(anchor.topic.id)
      .then((result) => {
        if (active) setPreview(result);
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [confirm, anchor, repository]);

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      notify(t("已复制"));
    } catch {
      notify(t("复制失败，请检查剪贴板权限。"));
    }
    close();
  }
  async function remove() {
    if (!preview || busy) return;
    setBusy(true);
    setError("");
    try {
      await repository.deleteTopic(anchor.topic.id, preview.token);
      notify(t("议题及专属文件已删除"));
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("删除失败"));
      setBusy(false);
    }
  }
  return createPortal(
    confirm ? (
      <dialog
        className="create-topic-dialog topic-purge-dialog"
        ref={dialog}
        aria-labelledby="topic-purge-title"
        onCancel={(e) => {
          e.preventDefault();
          if (!busy) close();
        }}
      >
        <h2 id="topic-purge-title">{t("删除议题")}？</h2>
        <p className="purge-name">{anchor.topic.title}</p>
        {preview && (
          <>
            <dl>
              {(
                [
                  ["消息", preview.messages],
                  ["决策", preview.decisions],
                  ["任务", preview.tasks],
                  ["专属附件", preview.assets],
                  ["专属工作区", preview.worktrees],
                ] as const
              ).map(([name, total]) => (
                <div key={name}>
                  <dt>{t(name)}</dt>
                  <dd>{total}</dd>
                </div>
              ))}
            </dl>
            <p>{t("此操作不可撤销。专属工作区内未提交的文件也会删除。共享附件和项目目录中的原文件会保留。")}</p>
          </>
        )}
        {!preview && !error && <p role="status">{t("正在核对删除范围…")}</p>}
        {error && <p role="alert">{t(error)}</p>}
        <footer>
          <button type="button" autoFocus disabled={busy} onClick={close}>
            {t("取消")}
          </button>
          <button
            type="button"
            className="purge-confirm"
            disabled={!preview || busy}
            onClick={() => void remove()}
          >
            {t(busy ? "正在删除…" : "永久删除")}
          </button>
        </footer>
      </dialog>
    ) : (
      <div
        ref={menu}
        className="topic-context-menu"
        role="menu"
        aria-label={t("议题操作")}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Tab") {
            close();
            if (e.key === "Escape") e.preventDefault();
            return;
          }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const buttons = [...e.currentTarget.querySelectorAll("button")];
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next =
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? buttons.length - 1
                : (index + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        }}
      >
        <button
          role="menuitem"
          onClick={() => {
            close();
            onOpen(anchor.topic.id);
          }}
        >
          <ArrowUpRight />
          {t("打开议题")}
        </button>
        <button role="menuitem" onClick={() => void copy(anchor.topic.title)}>
          <Copy />
          {t("复制标题")}
        </button>
        {anchor.topic.question && (
          <button role="menuitem" onClick={() => void copy(anchor.topic.question!)}>
            <Copy />
            {t("复制问题正文")}
          </button>
        )}
        <button role="menuitem" onClick={() => void copy(anchor.topic.id)}>
          <Clipboard />
          {t("复制议题 ID")}
        </button>
        <button role="menuitem" className="purge-action" onClick={() => setConfirm(true)}>
          <Trash2 />
          {t("删除议题")}
        </button>
      </div>
    ),
    document.body,
  );
}
