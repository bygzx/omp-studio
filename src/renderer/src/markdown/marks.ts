// 文字里的标记（TSP md.marks）：带原始 Markdown UTF-16 范围、颜色、链接和引用交互。
// 范围 mark 由 mark-source.ts 映射到渲染文字；只有缺 from/to 的旧标记才按字面出现位置回退（splitMarks / 字面回退）。
// 空标记忽略；字面回退同一位置多个标记可匹配时取最长的。

export interface TextMark {
  /** 要匹配/展示的字面文字（去掉 Nerd Font 私有区图标和首尾空白）。 */
  readonly t: string;
  /** 原始 mark.t（范围校验用，保留图标和空白）。 */
  readonly rawT?: string;
  /** 清理图标后、未 trim 的字面，范围映射后用来再次核对源文是否变了。 */
  readonly sourceT?: string;
  /** 命中时包的 span 的类名（tsp-t-*）。 */
  readonly className?: string;
  /** 原始 Markdown 的 UTF-16 from/to；两者都在才是范围 mark。 */
  readonly from?: number;
  readonly to?: number;
  /** from/to 给了一个但形状不对：范围失效，整条丢弃，不回退字面匹配。 */
  readonly rangeInvalid?: boolean;
  /** 显式前景色（只接受 #rgb/#rgba/#rrggbb/#rrggbbaa）。 */
  readonly fg?: string;
  /** 动效 token：shimmer / pulse。 */
  readonly fx?: "shimmer" | "pulse";
  /** 点击打开/路由的链接目标。 */
  readonly href?: string;
  /** 舰队 mark 的状态（agent/job），画成状态字形和状态色。 */
  readonly status?: string;
  /** 悬停卡片（TspPropNode 树）。 */
  readonly hovercard?: Readonly<Record<string, unknown>>;
  /** 折叠粘贴标记展开后的完整文字，点击时显示。 */
  readonly expansion?: string;
}

export interface MarkPiece {
  readonly text: string;
  /** 命中标记时的类名；普通文字为 undefined。 */
  readonly className?: string;
  /** 命中带范围/颜色/交互等扩展字段的标记时带完整 mark（旧式 {t, className} 标记不带，保持原形状）。 */
  readonly mark?: TextMark;
}

export type MarkHrefKind = "external" | "file" | "fleet" | "none";

const openableLink = /^https?:/i;
const otherScheme = /^[a-z][a-z0-9+.-]+:/i;
const fleetScheme = /^(agent|job|proc):\/\/(.+)$/i;

/** 与 render.ts 的链接放行一致：只认 http/https；file: 和不带协议的本地路径才交给 openFile。 */
export function markHrefKind(href: string | undefined): MarkHrefKind {
  if (href === undefined || href === "") return "none";
  if (openableLink.test(href)) return "external";
  if (fleetScheme.test(href)) return "fleet";
  if (/^file:/i.test(href)) return isNetworkPath(href) ? "none" : "file";
  if (/^(?:#|\?|\/\/)/.test(href) || otherScheme.test(href)) return "none";
  if (isNetworkPath(href)) return "none";
  return "file";
}

/** 两个字母以上才算协议，`C:/…` 是盘符路径。 */
function isNetworkPath(href: string): boolean {
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // 不是合法的 %XX 编码：按原文判断。
  }
  return /^(?:[\\/]{2})/.test(decoded) || /^file:\/\/(?!\/|[a-z]:)/i.test(decoded);
}

/** agent:// / job:// / proc:// 的 fleet 目标 id（`fleet.thread=<id>` 用）。 */
export function fleetRefOfHref(href: string | undefined): { readonly scheme: string; readonly id: string } | null {
  if (href === undefined) return null;
  const match = fleetScheme.exec(href);
  if (!match) return null;
  const id = match[2]!.replace(/\/+$/, "");
  return id === "" ? null : { scheme: match[1]!.toLowerCase(), id };
}

const SAFE_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** 协议来的 fg 只当 CSS 颜色用；不是安全十六进制色返回 undefined。 */
export function safeMarkColor(fg: string | undefined): string | undefined {
  return fg !== undefined && SAFE_COLOR.test(fg) ? fg : undefined;
}

/**
 * 按整篇源码再验一遍 mark：范围越界、失效、源文对不上（例如流式追加/替换后仍是旧范围）的整条丢掉，不回退字面匹配。
 * 缺范围的旧标记保留做字面回退；返回 undefined 表示没有可用 mark。
 */
export function resolveMarks(source: string, marks: readonly TextMark[] | undefined): readonly TextMark[] | undefined {
  if (marks === undefined || marks.length === 0) return undefined;
  const out: TextMark[] = [];
  let dropped = false;
  for (const mark of marks) {
    if (mark.rangeInvalid === true) {
      dropped = true;
      continue;
    }
    const hasRange = mark.from !== undefined || mark.to !== undefined;
    if (hasRange) {
      const { from, to } = mark;
      if (
        typeof from !== "number" ||
        typeof to !== "number" ||
        !Number.isInteger(from) ||
        !Number.isInteger(to) ||
        from < 0 ||
        to <= from ||
        to > source.length ||
        (mark.sourceT !== undefined
          ? source.slice(from, to) !== mark.sourceT
          : mark.t !== "" && !source.slice(from, to).includes(mark.t))
      ) {
        dropped = true;
        continue;
      }
      out.push(mark);
    } else if (mark.t !== "") {
      out.push(mark);
    } else {
      dropped = true;
    }
  }
  if (out.length === 0) return undefined;
  return dropped ? out : marks;
}

function markHasExtras(mark: TextMark): boolean {
  return (
    mark.rawT !== undefined ||
    mark.sourceT !== undefined ||
    mark.from !== undefined ||
    mark.to !== undefined ||
    mark.rangeInvalid === true ||
    mark.fg !== undefined ||
    mark.fx !== undefined ||
    mark.href !== undefined ||
    mark.status !== undefined ||
    mark.hovercard !== undefined ||
    mark.expansion !== undefined
  );
}

/** 缺范围的兼容字面切分（mark-source 的范围映射在缺范围时也走这里）。 */
export function splitMarks(text: string, marks: readonly TextMark[]): MarkPiece[] {
  const live = marks.filter((mark) => mark.t !== "").sort((a, b) => b.t.length - a.t.length);
  if (live.length === 0 || text === "") return [{ text }];
  const pieces: MarkPiece[] = [];
  let plainFrom = 0;
  let at = 0;
  while (at < text.length) {
    const hit = live.find((mark) => text.startsWith(mark.t, at));
    if (!hit) {
      at += 1;
      continue;
    }
    if (at > plainFrom) pieces.push({ text: text.slice(plainFrom, at) });
    pieces.push({
      text: hit.t,
      ...(hit.className === undefined ? {} : { className: hit.className }),
      ...(markHasExtras(hit) ? { mark: hit } : {}),
    });
    at += hit.t.length;
    plainFrom = at;
  }
  if (plainFrom < text.length) pieces.push({ text: text.slice(plainFrom) });
  return pieces;
}
