// 上下文构成浮层里"压缩"一栏（任务里才有）：第一行左边是 omp 的自动压缩触发点，右边是"立即压缩"（/compact）、"本地交接"（/handoff --local）
// 和"交接"（/handoff）三个按钮；下面一行是压缩摘要的状态（预生成中 / 已备好）。数据是 TaskState.contextCompaction（omp 输入框卡片上上下文
// meter 里的 marks 和标题，shared/tsp/context-compaction.ts）：omp 没给的（自动压缩关着、没开摘要预生成、摘要没在生成）就不显示那段文字，不编。
// 三个按钮走 runTaskCommand（主进程拼 `/compact` / `/handoff --local` / `/handoff`，等 omp 写出压缩分隔、本地交接通知或错误行）；
// 任务不空闲时（omp 在跑一轮、等你确认）omp 会拒绝，按钮置灰。本地交接成功后显示 brief 的位置、查看内容（右栏预览）和继续入口
// （同一项目新建任务，把 brief 附给新会话）；斜杠命令 `/handoff --local` 和这个按钮共用 local-handoff.ts 的流程。
import { useState } from "react";
import type { TaskState } from "../../../../shared/ipc.ts";
import { useT } from "../../i18n/use-t.ts";
import { Button } from "../../ui/controls.tsx";
import { reportOmpError } from "../../ui/errors.ts";
import { pushToast } from "../dialogs/toast-store.ts";
import { startDraft } from "../empty/index.ts";
import { openFilePreview } from "../file-preview/preview-store.ts";
import { notifyLocalHandoff, runLocalHandoff, useLocalHandoffResult } from "./local-handoff.ts";

type Kind = "compact" | "handoff" | "handoffLocal";

export function ContextCompact({ task }: { task: TaskState }) {
  const t = useT();
  const [busy, setBusy] = useState<Kind | null>(null);
  const brief = useLocalHandoffResult(task.id);
  const info = task.contextCompaction;
  const idle = task.status === "idle";
  const run = (kind: Kind) => {
    setBusy(kind);
    if (kind === "handoffLocal") {
      runLocalHandoff(task.id)
        .then(
          (result) => notifyLocalHandoff(t, task.id, result),
          (error: unknown) => reportOmpError(t, error),
        )
        .finally(() => setBusy(null));
      return;
    }
    window.studio
      .runTaskCommand(task.id, { kind })
      .then(
        () => pushToast({ message: t(kind === "compact" ? "board.compactDone" : "board.handoffDone") }),
        (error: unknown) => reportOmpError(t, error),
      )
      .finally(() => setBusy(null));
  };
  return (
    <div className="ctx-compact" data-testid="context-compaction">
      <div className="ctx-compact-row">
        {info !== null && (
          <p className="ctx-compact-line" data-testid="context-auto-at">
            {t("board.ctxAutoAt", { p: Math.round(info.autoAtPercent) })}
          </p>
        )}
        <div className="ctx-compact-actions">
          <Button
            size="sm"
            testId="context-compact"
            title={idle ? undefined : t("board.compactNeedIdle")}
            loading={busy === "compact"}
            disabled={!idle || busy !== null}
            onClick={() => run("compact")}
          >
            {t("board.compactNow")}
          </Button>
          <Button
            size="sm"
            testId="context-handoff-local"
            title={idle ? t("board.handoffLocalTip") : t("board.compactNeedIdle")}
            loading={busy === "handoffLocal"}
            disabled={!idle || busy !== null}
            onClick={() => run("handoffLocal")}
          >
            {t("board.handoffLocal")}
          </Button>
          <Button
            size="sm"
            testId="context-handoff"
            title={idle ? t("board.handoffTip") : t("board.compactNeedIdle")}
            loading={busy === "handoff"}
            disabled={!idle || busy !== null}
            onClick={() => run("handoff")}
          >
            {t("board.handoff")}
          </Button>
        </div>
      </div>
      {brief !== null && (
        <div className="ctx-handoff-result" data-testid="local-handoff-result">
          <p className="ctx-compact-line" data-testid="local-handoff-saved">
            {t("board.handoffLocalSaved")}
          </p>
          <p className="ctx-compact-line ctx-handoff-path" data-testid="local-handoff-path" title={brief.path}>
            {t("board.handoffLocalPath", { path: brief.path })}
          </p>
          <p className="ctx-compact-line" data-testid="local-handoff-continue">
            {t("board.handoffLocalContinue")}
          </p>
          <div className="ctx-compact-actions">
            <Button
              size="sm"
              testId="local-handoff-open"
              title={brief.path}
              onClick={() => openFilePreview(task.id, brief.path)}
            >
              {t("board.handoffLocalOpen")}
            </Button>
            <Button size="sm" testId="local-handoff-new" onClick={() => startDraft(task.projectId)}>
              {t("board.handoffLocalNew")}
            </Button>
          </div>
        </div>
      )}
      {info?.summary != null && (
        <p className="ctx-compact-line" data-testid="context-summary" data-state={info.summary}>
          {t("board.ctxSummary", {
            state: t(info.summary === "running" ? "board.ctxSummaryRunning" : "board.ctxSummaryReady"),
          })}
        </p>
      )}
    </div>
  );
}
