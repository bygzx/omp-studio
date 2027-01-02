// 旁路提问的动作：发起新话题（路线 B：回答与追问在过程区原生 aside 卡上；面板只读磁盘历史与发起）。
// 出错抛给调用方（斜杠命令由 sendDraft 放回草稿并提示；面板自己 reportError）。
import type { TaskId } from "../../../../shared/ipc.ts";
import { refreshBtw } from "../../store/btw-store.ts";
import { selectBtwTopic } from "./btw-ui-store.ts";

/**
 * 发起一条旁路提问（`/btw <问题>`，recordId 为 undefined 时开新话题）。成功后再对齐一次磁盘历史并切到这个话题。
 */
export async function askBtwQuestion(taskId: TaskId, question: string, recordId?: string): Promise<void> {
  const id = await window.studio.askBtw(taskId, question, recordId);
  await refreshBtw(taskId).catch((error: unknown) => console.error("getBtw 失败", error));
  selectBtwTopic(taskId, id);
}
