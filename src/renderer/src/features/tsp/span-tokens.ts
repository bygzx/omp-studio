// 样式片段的 token 解析（纯函数，不依赖 React / window）：`s` 里的语义 token 和 omp 主题 token → 语义 token / tsp-t-* 类。
// omp 的主题 token 按规范 Text 那张映射表落到最近的语义 token；调色板（t 消息）不参与着色，原因见 tsp.css 顶部注释。

import type { TextMark } from "../../markdown/marks.ts";
import { isRecord } from "../../../../shared/type-guards.ts";

const SEMANTIC = new Set([
  "muted",
  "dim",
  "strong",
  "em",
  "accent",
  "success",
  "warning",
  "error",
  "info",
  "code",
  "mono",
  "path",
  "key",
  "link",
  "num",
  "ins",
  "del",
  "mark",
  "typo",
  "icon",
  "hide",
]);

/** omp 主题 token → 语义 token（规范 Text 的映射表）；空串 = 不着色。 */
const OMP_TOKENS: Record<string, string> = {};
const OMP_TABLE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["", ["text", "customMessageText", "syntaxVariable", "toolOutput", "userMessageText"]],
  [
    "accent",
    ["borderAccent", "customMessageLabel", "mdListBullet", "statusLineModel", "syntaxFunction", "thinkingMedium"],
  ],
  ["dim", ["borderMuted", "statusLineSep", "thinkingOff"]],
  [
    "muted",
    [
      "border",
      "mdCodeBlockBorder",
      "mdHr",
      "mdLinkUrl",
      "mdQuote",
      "mdQuoteBorder",
      "statusLineOutput",
      "statusLineSpend",
      "statusLineUntracked",
      "syntaxComment",
      "syntaxOperator",
      "syntaxPunctuation",
      "thinkingText",
      "thinkingMinimal",
      "toolDiffContext",
    ],
  ],
  ["error", ["thinkingXhigh", "thinkingMax", "toolDiffRemoved"]],
  ["success", ["statusLineCost", "statusLineGitClean", "statusLineStaged", "syntaxString"]],
  ["warning", ["bashMode", "statusLineDirty", "statusLineGitDirty", "thinkingHigh"]],
  ["info", ["pythonMode", "statusLineContext", "statusLineSubagents", "syntaxKeyword", "syntaxType", "thinkingLow"]],
  ["code", ["mdCode"]],
  ["mono", ["mdCodeBlock"]],
  ["strong", ["mdHeading", "toolTitle"]],
  ["link", ["mdLink"]],
  ["path", ["statusLinePath"]],
  ["num", ["syntaxNumber"]],
  ["ins", ["toolDiffAdded"]],
];
for (const [semantic, names] of OMP_TABLE) for (const name of names) OMP_TOKENS[name] = semantic;

/** omp 主题 token 或语义 token → 语义 token；不认识或不着色返回 null。 */
export function semanticOf(token: string): string | null {
  if (SEMANTIC.has(token)) return token;
  const mapped = OMP_TOKENS[token];
  return mapped ? mapped : null;
}

/** `s` 的 token 列表 → 语义 token 去重后的数组。未知 token 丢弃。 */
export function spanTokens(s: string | undefined): string[] {
  if (!s) return [];
  const out = new Set<string>();
  for (const token of s.split(/\s+/)) {
    if (token === "") continue;
    if (SEMANTIC.has(token)) out.add(token);
    else {
      const mapped = OMP_TOKENS[token];
      if (mapped) out.add(mapped);
    }
  }
  return [...out];
}

/** `s` → className（tsp-t-*）；没有可画的 token 返回 undefined。 */
export function spanClass(s: string | undefined): string | undefined {
  const tokens = spanTokens(s);
  return tokens.length === 0 ? undefined : tokens.map((token) => `tsp-t-${token}`).join(" ");
}

// Nerd Font 图标码位（私有区 U+E000–U+F8FF 和 15/16 平面）：我们没有那套字体，画出来是方框。
// 键盘键帽那几个（Material Design Icons 的 apple-keyboard-* / keyboard-*）换成对应的符号，其余的不画。
const ICON_GLYPHS = /[\uE000-\uF8FF\u{F0000}-\u{10FFFF}]/gu;
const KEYBOARD_GLYPHS: Readonly<Record<number, string>> = {
  0xf0632: "⇪",
  0xf0633: "⌘",
  0xf0634: "⌃",
  0xf0635: "⌥",
  0xf0636: "⇧",
  0xf0311: "⏎",
  0xf0312: "⇥",
  0xf12b7: "Esc",
};

export function cleanGlyphs(text: string): string {
  return text.replace(ICON_GLYPHS, (glyph) => KEYBOARD_GLYPHS[glyph.codePointAt(0) ?? 0] ?? "");
}

/** 原始 Markdown 每个 UTF-16 边界在 cleanGlyphs 结果里的偏移（范围 mark 从原文坐标换到清理后的坐标）。 */
function cleanGlyphsOffsets(text: string): Int32Array {
  const offsets = new Int32Array(text.length + 1);
  let out = 0;
  for (let i = 0; i < text.length;) {
    offsets[i] = out;
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const keycap = KEYBOARD_GLYPHS[cp];
    if (keycap !== undefined) out += keycap.length;
    else if (!((cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xf0000 && cp <= 0x10ffff))) out += step;
    for (let j = 1; j < step; j += 1) offsets[i + j] = out;
    i += step;
  }
  offsets[text.length] = out;
  return offsets;
}

const TRAY_STATUSES = new Set(["failed", "queued", "running", "done", "stopped"]);
const FX_VALUES = new Set(["shimmer", "pulse"]);
const SAFE_FG = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/**
 * md.marks → TextMark（原始 Markdown 范围、样式、颜色、链接和引用交互）。没有可画/可点效果的标记丢掉；
 * undefined = 没有标记。范围形状不对（from/to 只给了一个或不是整数）整条丢掉，不回退字面匹配。
 * 标记文字和正文一样去掉图标码位，再去首尾空白：omp 的图片引用标记是"图标 + 空格 + #N"，图标去掉后剩 " #N"，
 * 而消息开头那处空格被 Markdown 段落吃掉，带空格的标记就对不上开头的引用（#1 不着色、#2 着色）。
 */
export function mdMarks(value: unknown): TextMark[] | undefined {
  const marks = (Array.isArray(value) ? value : []).filter(isRecord).flatMap((mark): TextMark[] => {
    if (typeof mark.t !== "string") return [];
    const rawT = mark.t;
    const t = cleanGlyphs(rawT).trim();
    const sourceT = cleanGlyphs(rawT);
    const className = spanClass(typeof mark.s === "string" ? mark.s : undefined);
    const fg = typeof mark.fg === "string" && SAFE_FG.test(mark.fg) ? mark.fg : undefined;
    const fx = typeof mark.fx === "string" && FX_VALUES.has(mark.fx) ? (mark.fx as "shimmer" | "pulse") : undefined;
    const href = typeof mark.href === "string" && mark.href !== "" ? mark.href : undefined;
    const status = typeof mark.status === "string" && TRAY_STATUSES.has(mark.status) ? mark.status : undefined;
    const hovercard = isRecord(mark.hovercard) ? mark.hovercard : undefined;
    const expansion = typeof mark.expansion === "string" ? mark.expansion : undefined;
    const hasFrom = mark.from !== undefined;
    const hasTo = mark.to !== undefined;
    let from: number | undefined;
    let to: number | undefined;
    if (hasFrom || hasTo) {
      if (
        typeof mark.from !== "number" ||
        typeof mark.to !== "number" ||
        !Number.isInteger(mark.from) ||
        !Number.isInteger(mark.to) ||
        mark.from < 0 ||
        mark.to <= mark.from
      )
        return [];
      from = mark.from;
      to = mark.to;
    }
    if (
      className === undefined &&
      fg === undefined &&
      fx === undefined &&
      href === undefined &&
      status === undefined &&
      hovercard === undefined &&
      expansion === undefined
    )
      return [];
    const out: TextMark = {
      t,
      rawT,
      sourceT,
      ...(className !== undefined ? { className } : {}),
      ...(from !== undefined && to !== undefined ? { from, to } : {}),
      ...(fg !== undefined ? { fg } : {}),
      ...(fx !== undefined ? { fx } : {}),
      ...(href !== undefined ? { href } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(hovercard !== undefined ? { hovercard } : {}),
      ...(expansion !== undefined ? { expansion } : {}),
    };
    return [out];
  });
  return marks.length === 0 ? undefined : marks;
}

/**
 * md 节点的原始文字 + p.marks → 清理图标后的 Markdown 源文和换成清理后坐标的 mark。
 * 范围先在原始文字里核对（raw.slice(from,to) === 原 mark.t），换坐标后核对清理后的源文；对不上的整条丢掉。
 */
export function prepareMdText(raw: string, value: unknown): { source: string; marks: TextMark[] | undefined } {
  const marks = mdMarks(value);
  const source = cleanGlyphs(raw);
  if (marks === undefined) return { source, marks: undefined };
  const offsets = source === raw ? null : cleanGlyphsOffsets(raw);
  const out: TextMark[] = [];
  for (const mark of marks) {
    if (mark.from !== undefined && mark.to !== undefined) {
      const { from, to } = mark;
      if (from < 0 || to > raw.length || from >= to) continue;
      if (mark.rawT !== undefined && raw.slice(from, to) !== mark.rawT) continue;
      const cFrom = offsets === null ? from : offsets[from]!;
      const cTo = offsets === null ? to : offsets[to]!;
      if (cFrom < 0 || cTo > source.length || cFrom >= cTo) continue;
      if (mark.sourceT !== undefined && source.slice(cFrom, cTo) !== mark.sourceT) continue;
      out.push({ ...mark, from: cFrom, to: cTo });
    } else {
      out.push(mark);
    }
  }
  return { source, marks: out.length === 0 ? undefined : out };
}
