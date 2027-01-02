// TSP 任务的会话命令：切模型 / 思考强度、读上下文报告、斜杠命令（`/compact` `/handoff` `/todo` 模式命令、`/goal`、`/fast` `/slow`）。
// 都是往 omp 的输入框发命令（或点输入框卡片上的控件）再等 omp 的回应；一律串在任务的界面操作队列里（宿主的 `exclusive`）。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parse } from "yaml";
import type { ContextReport, ModelKey, TaskState, TaskThinkingLevel } from "../../shared/ipc.ts";
import {
  findNode,
  liveSurfaces,
  nodeRole,
  plainText,
  treeNodes,
  type DocNode,
  type DocSurface,
  type TspDocument,
} from "../../shared/tsp/document.ts";
import {
  ACTION_CYCLE_THINKING,
  ACTION_PICK_MODEL,
  TSP_COMPOSER_UNAVAILABLE,
  deriveComposerInfo,
  findComposerTargets,
  findPicker,
  statusToastTexts,
  type TspComposerInfo,
  type TspComposerTargets,
} from "../../shared/tsp/composer-state.ts";
import { compactionMark, compactionOutcome } from "../../shared/tsp/compaction.ts";
import { localHandoffMark, localHandoffOutcome, localHandoffVersionError } from "../../shared/tsp/local-handoff.ts";
import { errorLines, newErrorLine, warningLines } from "../../shared/tsp/error-lines.ts";
import { deriveTodoPhases } from "../../shared/tsp/todos.ts";
import { ACTION_CONTEXT_REPORT, findContextReport } from "../../shared/tsp/context-report.ts";
import { deriveTaskStatus } from "../../shared/tsp/task-status.ts";
import { findMessageTarget } from "../../shared/tsp/gate.ts";
import { GOAL_BUDGET_TOASTS, GOAL_TOASTS, findGoalDropPrompt, goalBudgetCommand } from "../../shared/tsp/goal.ts";
import {
  deriveComposerFacts,
  modeCommandBlocker,
  modeCommandDone,
  type ComposerMode,
  type ModeOp,
} from "../../shared/tsp/composer-facts.ts";
import type { GoalOp } from "../../shared/omp-wire/rpc-wire.generated.ts";
import { toTaskThinkingLevel } from "../../shared/ui/new-task-default.ts";
import { resolveAgentDir } from "../history/session-index.ts";
import { log } from "../log/log.ts";
import type { TspSession } from "../tsp/tsp-session.ts";
import type { TspGoalTracker } from "./tsp-goal.ts";
import { sessionFileMissing } from "./session-file-missing.ts";

/** 切模型、切思考强度时等 omp 响应的上限：选择器（要读模型目录）打开、确认提示出现。 */
export const PICKER_TIMEOUT_MS = 8_000;
export const CONFIRM_TIMEOUT_MS = 5_000;
export const ESC_KEY = "\x1b";
/** `runQuietCommand` 观察 toast 的时长；到点没有 toast 就算成功。 */
const QUIET_SETTLE_MS = 1_500;
/** `/compact` 要调模型：等压缩结局的上限。 */
const COMPACT_TIMEOUT_MS = 5 * 60_000;
/** `/handoff --local` 只读会话并写本地 brief，不经模型；给磁盘慢的机器留足余量。 */
const LOCAL_HANDOFF_TIMEOUT_MS = 15_000;
/** `/delete` 之后等会话文件消失的上限和轮询间隔（实测删除在 200ms 内完成）。 */
const DELETE_TIMEOUT_MS = 10_000;
const DELETE_POLL_MS = 100;
const QUIET_SETTLED = "quiet-settled";
/** `/fast` 等输入框状态切换的确认上限（旧版 5s 假超时，收紧到 3s）。 */
const FAST_TIMEOUT_MS = 3_000;
/** `/modelpreset` 确认：超时上限、分片等待、配置核对与短 settle。 */
const PRESET_TIMEOUT_MS = 3_000;
const PRESET_SLICE_MS = 200;
const PRESET_CONFIG_FIRST_MS = 400;
const PRESET_SETTLE_MS = 1_800;
const PRESET_SLICE_TIMEOUT = "preset-slice-timeout";
/** `/todo` 没有 HUD 变化时（空待办上的 no-op）的短 settle。 */
const TODO_SETTLE_MS = 2_000;
const TODO_SETTLED = "todo-settled";
/** 思考强度循环的最多步数（omp 最多 8 个级别，转满一圈就不会再有新的）。 */
const MAX_THINKING_CYCLES = 10;
/**
 * omp 自己冒出来、和刚发的命令无关的状态回执：新进程起来约一秒后的 MCP 挂载通知（`xdev: xd://: mounted …`）、
 * 后台作业结束（`Background task … completed`）、更新提示。等命令的回应时它们既不是结果也不是失败。
 */
const AMBIENT_TOAST = /^(?:xdev: |Background task .* completed|Update available)/;

/** 发送后新出现的、不是 omp 自发通知的状态 toast。和发送前文字完全相同的认不出（omp 复用同一个 toast 节点，只换文字）。 */
function freshToast(document: TspDocument, before: readonly string[]): string | undefined {
  return statusToastTexts(document).find((toast) => !before.includes(toast) && !AMBIENT_TOAST.test(toast));
}

/** 回执通道：旧版 toast、omp 19.8+ 的 inline 状态行（info）、omp 19.9+ 的 warning 行。 */
type ReceiptChannel = "toast" | "info" | "warning";
interface Receipt {
  channel: ReceiptChannel;
  text: string;
}

function receiptChannel(node: DocNode): ReceiptChannel | null {
  const role = nodeRole(node) ?? "";
  if (node.k === "toast" && role.startsWith("omp.toast")) return "toast";
  if (node.k === "row" && role === "omp.notice.info") return "info";
  if (node.k === "row" && role === "omp.notice.warning") return "warning";
  return null;
}

/** 状态回执节点的文字：旧版 toast 是 `p.text`；omp 19.8 的 `row role=omp.notice.info` 是子 `text` 节点拼起来。 */
function statusNodeText(surface: DocSurface, node: DocNode): string {
  if (node.k !== "row") return plainText(node);
  let text = "";
  for (const child of treeNodes(surface, node.id)) {
    if (child.id !== node.id && child.k === "text") text += plainText(child);
  }
  return text;
}

/**
 * 发送前文档里的状态回执节点：旧版 `toast role=omp.toast.*`、omp 19.8+ 的 `row role=omp.notice.info`
 * 和 `row role=omp.notice.warning`（按节点身份比较，连原地改成同一句文字的也能认出来）。
 */
function statusNodes(document: TspDocument): Map<string, DocNode> {
  const nodes = new Map<string, DocNode>();
  for (const surface of liveSurfaces(document)) {
    for (const node of treeNodes(surface)) {
      if (receiptChannel(node) !== null) nodes.set(`${surface.id}/${node.id}`, node);
    }
  }
  return nodes;
}

/** 发送后新出现或被改写的状态回执（文档顺序）；无关的 AMBIENT 行过滤掉。 */
function freshReceipts(document: TspDocument, before: ReadonlyMap<string, DocNode>): Receipt[] {
  const list: Receipt[] = [];
  for (const surface of liveSurfaces(document)) {
    for (const node of treeNodes(surface)) {
      const channel = receiptChannel(node);
      if (channel === null) continue;
      if (before.get(`${surface.id}/${node.id}`) === node) continue;
      const text = statusNodeText(surface, node);
      if (text.trim() === "" || AMBIENT_TOAST.test(text)) continue;
      list.push({ channel, text });
    }
  }
  return list;
}

/** 发送后新出现或被改写的状态回执文字列表（toast + info；不含 warning）；没有为 []。 */
function freshStatusList(document: TspDocument, before: ReadonlyMap<string, DocNode>): string[] {
  return freshReceipts(document, before)
    .filter((receipt) => receipt.channel !== "warning")
    .map((receipt) => receipt.text);
}

/** 发送后新出现或被改写的状态回执文字；没有为 null。 */
function freshStatusNode(document: TspDocument, before: ReadonlyMap<string, DocNode>): string | null {
  return freshStatusList(document, before)[0] ?? null;
}

/** 模型显示名归一化：只留字母数字（"DeepSeek V4 Flash" ↔ "deepseek-v4-flash"、"Claude Opus 5.5" ↔ "claude-opus-5-5"）。 */
function normalizeModelName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** 输入框显示的模型名是不是目标 `provider/modelId`（比 id 而不是仅比显示名；重名不同 provider 也能认出）。 */
export function modelIdentityMatches(shownName: string | null, key: ModelKey): boolean {
  if (shownName === null) return false;
  const shown = normalizeModelName(shownName);
  if (shown === "") return false;
  const modelId = normalizeModelName(key.modelId);
  if (modelId !== "" && shown === modelId) return true;
  return shown === normalizeModelName(`${key.provider}/${key.modelId}`);
}

/** 当前模型选择器里选中的项（`p.selected` 或旧形状的 `p.current[0]`）；没有选择器为 null。 */
function pickerSelectedId(document: TspDocument): string | null {
  for (const surface of liveSurfaces(document)) {
    if (!surface.nodes.has("layer")) continue;
    const node = findNode(surface, (candidate) => candidate.k === "picker", "layer");
    if (!node) continue;
    if (typeof node.p.selected === "string" && node.p.selected !== "") return node.p.selected;
    const current = node.p.current;
    return Array.isArray(current) && typeof current[0] === "string" ? current[0] : null;
  }
  return null;
}

/** `/fast on|off` 的失败文案：只认 fast/priority/模型能力相关，不把无关 warning 当失败。 */
export function isFastFailure(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^(?:Fast|Ultrafast) (?:is )?unavailable\b/i.test(trimmed) ||
    /^(?:Fast|Ultrafast) mode is unavailable\b/i.test(trimmed) ||
    /service-tier control for \/(?:fast|ultrafast)\b/i.test(trimmed) ||
    /^priority:\s/i.test(trimmed) ||
    /^Usage: \/(?:fast|ultrafast)\b/i.test(trimmed)
  );
}

/** `/modelpreset` 的失败文案（omp 的 showWarning 原文；含 shadowed 保存、用法、非法名称与各结果句式）。 */
export function isModelPresetFailure(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^Preset\b/.test(trimmed) ||
    /^Invalid preset\b/.test(trimmed) ||
    /^Usage: \/modelpreset\b/.test(trimmed) ||
    /^Model preset not cleared\b/.test(trimmed) ||
    /^Session (?:is on preset|left its model preset)\b/.test(trimmed) ||
    /^Saved model preset .*still defines a preset\b/.test(trimmed)
  );
}

/** 旧版 `/modelpreset` 成功 toast 文案（save/delete/switch/clear）。 */
export function isModelPresetSuccess(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:Saved model preset\b|Deleted model preset\b|Switched to preset\b|Left model preset\b)/.test(trimmed);
}

/** `/modelpreset list` 的成功回执（旧 toast / 新 inline info）。 */
function isModelPresetListReply(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:Model presets: |No model presets saved\b)/.test(trimmed);
}

export interface ModelPresetCommand {
  op: "list" | "save" | "switch" | "clear" | "delete";
  name: string | null;
}

/** 识别 `/modelpreset ...` 命令文本；不是 `/modelpreset` 返回 null。未知子命令交给 omp 报用法（按 list 路径等 warning）。 */
export function parseModelPresetCommand(text: string): ModelPresetCommand | null {
  const match = /^\/modelpreset(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (rest === "") return { op: "list", name: null };
  const space = rest.search(/\s/);
  const op = (space === -1 ? rest : rest.slice(0, space)).toLowerCase();
  const name = space === -1 ? "" : rest.slice(space).trim();
  if (op === "list") return { op: "list", name: null };
  if (op === "clear") return { op: "clear", name: name === "" ? null : name };
  if (op === "save" || op === "switch" || op === "delete") return { op, name: name === "" ? null : name };
  return { op: "list", name: null };
}

function isConfigurablePresetOp(op: ModelPresetCommand["op"]): op is "save" | "delete" {
  return op === "save" || op === "delete";
}

/** 配置里的 `modelPresets` 有没有这个名字：null = 配置形状认不出，false = 没有。 */
function presetPresentInConfig(config: unknown, name: string): boolean | null {
  if (config === null || config === undefined) return false;
  if (typeof config !== "object" || Array.isArray(config)) return null;
  const presets = (config as Record<string, unknown>)["modelPresets"];
  if (presets === null || presets === undefined) return false;
  if (typeof presets !== "object" || Array.isArray(presets)) return null;
  return Object.hasOwn(presets, name);
}

/** `/modelpreset save` 后配置里出现目标名称、`delete` 后消失，才算配置核对通过。 */
export function presetConfigConfirms(config: unknown, op: "save" | "delete", name: string): boolean {
  const present = presetPresentInConfig(config, name);
  if (present === null) return false;
  return op === "save" ? present : !present;
}

/** 读 agent 目录的全局配置（`config.yml` → `config.yaml` → `settings.json`）；读不到/解析不了返回 null，全不存在返回 {}。 */
async function loadAgentConfig(): Promise<unknown> {
  const dir = resolveAgentDir();
  const files: readonly [string, "yaml" | "json"][] = [
    ["config.yml", "yaml"],
    ["config.yaml", "yaml"],
    ["settings.json", "json"],
  ];
  for (const [file, format] of files) {
    let text: string;
    try {
      text = await readFile(path.join(dir, file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return null;
    }
    try {
      return format === "yaml" ? parse(text) : JSON.parse(text);
    } catch {
      return null;
    }
  }
  return {};
}

/** `/jobs kill` 的成功句式：`Cancelled background job <id>.` / `Cancelled <N> background job(s).`。 */
export function isJobsKillSuccess(text: string): boolean {
  return /^Cancelled .+\.$/.test(text.trim());
}

/** `/jobs kill` 的失败/未执行句式。 */
export function isJobsKillFailure(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:No running background job|Could not cancel background job|Async background jobs are unavailable|Usage: \/jobs kill\b)/.test(
    trimmed,
  );
}

/** `/retry` 的失败/未执行句式。 */
export function isRetryFailure(text: string): boolean {
  const trimmed = text.trim();
  return /^(?:Nothing to retry\b|Wait for the current response to finish|Usage: \/retry\b)/.test(trimmed);
}

/** 旧版 `/todo` 成功 toast 文案。 */
export function isTodoSuccessText(text: string): boolean {
  return /^(?:Appended to |Started: |Marked |Removed|Cleared all todos\.)/.test(text.trim());
}

/** `/todo` 相关失败 warning 文案（真正失败多为 error 行，这里收窄到待办相关 warning）。 */
export function isTodoFailureText(text: string): boolean {
  return /^(?:No todos\b|No task\b|No task or phase\b|Could not parse Markdown\b|Failed to (?:open|write|read)\b|Usage: \/todo\b|Unknown \/todo\b|No editor configured\b|Editor exited without saving\b)/.test(
    text.trim(),
  );
}

export interface TspCommandsHost {
  /** 起进程并等握手完成（已在运行时立即返回）。 */
  start(): Promise<void>;
  /** 当前会话；没有进程为 null。 */
  session(): TspSession | null;
  /** 当前会话；没有进程时抛错。 */
  liveSession(): TspSession;
  /** 等输入框就绪（不往审批里发）。 */
  awaitComposer(): Promise<{ sf: string; id: string }>;
  awaitDocument<T>(
    check: (document: TspDocument) => T | null,
    timeoutMs: number,
    timeoutMessage: string,
    checkNow?: boolean,
  ): Promise<T>;
  /** 任务的界面操作队列（一次只做一个）。 */
  exclusive<T>(job: () => Promise<T>): Promise<T>;
  /** 输入框卡片上最后一次读到的值。 */
  composerInfo(): TspComposerInfo;
  /** 刚在选择器里选的模型（读 / 写）。 */
  chosenKey(): ModelKey | null;
  setChosenKey(key: ModelKey | null): void;
  /** 按当前文档重读输入框卡片（没有进程时什么也不做）。 */
  syncComposer(): void;
  /** `/slow` 确认之后：记下状态并发布。 */
  setSlowEnabled(enabled: boolean): void;
  /** 切思考强度时转满一圈看到的档位：记成当前模型的档位（界面的档位列表跟着改正）。 */
  setObservedThinkingLevels(levels: TaskThinkingLevel[]): void;
  /** 当前模式（输入框事实片段，composer.bar 去掉 mode 时由会话文件补齐；含 goal）。 */
  commandMode(): ComposerMode | null;
  /** 现读一次会话文件的 mode_change（composer.bar 去掉 mode 时靠它回读）。 */
  refreshSessionMode(): Promise<void>;
  /** 当前进程报的 omp 版本（TspSession 从 hello 查询的 `ver` 读到）；没起进程 / 没报时为 null。 */
  ompVersion?(): string | null;
  /** `/modelpreset save|delete` 后核对全局配置（agent 目录的 config.yml 等）；不给时直接读磁盘。 */
  readAgentConfig?(): Promise<unknown>;
  goal: Pick<TspGoalTracker, "goal" | "expectObjective">;
}

export class TspCommands {
  readonly #host: TspCommandsHost;

  constructor(host: TspCommandsHost) {
    this.#host = host;
  }

  #readAgentConfig(): Promise<unknown> {
    return this.#host.readAgentConfig ? this.#host.readAgentConfig() : loadAgentConfig();
  }

  async #composerTargets(): Promise<TspComposerTargets & { session: TspSession }> {
    await this.#host.start();
    await this.#host.awaitComposer();
    const session = this.#host.session();
    if (!session) throw new Error("the omp process exited");
    const targets = findComposerTargets(session.document);
    if (!targets) throw new Error(TSP_COMPOSER_UNAVAILABLE);
    return { ...targets, session };
  }

  /**
   * 切模型：点 omp 输入框上的模型胶囊（action `status.model` = Alt+P）打开选择器，在选择器里 `activate` 那一项
   * （item id 就是 `provider/model`）；omp 关掉选择器并给出 "Session-only model: <id>" 的提示（或输入框的模型名变了）才算完成。
   * 会话上下文比目标模型的窗口大时，omp 先用当前模型压缩、压缩完才切（omp 18.14.0 实测，fixtures/tsp/switch-compact*.jsonl）：
   * 选择器当场关掉、dock 里出现压缩行，这时改按压缩的上限等。omp 写出的错误行（如压缩失败）原文抛出，模型没换。
   */
  setModel(key: ModelKey): Promise<void> {
    return this.#host.exclusive(async () => {
      const id = `${key.provider}/${key.modelId}`;
      const { sf, model, session } = await this.#composerTargets();
      if (model === null) throw new Error("omp's model switcher is not available");
      const nameBefore = this.#host.composerInfo().modelName;
      session.sendEvent({ ev: "action", sf, id: model, act: ACTION_PICK_MODEL });
      const picker = await this.#host.awaitDocument(
        (document) => findPicker(document),
        PICKER_TIMEOUT_MS,
        "omp's model picker did not open in time",
      );
      if (!picker.items.includes(id)) {
        session.sendKeys(ESC_KEY);
        throw new Error(`model ${id} is not available in omp`);
      }
      const previousChoice = this.#host.chosenKey();
      this.#host.setChosenKey(key);
      const errorsBefore = errorLines(session.document);
      const receiptsBefore = statusNodes(session.document);
      let pickedTarget = false;
      const marker = `Session-only model: ${id}`;
      const marked = (text: string): boolean =>
        text.startsWith(marker) &&
        (text.length === marker.length || text[marker.length] === "." || text[marker.length] === " ");
      session.sendEvent({ ev: "activate", sf: picker.sf, id: picker.id, item: id });
      /** 这次切换的结局：切过去了 error 为 null，omp 报了错是它的原文；还没有结局为 null。 */
      const outcome = (document: TspDocument): { error: string | null } | null => {
        const error = newErrorLine(document, errorsBefore);
        if (error !== null) return { error };
        if (pickerSelectedId(document) === id) pickedTarget = true;
        if (findPicker(document) !== null) return null;
        const freshConfirmed = freshReceipts(document, receiptsBefore).some(
          (receipt) => receipt.channel !== "warning" && marked(receipt.text),
        );
        const confirmed = freshConfirmed || statusToastTexts(document).some(marked);
        const renamed = deriveComposerInfo(document)?.modelName;
        return confirmed ||
          pickedTarget ||
          (renamed !== undefined && renamed !== null && renamed !== nameBefore) ||
          modelIdentityMatches(renamed ?? null, key)
          ? { error: null }
          : null;
      };
      try {
        let result = await this.#host.awaitDocument(
          (document) =>
            outcome(document) ??
            (findPicker(document) === null && deriveComposerFacts(document).compaction !== null
              ? ("compacting" as const)
              : null),
          CONFIRM_TIMEOUT_MS,
          `omp did not confirm switching to ${id}`,
        );
        if (result === "compacting")
          result = await this.#host.awaitDocument(
            outcome,
            COMPACT_TIMEOUT_MS,
            `omp did not finish compacting before switching to ${id}`,
          );
        if (result.error !== null) {
          // 别的错误（没有 key 等，未实测）选择器可能还开着：关掉它，别挡着输入框。
          if (findPicker(session.document) !== null) session.sendKeys(ESC_KEY);
          throw new Error(result.error);
        }
      } catch (error) {
        this.#host.setChosenKey(previousChoice);
        throw error;
      }
      this.#host.syncComposer();
    });
  }

  /**
   * 切思考强度：反复点 omp 的思考强度节点（action `thinking.cycle` = ⇧⇥）直到显示目标级别。omp 按模型支持的级别循环
   * （实测 deepseek-v4-pro：high → max → off → auto → low → high…），转满一圈还没有就是这个模型不支持：
   * 这一圈看到的档位就是 omp 对这个模型真能选的，交给宿主改正界面的档位列表，并写进错误和日志。
   */
  setThinkingLevel(level: TaskThinkingLevel): Promise<void> {
    return this.#host.exclusive(async () => {
      const { sf, effort, session } = await this.#composerTargets();
      if (effort === null) throw new Error("omp's thinking effort control is not available");
      const start = deriveComposerInfo(session.document)?.effort ?? null;
      if (start === level) return;
      const seen: string[] = start === null ? [] : [start];
      let shown = start;
      for (let step = 0; step < MAX_THINKING_CYCLES; step += 1) {
        const before = shown;
        session.sendEvent({ ev: "action", sf, id: effort, act: ACTION_CYCLE_THINKING });
        shown = await this.#host.awaitDocument(
          (document) => {
            const current = deriveComposerInfo(document)?.effort ?? null;
            return current !== null && current !== before ? current : null;
          },
          CONFIRM_TIMEOUT_MS,
          "omp did not change the thinking effort",
        );
        if (shown === level) {
          this.#host.syncComposer();
          return;
        }
        if (shown === start) break;
        if (!seen.includes(shown)) seen.push(shown);
      }
      // 转回了起点 = 看全了这一圈；起点读不到时转满步数也算（循环最多 8 档）。
      const levels = seen.flatMap((text) => toTaskThinkingLevel(text) ?? []);
      log.warn("thinking level is not in omp's cycle for this model", { level, cycle: seen });
      this.#host.setObservedThinkingLevels(levels);
      throw new Error(`thinking level ${level} is not available for this model (omp offers: ${seen.join(", ")})`);
    });
  }

  /**
   * omp 现算的上下文构成：点输入框上的上下文 meter（action `status.context`），omp 当场按会话现在的状态算一遍并弹出报告
   * （shared/tsp/context-report.ts），读完点报告的 Close。运行中也能读：正在生成的回复按已生成的部分算进 Messages。
   * 渲染进程在调用期间不画 layer（tsp-store 的 drive），报告不会闪一下。
   * 没有进程、输入框被提问 / 审批 / 全屏面板占着（报告会盖住它们）时为 null。
   */
  readContext(): Promise<ContextReport | null> {
    return this.#host.exclusive(async () => {
      const session = this.#host.session();
      if (!session) return null;
      const gate = findMessageTarget(session.document);
      if (gate.kind !== "ready" || gate.approval) return null;
      const targets = findComposerTargets(session.document);
      if (targets?.context == null) return null;
      session.sendEvent({ ev: "action", sf: targets.sf, id: targets.context, act: ACTION_CONTEXT_REPORT });
      const shown = await this.#host.awaitDocument(
        findContextReport,
        PICKER_TIMEOUT_MS,
        "omp did not show its context report",
      );
      if (shown.close === null) throw new Error("omp's context report has no Close button");
      session.sendEvent({ ev: "action", sf: shown.sf, id: shown.close.id, act: shown.close.act });
      await this.#host.awaitDocument(
        (document) => (findContextReport(document) === null ? true : null),
        CONFIRM_TIMEOUT_MS,
        "omp did not close its context report",
      );
      return shown.report;
    });
  }

  /**
   * 把 `/命令` 当普通 `send` 交给 omp（实测:单独的 `/fast`、`/slow`、`/fast on` 在空闲和运行中都当命令执行；`/model <id>`
   * 带参数的当普通消息），等 omp 的状态回执（`toast` 或 inline 的 `row role=omp.notice.info`），返回它的原文。按节点新旧识别，
   * 因此留在文档里的回执再次收到同一句话也能认出。`success` 判定哪条新回执算成功（返回 true 就返回该条）；
   * 没给时，第一条新出现的回执就是结果。给了 `success` 而出现新的、不满足它的回执就当失败，原文抛出。
   * omp 自发的通知（`AMBIENT_TOAST`）不算新回执。
   */
  async #runSlash(
    text: string,
    success?: (toast: string) => boolean,
    failure?: (text: string) => boolean,
  ): Promise<string> {
    await this.#host.start();
    const target = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    const before = statusNodes(session.document);
    session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
    return this.#host.awaitDocument(
      (document) => {
        const receipts = freshReceipts(document, before);
        if (failure) {
          const failed = receipts.find((receipt) => failure(receipt.text));
          if (failed) throw new Error(failed.text);
        }
        const statuses = receipts.filter((receipt) => receipt.channel !== "warning");
        if (success) {
          const hit = statuses.find((receipt) => success(receipt.text));
          if (hit !== undefined) return hit.text;
          // 有失败谓词时，不匹配 success 的其它 notice 当无关行忽略；没有时保持旧语义：第一条新回执就是失败回复。
          if (failure === undefined && statuses[0] !== undefined) throw new Error(statuses[0].text);
          return null;
        }
        const fresh = statuses[0];
        return fresh === undefined ? null : fresh.text;
      },
      CONFIRM_TIMEOUT_MS,
      `omp did not confirm ${text}`,
      false,
    );
  }

  /**
   * `/modelpreset`：成功多为 `feedback.state`（native TSP 下不产生节点），失败是 `omp.notice.warning` 或 error 行。
   * save/delete 以配置里目标名称出现/消失（延迟核对，最多读几次文件，不 spawn `omp config list`）确认；
   * switch/clear 以短 settle 内没有预设相关 warning/error 确认（`modelRoleStorage=session` 时不写全局 modelPreset 键，
   * 不能盯配置）。旧版成功 toast 即时通过；成功后返回原文（新版无回执返回空串，不抛错，调用方照常刷新配置）。
   */
  async #runModelPreset(
    text: string,
    command: ModelPresetCommand,
    success?: (toast: string) => boolean,
  ): Promise<string> {
    await this.#host.start();
    const target = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    const before = statusNodes(session.document);
    const errorsBefore = errorLines(session.document);
    const configurable = isConfigurablePresetOp(command.op);
    const configBefore = configurable ? await this.#readAgentConfig() : null;
    const configReadable = !configurable || configBefore !== null;
    const alreadySatisfied =
      configurable &&
      configBefore !== null &&
      command.name !== null &&
      presetConfigConfirms(configBefore, command.op as "save" | "delete", command.name);
    session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
    const check = (document: TspDocument): string | null => {
      const error = newErrorLine(document, errorsBefore);
      if (error !== null) throw new Error(error);
      for (const receipt of freshReceipts(document, before)) {
        if (isModelPresetFailure(receipt.text)) throw new Error(receipt.text);
        if (receipt.channel === "warning") continue;
        if (success?.(receipt.text) || isModelPresetSuccess(receipt.text)) return receipt.text;
        if (command.op === "list" && isModelPresetListReply(receipt.text)) return receipt.text;
      }
      return null;
    };
    if (command.op === "list") {
      return this.#host.awaitDocument(check, CONFIRM_TIMEOUT_MS, `omp did not confirm ${text}`, false);
    }
    let waited = 0;
    let configChecks = 0;
    for (;;) {
      const remaining = PRESET_TIMEOUT_MS - waited;
      if (remaining <= 0) break;
      const slice = Math.min(PRESET_SLICE_MS, remaining);
      try {
        return await this.#host.awaitDocument(check, slice, PRESET_SLICE_TIMEOUT, false);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== PRESET_SLICE_TIMEOUT) throw error;
      }
      waited += slice;
      if (
        configurable &&
        command.name !== null &&
        configReadable &&
        !alreadySatisfied &&
        configChecks === 0 &&
        waited >= PRESET_CONFIG_FIRST_MS
      ) {
        configChecks = 1;
        const config = await this.#readAgentConfig();
        if (config === null) return "";
        if (presetConfigConfirms(config, command.op as "save" | "delete", command.name)) return "";
      }
      if (waited >= PRESET_SETTLE_MS) {
        if (!configurable || !configReadable || alreadySatisfied) return "";
        if (configChecks <= 1 && command.name !== null) {
          configChecks = 2;
          const config = await this.#readAgentConfig();
          if (config === null) return "";
          if (presetConfigConfirms(config, command.op as "save" | "delete", command.name)) return "";
        }
      }
    }
    throw new Error(`omp did not confirm ${text}`);
  }

  /**
   * 会话级斜杠命令（`TaskCommand` 拼出的文本，见 shared/omp-output）：串在界面操作队列里执行，返回 omp 的状态回执原文
   * （toast、`omp.notice.info` 或 `omp.notice.warning`）。`/modelpreset` 走内部专用确认路径（成功多为 `feedback.state`，无节点）。
   * `failure` 是调用方给的失败匹配谓词：匹配的 warning/回执原文抛出，不匹配的无关行忽略（不把任意 warning 当失败）。
   */
  runSessionCommand(
    text: string,
    success?: (toast: string) => boolean,
    failure?: (text: string) => boolean,
  ): Promise<string> {
    return this.#host.exclusive(() => {
      const preset = parseModelPresetCommand(text);
      if (preset !== null) return this.#runModelPreset(text, preset, success);
      return this.#runSlash(text, success, failure);
    });
  }

  /**
   * 成功时 omp 不发 toast、出错才发的会话命令（`/jobs kill <id>|all`、`/retry`）。观察 toast + `omp.notice.info` +
   * error/warning 新行：`/jobs kill` 按源码句式判成功（`Cancelled ... .`）或失败（`No running background job…` 等）原文 reject；
   * `/retry` 的 `Nothing to retry` 原文 reject。无关 notice/warning 忽略，窗口内没有相关行保持旧版 quiet 语义返回 ""。
   */
  runQuietCommand(text: string): Promise<string> {
    return this.#host.exclusive(async () => {
      await this.#host.start();
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      const before = statusNodes(session.document);
      const errorsBefore = errorLines(session.document);
      const trimmed = text.trim();
      const jobsKill = /^\/jobs kill(?:\s|$)/.test(trimmed);
      const retry = /^\/retry(?:\s|$)/.test(trimmed);
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
      try {
        return await this.#host.awaitDocument<string>(
          (document) => {
            const error = newErrorLine(document, errorsBefore);
            if (error !== null) throw new Error(error);
            for (const receipt of freshReceipts(document, before)) {
              const current = receipt.text;
              if (jobsKill) {
                if (isJobsKillSuccess(current)) return current;
                if (isJobsKillFailure(current)) throw new Error(current);
                continue;
              }
              if (retry) {
                if (isRetryFailure(current)) throw new Error(current);
                continue;
              }
              if (receipt.channel === "toast") throw new Error(current);
            }
            return null;
          },
          QUIET_SETTLE_MS,
          QUIET_SETTLED,
          false,
        );
      } catch (error) {
        if (error instanceof Error && error.message === QUIET_SETTLED) return "";
        throw error;
      }
    });
  }

  /**
   * 删掉当前会话：发 `/delete`（omp 18.18.6 实测，docs/architecture/session-history.md「删除会话」）。omp 删会话的 JSONL 和
   * artifact 目录，main 里写一行 `Session deleted`，换到一个还没落盘的新会话；vibe 模式下不删，写一条警告行 `Exit vibe mode first.`。
   * omp 的删除是尽力而为：删不掉（别的 omp 占着这个会话等）也照样说 `Session deleted`，所以成功的判据是 `file` 真的不在了。
   * 轮询 `file`：不在了 resolve；在那之前出现新的错误行、警告行或状态 toast 就以原文 reject；到点还在 reject。
   */
  deleteSession(file: string): Promise<void> {
    return this.#host.exclusive(async () => {
      await this.#host.start();
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      const toastsBefore = statusToastTexts(session.document);
      const errorsBefore = errorLines(session.document);
      const warningsBefore = warningLines(session.document);
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text: "/delete" });
      const deadline = Date.now() + DELETE_TIMEOUT_MS;
      for (;;) {
        if (await sessionFileMissing(file)) return;
        const live = this.#host.session();
        if (live === null) throw new Error("the omp process exited");
        const failure =
          newErrorLine(live.document, errorsBefore) ??
          [...warningLines(live.document)].find(([key]) => !warningsBefore.has(key))?.[1] ??
          freshToast(live.document, toastsBefore);
        if (failure != null) throw new Error(failure);
        if (Date.now() > deadline) throw new Error("omp did not delete the session file");
        await sleep(DELETE_POLL_MS);
      }
    });
  }

  /**
   * `/compact`（omp 18.12.5 实测，shared/tsp/compaction.ts）：没有 toast；成功 = main 里新增 `omp.compaction` 分隔，
   * 失败 = main 里新增 "Error: Compaction failed: …"（会话太小）。等到其中之一：成功 resolve，失败以原文 reject。
   * 压缩要调模型，等待上限 5 分钟。
   */
  compact(): Promise<void> {
    return this.#host.exclusive(() => this.#runCompaction("/compact"));
  }

  /** `/handoff`：总结会话成交接文档并就地压缩，结局的判定和 `/compact` 相同（omp 18.12.6 实测见 docs/architecture/context-compaction.md）。 */
  handoff(): Promise<void> {
    return this.#host.exclusive(() => this.#runCompaction("/handoff"));
  }

  /**
   * `/handoff --local`（omp 19.5.0 起，docs/architecture/todo-board.md「`/handoff` 与自动压缩」）：不经模型，让 omp 把当前任务写成
   * 本地交接 brief；成功返回 omp 的完整通知（含 brief 路径和继续入口），失败（不支持版本、没有可交接的任务、保存失败）以原文 reject。
   * 发命令前按 omp 版本拒绝：更老的 omp 会把 `--local` 当成 focus instructions 调模型。失败不动会话和草稿（草稿由调用方放回）。
   */
  handoffLocal(): Promise<string> {
    return this.#host.exclusive(async () => {
      await this.#host.start();
      const versionError = localHandoffVersionError(this.#host.ompVersion?.() ?? null);
      if (versionError !== null) throw new Error(versionError);
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      const before = localHandoffMark(session.document);
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text: "/handoff --local" });
      const outcome = await this.#host.awaitDocument(
        (document) => localHandoffOutcome(document, before),
        LOCAL_HANDOFF_TIMEOUT_MS,
        "omp did not finish /handoff --local",
        false,
      );
      if (!outcome.ok) throw new Error(outcome.error);
      return outcome.text;
    });
  }

  async #runCompaction(text: "/compact" | "/handoff"): Promise<void> {
    await this.#host.start();
    const target = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    const before = compactionMark(session.document);
    session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
    const outcome = await this.#host.awaitDocument(
      (document) => compactionOutcome(document, before),
      COMPACT_TIMEOUT_MS,
      `omp did not finish ${text}`,
      false,
    );
    if (!outcome.ok) throw new Error(outcome.error);
  }

  /**
   * `/todo <动词>`：omp 19.9 成功分支走 `feedback.state`（无 toast），以 HUD 待办（`deriveTodoPhases`）相对命令前变化确认；
   * 旧版状态 toast 保留为快速成功分支。失败（没匹配到、缺参数）是新增 `Error: …` 行或待办相关 warning，原文 reject；
   * 空待办上的 no-op（如无参数 done/rm）没有 HUD 变化，短 settle 内没有失败回执也算成功。
   */
  runTodoCommand(text: string): Promise<string> {
    return this.#host.exclusive(async () => {
      await this.#host.start();
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      const before = statusNodes(session.document);
      const errorsBefore = errorLines(session.document);
      const todoBefore = JSON.stringify(deriveTodoPhases(session.document));
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
      try {
        return await this.#host.awaitDocument<string>(
          (document) => {
            const error = newErrorLine(document, errorsBefore);
            if (error !== null) throw new Error(error);
            for (const receipt of freshReceipts(document, before)) {
              if (isTodoFailureText(receipt.text)) throw new Error(receipt.text);
              if (receipt.channel === "warning") continue;
              if (isTodoSuccessText(receipt.text)) return receipt.text;
            }
            return JSON.stringify(deriveTodoPhases(document)) !== todoBefore ? "" : null;
          },
          TODO_SETTLE_MS,
          TODO_SETTLED,
          false,
        );
      } catch (error) {
        if (error instanceof Error && error.message === TODO_SETTLED) return "";
        throw error;
      }
    });
  }

  // ───── 模式（/plan /vibe /precise /loop） ─────

  /**
   * 模式命令（`/plan` `/plan-review` `/vibe` `/precise` `/loop`，shared/tsp/composer-facts.ts 的 `ModeOp`）：它们是切换，
   * 所以发之前看当前模式（`modeCommandBlocker`），发出后等模式变成预期的样子或 omp 弹出确认 / 评审弹窗（`modeCommandDone`）。
   * 没生效而 omp 写了警告行或状态 toast（"Exit plan mode first."、"Plan mode is disabled. …"）= 被拒，原文 reject；
   * 返回生效时的 toast 原文（可能为空串）。`composer.bar` 去掉 mode 时文档可能一帧都不动，所以轮询会话文件补模式回读。
   */
  runModeCommand(op: ModeOp, text: string): Promise<string> {
    return this.#host.exclusive(async () => {
      await this.#host.start();
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      const before = this.#host.commandMode();
      const blocker = modeCommandBlocker(op, before);
      if (blocker !== null) throw new Error(blocker);
      const toastsBefore = statusToastTexts(session.document);
      const warningsBefore = warningLines(session.document);
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
      const poll = setInterval(() => {
        void this.#host.refreshSessionMode();
      }, 100);
      try {
        return await this.#host.awaitDocument(
          (document) => {
            const toast = freshToast(document, toastsBefore);
            const warning = [...warningLines(document)].find(([key]) => !warningsBefore.has(key))?.[1];
            // 输入框卡片被弹窗换掉时模式片段不在文档里，tracker 沿用上一次的值。
            const now = this.#host.commandMode();
            if (modeCommandDone(op, before, now, deriveTaskStatus(document).modal !== null)) return toast ?? "";
            if (warning !== undefined) throw new Error(warning);
            if (toast !== undefined) throw new Error(toast);
            return null;
          },
          CONFIRM_TIMEOUT_MS,
          `omp did not confirm ${text}`,
          false,
        );
      } finally {
        clearInterval(poll);
      }
    });
  }

  // ───── 目标模式（/goal） ─────

  /**
   * `/goal` 的四个操作：`get` 读当前目标；`create` 发 `/goal <文字>`（成功时 omp 不发 toast，
   * 输入框卡片上出现"Goal …"事实行；已有目标时 omp 以 toast 拒绝，原文抛出）；`pause` / `resume` 发 `/goal pause|resume`
   * 等输入框卡片上的目标事实行变成暂停 / 恢复（omp 19.8 在 native TSP 不发状态回执；旧版带 toast，同样要求真实状态变化）；
   * `drop` 发 `/goal drop`，在旧版 "Drop goal?" 选择器点 Yes，或在 omp 19.8 的 `omp.overlay.hook-confirm` 里点 Yes 按钮
   * （action `pick:0`），等确认框关闭且目标消失。返回操作之后的目标（已放弃 / 没有为 null）。实测依据见 shared/tsp/goal.ts。
   */
  goal(op: GoalOp, objective?: string): Promise<TaskState["goal"]> {
    if (op === "get") return Promise.resolve(this.#host.goal.goal);
    if (op === "create") {
      // omp 的输入框一行一条命令：换行折成空格（目标文字本来就是一句话的任务描述）。
      const text = (objective ?? "").replace(/\s*\r?\n\s*/g, " ").trim();
      if (text === "") return Promise.reject(new Error("goal objective is empty"));
      return this.#host.exclusive(() => this.#createGoal(text));
    }
    if (op === "drop") return this.#host.exclusive(() => this.#dropGoal());
    return this.#host.exclusive(() => this.#pauseOrResumeGoal(op));
  }

  /**
   * 调整当前目标的 token 预算：`budget` 是正整数，null = 清除预算（`/goal budget off`）。发 omp 的 `/goal budget <n|off>`，
   * 等 omp 的确认回执（旧版 toast / omp 19.8 的 `omp.notice.info`）；omp 的警告行（没有进行中的目标 / 已暂停 / 目标模式关闭）、
   * 错误行（非法预算）或其它状态回执都以原文 reject，目标状态不动。成功返回调整后从 omp 事实行 / 会话文件回读的目标。
   */
  setGoalBudget(budget: number | null): Promise<TaskState["goal"]> {
    if (budget !== null && (!Number.isSafeInteger(budget) || budget <= 0))
      return Promise.reject(new Error("goal token_budget must be a positive integer when provided"));
    const text = goalBudgetCommand(budget === null ? { kind: "clear" } : { kind: "set", budget });
    return this.#host.exclusive(async () => {
      await this.#host.start();
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      const statusesBefore = statusNodes(session.document);
      const warningsBefore = warningLines(session.document);
      const errorsBefore = errorLines(session.document);
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
      await this.#host.awaitDocument(
        (document) => {
          const error = newErrorLine(document, errorsBefore);
          if (error !== null) throw new Error(error);
          const warning = [...warningLines(document)].find(([key]) => !warningsBefore.has(key))?.[1];
          if (warning !== undefined) throw new Error(warning);
          const notice = freshStatusNode(document, statusesBefore);
          if (notice !== null) {
            const ok =
              budget === null ? GOAL_BUDGET_TOASTS.cleared.test(notice) : GOAL_BUDGET_TOASTS.set(budget).test(notice);
            if (ok) return true;
            throw new Error(notice);
          }
          return null;
        },
        CONFIRM_TIMEOUT_MS,
        "omp did not confirm the goal budget",
        false,
      );
      return this.#host.goal.goal;
    });
  }

  /**
   * `/goal pause|resume`：omp 19.8 在 native TSP 只改输入框卡片上的目标事实行（无 toast/notice），旧版同时发 toast。
   * 以 TspGoalTracker 实际状态变化为准（暂停 → paused；恢复 → 离开 paused，预算耗尽的恢复成 budget-limited），
   * 警告 / 错误 / 其它状态回执原文抛出，超时也算失败。
   */
  async #pauseOrResumeGoal(op: "pause" | "resume"): Promise<TaskState["goal"]> {
    await this.#host.start();
    const target = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    const tracker = this.#host.goal;
    const before = tracker.goal;
    const statusesBefore = statusNodes(session.document);
    const warningsBefore = warningLines(session.document);
    const errorsBefore = errorLines(session.document);
    session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text: `/goal ${op}` });
    await this.#host.awaitDocument(
      (document) => {
        const error = newErrorLine(document, errorsBefore);
        if (error !== null) throw new Error(error);
        const warning = [...warningLines(document)].find(([key]) => !warningsBefore.has(key))?.[1];
        if (warning !== undefined) throw new Error(warning);
        const status = freshStatusNode(document, statusesBefore);
        if (status !== null && !GOAL_TOASTS[op].test(status)) throw new Error(status);
        const now = tracker.goal;
        const changed =
          op === "pause"
            ? before?.status !== "paused" && now?.status === "paused"
            : before?.status === "paused" && now !== null && now.status !== "paused";
        return changed ? true : null;
      },
      CONFIRM_TIMEOUT_MS,
      `omp did not confirm /goal ${op}`,
      false,
    );
    return tracker.goal;
  }

  async #createGoal(objective: string): Promise<TaskState["goal"]> {
    await this.#host.start();
    const target = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    const statusesBefore = statusNodes(session.document);
    const warningsBefore = warningLines(session.document);
    const errorsBefore = errorLines(session.document);
    const tracker = this.#host.goal;
    const hadGoal = tracker.goal !== null;
    tracker.expectObjective(objective);
    session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text: `/goal ${objective}` });
    try {
      await this.#host.awaitDocument(
        (document) => {
          const error = newErrorLine(document, errorsBefore);
          if (error !== null) throw new Error(error);
          const warning = [...warningLines(document)].find(([key]) => !warningsBefore.has(key))?.[1];
          if (warning !== undefined) throw new Error(warning);
          const status = freshStatusNode(document, statusesBefore);
          if (status !== null) throw new Error(status);
          return !hadGoal && tracker.goal !== null ? true : null;
        },
        CONFIRM_TIMEOUT_MS,
        "omp did not confirm creating the goal",
      );
    } catch (error) {
      if (!hadGoal) tracker.expectObjective("");
      throw error;
    }
    return tracker.goal;
  }

  async #dropGoal(): Promise<TaskState["goal"]> {
    await this.#host.start();
    const target = await this.#host.awaitComposer();
    const session = this.#host.liveSession();
    const tracker = this.#host.goal;
    const statusesBefore = statusNodes(session.document);
    const warningsBefore = warningLines(session.document);
    const errorsBefore = errorLines(session.document);
    session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text: "/goal drop" });
    const prompt = await this.#host.awaitDocument(
      (document) => {
        const error = newErrorLine(document, errorsBefore);
        if (error !== null) throw new Error(error);
        const warning = [...warningLines(document)].find(([key]) => !warningsBefore.has(key))?.[1];
        if (warning !== undefined) throw new Error(warning);
        const status = freshStatusNode(document, statusesBefore);
        if (status !== null) throw new Error(status);
        return findGoalDropPrompt(document);
      },
      PICKER_TIMEOUT_MS,
      "omp did not ask to confirm dropping the goal",
    );
    if (prompt.kind === "picker") session.sendEvent({ ev: "activate", sf: prompt.sf, id: prompt.id, item: prompt.yes });
    else session.sendEvent({ ev: "action", sf: prompt.sf, id: prompt.yes.id, act: prompt.yes.act });
    const warningsAtClick = warningLines(session.document);
    const errorsAtClick = errorLines(session.document);
    await this.#host.awaitDocument(
      (document) => {
        const error = newErrorLine(document, errorsAtClick);
        if (error !== null) throw new Error(error);
        const warning = [...warningLines(document)].find(([key]) => !warningsAtClick.has(key))?.[1];
        if (warning !== undefined) throw new Error(warning);
        const status = freshStatusNode(document, statusesBefore);
        if (status !== null && !GOAL_TOASTS.drop.test(status)) throw new Error(status);
        return findGoalDropPrompt(document) === null && tracker.goal === null ? true : null;
      },
      CONFIRM_TIMEOUT_MS,
      "omp did not confirm dropping the goal",
    );
    return null;
  }

  // ───── 快速/慢速模式 ─────

  /**
   * `/fast on|off`：omp 19.9 成功走 `feedback.state`（无节点），以输入框闪电图标 `composerInfo().fast` 与目标一致为主成功判据；
   * 旧版 toast（"Fast mode enabled" / "Fast mode disabled"）即时通过；模型不支持等 fast/priority 相关 warning/error 原文抛出，
   * 无关 warning/notice 不误判。超时收紧到 3s。
   */
  setFastMode(enabled: boolean): Promise<void> {
    return this.#host.exclusive(async () => {
      if (enabled && this.#host.composerInfo().fast) return;
      await this.#host.start();
      const target = await this.#host.awaitComposer();
      const session = this.#host.liveSession();
      if ((deriveComposerInfo(session.document)?.fast ?? this.#host.composerInfo().fast) === enabled) {
        this.#host.syncComposer();
        return;
      }
      const text = enabled ? "/fast on" : "/fast off";
      const before = statusNodes(session.document);
      const errorsBefore = errorLines(session.document);
      session.sendEvent({ ev: "send", sf: target.sf, id: target.id, text });
      await this.#host.awaitDocument(
        (document) => {
          const error = newErrorLine(document, errorsBefore);
          if (error !== null) throw new Error(error);
          for (const receipt of freshReceipts(document, before)) {
            if (isFastFailure(receipt.text)) throw new Error(receipt.text);
            if (
              receipt.channel !== "warning" &&
              (enabled ? /^Fast mode enabled/ : /^Fast mode disabled/).test(receipt.text)
            )
              return true;
          }
          const fast = deriveComposerInfo(document)?.fast ?? this.#host.composerInfo().fast;
          return fast === enabled ? true : null;
        },
        FAST_TIMEOUT_MS,
        `omp did not confirm ${text}`,
        false,
      );
      this.#host.syncComposer();
    });
  }

  /** `/slow on|off`。omp 的界面上没有慢速模式的状态节点，状态按它的 toast（"Slow mode on: …" / "Slow mode off: …"）记。 */
  setSlowMode(enabled: boolean): Promise<void> {
    return this.#host.exclusive(async () => {
      const hit = /^Slow mode (on|off)/.exec(
        await this.#runSlash(enabled ? "/slow on" : "/slow off", (toast) => /^Slow mode (on|off)/.test(toast)),
      );
      this.#host.setSlowEnabled(hit?.[1] === "on");
    });
  }
}
