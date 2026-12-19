// 草稿持久化的纯函数（不碰 window / DOM，单测覆盖）：启动恢复时哪些 key 不覆盖、附件部分有没有变、发给主进程的载荷。
import type { DraftAttachmentsInput, PersistedDraft } from "../../../../shared/ipc.ts";
import { draftFromPersisted, type Draft } from "./composer-tokens.ts";

type DraftAttachments = Pick<Draft, "images" | "files" | "pastes" | "pasteCounter">;

/** 草稿的附件部分 → saveDraftAttachments 的载荷（粘贴编号键转成字符串，和 JSON 一致）。 */
export function attachmentsOf(draft: DraftAttachments): DraftAttachmentsInput {
  return {
    images: draft.images.map((image) => ({ ...image })),
    files: draft.files.map((file) => ({ ...file })),
    pastes: Object.fromEntries(Object.entries(draft.pastes).map(([n, content]) => [String(n), content])),
    pasteCounter: draft.pasteCounter,
  };
}

/** 附件有没有变：setDraftText 不会换数组引用，只有插入 / 删除附件才换，所以引用比较就够（不用序列化大段 base64）。 */
export function sameDraftAttachments(previous: DraftAttachments | undefined, next: DraftAttachments): boolean {
  return (
    previous !== undefined &&
    previous.images === next.images &&
    previous.files === next.files &&
    previous.pastes === next.pastes &&
    previous.pasteCounter === next.pasteCounter
  );
}

/**
 * 启动时合并主进程读回来的草稿：用户在读回来之前已经打过字的 key（touched）不覆盖。
 * 其余 key 各自独立恢复，切任务不会互相串。
 */
export function restoredDrafts(
  saved: Readonly<Record<string, PersistedDraft>>,
  current: Readonly<Record<string, Draft>>,
  touched: ReadonlySet<string>,
): Record<string, Draft> {
  const restored: Record<string, Draft> = {};
  for (const [key, persisted] of Object.entries(saved)) {
    if (!touched.has(key)) restored[key] = draftFromPersisted(persisted);
  }
  return { ...restored, ...current };
}
