// omp 的 secret 粘贴确认框（在 TspView 里原生画出）旁边只多一个“取消发送”的入口：
// 命名保护 / 仅本会话 / 按普通文字本身走 omp 确认框的控件；取消由主进程把仍开着的确认框按普通文字收起、
// 清空 omp 输入框而不提交，渲染进程按 `secret_cancelled` 恢复草稿和附件。
import type { TaskId } from "../../../../shared/ipc.ts";
import { findSecretPastePrompt } from "../../../../shared/tsp/secret-paste.ts";
import type { TspDocument } from "../../../../shared/tsp/document.ts";
import { useT } from "../../i18n/use-t.ts";
import { reportErrorNow } from "../../ui/errors.ts";
import { Button } from "../../ui/controls.tsx";
import { useTspDerived } from "../tsp/tsp-store.ts";

const SECRET_PROMPT_NODES = { roles: ["omp.secret-paste.line"] } as const;

function hasSecretPrompt(doc: TspDocument): boolean {
  return findSecretPastePrompt(doc) !== null;
}

export function SecretPasteBar({ taskId }: { taskId: TaskId }) {
  const t = useT();
  const active = useTspDerived(taskId, hasSecretPrompt, Object.is, SECRET_PROMPT_NODES) === true;
  if (!active) return null;
  return (
    <div className="secret-paste-bar" data-testid="secret-paste-bar" role="status">
      <span>{t("composer.secretPrompt")}</span>
      <Button
        size="sm"
        testId="secret-cancel"
        onClick={() => {
          window.studio.cancelSecretPaste(taskId).catch(reportErrorNow);
        }}
      >
        {t("composer.secretCancel")}
      </Button>
    </div>
  );
}
