// omp 的 file:line 位置引用（`src/foo.ts:42`、`src/x.ts:4-9`、`./a/b.rs:3:7`、`src/y.rs:108,234`）：
// 纯字符串解析（渲染、点击和单测共用），以及把 inline 文字里的裸位置和整段行内代码位置标成可点位置的 markdown-it 插件。
import type { MarkdownIt, StateCore, Token } from "markdown-it";

export interface SourceLocation {
  /** 路径，按写出来的样子（`./` 也保留）。 */
  readonly path: string;
  /** 1 起的行号。 */
  readonly line: number;
  /** 1 起的列号。 */
  readonly column?: number;
  /** 范围的结束行（含）。 */
  readonly endLine?: number;
  /** 范围的结束列（含）。 */
  readonly endColumn?: number;
}

export interface ParsedLocation extends SourceLocation {
  /** 匹配到的原文长度。 */
  readonly length: number;
}

const SEGMENT = "[A-Za-z0-9_.@+-]+";
const NUMBER = "\\d{1,7}";
/** 路径、`:line`、可选 `:col`、可选 `-endLine`（或 en dash）和可选 `:endCol`；和 omp 一样接受 `:4-9`、`:108,234`。 */
const LOCATION_HEAD = new RegExp(
  `^((?:\\/|(?:\\.\\.?\\/)+|~\\/)?${SEGMENT}(?:\\/${SEGMENT})*):(${NUMBER})(?::(${NUMBER}))?(?:[-–](${NUMBER})(?::(${NUMBER}))?)?(?:,${NUMBER}(?:[-–]${NUMBER})?)*`,
);
const LOCATION_CANDIDATE = new RegExp(`(?:\\/|(?:\\.\\.?\\/)+|~\\/)?${SEGMENT}(?:\\/${SEGMENT})*:\\d`, "g");
const RIGHT_BOUNDARY = /[\s)\]"',.;:!?。，；：！？、）】》」』]/;
const LEFT_BOUNDARY = /[\s(["'（【《「『]/;
/** 不带 `/` 的路径要看起来像带扩展名的文件名（`Makefile:3`、`localhost:8080`、`0.0.0.0:3000` 不算）。 */
const EXTENSION = /^[^.].*\.[A-Za-z][A-Za-z0-9]{0,11}$/;

function locationAt(src: string, start = 0): ParsedLocation | undefined {
  const match = LOCATION_HEAD.exec(src.slice(start));
  if (!match) return undefined;
  const next = src[start + match[0].length];
  if (next !== undefined && !RIGHT_BOUNDARY.test(next)) return undefined;
  const path = match[1]!;
  if (!path.includes("/") && !EXTENSION.test(path)) return undefined;
  const line = Number(match[2]);
  if (line < 1) return undefined;
  const column = match[3] === undefined ? undefined : Number(match[3]);
  if (column !== undefined && column < 1) return undefined;
  const endLine = match[4] === undefined ? undefined : Number(match[4]);
  const endColumn = match[5] === undefined ? undefined : Number(match[5]);
  return {
    path,
    line,
    ...(column === undefined ? {} : { column }),
    ...(endLine === undefined ? {} : { endLine }),
    ...(endColumn === undefined ? {} : { endColumn }),
    length: match[0].length,
  };
}

/** `text` 整段是一个位置时返回解析结果（行内代码的位置 chip 用）。 */
export function parseLocation(text: string): SourceLocation | undefined {
  const found = locationAt(text);
  if (!found || found.length !== text.length) return undefined;
  if (/^www\./i.test(found.path) || !isSafeLocationPath(found.path)) return undefined;
  const { length: _length, ...location } = found;
  return location;
}

/**
 * 位置路径的安全边界（和 render.ts 的文件链接规则一致，并限制在任务根内）：
 * 只接受相对路径（`./` 开头可以），拒绝绝对路径、`~`、`..` 越界、盘符、协议和网络共享路径。
 */
export function isSafeLocationPath(path: string): boolean {
  if (path === "" || path.includes("\0")) return false;
  if (/^[\\/]/.test(path) || /^[a-z]:/i.test(path) || path.startsWith("~")) return false;
  if (/^[a-z][a-z0-9+.-]+:/i.test(path)) return false;
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // 不是 %XX 编码：按原文判断。
  }
  if (decoded.includes("\0")) return false;
  if (/^[\\/]/.test(decoded) || /^(?:[a-z]:|~)/i.test(decoded)) return false;
  return !decoded.split(/[\\/]/).includes("..");
}

/** 文字里的位置候选（已经过边界、扩展名、行号和路径安全校验）。 */
export function findLocations(text: string): { start: number; end: number; location: SourceLocation }[] {
  const out: { start: number; end: number; location: SourceLocation }[] = [];
  LOCATION_CANDIDATE.lastIndex = 0;
  for (let match = LOCATION_CANDIDATE.exec(text); match; match = LOCATION_CANDIDATE.exec(text)) {
    const index = match.index;
    if (index > 0 && !LEFT_BOUNDARY.test(text[index - 1]!)) continue;
    if (/^www\./i.test(match[0])) continue;
    const found = locationAt(text, index);
    if (!found) continue;
    if (!isSafeLocationPath(found.path)) continue;
    const { length, ...location } = found;
    out.push({ start: index, end: index + length, location });
  }
  return out;
}

export interface LocationHref {
  readonly path: string;
  readonly location?: SourceLocation;
}

const FRAGMENT_LOCATION = /#L(\d{1,7})(?:-L?(\d{1,7}))?$/i;
const SUFFIX_LOCATION = /^(.*?):(\d{1,7})(?::(\d{1,7}))?(?:[-–](\d{1,7})(?::(\d{1,7}))?)?$/;

function decodeHrefPath(raw: string): string {
  let path = raw;
  if (/^file:\/\//i.test(path)) {
    path = path.replace(/^file:\/\//i, "");
    try {
      path = decodeURIComponent(path);
    } catch {
      // 不是合法的 %XX 编码：按原文。
    }
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
  } else {
    try {
      path = decodeURIComponent(path);
    } catch {
      // 按原文。
    }
  }
  return path;
}

/**
 * 打开文件链接时拆出路径和位置：支持 `path:line`、`path:line:col`、`path:line-line`、`path#L3-L5`，
 * `file://` 链接先按既有规则解码（Windows 的 `/C:/…` 去掉开头斜杠）。
 */
export function splitLocationHref(href: string): LocationHref {
  let path = decodeHrefPath(href);
  const fragment = FRAGMENT_LOCATION.exec(path);
  if (fragment) {
    path = path.slice(0, fragment.index);
    const line = Number(fragment[1]);
    const endLine = fragment[2] === undefined ? undefined : Number(fragment[2]);
    if (line < 1) return { path };
    return {
      path,
      location: {
        path,
        line,
        ...(endLine === undefined || endLine < 1 ? {} : { endLine }),
      },
    };
  }
  const suffix = SUFFIX_LOCATION.exec(path);
  if (!suffix) return { path };
  const filePath = suffix[1]!;
  const line = Number(suffix[2]);
  if (filePath === "" || line < 1) return { path };
  const column = suffix[3] === undefined ? undefined : Number(suffix[3]);
  const endLine = suffix[4] === undefined ? undefined : Number(suffix[4]);
  const endColumn = suffix[5] === undefined ? undefined : Number(suffix[5]);
  return {
    path: filePath,
    location: {
      path: filePath,
      line,
      ...(column === undefined || column < 1 ? {} : { column }),
      ...(endLine === undefined || endLine < 1 ? {} : { endLine }),
      ...(endColumn === undefined || endColumn < 1 ? {} : { endColumn }),
    },
  };
}

export function locationToken(token: Token): SourceLocation | undefined {
  const meta = token.meta;
  if (meta === null) return undefined;
  const value = meta["ompLocation"];
  return typeof value === "object" && value !== null ? (value as SourceLocation) : undefined;
}

function splitTextToken(state: StateCore, token: Token): Token[] {
  const found = findLocations(token.content);
  if (found.length === 0) return [token];
  const out: Token[] = [];
  let at = 0;
  for (const piece of found) {
    if (piece.start > at) {
      const text = new state.Token("text", "", 0);
      text.content = token.content.slice(at, piece.start);
      text.level = token.level;
      out.push(text);
    }
    const location = new state.Token("text", "", 0);
    location.content = token.content.slice(piece.start, piece.end);
    location.level = token.level;
    location.meta = { ompLocation: piece.location };
    out.push(location);
    at = piece.end;
  }
  if (at < token.content.length) {
    const tail = new state.Token("text", "", 0);
    tail.content = token.content.slice(at);
    tail.level = token.level;
    out.push(tail);
  }
  return out;
}

function splitLocations(state: StateCore, tokens: Token[]): Token[] {
  const out: Token[] = [];
  let linkDepth = 0;
  for (const token of tokens) {
    if (token.type === "link_open") {
      linkDepth += 1;
      out.push(token);
      continue;
    }
    if (token.type === "link_close") {
      linkDepth = Math.max(0, linkDepth - 1);
      out.push(token);
      continue;
    }
    if (token.type === "code_inline" && linkDepth === 0) {
      const location = parseLocation(token.content);
      if (location !== undefined)
        token.meta = token.meta === null ? { ompLocation: location } : { ...token.meta, ompLocation: location };
      out.push(token);
      continue;
    }
    if (token.type === "text" && linkDepth === 0) {
      out.push(...splitTextToken(state, token));
      continue;
    }
    out.push(token);
  }
  return out;
}

/** markdown-it 插件：inline 里的裸 `path:line` 和整段行内代码位置标上 `meta.ompLocation`。 */
export function locationPlugin(md: MarkdownIt): void {
  md.core.ruler.after("text_join", "omp_location", (state) => {
    for (const token of state.tokens) {
      if (token.type !== "inline" || token.children === null) continue;
      token.children = splitLocations(state, token.children);
    }
  });
}
