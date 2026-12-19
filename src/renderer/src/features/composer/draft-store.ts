// 输入框草稿（按任务）：内存里一份，文字和附件经主进程防抖存盘（下面的持久化段）。
// 文字和附件分开存：打字只发文字（不重发图片 base64）；图片、文件、大段粘贴只在附件真的变了时才发。
import { createT, type MessageKey } from "../../../../shared/i18n/index.ts";
import type { DraftSaveWarning, RestoredDraft, TaskId } from "../../../../shared/ipc.ts";
import { reportErrorNow } from "../../ui/errors.ts";
import { currentLocale } from "../../store/settings-store.ts";
import { pushToast } from "../dialogs/index.ts";
import { createStore, useStoreValue } from "../../store/create-store.ts";
import { appendDraft, draftFromRestored, EMPTY_DRAFT, reconcileDraft, type Draft } from "./composer-tokens.ts";
import { attachmentsOf, restoredDrafts, sameDraftAttachments } from "./draft-persistence.ts";

export type { Draft } from "./composer-tokens.ts";

const drafts = createStore<Readonly<Record<string, Draft>>>({});

export function useDraft(taskId: TaskId): Draft {
  return useStoreValue(drafts, (state) => state[taskId] ?? EMPTY_DRAFT);
}

export function getDraft(taskId: TaskId): Draft {
  return drafts.get()[taskId] ?? EMPTY_DRAFT;
}

export function setDraft(taskId: TaskId, draft: Draft): void {
  drafts.set({ ...drafts.get(), [taskId]: draft });
  scheduleSave(taskId, draft);
}

/** 换掉文字；文字里不再引用的附件（图片、大段粘贴）跟着删。 */
export function setDraftText(taskId: TaskId, text: string): void {
  setDraft(taskId, reconcileDraft({ ...getDraft(taskId), text }));
}

/** 清空草稿（发送后）。 */
export function clearDraft(taskId: TaskId): void {
  setDraft(taskId, EMPTY_DRAFT);
}

// ───── 持久化：文字和附件分开防抖存盘（主进程落盘；写入失败只报错，不动内存里的草稿） ─────
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingText = new Map<string, string>();
const pendingAttachments = new Map<string, Draft>();
const touched = new Set<string>();
const lastSavedText = new Map<string, string>();
const lastSavedAttachments = new Map<string, Draft>();
const lastWarnings = new Map<string, string>();

const warningKeys: Record<DraftSaveWarning, MessageKey> = {
  images: "composer.draft.imagesTooLarge",
  pastes: "composer.draft.pastesTooLarge",
  files: "composer.draft.filesUnavailable",
};

function showWarnings(key: string, warnings: readonly DraftSaveWarning[]): void {
  if (warnings.length === 0) {
    lastWarnings.delete(key);
    return;
  }
  const signature = `${key}:${warnings.join(",")}`;
  if (lastWarnings.get(key) === signature) return;
  lastWarnings.set(key, signature);
  const t = createT(currentLocale());
  pushToast({ level: "warning", message: warnings.map((warning) => t(warningKeys[warning])).join(" · ") });
}

function scheduleSave(key: string, draft: Draft): void {
  touched.add(key);
  if (lastSavedText.get(key) !== draft.text) pendingText.set(key, draft.text);
  else pendingText.delete(key);
  if (!sameDraftAttachments(lastSavedAttachments.get(key), draft)) pendingAttachments.set(key, draft);
  else pendingAttachments.delete(key);
  clearTimeout(saveTimers.get(key));
  saveTimers.delete(key);
  if (!pendingText.has(key) && !pendingAttachments.has(key)) return;
  saveTimers.set(
    key,
    setTimeout(() => flushKey(key), 400),
  );
}

function flushKey(key: string): void {
  // 同一个 key 的文字和附件一起冲刷：先文字再附件；主进程按顺序串行合并，空文字 / 空附件会删掉整条草稿和附件文件。
  clearTimeout(saveTimers.get(key));
  saveTimers.delete(key);
  const text = pendingText.get(key);
  const draft = pendingAttachments.get(key);
  pendingText.delete(key);
  pendingAttachments.delete(key);
  if (text !== undefined) {
    // 先乐观记成已保存：发送清空后马上失败恢复同一段文字时，不会因为 lastSaved 还是旧值而跳过重存。
    const previous = lastSavedText.get(key);
    lastSavedText.set(key, text);
    window.studio.saveDraft(key, text).then(
      () => {},
      (error: unknown) => {
        if (lastSavedText.get(key) === text && !pendingText.has(key)) {
          if (previous === undefined) lastSavedText.delete(key);
          else lastSavedText.set(key, previous);
        }
        reportErrorNow(error);
      },
    );
  }
  if (draft !== undefined) {
    const previous = lastSavedAttachments.get(key);
    lastSavedAttachments.set(key, draft);
    window.studio.saveDraftAttachments(key, attachmentsOf(draft)).then(
      (result) => showWarnings(key, result.warnings),
      (error: unknown) => {
        if (lastSavedAttachments.get(key) === draft && !pendingAttachments.has(key)) {
          if (previous === undefined) lastSavedAttachments.delete(key);
          else lastSavedAttachments.set(key, previous);
        }
        reportErrorNow(error);
      },
    );
  }
}

/** 立刻把某个 key 还在防抖里的草稿发给主进程（发送清空草稿时用：确认 / 取消之前 drafts.json 就不再留旧明文）。 */
export function flushDraft(key: string): void {
  flushKey(key);
}

/** 立刻把还在防抖里的草稿发给主进程：关窗、刷新、切后台时调用，否则最后几个字会丢。 */
function flushDrafts(): void {
  const keys = new Set([...pendingText.keys(), ...pendingAttachments.keys()]);
  for (const key of keys) flushKey(key);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushDrafts);
  window.addEventListener("beforeunload", flushDrafts);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flushDrafts());
}

// 任务删除 / 归档：内存里的草稿、待存的定时器和记录一并丢（主进程那边的 drafts.json 条目和附件文件由主进程删）。草稿页的键是按项目的，不会等于任务 id。
if (typeof window !== "undefined" && "studio" in window) {
  window.studio.onTaskRemoved((taskId) => {
    clearTimeout(saveTimers.get(taskId));
    saveTimers.delete(taskId);
    pendingText.delete(taskId);
    pendingAttachments.delete(taskId);
    touched.delete(taskId);
    lastSavedText.delete(taskId);
    lastSavedAttachments.delete(taskId);
    lastWarnings.delete(taskId);
    const { [taskId]: _removed, ...rest } = drafts.get();
    drafts.set(rest);
  });
}

/** 启动时把已存的草稿读回来（文字、图片、文件、大段粘贴）；用户在读回来之前已经打过字的 key 不覆盖。 */
if (typeof window !== "undefined" && "studio" in window) {
  window.studio.getDraftStates().then(
    (saved) => {
      const current = drafts.get();
      const restored = restoredDrafts(saved, current, touched);
      for (const key of Object.keys(saved)) {
        if (touched.has(key)) continue;
        const draft = restored[key]!;
        lastSavedText.set(key, draft.text);
        lastSavedAttachments.set(key, draft);
      }
      drafts.set(restored);
    },
    (error: unknown) => reportErrorNow(error),
  );
}

/** 把撤回 / 预填的消息放回草稿末尾（空行分隔，图片作为附件）。 */
export function appendToDraft(taskId: TaskId, restored: readonly RestoredDraft[]): void {
  setDraft(taskId, appendDraft(getDraft(taskId), draftFromRestored(restored)));
}

/** 发送失败：把整份草稿（文字、图片、文件、大段粘贴）接回现在的草稿后面。 */
export function restoreDraft(taskId: TaskId, draft: Draft): void {
  setDraft(taskId, appendDraft(getDraft(taskId), draft));
}

/** omp 往它自己（studio 不画）的输入框里写了草稿（Ctrl+R 选中的历史、排队消息的 Edit、`/annotate`、`/plan` 预填，可带图片）：主进程已清空那边，接进这个任务的草稿。 */
if (typeof window !== "undefined" && "studio" in window) {
  window.studio.onComposerPrefill(({ taskId, draft }) => appendToDraft(taskId, [draft]));
}
