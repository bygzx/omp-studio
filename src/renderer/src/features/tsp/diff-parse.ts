// diff 节点的数据整理（纯函数）：统一 diff 文本或 hunks → 带新旧行号的行；成对的删/增行算出改动的那一段。
import type { TspDiffHunk } from "../../../../shared/tsp/tsp.generated.ts";

export interface DiffLine {
  kind: "ctx" | "add" | "del";
  text: string;
  old: number | null;
  new: number | null;
}

export interface DiffHunkRows {
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  /** `@@` 行后面的函数名（第一个 hunk 的不画）。 */
  fn: string;
  lines: DiffLine[];
}

/** 一组 `+` / `-` / 空格开头的行 → 带行号的行。`\ No newline` 行和空行（空行当上下文）按规范处理。 */
function rowsFrom(raw: readonly string[], oldStart: number, newStart: number): DiffHunkRows {
  let oldNo = oldStart;
  let newNo = newStart;
  const lines: DiffLine[] = [];
  for (const line of raw) {
    if (line.startsWith("\\")) continue;
    const mark = line[0];
    if (mark === "+") lines.push({ kind: "add", text: line.slice(1), old: null, new: newNo++ });
    else if (mark === "-") lines.push({ kind: "del", text: line.slice(1), old: oldNo++, new: null });
    else lines.push({ kind: "ctx", text: mark === " " ? line.slice(1) : line, old: oldNo++, new: newNo++ });
  }
  return {
    oldStart,
    newStart,
    oldCount: oldNo - oldStart,
    newCount: newNo - newStart,
    fn: "",
    lines,
  };
}

export function hunksFromProps(hunks: readonly TspDiffHunk[]): DiffHunkRows[] {
  return hunks.map((h) => rowsFrom(h.lines, h.oldStart ?? 1, h.newStart ?? 1));
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/;
const FILE_HEADER = /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/;
const FILE_HEADER_PREFIXES = [
  "diff --git ",
  "index ",
  "--- ",
  "+++ ",
  "new file",
  "deleted file",
  "similarity",
  "rename ",
];

/** 流式文本末尾（还没换行）的半个 diff 头：先不当正文画，等这一行写完。 */
function isIncompleteHeader(line: string): boolean {
  if (line === "") return false;
  if (line.startsWith("@@")) return true;
  return FILE_HEADER_PREFIXES.some((prefix) => prefix.startsWith(line));
}

/**
 * 统一 diff 文本。`diff --git` / `---` / `+++` / `index` 头忽略；完全没有 `@@` 的当成一个 hunk。
 * `stream: true` 时，末尾还没写完的半个 `@@` 头 / 文件头先丢掉，免得下一帧补全前把半截头当成正文行（长流式 diff 文字保持正确）。
 */
export function parseDiff(text: string, options?: { stream?: boolean }): DiffHunkRows[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const stream = options?.stream === true;
  const hunks: DiffHunkRows[] = [];
  let current: { oldStart: number; newStart: number; fn: string; raw: string[] } | null = null;
  let sawHeader = false;
  const flush = (): void => {
    if (!current) return;
    const rows = rowsFrom(current.raw, current.oldStart, current.newStart);
    rows.fn = current.fn;
    hunks.push(rows);
    current = null;
  };
  for (const line of lines) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      flush();
      sawHeader = true;
      current = { oldStart: Number(header[1]), newStart: Number(header[2]), fn: header[3] ?? "", raw: [] };
    } else if (stream && line.startsWith("@@") && !header) {
      // 还没写完的 hunk 头（内容行不可能以 @@ 开头）：这一帧先跳过。
      continue;
    } else if (current) {
      current.raw.push(line);
    } else if (stream && !sawHeader && isIncompleteHeader(line)) {
      continue;
    } else if (!sawHeader && !FILE_HEADER.test(line)) {
      current = { oldStart: 1, newStart: 1, fn: "", raw: [line] };
    }
  }
  flush();
  return hunks;
}

export interface WordRange {
  from: number;
  to: number;
}

/** 成对的一删一增：公共前缀和后缀之外的那一段（字符范围）是改动的词；两边几乎全改了就不标。 */
export function changedRange(a: string, b: string): [WordRange, WordRange] | null {
  if (a.length > 1000 || b.length > 1000 || a === b) return null;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const keptA = a.length - (endA - start);
  const keptB = b.length - (endB - start);
  // 大部分都改了（保留的不到一半）：整行都是改动，不再强调。
  if (keptA * 2 < a.length && keptB * 2 < b.length) return null;
  return [
    { from: start, to: endA },
    { from: start, to: endB },
  ];
}

export interface DiffExtents {
  /** 旧侧最长行（上下文 + 删）的字符数。 */
  maxOld: number;
  /** 新侧最长行（上下文 + 增）的字符数。 */
  maxNew: number;
  /** 整份 diff 最长行的字符数。 */
  maxText: number;
}

export function diffLineExtents(hunks: readonly DiffHunkRows[]): DiffExtents {
  let maxOld = 0;
  let maxNew = 0;
  let maxText = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const length = line.text.length;
      maxText = Math.max(maxText, length);
      if (line.kind !== "add") maxOld = Math.max(maxOld, length);
      if (line.kind !== "del") maxNew = Math.max(maxNew, length);
    }
  }
  return { maxOld, maxNew, maxText };
}

export interface DiffLayoutInput {
  mode?: unknown;
  stream?: boolean;
  wrap?: unknown;
  /** 容器可用宽度（等宽列数）；还没量到为 0。 */
  widthChars: number;
  /** 最宽一行的字符数（分栏时两侧都用最宽的一侧，列宽一致）。 */
  maxLineChars: number;
  /** 行号栏位数。 */
  gutterChars: number;
}

export interface DiffLayout {
  split: boolean;
  nowrap: boolean;
}

/** 分栏最少需要的列数（再窄两侧都放不下代码）。 */
const DIFF_SPLIT_MIN_COLS = 60;

/**
 * 布局：`mode: "split"` 总是分栏；`auto` 在流式到达期间保持 unified（`stream: true`，避免晚到的长行让它跳成分栏），
 * 结束后容器够宽且两侧最宽行都放得下才分栏；`wrap: false` 保持每行一行、横向滚动（`nowrap`）。
 */
export function diffLayout(input: DiffLayoutInput): DiffLayout {
  const nowrap = input.wrap === false;
  let split = input.mode === "split";
  if (input.mode === "auto" && input.stream !== true && input.widthChars >= DIFF_SPLIT_MIN_COLS) {
    const half = input.gutterChars + 2 + input.maxLineChars;
    split = half * 2 <= input.widthChars;
  }
  return { split, nowrap };
}

export interface DiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** 并排模式的行：一段连续的删和随后的增按顺序配对，多出来的一侧留空。 */
export function splitRows(lines: readonly DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "ctx") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i]!.kind === "del") dels.push(lines[i++]!);
    while (i < lines.length && lines[i]!.kind === "add") adds.push(lines[i++]!);
    for (let k = 0; k < Math.max(dels.length, adds.length); k += 1) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}
