// TSP 任务的目标模式（omp `/goal`）：事实行 + 会话文件 → `TaskState.goal`，以及 `/goal drop` 要点的确认选择器。纯函数。
//
// 实测（omp 18.12.5，fixtures/tsp/goal-{pause-resume,drop,budget}.jsonl，test/tsp-goal.test.ts 逐帧验证）：
// - 目标状态在 omp 输入框卡片（role `omp.editor`）的"状态事实"行里，由 shared/tsp/composer-facts.ts 统一读出（`mode` 片段，
//   文字 `Goal <已用>` 或有预算时 `Goal <已用>/<预算>`，数字是 omp 缩写的 K/M/B；图标 `goal` = 进行中、`pause`（tone warning）= 已暂停、
//   `warning` = 预算用尽）。没有目标时没有这个节点。
// - 目标文字不在文档里（只在 `/goal` 选择器的标题里被截成 40 字、和一条 toast 里）：从会话文件读（omp-output/goal.ts）。
// - 开着选择器 / 弹窗时 omp 把整个输入框卡片从文档里拿掉（`del j`），卡片回来时才重新出现：卡片不在 = 不知道，沿用上一次的值；
//   卡片在而没有事实行 = 没有目标（放弃、完成都是这样）。
// - `/goal pause` → toast "Goal mode paused."；`/goal resume` → "Goal mode resumed."；`/goal drop` 先开 picker "Drop goal?"
//   （items Yes / No，id 0 / 1），确认后 toast "Goal dropped."；已有目标时再 `/goal <文字>` → toast
//   "Goal mode is already active. Use /goal to manage it, or /goal drop to start over."（没有 toast 就是创建成功：事实行出现）。
// - omp 19.8（native TSP）：
//   · `/goal budget <n|off>` 成功是 `row role=omp.notice.info`（"Goal budget set to <n>." / "Goal budget cleared."），
//     不再是 toast；warning / error 仍是 `omp.notice.warning` / `omp.notice.error` 行。
//   · `/goal pause|resume` 与 `Goal dropped.` 走 omp 的 state 状态回执，native TSP 里被隐藏：没有 toast/notice，只看输入框卡片的
//     目标事实行变化（暂停 / 继续 / 消失）。
//   · `/goal drop` 的确认是 dock 里的 `omp.overlay.hook-confirm`：标题 `omp.hook-select.title` = "Drop goal?"，两个按钮
//     `omp.btn`（`button`）`actions.click` = `pick:0`（Yes）/ `pick:1`（No）；旧版的 layer `picker` 仍然兼容。
// role / 文字是 omp 自己的命名，不在 TSP 规范里：omp 改名这些规则就失效，判断集中在 composer-facts.ts。
import type { TaskGoal } from "../ipc.ts";
import type { GoalRecord } from "../omp-output/goal.ts";
import type { GoalFact } from "./composer-facts.ts";
import {
  findNode,
  liveSurfaces,
  nodeRole,
  plainText,
  treeNodes,
  type DocNode,
  type DocSurface,
  type TspDocument,
} from "./document.ts";

const MULTIPLIER: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9 };

/** omp 的缩写数字："443" → 443，"1.2K" → 1200，"11K" → 11000，"1.5M" → 1500000；认不出为 null。 */
export function parseTokenLabel(label: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([KMB])?$/i.exec(label.trim());
  if (!match) return null;
  const value = Number.parseFloat(match[1]!) * (match[2] === undefined ? 1 : MULTIPLIER[match[2].toUpperCase()]!);
  return Number.isFinite(value) ? Math.round(value) : null;
}

/** 预算输入框 / `/goal budget` 的解析结果：正整数、清除（off），或三种非法原因。 */
export type GoalBudgetInput =
  { kind: "set"; budget: number } | { kind: "clear" } | { kind: "invalid"; reason: "empty" | "not-number" | "range" };

/**
 * 解析用户输入的 token 预算：正整数（安全整数）或 `off`（清除预算）。omp 的 `/goal budget` 用 parseInt，
 * "12abc" 会被它当成 12，所以 studio 先按整串严格校验，非数字和非法范围不发给 omp。
 */
export function parseGoalBudgetInput(raw: string): GoalBudgetInput {
  const text = raw.trim();
  if (text === "") return { kind: "invalid", reason: "empty" };
  if (/^off$/i.test(text)) return { kind: "clear" };
  if (/^[+-]?\d+$/.test(text)) {
    const budget = Number(text);
    return Number.isSafeInteger(budget) && budget > 0 ? { kind: "set", budget } : { kind: "invalid", reason: "range" };
  }
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return { kind: "invalid", reason: "range" };
  return { kind: "invalid", reason: "not-number" };
}

/** `/goal budget <预算>` 发出去的原文；`off` 表示清除预算。 */
export function goalBudgetCommand(input: { kind: "set"; budget: number } | { kind: "clear" }): string {
  return input.kind === "clear" ? "/goal budget off" : `/goal budget ${input.budget}`;
}

/** 预算调整成功时 omp 的 toast（实测 18.12.5 goal-budget："Goal budget set to 1500." / 源码 "Goal budget cleared."）。 */
export const GOAL_BUDGET_TOASTS = {
  cleared: /^Goal budget cleared\.?$/i,
  set: (budget: number) => new RegExp(`^Goal budget set to ${budget}\\.?$`, "i"),
} as const;

/**
 * 事实行 + 会话文件里的记录 → `TaskState.goal`。状态、用量、预算以事实行为准（实时）；目标文字、id、时长来自记录
 * （记录是目标还挂着的状态才用，上一个已完成的目标的记录不能串进来）；记录读不到时目标文字用 `fallbackObjective`
 * （studio 自己创建时发出去的那段字），再没有就是空串。
 */
export function taskGoalFromFact(fact: GoalFact, record: GoalRecord | null, fallbackObjective: string): TaskGoal {
  const live = record !== null && record.status !== "complete" && record.status !== "dropped" ? record : null;
  const used = parseTokenLabel(fact.usedLabel);
  const budget = fact.budgetLabel === null ? null : parseTokenLabel(fact.budgetLabel);
  return {
    id: live?.id ?? "tsp",
    objective: live?.objective ?? fallbackObjective,
    status: fact.status,
    tokensUsed: used ?? live?.tokensUsed ?? 0,
    tokenBudget: fact.budgetLabel === null ? null : (budget ?? live?.tokenBudget ?? null),
    timeUsedSeconds: live?.timeUsedSeconds ?? 0,
  };
}

// ───────── 操作 ─────────

/** `/goal pause|resume|drop` 成功时 omp 的 toast。 */
export const GOAL_TOASTS = {
  pause: /^Goal mode paused\b/i,
  resume: /^Goal mode resumed\b/i,
  drop: /^Goal dropped\b/i,
} as const;

/** omp 19.8 `omp.overlay.hook-confirm` 里的一个按钮：`id` 是按钮节点（`action` 事件的目标），`act` 是 `actions.click`（pick:0 / pick:1）。 */
export interface GoalDropChoice {
  id: string;
  act: string;
}

/**
 * `/goal drop` 打开的确认框；没开着为 null。
 * - 旧版（omp 18.12.5）：layer 里的 `picker`（"Drop goal?"，Yes / No 项的 id 是 "0" / "1"），点它是 `activate item`。
 * - omp 19.8：dock 里的 `omp.overlay.hook-confirm`（标题 "Drop goal?"），Yes / No 是 `omp.btn` 按钮 action `pick:0` / `pick:1`。
 */
export type GoalDropPrompt =
  | { kind: "picker"; sf: string; id: string; yes: string; no: string | null }
  | { kind: "confirm"; sf: string; id: string; yes: GoalDropChoice; no: GoalDropChoice | null };

/** 按钮 / 选择器项的可见文字（`p.text` 或子节点 `text`）。 */
function nodeText(surface: DocSurface, node: DocNode): string {
  const own = plainText(node).trim();
  if (own !== "") return own;
  let text = "";
  for (const child of treeNodes(surface, node.id)) {
    if (child.id !== node.id && child.k === "text") text += plainText(child);
  }
  return text.trim();
}

/** 旧版 picker：items 的 Yes / No 项 id。 */
function findDropPicker(surface: DocSurface): GoalDropPrompt | null {
  if (!surface.nodes.has("layer")) return null;
  const picker = findNode(
    surface,
    (node) => node.k === "picker" && typeof node.p["title"] === "string" && /^Drop goal\b/i.test(node.p["title"]),
    "layer",
  );
  if (!picker || !Array.isArray(picker.p["items"])) return null;
  let yes: string | null = null;
  let no: string | null = null;
  for (const item of picker.p["items"] as readonly unknown[]) {
    if (item === null || typeof item !== "object" || !("id" in item) || typeof item.id !== "string") continue;
    const label = "label" in item && typeof item.label === "string" ? item.label.trim() : "";
    if (/^yes$/i.test(label)) yes = item.id;
    else if (/^no$/i.test(label)) no = item.id;
  }
  if (yes === null) return null;
  return { kind: "picker", sf: surface.id, id: picker.id, yes, no };
}

/** omp 19.8 的 hook-confirm：确认框标题必须是 "Drop goal?"，按钮的 action 是 pick:0（Yes）/ pick:1（No）。 */
function findDropConfirm(surface: DocSurface): GoalDropPrompt | null {
  const confirm = findNode(surface, (node) => nodeRole(node) === "omp.overlay.hook-confirm");
  if (!confirm) return null;
  const title = findNode(surface, (node) => nodeRole(node) === "omp.hook-select.title", confirm.id);
  if (!title || !/^Drop goal\b/i.test(plainText(title).trim())) return null;
  let yes: GoalDropChoice | null = null;
  let no: GoalDropChoice | null = null;
  for (const node of treeNodes(surface, confirm.id)) {
    if (node.k !== "button" && nodeRole(node) !== "omp.btn") continue;
    const actions = node.p["actions"];
    if (typeof actions !== "object" || actions === null) continue;
    const act = (actions as Record<string, unknown>)["click"];
    if (typeof act !== "string" || !act.startsWith("pick:")) continue;
    const label = nodeText(surface, node);
    const choice: GoalDropChoice = { id: node.id, act };
    if (/^yes$/i.test(label) || (label === "" && act === "pick:0")) yes = choice;
    else if (/^no$/i.test(label) || (label === "" && act === "pick:1")) no = choice;
  }
  if (yes === null) return null;
  return { kind: "confirm", sf: surface.id, id: confirm.id, yes, no };
}

export function findGoalDropPrompt(doc: TspDocument): GoalDropPrompt | null {
  for (const surface of liveSurfaces(doc)) {
    const prompt = findDropPicker(surface) ?? findDropConfirm(surface);
    if (prompt !== null) return prompt;
  }
  return null;
}
