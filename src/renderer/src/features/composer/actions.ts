// 输入框的几个动作：发送、停止并取回排队消息。Composer 和命令面板的事件都走这里。
import { reportError } from "../../ui/errors.ts";
import type { ProjectId, TaskId } from "../../../../shared/ipc.ts";
import type { TFunction } from "../../../../shared/i18n/index.ts";
import { pushToast } from "../dialogs/index.ts";
import { requestStickToBottom } from "../conversation/scroll-bus.ts";
import { appendToDraft, clearDraft, flushDraft, getDraft, restoreDraft } from "./draft-store.ts";
import { buildSubmission, historyText } from "./composer-tokens.ts";
import { recordHistory, replaceHistory } from "./history-store.ts";
import { mayContainSecret, redactSecretCandidates } from "../../../../shared/tsp/secret-paste.ts";
import { stopToasts } from "./stop-outcome.ts";
import { findStudioSlash, handledCommands, type SlashRunResult } from "./studio-slash.ts";
import { studioSlashCommands } from "./studio-slash-table.ts";

export type Delivery = "steer" | "followUp";

/**
 * 发送草稿。先清空输入框（乐观），发送失败再放回去并提示；发送后强制吸底。
 * studio 接管的斜杠命令（studio-slash-table.ts）不发给 omp；别的 `/` `!` 开头的文字原样交给 omp（它自己处理并在过程区里画界面）。
 */
export async function sendDraft(
  taskId: TaskId,
  whenBusy: Delivery,
  t: TFunction,
  projectId?: ProjectId,
): Promise<void> {
  const draft = getDraft(taskId);
  // 粘贴占位符换回原文、图片占位符按出现的编号重排（和 omp 提交时一样，composer-tokens.ts）。
  const submission = buildSubmission(draft);
  const text = submission.text.trim();
  if (text === "" && submission.images.length === 0 && submission.files.length === 0) return;
  const history = historyText(draft);
  const candidate = mayContainSecret(history);
  const recorded = candidate ? redactSecretCandidates(history) : history;
  // 同步先记进历史（普通文字原文，候选凭据先占位符；确认保护后保持占位，选普通文字再换回原文）。
  if (projectId !== undefined) recordHistory(projectId, history, { redactSecrets: candidate });
  const studio = submission.images.length === 0 ? findStudioSlash(text, handledCommands(studioSlashCommands)) : null;
  clearDraft(taskId);
  // 马上把空的草稿落盘：粘贴 / 输入里的凭据明文在 omp 确认保护前就算已经自动存过，也不再留在 drafts.json。
  flushDraft(taskId);
  if (studio !== null) {
    let outcome: SlashRunResult | void;
    try {
      outcome = await studio.command.run(taskId, studio.args, t);
    } catch (error) {
      restoreDraft(taskId, draft);
      flushDraft(taskId);
      reportError(t, error);
      return;
    }
    // studio 认得这条命令的参数就办完了；不认得（"omp"）时原文照常发给 omp。
    if (outcome !== "omp") {
      if (projectId !== undefined && candidate) replaceHistory(projectId, recorded, history);
      return;
    }
  }
  requestStickToBottom(taskId);
  try {
    const result = await window.studio.sendPrompt(taskId, {
      text,
      ...(submission.images.length > 0 ? { images: submission.images } : {}),
      ...(submission.files.length > 0 ? { fileIds: submission.files.map((file) => file.id) } : {}),
      whenBusy,
    });
    if (projectId !== undefined && candidate && !result.protected) replaceHistory(projectId, recorded, history);
  } catch (error) {
    restoreDraft(taskId, draft);
    flushDraft(taskId);
    if (!(error instanceof Error && error.message.startsWith("secret_cancelled")))
      reportError(t, error, t("msg.sendFailed"));
  }
}

/** 停止：撤回排队消息并中止；返回的消息按原文追加回草稿。 */
export async function stopAndRestore(taskId: TaskId, t: TFunction): Promise<void> {
  try {
    const restored = await window.studio.stopTask(taskId);
    const queued = [...restored.steering, ...restored.followUp];
    if (queued.length > 0) appendToDraft(taskId, queued);
    for (const toast of stopToasts(restored)) {
      const message = toast.count === undefined ? t(toast.key) : t(toast.key, { count: toast.count });
      pushToast(toast.level ? { level: toast.level, message } : { message });
    }
  } catch (error) {
    reportError(t, error);
  }
}
