// 目标模式的纯函数：/goal 参数、按钮、用量文字。
import { describe, expect, it } from "vitest";
import type { TaskGoal } from "../src/shared/ipc.ts";
import {
  goalButtons,
  goalCanAdjustBudget,
  goalElapsed,
  goalUsage,
  parseGoalArgs,
} from "../src/renderer/src/features/goal/goal-model.ts";

const goal = (extra: Partial<TaskGoal> = {}): TaskGoal => ({
  id: "g",
  objective: "o",
  status: "active",
  tokensUsed: 0,
  tokenBudget: null,
  timeUsedSeconds: 0,
  ...extra,
});

describe("parseGoalArgs", () => {
  it("空 = 显示当前目标；单独的 pause / resume / drop（不分大小写）是操作；其余整段是目标", () => {
    expect(parseGoalArgs("")).toEqual({ kind: "show" });
    expect(parseGoalArgs("   ")).toEqual({ kind: "show" });
    expect(parseGoalArgs("Pause")).toEqual({ kind: "op", op: "pause" });
    expect(parseGoalArgs("resume")).toEqual({ kind: "op", op: "resume" });
    expect(parseGoalArgs("DROP")).toEqual({ kind: "op", op: "drop" });
    expect(parseGoalArgs("pause the deploy")).toEqual({ kind: "create", objective: "pause the deploy" });
    expect(parseGoalArgs("把测试跑绿")).toEqual({ kind: "create", objective: "把测试跑绿" });
  });

  it("budget 子命令：带值调整、单独查看、off 清除；budgetary 之类的词仍算新目标", () => {
    expect(parseGoalArgs("budget 5000")).toEqual({ kind: "budget", raw: "5000" });
    expect(parseGoalArgs("BUDGET off")).toEqual({ kind: "budget", raw: "off" });
    expect(parseGoalArgs("budget")).toEqual({ kind: "budget", raw: "" });
    expect(parseGoalArgs("budget  12abc ")).toEqual({ kind: "budget", raw: "12abc" });
    expect(parseGoalArgs("budgetary work")).toEqual({ kind: "create", objective: "budgetary work" });
  });
});

describe("goalButtons", () => {
  it("没有目标没有按钮；进行中可暂停；暂停可继续；预算用尽只能放弃", () => {
    expect(goalButtons(null)).toEqual([]);
    expect(goalButtons(goal())).toEqual(["pause", "drop"]);
    expect(goalButtons(goal({ status: "paused" }))).toEqual(["resume", "drop"]);
    expect(goalButtons(goal({ status: "budget-limited" }))).toEqual(["drop"]);
  });
});

describe("goalCanAdjustBudget", () => {
  it("进行中和预算耗尽可以调整预算；暂停和没有目标不行（omp 的 /goal budget 只接受进行中的目标）", () => {
    expect(goalCanAdjustBudget(null)).toBe(false);
    expect(goalCanAdjustBudget(goal())).toBe(true);
    expect(goalCanAdjustBudget(goal({ status: "budget-limited" }))).toBe(true);
    expect(goalCanAdjustBudget(goal({ status: "paused" }))).toBe(false);
  });
});

describe("goalUsage", () => {
  it("有预算时显示 已用 / 预算", () => {
    expect(goalUsage({ tokensUsed: 9_323, tokenBudget: 20_000 })).toBe("9.3K / 20K");
    expect(goalUsage({ tokensUsed: 800, tokenBudget: null })).toBe("800");
  });
});

describe("goalElapsed", () => {
  it("不到一分钟只写整秒，再往上按 omp 的写法", () => {
    expect(goalElapsed(16.7)).toBe("16s");
    expect(goalElapsed(754)).toBe("12m34s");
    expect(goalElapsed(7_980)).toBe("2h13m");
  });
});
