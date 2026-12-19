// `/handoff --local`（omp 19.5.0 起）在渲染进程的入口：`/handoff --local` 斜杠命令和上下文浮层里的「本地交接」按钮共用。
// 主进程发 omp 命令、等 omp 的本地交接通知并返回原文；这里解析出 brief 路径，记进 store（上下文浮层显示位置、查看入口和继续入口），
// 弹一条带「查看 brief」的 toast（斜杠命令在浮层没开时也能看到位置和继续提示）。失败由调用方处理：斜杠命令抛出后 sendDraft 把草稿放回。
import type { TFunction } from "../../../../shared/i18n/index.ts";
import type { TaskId } from "../../../../shared/ipc.ts";
import { parseLocalHandoffNotice, type LocalHandoffBrief } from "../../../../shared/tsp/local-handoff.ts";
import { createStore, useStoreValue } from "../../store/create-store.ts";
import { pushToast } from "../dialogs/toast-store.ts";
import { openFilePreview } from "../file-preview/preview-store.ts";

const results = createStore<ReadonlyMap<TaskId, LocalHandoffBrief>>(new Map());

function setLocalHandoffResult(taskId: TaskId, brief: LocalHandoffBrief): void {
  const next = new Map(results.get());
  next.set(taskId, brief);
  results.set(next);
}

/** 这个任务最近一次本地交接的 brief；没有为 null。 */
export function useLocalHandoffResult(taskId: TaskId): LocalHandoffBrief | null {
  return useStoreValue(results, (map) => map.get(taskId) ?? null);
}

/** 跑 `/handoff --local`：成功返回并记下 brief；主进程报错原样抛出（斜杠命令的发送方会把草稿放回）。 */
export async function runLocalHandoff(taskId: TaskId): Promise<LocalHandoffBrief> {
  const { text } = await window.studio.runTaskCommand(taskId, { kind: "handoff", local: true });
  const brief = parseLocalHandoffNotice(text);
  if (brief === null) throw new Error(text || "omp did not return a local handoff brief");
  setLocalHandoffResult(taskId, brief);
  return brief;
}

/** 成功提示：位置和继续入口在正文，omp 的完整通知（含"会话未改变"）在悬停；按钮打开 brief 内容预览。 */
export function notifyLocalHandoff(t: TFunction, taskId: TaskId, brief: LocalHandoffBrief): void {
  pushToast({
    message: t("board.handoffLocalToast", { path: brief.path }),
    title: brief.notice,
    durationMs: 8000,
    action: { label: t("board.handoffLocalOpen"), run: () => openFilePreview(taskId, brief.path) },
  });
}

if (typeof window !== "undefined" && "studio" in window) {
  window.studio.onTaskRemoved((taskId) => {
    if (!results.get().has(taskId as TaskId)) return;
    const next = new Map(results.get());
    next.delete(taskId as TaskId);
    results.set(next);
  });
}
