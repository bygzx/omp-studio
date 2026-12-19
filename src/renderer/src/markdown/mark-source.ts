// md.marks 的源码范围映射：原始 Markdown UTF-16 from/to → markdown-it inline token 渲染出的文字。
// markdown-it 的 inline token 不记源码位置，这里按块源码的顺序把每个 inline.content 贴回块源码，
// 再在 inline.content 里按 token 类型还原每个渲染字符对应的源范围（含行内代码、链接、实体、转义、中文和代理对）。
// 只依赖 token 和源码，不碰 DOM；范围失效时由调用方整条丢掉，绝不吞正文。
import type { Token } from "./parse.ts";
import { splitMarks, type TextMark } from "./marks.ts";
import MarkdownIt from "markdown-it";

const markdownUtils = new MarkdownIt({ html: false }).utils;

export interface SourceSpan {
  readonly from: number;
  readonly to: number;
}

export interface BlockMarkState {
  /** 已按块源码再验过、落在本块里的范围 mark（全局源坐标）。 */
  readonly ranged: readonly TextMark[];
  /** 缺范围时的字面回退 mark，按 t 从长到短。 */
  readonly fallback: readonly TextMark[];
  /** inline 叶子 token → 它渲染文字每个 code point 对应的全局源范围（null = 映不到）。 */
  readonly spans: WeakMap<Token, readonly (SourceSpan | null)[]>;
}

export interface SplitPiece {
  readonly text: string;
  readonly mark?: TextMark;
}

const UNMAPPED = -1;

/** inline.content 的每个 UTF-16 单元在块源码里的起止位置（-1 = 不存在）。 */
interface ContentMap {
  readonly from: Int32Array;
  readonly to: Int32Array;
  readonly end: number;
}

interface RawSpan {
  readonly from: number;
  readonly to: number;
}

/** 从第 start 个反引号起找等长的收尾反引号串；返回收尾串起点，没有 -1。 */
function closingBackticks(source: string, start: number, run: number): number {
  let pos = start;
  while (pos < source.length) {
    const at = source.indexOf("`", pos);
    if (at < 0) return -1;
    let end = at + 1;
    while (source.charCodeAt(end) === 0x60) end += 1;
    if (end - at === run) return at;
    pos = end;
  }
  return -1;
}

/** `link`/`image` 标签后的 `](dest)`、`][ref]` 或捷径引用。 */
function skipLinkTail(source: string, pos: number): number {
  let at = pos;
  if (source[at] === "]") at += 1;
  if (source[at] === "(") {
    let depth = 0;
    while (at < source.length) {
      const ch = source[at]!;
      if (ch === "\\") {
        at += 2;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return at + 1;
      }
      at += 1;
    }
    return at;
  }
  if (source[at] === "[") {
    let depth = 0;
    while (at < source.length) {
      const ch = source[at]!;
      if (ch === "\\") {
        at += 2;
        continue;
      }
      if (ch === "[") depth += 1;
      else if (ch === "]") {
        depth -= 1;
        if (depth === 0) return at + 1;
      }
      at += 1;
    }
  }
  return at;
}

/** 源码里 `pos` 起匹配一个内容 code point 的范围：原字、`\x` 转义或 HTML 实体；没有就向前找一个。 */
function matchChar(source: string, pos: number, ch: string, searchAhead: boolean): RawSpan | null {
  const cl = ch.length;
  const exact = (at: number): RawSpan | null => {
    if (source.startsWith(ch, at)) return { from: at, to: at + cl };
    if (source[at] === "\\") {
      const escaped = source.slice(at + 1, at + 1 + cl);
      const decoded = markdownUtils.unescapeAll(`\\${escaped}`);
      if (decoded === ch) return { from: at, to: at + 1 + cl };
    }
    if (source[at] === "&") {
      const semi = source.indexOf(";", at + 1);
      if (semi > at && semi - at <= 40) {
        const entity = source.slice(at, semi + 1);
        const decoded = markdownUtils.unescapeAll(entity);
        if (decoded !== entity && decoded.startsWith(ch)) return { from: at, to: semi + 1 };
      }
    }
    return null;
  };
  const hit = exact(pos);
  if (hit !== null || !searchAhead) return hit;
  for (let at = pos + 1; at < source.length; at += 1) {
    const found = exact(at);
    if (found !== null) return found;
  }
  return null;
}

/** `pos` 处若是 markdown-it 会解码的 HTML 实体，返回它的原文范围和解码文字。 */
function entityAt(source: string, pos: number): { span: RawSpan; decoded: string } | null {
  if (source[pos] !== "&") return null;
  const semi = source.indexOf(";", pos + 1);
  if (semi < 0 || semi - pos > 40) return null;
  const entity = source.slice(pos, semi + 1);
  if (!/^&(?:#\d+|#x[\da-f]+|[a-z][a-z0-9]{1,31});$/i.test(entity)) return null;
  const decoded = markdownUtils.unescapeAll(entity);
  return decoded === entity ? null : { span: { from: pos, to: semi + 1 }, decoded };
}

/** 一段已解码的渲染文字在源码里的范围；每项对应 content 的一个 code point。 */
function locateText(source: string, start: number, content: string): { spans: (RawSpan | null)[]; end: number } {
  const spans: (RawSpan | null)[] = [];
  let pos = start;
  let at = 0;
  while (at < content.length) {
    const cp = content.codePointAt(at)!;
    const ch = String.fromCodePoint(cp);
    const entity = entityAt(source, pos);
    if (entity !== null && content.startsWith(entity.decoded, at)) {
      let decodedAt = 0;
      while (decodedAt < entity.decoded.length) {
        const dcp = entity.decoded.codePointAt(decodedAt)!;
        const dch = String.fromCodePoint(dcp);
        spans.push(entity.span);
        decodedAt += dch.length;
      }
      at += entity.decoded.length;
      pos = entity.span.to;
      continue;
    }
    if (source[pos] === "\\" && pos + 1 < source.length) {
      const nextCp = source.codePointAt(pos + 1)!;
      const nextCh = String.fromCodePoint(nextCp);
      const decoded = markdownUtils.unescapeAll(`\\${nextCh}`);
      if (decoded === ch) {
        const span = { from: pos, to: pos + 1 + nextCh.length };
        spans.push(span);
        pos = span.to;
        at += ch.length;
        continue;
      }
    }
    if (source.startsWith(ch, pos)) {
      spans.push({ from: pos, to: pos + ch.length });
      pos += ch.length;
      at += ch.length;
      continue;
    }
    const hit = matchChar(source, pos, ch, true);
    if (hit === null || hit.from === hit.to) {
      spans.push({ from: pos, to: pos });
      pos = Math.min(pos + ch.length, source.length);
    } else {
      spans.push(hit);
      pos = hit.to;
    }
    at += ch.length;
  }
  return { spans, end: pos };
}

function lineStartsOf(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function mapped(array: Int32Array, index: number): boolean {
  return index >= 0 && index < array.length && array[index] !== UNMAPPED;
}

/** inline.content 在块源码里的逐单元位置表。 */
function buildContentMap(
  token: Token,
  blockSrc: string,
  lines: readonly string[],
  lineStarts: readonly number[],
  baseLine: number,
  searchCursor: number,
): ContentMap {
  const content = token.content;
  const from = new Int32Array(content.length).fill(UNMAPPED);
  const to = new Int32Array(content.length).fill(UNMAPPED);
  const map = token.map;
  if (map && map.length === 2) {
    const startLine = map[0]! - baseLine;
    const endLine = map[1]! - baseLine;
    if (startLine >= 0 && endLine <= lines.length && startLine <= endLine) {
      const contentLines = content.split("\n");
      let lineIndex = startLine;
      let cPos = 0;
      let ok = true;
      for (let i = 0; i < contentLines.length; i += 1) {
        const line = contentLines[i]!;
        let foundLine = -1;
        let foundCol = -1;
        if (line === "") {
          if (lineIndex < endLine) {
            foundLine = lineIndex;
            foundCol = (lines[lineIndex] ?? "").length;
          }
        } else {
          for (let li = lineIndex; li < endLine; li += 1) {
            const col = (lines[li] ?? "").indexOf(line);
            if (col >= 0) {
              foundLine = li;
              foundCol = col;
              break;
            }
          }
        }
        if (foundLine < 0) {
          ok = false;
          break;
        }
        const base = lineStarts[foundLine]! + foundCol;
        for (let j = 0; j < line.length; j += 1) {
          from[cPos + j] = base + j;
          to[cPos + j] = base + j + 1;
        }
        const next = cPos + line.length;
        if (i < contentLines.length - 1) {
          const rawLine = lines[foundLine] ?? "";
          const nl = lineStarts[foundLine]! + rawLine.length;
          if (nl < blockSrc.length) {
            from[next] = nl;
            to[next] = nl + 1;
          }
        }
        cPos = next + (i < contentLines.length - 1 ? 1 : 0);
        lineIndex = foundLine + 1;
      }
      if (ok && cPos === content.length) {
        let end = searchCursor;
        for (let i = 0; i < to.length; i += 1) if (to[i]! > end) end = to[i]!;
        return { from, to, end };
      }
    }
  }
  // 表格单元格的 inline token 没有 map，内容也去掉了两侧空白（`\|` 还去掉了反斜杠）：按顺序在块源码里对。
  let pos = searchCursor;
  let at = 0;
  while (at < content.length) {
    const cp = content.codePointAt(at)!;
    const ch = String.fromCodePoint(cp);
    const cl = ch.length;
    const hit = matchChar(blockSrc, pos, ch, true);
    if (hit === null) {
      pos = Math.min(pos + cl, blockSrc.length);
      at += cl;
      continue;
    }
    for (let j = 0; j < cl; j += 1) {
      const index = at + j;
      if (index < from.length) {
        from[index] = hit.from;
        to[index] = hit.to;
      }
    }
    pos = hit.to;
    at += cl;
  }
  return { from, to, end: pos };
}

function mapContentSpan(contentMap: ContentMap, span: RawSpan): SourceSpan | null {
  let from = Number.POSITIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (let i = span.from; i < span.to; i += 1) {
    if (!mapped(contentMap.from, i) || !mapped(contentMap.to, i)) return null;
    const start = contentMap.from[i]!;
    const end = contentMap.to[i]!;
    if (start < from) from = start;
    if (end > to) to = end;
  }
  if (!Number.isFinite(from) || to <= from) return null;
  return { from, to };
}

/** inline.content 里的叶子 token → 渲染文字每个 code point 的 content 范围。 */
function locateInlineTokens(tokens: readonly Token[], content: string): [Token, (RawSpan | null)[]][] {
  const out: [Token, (RawSpan | null)[]][] = [];
  let pos = 0;
  const skipSpaces = (): void => {
    while (pos < content.length && (content[pos] === " " || content[pos] === "\t")) pos += 1;
  };
  const advanceToNewline = (): number => {
    const nl = content.indexOf("\n", pos);
    if (nl < 0) {
      pos = content.length;
      return content.length;
    }
    pos = nl + 1;
    skipSpaces();
    return nl;
  };
  for (const token of tokens) {
    switch (token.type) {
      case "text":
      case "text_special":
      case "html_inline": {
        if (token.content === "") {
          out.push([token, []]);
          break;
        }
        const located = locateText(content, pos, token.content);
        out.push([token, located.spans]);
        pos = located.end;
        break;
      }
      case "softbreak": {
        const nl = advanceToNewline();
        out.push([token, [{ from: nl, to: Math.min(nl + 1, content.length) }]]);
        break;
      }
      case "hardbreak": {
        advanceToNewline();
        out.push([token, []]);
        break;
      }
      case "code_inline": {
        const start = pos;
        let run = 0;
        while (content[start + run] === "`") run += 1;
        const close = run > 0 ? closingBackticks(content, start + run, run) : -1;
        if (close < 0) {
          const located = locateText(content, pos, token.content);
          out.push([token, located.spans]);
          pos = located.end;
          break;
        }
        const innerStart = start + run;
        const raw = content.slice(innerStart, close);
        let rendered = raw.replace(/\n/g, " ");
        let trimLeft = 0;
        let trimRight = 0;
        if (rendered.startsWith(" ") && rendered.endsWith(" ") && /[^ ]/.test(rendered)) {
          trimLeft = 1;
          trimRight = 1;
          rendered = rendered.slice(1, -1);
        }
        if (rendered !== token.content) {
          // 内容对不上时按实际 token.content 在 raw 里逐字对。
          const located = locateText(raw, trimLeft, token.content);
          out.push([token, located.spans]);
          pos = close + run;
          break;
        }
        const spans: RawSpan[] = [];
        let src = innerStart + trimLeft;
        const limit = close - trimRight;
        let at = 0;
        while (at < token.content.length) {
          const cp = token.content.codePointAt(at)!;
          const ch = String.fromCodePoint(cp);
          const cl = ch.length;
          if (content[src] === "\n" && ch === " ") {
            spans.push({ from: src, to: src + 1 });
            src += 1;
          } else if (content.startsWith(ch, src)) {
            spans.push({ from: src, to: Math.min(src + cl, limit) });
            src += cl;
          } else {
            spans.push({ from: src, to: Math.min(src + cl, limit) });
            src = Math.min(src + cl, limit);
          }
          at += cl;
        }
        out.push([token, spans]);
        pos = close + run;
        break;
      }
      case "math_inline": {
        const open = token.markup || "$";
        if (content.startsWith(open, pos)) pos += open.length;
        if (content.startsWith(token.content, pos)) pos += token.content.length;
        const close = open === "$" ? "$" : "\\)";
        if (content.startsWith(close, pos)) pos += close.length;
        out.push([token, []]);
        break;
      }
      case "em_open":
      case "strong_open":
      case "s_open":
      case "em_close":
      case "strong_close":
      case "s_close": {
        const markup = token.markup ?? "";
        if (markup !== "" && content.startsWith(markup, pos)) pos += markup.length;
        break;
      }
      case "link_open": {
        if (token.markup === "autolink") {
          if (content[pos] === "<") pos += 1;
        } else if (token.markup !== "linkify") {
          if (content[pos] === "[") pos += 1;
          else {
            const bracket = content.indexOf("[", pos);
            if (bracket >= 0) pos = bracket + 1;
          }
        }
        break;
      }
      case "link_close": {
        if (token.markup === "autolink") {
          if (content[pos] === ">") pos += 1;
        } else if (token.markup !== "linkify") {
          pos = skipLinkTail(content, pos);
        }
        break;
      }
      case "image": {
        if (content[pos] === "!") pos += 1;
        if (content[pos] === "[") pos += 1;
        const altStart = pos;
        const alt = token.content;
        let altAt = altStart;
        if (content.startsWith(alt, altStart)) pos = altStart + alt.length;
        else {
          const found = content.indexOf(alt, altStart);
          if (found >= 0) {
            altAt = found;
            pos = found + alt.length;
          }
        }
        const spans: RawSpan[] = [];
        for (let i = 0; i < alt.length; i += 1) spans.push({ from: altAt + i, to: altAt + i + 1 });
        out.push([token, spans]);
        pos = skipLinkTail(content, pos);
        break;
      }
      default: {
        if (token.content !== "" && content.startsWith(token.content, pos)) pos += token.content.length;
        break;
      }
    }
  }
  return out;
}

/** 把起始/结束位置都是整数、且在块里的范围 mark 过滤出来；范围失效的 mark 直接丢掉，不回落字面匹配。 */
function filterMarks(
  blockSrc: string,
  blockOffset: number,
  marks: readonly TextMark[],
): { ranged: TextMark[]; fallback: TextMark[] } {
  const ranged: TextMark[] = [];
  const fallback: TextMark[] = [];
  const blockEnd = blockOffset + blockSrc.length;
  for (const mark of marks) {
    if (mark.rangeInvalid === true) continue;
    const hasRange = mark.from !== undefined || mark.to !== undefined;
    if (hasRange) {
      const { from, to } = mark;
      if (
        typeof from !== "number" ||
        typeof to !== "number" ||
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        to <= from
      )
        continue;
      if (to <= blockOffset || from >= blockEnd) continue;
      const interFrom = Math.max(from, blockOffset);
      const interTo = Math.min(to, blockEnd);
      if (mark.sourceT !== undefined) {
        const expected = mark.sourceT.slice(interFrom - from, interTo - from);
        const actual = blockSrc.slice(interFrom - blockOffset, interTo - blockOffset);
        if (expected !== actual) continue;
      }
      ranged.push(mark);
    } else if (mark.t !== "") {
      fallback.push(mark);
    }
  }
  fallback.sort((a, b) => b.t.length - a.t.length);
  return { ranged, fallback };
}

/**
 * 一块的 mark 状态：范围 mark 按块源码再验一次（范围变了就丢掉，不吞文字），
 * 并把每个 inline 叶子 token 的渲染文字映射到块内全局源范围。没有 mark 或都失效时返回 null。
 */
export function buildBlockMarkState(
  blockSrc: string,
  tokens: readonly Token[],
  blockOffset: number,
  marks: readonly TextMark[] | undefined,
): BlockMarkState | null {
  if (!marks || marks.length === 0) return null;
  const { ranged, fallback } = filterMarks(blockSrc, blockOffset, marks);
  if (ranged.length === 0 && fallback.length === 0) return null;
  const spans = new WeakMap<Token, readonly (SourceSpan | null)[]>();
  if (ranged.length > 0) {
    const lines = blockSrc.split("\n");
    const lineStarts = lineStartsOf(blockSrc);
    let baseLine = 0;
    for (const token of tokens) {
      if (token.map && typeof token.map[0] === "number") {
        baseLine = token.map[0];
        break;
      }
    }
    let searchCursor = 0;
    for (const inline of tokens) {
      if (inline.type !== "inline" || inline.content === "") continue;
      const contentMap = buildContentMap(inline, blockSrc, lines, lineStarts, baseLine, searchCursor);
      if (contentMap.end > searchCursor) searchCursor = contentMap.end;
      for (const [leaf, rawSpans] of locateInlineTokens(inline.children ?? [], inline.content)) {
        const mappedSpans = rawSpans.map((span) => (span === null ? null : mapContentSpan(contentMap, span)));
        if (mappedSpans.length > 0)
          spans.set(
            leaf,
            mappedSpans.map((span) =>
              span === null ? null : { from: span.from + blockOffset, to: span.to + blockOffset },
            ),
          );
      }
    }
  }
  return { ranged, fallback, spans };
}

/** 字面回退：复用 splitMarks 的最长字面切分，并补回完整 mark（旧式 {t,className} 标记按 t/className 找回）。 */
function splitLiteral(text: string, marks: readonly TextMark[]): SplitPiece[] {
  if (text === "" || marks.length === 0) return [{ text }];
  return splitMarks(text, marks).map((piece) => {
    if (piece.mark !== undefined) return { text: piece.text, mark: piece.mark };
    if (piece.className === undefined) return { text: piece.text };
    const mark = marks.find((candidate) => candidate.t === piece.text && candidate.className === piece.className);
    return mark === undefined ? { text: piece.text } : { text: piece.text, mark };
  });
}

/**
 * 把一段渲染文字按 mark 切成片段。范围 mark 用每个 code point 的源范围判断重叠；
 * 只在 allowFallback（普通正文，不含行内代码）时才对没被范围 mark 覆盖的片段做字面回退。
 */
export function splitMarkedText(
  text: string,
  charSpans: readonly (SourceSpan | null)[] | undefined,
  state: BlockMarkState | null,
  allowFallback: boolean,
): SplitPiece[] {
  if (state === null || text === "") return [{ text }];
  const hasRanged = state.ranged.length > 0 && charSpans !== undefined && charSpans.length > 0;
  if (!hasRanged) return allowFallback ? splitLiteral(text, state.fallback) : [{ text }];

  // 每个 code point 在 text 里的起止和源范围。
  const starts: number[] = [];
  const ends: number[] = [];
  const spans: (SourceSpan | null)[] = [];
  let minFrom = Number.POSITIVE_INFINITY;
  let maxTo = Number.NEGATIVE_INFINITY;
  let index = 0;
  for (let at = 0; at < text.length;) {
    const cp = text.codePointAt(at)!;
    const len = cp > 0xffff ? 2 : 1;
    starts.push(at);
    ends.push(at + len);
    const span = charSpans[index] ?? null;
    spans.push(span);
    if (span !== null) {
      if (span.from < minFrom) minFrom = span.from;
      if (span.to > maxTo) maxTo = span.to;
    }
    at += len;
    index += 1;
  }
  const candidates =
    Number.isFinite(minFrom) && Number.isFinite(maxTo)
      ? state.ranged.filter((mark) => mark.from! < maxTo && mark.to! > minFrom)
      : [];
  const active: (TextMark | undefined)[] = spans.map((span) => {
    if (span === null) return undefined;
    for (const mark of candidates) {
      if (mark.from! < span.to && mark.to! > span.from) return mark;
    }
    return undefined;
  });

  const pieces: SplitPiece[] = [];
  let i = 0;
  while (i < starts.length) {
    const mark = active[i];
    if (mark !== undefined) {
      let j = i + 1;
      while (j < starts.length && active[j] === mark) j += 1;
      pieces.push({ text: text.slice(starts[i], ends[j - 1]!), mark });
      i = j;
      continue;
    }
    let j = i + 1;
    while (j < starts.length && active[j] === undefined) j += 1;
    const plain = text.slice(starts[i], ends[j - 1]!);
    if (allowFallback && state.fallback.length > 0) pieces.push(...splitLiteral(plain, state.fallback));
    else pieces.push({ text: plain });
    i = j;
  }
  return pieces.length > 0 ? pieces : [{ text }];
}

/** 顶层块块首在整篇源码里的偏移（parseBlocks/parseStreaming 的块按顺序是原文切片，从行首开始）。 */
export function locateBlocks(source: string, blocks: readonly { readonly src: string }[]): number[] {
  const offsets: number[] = [];
  let cursor = 0;
  for (const block of blocks) {
    if (block.src === "") {
      offsets.push(cursor);
      continue;
    }
    let at = -1;
    for (let found = source.indexOf(block.src, cursor); found >= 0; found = source.indexOf(block.src, found + 1)) {
      if (found === 0 || source.charCodeAt(found - 1) === 10) {
        at = found;
        break;
      }
    }
    if (at < 0) {
      offsets.push(-1);
      continue;
    }
    offsets.push(at);
    cursor = at + block.src.length;
  }
  return offsets;
}
