// 目标模式（omp goal）的纯函数：`/goal` 参数解析、目标条上能点哪些按钮、用量和用时文字、自动继续设置的改写。
// 语义出自实测（见 docs/architecture/conversation.md 的"目标模式"一节）。
import type { TaskGoal } from "../../../../shared/ipc.ts";
import { formatCount } from "../composer/usage-format.ts";
import { formatDuration } from "../tsp/turn-footer.ts";

export type GoalButton = "pause" | "resume" | "drop";

/**
 * `/goal` 后面的文字：空 = 显示当前目标；单独一个 pause / resume / drop 是操作；`budget [值]` 查看 / 调整预算；
 * 其余整段是新目标（和 omp 的子命令判定一致：`budget` 后面必须有空白或结尾才算子命令）。
 */
export type GoalArgs =
  | { kind: "show" }
  | { kind: "op"; op: GoalButton }
  | { kind: "budget"; raw: string }
  | { kind: "create"; objective: string };

export function parseGoalArgs(args: string): GoalArgs {
  const text = args.trim();
  if (text === "") return { kind: "show" };
  const lower = text.toLowerCase();
  if (lower === "pause" || lower === "resume" || lower === "drop") return { kind: "op", op: lower };
  const budget = /^budget(?:\s+([\s\S]*))?$/i.exec(text);
  if (budget) return { kind: "budget", raw: (budget[1] ?? "").trim() };
  return { kind: "create", objective: text };
}

/**
 * 目标条和命令面板上现在能做的操作。omp 的 `resume` 只恢复 paused 的目标（rpc.md），budget-limited 的只能放弃；
 * pause 只对进行中的有意义；任何还挂着的目标都能放弃。
 */
export function goalButtons(goal: TaskGoal | null): GoalButton[] {
  if (!goal) return [];
  if (goal.status === "active") return ["pause", "drop"];
  if (goal.status === "paused") return ["resume", "drop"];
  return ["drop"];
}

/**
 * 目标条上能否调整预算：omp 只允许进行中 / 预算耗尽的目标改预算（暂停的目标要先继续；
 * `/goal budget` 在暂停时只写警告 "Resume the goal before adjusting the budget."）。
 */
export function goalCanAdjustBudget(goal: TaskGoal | null): boolean {
  return goal !== null && (goal.status === "active" || goal.status === "budget-limited");
}

/** 目标条上的用量：有预算时 "已用 / 预算"，没有时只有已用。 */
export function goalUsage(goal: Pick<TaskGoal, "tokensUsed" | "tokenBudget">): string {
  return goal.tokenBudget === null
    ? formatCount(goal.tokensUsed)
    : `${formatCount(goal.tokensUsed)} / ${formatCount(goal.tokenBudget)}`;
}

/** 目标已用时间（omp 只计进行中的时间）：16 → "16s"，754 → "12m34s"，7980 → "2h13m"。 */
export function goalElapsed(seconds: number): string {
  const whole = Math.floor(seconds);
  return whole < 60 ? `${whole}s` : formatDuration(whole * 1000);
}
