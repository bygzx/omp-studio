// `/handoff --local`（omp 19.5.0 起）：不经模型，把当前任务写成可审阅的本地交接 brief。
// omp 的 TUI 用 `showStatus` 给出结果：19.5+ 是 `row role=omp.notice.info`（多行文字仍是这一种），更早的实现/旧录制是
// `toast role=omp.toast.status`。成功文字：
//   "Local handoff: <文件路径>\nReview it, then use /new in the same workspace and attach that file. No model was called; the original session is unchanged."
// 失败（没有可交接的任务、保存失败）是同一状态通道或错误行；版本低于 19.5 的 omp 会把 `--local` 当成 focus instructions 去调模型，
// 所以发命令前必须按版本拒绝。
import { compareVersions } from "../omp-version.ts";
import type { TaskCommand } from "../omp-output/index.ts";
import {
  liveSurfaces,
  nodeRole,
  plainText,
  treeNodes,
  type DocNode,
  type DocSurface,
  type TspDocument,
} from "./document.ts";
import { errorLines, warningLines } from "./error-lines.ts";

const LOCAL_HANDOFF_MIN_VERSION = "19.5.0";
const NOTICE_PREFIX = "Local handoff: ";
const FAILURE_TEXT = /^(?:No recorded task to hand off\.?|Could not save the local handoff\b|Handoff failed\b)/i;
/** omp 自己冒出来、和刚发的命令无关的状态（同 tsp-commands 的 AMBIENT_TOAST，加上 omp 的更新提示）。 */
const AMBIENT_TEXT = /^(?:xdev: |Background task .* completed|Update available)/;

/** 版本是否支持 `/handoff --local`：核心版本 >= 19.5.0（预发布版按核心版本算，和 pluginReloadMode 一致）。 */
export function supportsLocalHandoff(version: string | null | undefined): boolean {
  if (typeof version !== "string") return false;
  const core = version.trim().split(/[-+]/, 1)[0] ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(core)) return false;
  return compareVersions(core, LOCAL_HANDOFF_MIN_VERSION) >= 0;
}

/** 不支持的版本（含读不到版本）给出明确错误；支持时返回 null。 */
export function localHandoffVersionError(version: string | null | undefined): string | null {
  if (supportsLocalHandoff(version)) return null;
  if (typeof version !== "string" || version.trim() === "")
    return `Local handoff requires omp ${LOCAL_HANDOFF_MIN_VERSION} or newer; the running omp did not report its version`;
  return `Local handoff requires omp ${LOCAL_HANDOFF_MIN_VERSION} or newer (running omp ${version.trim()})`;
}

/** 参数是不是只带 `--local`（omp 自己用 `args.trim() === "--local"` 判定；别的参数是 focus instructions，保持普通交接）。 */
export function isLocalHandoffArgs(args: string): boolean {
  return args.trim() === "--local";
}

export type LocalHandoffCommand = Extract<TaskCommand, { kind: "handoff" }>;

/** `/handoff` 的参数分派：只有 `--local` 由 studio 接管；不带参数和 focus instructions 原样交给 omp。 */
export function resolveHandoffSlash(args: string): { kind: "command"; command: LocalHandoffCommand } | { kind: "omp" } {
  return isLocalHandoffArgs(args) ? { kind: "command", command: { kind: "handoff", local: true } } : { kind: "omp" };
}

export interface LocalHandoffBrief {
  /** brief 文件的本机绝对路径（omp 的 session artifact）。 */
  readonly path: string;
  /** omp 给的完整通知原文（含继续入口）。 */
  readonly notice: string;
  /** 继续入口那一句（第二行起）；没有时为 ""。 */
  readonly continuation: string;
}

/** 解析 omp 的本地交接成功通知；不是成功通知返回 null。 */
export function parseLocalHandoffNotice(text: string): LocalHandoffBrief | null {
  if (!text.startsWith(NOTICE_PREFIX)) return null;
  const newline = text.indexOf("\n");
  const path = (newline < 0 ? text.slice(NOTICE_PREFIX.length) : text.slice(NOTICE_PREFIX.length, newline)).trim();
  if (path === "") return null;
  const continuation = newline < 0 ? "" : text.slice(newline + 1).trim();
  return { path, notice: text, continuation };
}

function rowText(surface: DocSurface, node: DocNode): string {
  if (node.k === "text") return plainText(node);
  let text = "";
  for (const child of treeNodes(surface, node.id)) {
    if (child.id !== node.id && child.k === "text") text += plainText(child);
  }
  return text;
}

interface StatusNode {
  readonly key: string;
  readonly text: string;
}

function statusNodes(doc: TspDocument): StatusNode[] {
  const nodes: StatusNode[] = [];
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      const role = nodeRole(node) ?? "";
      const key = `${surface.id}/${node.id}`;
      if (node.k === "row" && role === "omp.notice.info") nodes.push({ key, text: rowText(surface, node) });
      else if (node.k === "toast" && role.startsWith("omp.toast")) nodes.push({ key, text: plainText(node) });
    }
  }
  return nodes;
}

/** 发 `/handoff --local` 前文档里已有的错误 / 警告 / 状态节点（按节点 id；omp 的节点 id 只增不复用）。 */
export interface LocalHandoffMark {
  readonly errors: ReadonlySet<string>;
  readonly warnings: ReadonlySet<string>;
  readonly statuses: ReadonlySet<string>;
}

export function localHandoffMark(doc: TspDocument): LocalHandoffMark {
  return {
    errors: new Set(errorLines(doc).keys()),
    warnings: new Set(warningLines(doc).keys()),
    statuses: new Set(statusNodes(doc).map((node) => node.key)),
  };
}

export type LocalHandoffOutcome =
  | { readonly ok: true; readonly text: string; readonly brief: LocalHandoffBrief }
  | { readonly ok: false; readonly error: string };

/** 比较当前文档和发命令前的标记：新错误/警告或明确的失败状态 = 失败；新的本地交接通知 = 成功；都没有 = null（还在等）。 */
export function localHandoffOutcome(doc: TspDocument, before: LocalHandoffMark): LocalHandoffOutcome | null {
  for (const [key, text] of errorLines(doc)) {
    if (!before.errors.has(key)) return { ok: false, error: text };
  }
  for (const [key, text] of warningLines(doc)) {
    if (!before.warnings.has(key)) return { ok: false, error: text };
  }
  for (const { key, text } of statusNodes(doc)) {
    if (before.statuses.has(key)) continue;
    if (AMBIENT_TEXT.test(text)) continue;
    const brief = parseLocalHandoffNotice(text);
    if (brief !== null) return { ok: true, text, brief };
    if (FAILURE_TEXT.test(text.trim())) return { ok: false, error: text.trim() };
  }
  return null;
}
