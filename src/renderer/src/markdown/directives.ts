// omp 富文本块（19.6.1 / 19.8 规范）：
// `:::name Title` … `:::`（平铺与 Pandoc 闭合）、`> [!KIND] Title` 提示、HTML `<details><summary>` 折叠、
// 隐式成组的 `:::tab` / `:::column` / `:::card`、steps 的 ✓/✗/○ 状态和内联 `[INFERENCE]` 标签。
// 只生成 token，不执行任何原始 HTML；块内照常走 markdown-it（html:false，原始 HTML 仍转义成文本）。
import type { MarkdownIt, StateBlock, StateInline, Token } from "markdown-it";

export type DirectiveName =
  | "note"
  | "tip"
  | "important"
  | "warning"
  | "caution"
  | "insight"
  | "details"
  | "tabs"
  | "tab"
  | "columns"
  | "column"
  | "steps"
  | "stats"
  | "tree"
  | "cards"
  | "card";

export type DirectiveKind =
  "callout" | "fold" | "tabs" | "tab" | "columns" | "column" | "steps" | "stats" | "tree" | "cards" | "card";

export type RichTone = "accent" | "success" | "violet" | "warning" | "error" | "teal" | "neutral";

export interface DirectiveSpec {
  readonly kind: DirectiveKind;
  readonly label: string;
  readonly tone: RichTone;
}

/** omp 的块词表与标签/色调（DIRECTIVES）。 */
const DIRECTIVES: Readonly<Record<DirectiveName, DirectiveSpec>> = {
  note: { kind: "callout", label: "Note", tone: "accent" },
  tip: { kind: "callout", label: "Tip", tone: "success" },
  important: { kind: "callout", label: "Important", tone: "violet" },
  warning: { kind: "callout", label: "Warning", tone: "warning" },
  caution: { kind: "callout", label: "Caution", tone: "error" },
  insight: { kind: "callout", label: "Insight", tone: "teal" },
  details: { kind: "fold", label: "Details", tone: "neutral" },
  tabs: { kind: "tabs", label: "", tone: "neutral" },
  tab: { kind: "tab", label: "", tone: "neutral" },
  columns: { kind: "columns", label: "", tone: "neutral" },
  column: { kind: "column", label: "", tone: "neutral" },
  steps: { kind: "steps", label: "", tone: "neutral" },
  stats: { kind: "stats", label: "", tone: "neutral" },
  tree: { kind: "tree", label: "", tone: "neutral" },
  cards: { kind: "cards", label: "", tone: "neutral" },
  card: { kind: "card", label: "", tone: "neutral" },
};

/** 小写名字和别名 → 规范名（omp 的 NAMES）。 */
const NAMES = new Map<string, DirectiveName>([
  ...(Object.keys(DIRECTIVES) as DirectiveName[]).map((name) => [name, name] as const),
  ["info", "note"],
  ["hint", "tip"],
  ["warn", "warning"],
  ["danger", "caution"],
  ["error", "caution"],
  ["fold", "details"],
  ["timeline", "steps"],
  ["metrics", "stats"],
  ["grid", "cards"],
]);

function directiveName(word: string): DirectiveName | undefined {
  return NAMES.get(word.toLowerCase());
}

const GROUP_MEMBER: Partial<Record<DirectiveName, DirectiveName>> = {
  tabs: "tab",
  columns: "column",
  cards: "card",
};
const MEMBER_GROUP: Partial<Record<DirectiveName, DirectiveName>> = {
  tab: "tabs",
  column: "columns",
  card: "cards",
};

/** 打开 / 关闭富文本块共用的 token 类型（meta 上带 DirectiveInfo）。 */
const OMP_OPEN = "omp_open";
const OMP_CLOSE = "omp_close";

export interface DirectiveInfo {
  readonly name: DirectiveName;
  readonly kind: DirectiveKind;
  readonly label: string;
  readonly tone: RichTone;
  readonly title: string;
  readonly closed: boolean;
  readonly implicit?: true;
}

export function directiveInfo(token: Token | undefined): DirectiveInfo | undefined {
  if (token?.type !== OMP_OPEN || token.meta === null) return undefined;
  const info = token.meta["ompDirective"];
  return typeof info === "object" && info !== null ? (info as DirectiveInfo) : undefined;
}

export function isTitleToken(token: Token): boolean {
  return token.type === "inline" && token.meta !== null && token.meta["ompTitle"] === true;
}

export interface InlineTag {
  readonly label: string;
  readonly tone: RichTone;
}

const INLINE_TAGS: Readonly<Record<string, InlineTag>> = {
  inference: { label: "inference", tone: "warning" },
};

const OMP_TAG = "omp_tag";

export function inlineTag(token: Token | undefined): InlineTag | undefined {
  if (token?.type !== OMP_TAG || token.meta === null) return undefined;
  const tag = token.meta["ompTag"];
  return typeof tag === "object" && tag !== null ? (tag as InlineTag) : undefined;
}

/** 与 omp 的块 opener / closer / fence 规则一致；`line` 已去掉容器缩进（0–3 列的额外空白由 lineIndent 检查）。 */
const OPENER = /^(:{3,})[ \t]*([A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9-])(?=[ \t[]|$)(.*)$/;
const CLOSER = /^(:{3,})[ \t]*$/;
const FENCE_OPENER = /^(`{3,})[^`]*|^(~{3,}).*$/;
const FENCE_CLOSE = /^(`{3,}|~{3,})[ \t]*$/;
const ALERT = /^ {0,3}>[ \t]*\[!([A-Za-z][A-Za-z0-9-]*)\]([^\n]*)/;
const DETAILS_OPEN = /^ {0,3}<details(?:\s[^>]*)?>/i;
const SUMMARY = /^[ \t]*<summary(?:\s[^>]*)?>(.*?)<\/summary>/i;
const DETAILS_TAG = /<(\/?)details(?:\s[^>]*)?>/gi;

/** 当前正在解析的显式分组（tabs/columns/cards）的成员名；成员在其 body 里不再隐式成组。 */
let activeGroupMember: DirectiveName | undefined;

interface Fence {
  readonly char: string;
  readonly length: number;
}

function fenceOpener(line: string): Fence | undefined {
  const match = FENCE_OPENER.exec(line);
  const marker = match?.[1] ?? match?.[2];
  return marker ? { char: marker[0]!, length: marker.length } : undefined;
}

function closesFence(line: string, fence: Fence): boolean {
  const match = FENCE_CLOSE.exec(line);
  return !!match && match[1]![0] === fence.char && match[1]!.length >= fence.length;
}

function lineText(state: StateBlock, line: number): string {
  const start = state.bMarks[line]! + state.tShift[line]!;
  return state.src.slice(start, state.eMarks[line]!);
}

function lineIndent(state: StateBlock, line: number): number {
  return state.sCount[line]! - state.blkIndent;
}

/** 容器里这一行的完整文字（保留相对缩进，tab 展开成空格），给临时 StateBlock 用。 */
function containerLine(state: StateBlock, line: number): string {
  const indent = Math.max(0, lineIndent(state, line));
  return `${" ".repeat(indent)}${lineText(state, line)}`;
}

interface Opener {
  readonly name: DirectiveName;
  readonly colons: number;
  readonly title: string;
}

function openerFromLine(line: string): Opener | undefined {
  const match = OPENER.exec(line);
  if (!match) return undefined;
  const name = directiveName(match[2]!);
  if (!name) return undefined;
  let title = match[3]!.trim();
  if (title.startsWith("[") && title.endsWith("]")) title = title.slice(1, -1).trim();
  return { name, colons: match[1]!.length, title };
}

function closedIndex(open: readonly number[], colons: number): number {
  for (let i = open.length - 1; i >= 0; i -= 1) if (open[i] === colons) return i;
  for (let i = open.length - 1; i >= 0; i -= 1) if (open[i]! < colons) return i;
  return -1;
}

interface Extent {
  /** body 最后一行的下一行（closer 所在行，或容器末尾）。 */
  readonly bodyEndLine: number;
  /** 整个块结束的下一行（closer 后一行，或容器末尾）。 */
  readonly endLineExclusive: number;
  readonly closed: boolean;
}

/** 从 opener 下一行起扫到匹配的 closer；代码围栏里的 `:::` 不算。未知名字的 opener 也参与嵌套。 */
function directiveExtent(state: StateBlock, startLine: number, endLine: number, colons: number): Extent {
  const open = [colons];
  let fence: Fence | undefined;
  let line = startLine + 1;
  while (line < endLine) {
    const empty = state.isEmpty(line);
    if (!empty && lineIndent(state, line) < 0) break;
    const indent = lineIndent(state, line);
    const text = lineText(state, line);
    if (fence) {
      if (indent < 4 && closesFence(text, fence)) fence = undefined;
    } else if (indent < 4) {
      if (text.startsWith(":")) {
        const closer = CLOSER.exec(text);
        if (closer) {
          const at = closedIndex(open, closer[1]!.length);
          if (at === 0) return { bodyEndLine: line, endLineExclusive: line + 1, closed: true };
          if (at > 0) open.length = at;
        } else {
          const opener = OPENER.exec(text);
          if (opener) open.push(opener[1]!.length);
        }
      } else if (text.startsWith("`") || text.startsWith("~")) {
        fence = fenceOpener(text);
      }
    }
    line += 1;
  }
  return { bodyEndLine: line, endLineExclusive: line, closed: false };
}

function directiveMeta(name: DirectiveName, title: string, closed: boolean, implicit = false): DirectiveInfo {
  const spec = DIRECTIVES[name];
  return {
    name,
    kind: spec.kind,
    label: spec.label,
    tone: spec.tone,
    title,
    closed,
    ...(implicit ? { implicit: true as const } : {}),
  };
}

function pushTitle(state: StateBlock, title: string): void {
  if (title === "") return;
  // 行内子 token 由 markdown-it 的 core inline 规则统一解析，这里不能预解析，否则 children 会重复追加。
  const token = state.push("inline", "", 0);
  token.content = title;
  token.children = [];
  token.map = null;
  token.meta = { ompTitle: true };
}

function emitDirective(state: StateBlock, startLine: number, endLine: number, opener: Opener, extent: Extent): void {
  const open = state.push(OMP_OPEN, "", 1);
  open.map = [startLine, extent.endLineExclusive];
  open.meta = { ompDirective: directiveMeta(opener.name, opener.title, extent.closed) };
  pushTitle(state, opener.title);

  const oldParent = state.parentType;
  const oldMember = activeGroupMember;
  const member = GROUP_MEMBER[opener.name];
  if (member !== undefined) activeGroupMember = member;
  state.parentType = "block";
  try {
    if (startLine + 1 < extent.bodyEndLine) state.md.block.tokenize(state, startLine + 1, extent.bodyEndLine);
  } finally {
    state.parentType = oldParent;
    activeGroupMember = oldMember;
  }
  const close = state.push(OMP_CLOSE, "", -1);
  close.meta = open.meta;
  state.line = extent.endLineExclusive;
}

function directiveRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (lineIndent(state, startLine) >= 4) return false;
  const text = lineText(state, startLine);
  if (!text.startsWith(":")) return false;
  const opener = openerFromLine(text);
  if (!opener) return false;
  if (silent) return true;
  const memberGroup = MEMBER_GROUP[opener.name];
  if (memberGroup !== undefined && activeGroupMember !== opener.name) {
    emitImplicitGroup(state, startLine, endLine, opener, memberGroup);
    return true;
  }
  emitDirective(state, startLine, endLine, opener, directiveExtent(state, startLine, endLine, opener.colons));
  return true;
}

interface MemberBlock {
  readonly startLine: number;
  readonly opener: Opener;
  readonly extent: Extent;
}

/** 顶层连续、只隔空行的同类成员块合成一个隐式分组（孤立的单个也成组）。 */
function emitImplicitGroup(
  state: StateBlock,
  startLine: number,
  endLine: number,
  firstOpener: Opener,
  groupName: DirectiveName,
): void {
  const members: MemberBlock[] = [];
  let start = startLine;
  let opener = firstOpener;
  let lastEnd = startLine + 1;
  let closed = false;
  for (;;) {
    const extent = directiveExtent(state, start, endLine, opener.colons);
    members.push({ startLine: start, opener, extent });
    lastEnd = extent.endLineExclusive;
    closed = extent.closed;
    if (!closed) break;
    let next = lastEnd;
    while (next < endLine && state.isEmpty(next)) next += 1;
    if (next >= endLine || lineIndent(state, next) >= 4) break;
    const nextText = lineText(state, next);
    const nextOpener = nextText.startsWith(":") ? openerFromLine(nextText) : undefined;
    if (!nextOpener || nextOpener.name !== opener.name) break;
    start = next;
    opener = nextOpener;
  }
  const group = state.push(OMP_OPEN, "", 1);
  group.map = [startLine, lastEnd];
  group.meta = { ompDirective: directiveMeta(groupName, "", closed, true) };
  const oldParent = state.parentType;
  state.parentType = "block";
  try {
    for (const member of members) {
      emitDirective(state, member.startLine, endLine, member.opener, member.extent);
    }
  } finally {
    state.parentType = oldParent;
  }
  const close = state.push(OMP_CLOSE, "", -1);
  close.meta = group.meta;
  state.line = lastEnd;
}

/** `> [!KIND] Title` → callout；只认 callout 名（`> [!details]`、`> [!tabs]` 保持普通引用）。 */
function alertRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (lineIndent(state, startLine) >= 4) return false;
  const first = containerLine(state, startLine);
  const match = ALERT.exec(first);
  if (!match) return false;
  const name = directiveName(match[1]!);
  if (!name || DIRECTIVES[name].kind !== "callout") return false;
  if (silent) return true;

  // 引用在空行处结束（最多读到容器末尾）。
  let quoteEnd = startLine + 1;
  while (quoteEnd < endLine && !state.isEmpty(quoteEnd)) quoteEnd += 1;
  const bodyLines: string[] = [];
  const lineMap: number[] = [];
  for (let line = startLine + 1; line < quoteEnd; line += 1) {
    const text = containerLine(state, line);
    const stripped = text.replace(/^ {0,3}>[ \t]?/, "");
    bodyLines.push(stripped);
    lineMap.push(line);
  }
  const bodySource = bodyLines.join("\n");
  const open = state.push(OMP_OPEN, "", 1);
  open.map = [startLine, quoteEnd];
  open.meta = { ompDirective: directiveMeta(name, match[2]!.trim(), false) };
  pushTitle(state, match[2]!.trim());
  appendTempBlocks(state, bodySource, lineMap);
  const close = state.push(OMP_CLOSE, "", -1);
  close.meta = open.meta;
  state.line = quoteEnd;
  return true;
}

/** 用临时 StateBlock 解析拼出来的块正文，token.map 换回原文档行号。 */
function appendTempBlocks(state: StateBlock, bodySource: string, lineMap: readonly number[]): void {
  if (bodySource === "") return;
  const tmp = new state.md.block.State(bodySource, state.md, state.env, []);
  state.md.block.tokenize(tmp, tmp.line, tmp.lineMax);
  const baseLevel = state.level;
  for (const token of tmp.tokens) {
    if (token.map && lineMap.length > 0) {
      const startLine = lineMap[Math.min(token.map[0], lineMap.length - 1)] ?? lineMap[0]!;
      const endIndex = token.map[1] > token.map[0] ? token.map[1] - 1 : token.map[0];
      const endLine = (lineMap[Math.min(endIndex, lineMap.length - 1)] ?? lineMap[lineMap.length - 1]!) + 1;
      token.map = [startLine, endLine];
    }
    token.level += baseLevel;
    state.tokens.push(token);
  }
}

/** `<details><summary>…</summary>`（包括跨行、嵌套、与 `:::details` 等价）→ fold。 */
function detailsRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (lineIndent(state, startLine) >= 4) return false;
  const first = containerLine(state, startLine);
  const openMatch = DETAILS_OPEN.exec(first);
  if (!openMatch) return false;
  if (silent) return true;

  let line = startLine;
  let lineSource = first;
  let pos = openMatch[0].length;
  let title = "";
  let summary = SUMMARY.exec(lineSource.slice(pos));
  if (summary) {
    title = summary[1]!.trim();
    pos += summary[0].length;
  } else if (lineSource.slice(pos).trim() === "" && line + 1 < endLine) {
    const nextText = containerLine(state, line + 1);
    const nextSummary = SUMMARY.exec(nextText);
    if (nextSummary) {
      title = nextSummary[1]!.trim();
      line += 1;
      lineSource = nextText;
      pos = nextSummary[0].length;
    }
  }

  const bodyLines: string[] = [];
  const lineMap: number[] = [];
  const pushLine = (text: string, original: number): void => {
    bodyLines.push(text);
    lineMap.push(original);
  };
  let depth = 1;
  let fence: Fence | undefined;
  let ended = false;
  let endExclusive = endLine;

  /** 扫一行里的 details 开/合标签；返回外层闭合标签前的正文前缀。 */
  const scanDetailsLine = (text: string): string | null => {
    DETAILS_TAG.lastIndex = 0;
    for (let tag = DETAILS_TAG.exec(text); tag; tag = DETAILS_TAG.exec(text)) {
      depth += tag[1] ? -1 : 1;
      if (depth === 0) return text.slice(0, tag.index);
    }
    return null;
  };

  // summary 所在行的剩余部分也是正文（可能有正文或同一行闭合 `</details>`）。
  const rest = lineSource.slice(pos);
  if (rest !== "") {
    const cut = lineIndent(state, line) < 4 ? scanDetailsLine(rest) : null;
    if (cut !== null) {
      if (cut !== "") pushLine(cut, line);
      endExclusive = line + 1;
      ended = true;
    } else {
      pushLine(rest, line);
    }
  }

  for (let current = line + 1; !ended && current < endLine; current += 1) {
    const text = containerLine(state, current);
    const indent = lineIndent(state, current);
    if (fence) {
      if (indent < 4 && closesFence(text.trimStart(), fence)) fence = undefined;
      pushLine(text, current);
      continue;
    }
    if (indent < 4) {
      const trimmed = text.trimStart();
      const opened = trimmed.startsWith("`") || trimmed.startsWith("~") ? fenceOpener(trimmed) : undefined;
      if (opened) {
        fence = opened;
        pushLine(text, current);
        continue;
      }
      const cut = scanDetailsLine(text);
      if (cut !== null) {
        if (cut !== "") pushLine(cut, current);
        endExclusive = current + 1;
        ended = true;
        break;
      }
    }
    pushLine(text, current);
  }

  const open = state.push(OMP_OPEN, "", 1);
  open.map = [startLine, endExclusive];
  open.meta = { ompDirective: directiveMeta("details", title, ended) };
  pushTitle(state, title);
  appendTempBlocks(state, bodyLines.join("\n"), lineMap);
  const close = state.push(OMP_CLOSE, "", -1);
  close.meta = open.meta;
  state.line = endExclusive;
  return true;
}

const TAG = /^\[(inference)\]/i;

/** 行内 `[INFERENCE]` 标签：不是链接标签（后面没有 `(`/`[`）也不是引用定义时才认。 */
function tagRule(state: StateInline, silent: boolean): boolean {
  if (state.linkLevel > 0 || state.src.charCodeAt(state.pos) !== 91) return false;
  const match = TAG.exec(state.src.slice(state.pos, state.posMax));
  if (!match) return false;
  const after = state.src[state.pos + match[0].length];
  if (after === "(" || after === "[") return false;
  const name = match[1]!.toLowerCase();
  const references = state.env["references"];
  if (
    typeof references === "object" &&
    references !== null &&
    Object.keys(references).some((key) => key.toLowerCase() === name)
  )
    return false;
  if (!silent) {
    const token = state.push(OMP_TAG, "", 0);
    token.content = match[0];
    token.markup = match[0];
    token.meta = { ompTag: INLINE_TAGS[name]! };
  }
  state.pos += match[0].length;
  return true;
}

const STEP_MARKER = /^(✓|✔|\[[xX]\]|✗|✘|\[!\]|○|\[ \])\s+/;
const STEP_STATUS: Readonly<Record<string, "done" | "failed" | "pending">> = {
  "✓": "done",
  "✔": "done",
  "[x]": "done",
  "[X]": "done",
  "✗": "failed",
  "✘": "failed",
  "[!]": "failed",
  "○": "pending",
  "[ ]": "pending",
};

/**
 * 解析后整理富文本块：steps 的直接列表项取状态（✓/✔/[x] 完成、✗/✘/[!] 失败、○/[ ]/无标记待办），
 * 把标记从 inline 文字里摘掉并记在 `data-step` 上；渲染保持纯函数。任务列表已摘过的 `[x]`/`[ ]` 由 `data-task` 接管。
 */
export function normalizeDirectives(tokens: Token[]): void {
  const stack: { info: DirectiveInfo; token: Token; directLists: number }[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type === OMP_OPEN) {
      const info = directiveInfo(token);
      if (info) stack.push({ info, token, directLists: 0 });
      continue;
    }
    if (token.type === OMP_CLOSE) {
      stack.pop();
      continue;
    }
    const top = stack[stack.length - 1];
    if (top?.info.name !== "steps") continue;
    if (token.type === "bullet_list_open" || token.type === "ordered_list_open") {
      if (token.level === top.token.level + 1) top.directLists += 1;
      continue;
    }
    if (token.type === "bullet_list_close" || token.type === "ordered_list_close") {
      if (token.level === top.token.level + 1 && top.directLists > 0) top.directLists -= 1;
      continue;
    }
    if (token.type !== "list_item_open" || top.directLists !== 1 || token.level !== top.token.level + 2) continue;
    const task = token.attrGet("data-task");
    let status: "done" | "failed" | "pending" = task === "done" ? "done" : "pending";
    if (task === null) {
      const inline = tokens[index + 2];
      if (tokens[index + 1]?.type === "paragraph_open" && inline?.type === "inline") {
        const marker = STEP_MARKER.exec(inline.content);
        const first = inline.children?.[0];
        if (marker && first?.type === "text") {
          status = STEP_STATUS[marker[1]!] ?? "pending";
          inline.content = inline.content.replace(STEP_MARKER, "");
          first.content = first.content.replace(STEP_MARKER, "");
        }
      }
    }
    token.attrSet("data-step", status);
  }
}

export function richBlocksPlugin(md: MarkdownIt): void {
  md.block.ruler.before("fence", "omp_directive", directiveRule, {
    alt: ["paragraph", "reference", "blockquote"],
  });
  md.block.ruler.before("html_block", "omp_details", detailsRule, {
    alt: ["paragraph", "reference", "blockquote"],
  });
  md.block.ruler.before("blockquote", "omp_alert", alertRule, {
    alt: ["paragraph", "reference", "blockquote"],
  });
  md.inline.ruler.before("link", "omp_tag", tagRule);
}
