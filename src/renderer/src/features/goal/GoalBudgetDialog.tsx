// 目标预算对话框：显示当前已用量和 token_budget，输入正整数调整，或输入 off 清除预算。
// 校验在本地做（空值 / 非数字 / 非法范围不发给 omp，原因写在字段下方）；omp 拒绝时把原文显示在字段下方并保留当前目标状态。
import { useEffect, useId, useState } from "react";
import type { TaskGoal, TaskId } from "../../../../shared/ipc.ts";
import { parseGoalBudgetInput } from "../../../../shared/tsp/goal.ts";
import { errorDetail } from "../../../../shared/ui/errors.ts";
import { useT } from "../../i18n/use-t.ts";
import { formatCount } from "../composer/usage-format.ts";
import { Button, FormField, TextField } from "../../ui/controls.tsx";
import { Dialog } from "../../ui/Dialog.tsx";

export function GoalBudgetDialog({
  taskId,
  goal,
  open,
  onClose,
}: {
  taskId: TaskId;
  goal: TaskGoal;
  open: boolean;
  onClose(): void;
}) {
  const t = useT();
  const inputId = useId();
  const [value, setValue] = useState(goal.tokenBudget === null ? "" : String(goal.tokenBudget));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setValue(goal.tokenBudget === null ? "" : String(goal.tokenBudget));
    setError(null);
    setBusy(false);
  }, [open, goal.tokenBudget]);

  const submit = async () => {
    if (busy) return;
    const parsed = parseGoalBudgetInput(value);
    if (parsed.kind === "invalid") {
      setError(t(`goal.budget.error.${parsed.reason}`));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await window.studio.setTaskGoalBudget(taskId, parsed.kind === "clear" ? null : parsed.budget);
      onClose();
    } catch (caught) {
      setError(errorDetail(caught) || t("error.generic"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("goal.budgetTitle")}
      desc={t("goal.budgetDesc", {
        used: formatCount(goal.tokensUsed),
        budget: goal.tokenBudget === null ? t("goal.budgetUnset") : formatCount(goal.tokenBudget),
      })}
      size="sm"
      testId="goal-budget-dialog"
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" loading={busy} testId="goal-budget-save" onClick={() => void submit()}>
            {t("goal.budgetSave")}
          </Button>
        </>
      }
    >
      <FormField label={t("goal.budgetLabel")} htmlFor={inputId} error={error}>
        <TextField
          id={inputId}
          data-autofocus=""
          width="100%"
          value={value}
          onChange={setValue}
          invalid={error !== null}
          placeholder={t("goal.budgetPlaceholder")}
          testId="goal-budget-input"
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            void submit();
          }}
        />
      </FormField>
    </Dialog>
  );
}
