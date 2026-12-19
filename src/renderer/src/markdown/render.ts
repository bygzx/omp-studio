// markdown-it 的 token → React 元素。用户文本不进 dangerouslySetInnerHTML：所有文本都经 React 转义（唯一例外是 KaTeX 的输出，见 renderMath），
// 链接只放行 http/https（调用方给了 openFile 时再加本地文件链接），图片只放行 markdown-it 已校验的 data:image 和交给调用方读的本地路径。无 JSX，方便在 Node 里测试。
import type Katex from "katex";
import { createElement as h, Fragment, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { blockTokens, type MarkdownBlock, type Token } from "./parse.ts";
import type { TextMark } from "./marks.ts";
import { safeMarkColor } from "./marks.ts";
import { buildBlockMarkState, splitMarkedText, type BlockMarkState } from "./mark-source.ts";
import { directiveInfo, inlineTag, isTitleToken, type DirectiveInfo } from "./directives.ts";
import { isSafeLocationPath, locationToken, type SourceLocation } from "./location.ts";
import {
  Callout,
  Cards,
  Columns,
  Fold,
  InlineTag,
  Stats,
  Steps,
  Tabs,
  Tree,
  type RichPanel,
  type StatItem,
  type StepItem,
  type TreeNodeData,
} from "./rich-blocks.ts";

export interface RenderContext {
  /** 用户点了一个已放行的链接。 */
  openLink(href: string): void;
  /** 本地文件链接（`file:` 或不带协议的路径）交给它；没给时这类链接按纯文字显示。 */
  openFile?: ((href: string) => void) | undefined;
  /** 本地图片（`file:` 或不带协议的路径，网络路径除外）怎么显示由调用方决定（经主进程读、只读任务目录里的）；没给时按文件链接显示。
   * `width` 只来自单独一行的 `<img width="…">`（html-image.ts），是 CSS 像素，显示时仍不超过列宽。 */
  renderImage?: ((props: { href: string; alt: string; width: number | undefined }) => ReactNode) | undefined;
  /** 代码块的渲染由调用方决定（高亮、复制按钮）；缺省是纯文本 <pre>。 */
  renderCode?(props: { code: string; lang: string; closed: boolean }): ReactNode;
  /** 普通文字片段的渲染；缺省是原文。 */
  renderText?: ((text: string) => ReactNode) | undefined;
  /** md.marks（范围已换到 source 坐标）；render.ts 按源范围切分后交给 renderMark。 */
  marks?: readonly TextMark[] | undefined;
  /** 渲染被 mark 覆盖的文字片段；缺省包成带样式属性的 span。 */
  renderMark?: ((text: string, mark: TextMark) => ReactNode) | undefined;
  /** 内部：当前块的 mark 映射（由 renderBlock 建）。 */
  markState?: BlockMarkState | null | undefined;
  /** KaTeX 按需加载（Markdown.tsx 的 useKatex）；还没加载完时公式先按原文显示在 code 里。 */
  katex?: typeof Katex | null | undefined;
}

interface TreeNode {
  token: Token;
  children: TreeNode[];
}

function buildTree(tokens: readonly Token[]): TreeNode[] {
  const root: TreeNode = { token: tokens[0] as Token, children: [] };
  const stack: TreeNode[] = [root];
  for (const token of tokens) {
    const top = stack[stack.length - 1] as TreeNode;
    if (token.nesting === -1) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node: TreeNode = { token, children: [] };
    top.children.push(node);
    if (token.nesting === 1) stack.push(node);
  }
  return root.children;
}

/** markdown-it 的 attrGet 返回 string | number | null；这里的属性都是字符串。 */
function attr(token: Token, name: string): string | null {
  const value = token.attrGet(name);
  return value === null ? null : String(value);
}

/** 与主进程 openExternal（parseExternalUrl）一致：只有 http/https 可点；mailto 等不渲染成链接。 */
const openableLink = /^https?:/i;
const dataImage = /^data:image\/(gif|png|jpe?g|webp);/i;

/** 只有这些协议的链接才交给系统去打开；markdown-it 的 validateLink 已经挡掉了 javascript:/vbscript:/data:。 */
function isOpenableHref(href: string): boolean {
  return openableLink.test(href);
}

/** 两个字母以上才算协议，`C:/…` 是盘符路径。 */
const otherScheme = /^[a-z][a-z0-9+.-]+:/i;

/** 本地文件链接：`file:`，或不带协议的路径；`#`、`?`、`//` 开头的不算（和 omp 终端版 hyperlink-targets 一致）。 */
function isFileHref(href: string): boolean {
  if (/^file:/i.test(href)) return true;
  return href !== "" && !/^(?:#|\?|\/\/)/.test(href) && !otherScheme.test(href);
}

/**
 * 网络路径（`\\server\…`、`//server/…`、`file://server/…`）：不读也不加载，只显示文字。Windows 访问这种路径会把登录凭据（NTLM）发给对方，
 * 地址是模型写的，不能让它决定应用去连哪台机器。markdown-it 会把 `\` 编成 `%5C`，解码后再判断。
 */
function isNetworkPath(href: string): boolean {
  let decoded = href;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    // 不是合法的 %XX 编码：按原文判断。
  }
  return /^(?:[\\/]{2})/.test(decoded) || /^file:\/\/(?!\/|[a-z]:)/i.test(decoded);
}

function alignStyle(token: Token): CSSProperties | undefined {
  const style = attr(token, "style");
  const match = style ? /text-align:\s*(left|center|right)/.exec(style) : null;
  return match ? { textAlign: match[1] as CSSProperties["textAlign"] } : undefined;
}

/**
 * 表格单元格里的长标识符（文件名、路径、snake_case）在分隔符后加 <wbr>：表格整词不拆（overflow-wrap: break-word），
 * 一个不带空格的长文件名的最小宽度就是整串，会把整张表撑出可视区，别的列被挤成一个词一行（2026-11-10 所有者截图）。
 * 只拆 BREAK_MIN 个字符起的词：短的（`calc.py`、`test_calc.py`）拆了只会在宽窗口里也折成 `calc.` / `py`，
 * 它们本来就撑不开表格（2026-11-15 体检截图）。<wbr> 不进复制的文字；`.` 后面跟数字时不加（"3.14"、"v1.2" 不在小数点处断开）。
 */
const BREAK_MIN = 14;
const idSeparator = /([_/\\]|\.(?=\D))/;

function breakWord(word: string, key: number): ReactNode {
  if (word.length < BREAK_MIN) return word;
  const parts = word.split(idSeparator);
  if (parts.length === 1) return word;
  const out: ReactNode[] = [];
  // split 带捕获组：偶数位是文字，奇数位是分隔符；分隔符后面放 <wbr>。
  parts.forEach((part, index) => {
    if (part === "") return;
    out.push(part);
    if (index % 2 === 1) out.push(h("wbr", { key: `${key}.${index}` }));
  });
  return out;
}

function breakIdentifiers(node: ReactNode): ReactNode {
  if (typeof node === "string") {
    const words = node.split(/(\s+)/);
    return words.length === 1 ? breakWord(node, 0) : words.map(breakWord);
  }
  return Array.isArray(node) ? node.map(breakIdentifiers) : node;
}

/** 表格里不带空格的短行内代码（`3-5=-2`、`calc.py`）整段不折：连字符、点也不当断点。 */
function shortCode(content: string): boolean {
  return content.length < BREAK_MIN && !/\s/.test(content);
}

function defaultMarkNode(text: string, mark: TextMark, key: number, ctx: RenderContext): ReactNode {
  const classes = ["md-mark", mark.className].filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
  if (mark.fx === "shimmer" || mark.fx === "pulse") classes.push(`tsp-fx-${mark.fx}`);
  const color = safeMarkColor(mark.fg);
  const attrs: Record<string, unknown> = {
    key,
    className: classes.join(" "),
    style: color === undefined ? undefined : { color },
  };
  if (mark.status !== undefined) attrs["data-status"] = mark.status;
  if (mark.href !== undefined) attrs["data-mark-href"] = mark.href;
  const href = mark.href;
  if (href !== undefined) {
    const open = isOpenableHref(href)
      ? ctx.openLink
      : isFileHref(href) && !isNetworkPath(href)
        ? ctx.openFile
        : undefined;
    if (open !== undefined) {
      attrs["className"] = `${classes.join(" ")} md-link`;
      attrs["href"] = href;
      attrs["title"] = href;
      attrs["rel"] = "noreferrer noopener";
      attrs["onClick"] = (event: MouseEvent) => {
        event.preventDefault();
        open(href);
      };
      return h("a", attrs, text);
    }
  }
  return h("span", attrs, text);
}

function renderTextToken(
  token: Token,
  content: string,
  ctx: RenderContext,
  inCell: boolean,
  allowFallback: boolean,
  useRenderText: boolean,
): ReactNode {
  const state = ctx.markState ?? null;
  const pieces =
    state === null ? [{ text: content }] : splitMarkedText(content, state.spans.get(token), state, allowFallback);
  if (pieces.length === 1 && pieces[0]!.mark === undefined) {
    const node = useRenderText && ctx.renderText ? ctx.renderText(content) : content;
    return inCell ? breakIdentifiers(node) : node;
  }
  return pieces.map((piece, index) => {
    let node: ReactNode;
    if (piece.mark !== undefined) {
      node = ctx.renderMark
        ? ctx.renderMark(piece.text, piece.mark)
        : defaultMarkNode(piece.text, piece.mark, index, ctx);
    } else {
      node = useRenderText && ctx.renderText ? ctx.renderText(piece.text) : piece.text;
    }
    if (inCell) node = breakIdentifiers(node);
    return h(Fragment, { key: index }, node);
  });
}

function renderInlineChildren(nodes: TreeNode[], ctx: RenderContext, inCell: boolean): ReactNode[] {
  return nodes.map((node, index) => renderInline(node, index, ctx, inCell));
}

/** 位置文字里有 mark 时按 mark 正常渲染（不把链接套进链接）；没有 mark 才画成位置 chip。 */
function hasMarkedText(token: Token, content: string, ctx: RenderContext, allowFallback: boolean): boolean {
  const state = ctx.markState ?? null;
  if (state === null) return false;
  return splitMarkedText(content, state.spans.get(token), state, allowFallback).some(
    (piece) => piece.mark !== undefined,
  );
}

function locationAnchor(
  text: string,
  location: SourceLocation,
  ctx: RenderContext,
  key: number,
  className: string,
  inCell: boolean,
): ReactNode {
  const open = ctx.openFile;
  if (open === undefined || !isSafeLocationPath(location.path)) return null;
  const onClick = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    open(text);
  };
  return h(
    "a",
    {
      key,
      href: text,
      title: text,
      className,
      onClick,
      rel: "noreferrer noopener",
      "data-location": text,
    },
    inCell ? breakIdentifiers(text) : text,
  );
}

function renderInline(node: TreeNode, key: number, ctx: RenderContext, inCell: boolean): ReactNode {
  const { token } = node;
  const children = renderInlineChildren(node.children, ctx, inCell);
  switch (token.type) {
    case "omp_tag": {
      const tag = inlineTag(token);
      return tag === undefined ? token.content : h(InlineTag, { key, label: tag.label, tone: tag.tone });
    }
    case "text":
    case "html_inline": {
      const location = locationToken(token);
      if (location !== undefined && token.type === "text" && !hasMarkedText(token, token.content, ctx, true)) {
        const anchor = locationAnchor(token.content, location, ctx, key, "md-link md-location", inCell);
        if (anchor !== null) return anchor;
      }
      return h(Fragment, { key }, renderTextToken(token, token.content, ctx, inCell, true, true));
    }
    case "softbreak":
      return "\n";
    case "hardbreak":
      return h("br", { key });
    case "code_inline": {
      const location = locationToken(token);
      if (location !== undefined && !hasMarkedText(token, token.content, ctx, false)) {
        const anchor = locationAnchor(token.content, location, ctx, key, "md-link md-location md-code-inline", inCell);
        if (anchor !== null) return anchor;
      }
      return h(
        "code",
        { key, className: "md-code-inline", "data-nowrap": inCell && shortCode(token.content) ? "" : undefined },
        renderTextToken(token, token.content, ctx, inCell, false, false),
      );
    }
    case "math_inline":
      return renderMath(token, key, false, ctx);
    case "em_open":
      return h("em", { key }, children);
    case "strong_open":
      return h("strong", { key }, children);
    case "s_open":
      return h("s", { key }, children);
    case "link_open": {
      const href = attr(token, "href") ?? "";
      const open = isOpenableHref(href) ? ctx.openLink : isFileHref(href) ? ctx.openFile : undefined;
      if (open === undefined) return h("span", { key, title: href }, children);
      const onClick = (event: MouseEvent) => {
        event.preventDefault();
        open(href);
      };
      return h("a", { key, href, title: href, className: "md-link", onClick, rel: "noreferrer noopener" }, children);
    }
    case "image": {
      const src = attr(token, "src") ?? "";
      const alt = token.content;
      const widthAttr = attr(token, "width");
      const width = widthAttr === null ? undefined : Number(widthAttr);
      if (dataImage.test(src)) return h("img", { key, src, alt, width, className: "md-image" });
      // 远程图片不加载：显示成链接（或纯文本）。
      if (isOpenableHref(src)) {
        const onClick = (event: MouseEvent) => {
          event.preventDefault();
          ctx.openLink(src);
        };
        return h(
          "a",
          { key, href: src, title: src, className: "md-link", onClick, rel: "noreferrer noopener" },
          alt || src,
        );
      }
      if (isFileHref(src) && !isNetworkPath(src)) {
        if (ctx.renderImage) return h(Fragment, { key }, ctx.renderImage({ href: src, alt, width }));
        const open = ctx.openFile;
        if (open) {
          const onClick = (event: MouseEvent) => {
            event.preventDefault();
            open(src);
          };
          return h("a", { key, href: src, title: src, className: "md-link", onClick }, alt || src);
        }
      }
      return h("span", { key, title: src }, alt || src);
    }
    default:
      return token.content === "" ? children : token.content;
  }
}

function renderInlineToken(token: Token, ctx: RenderContext, inCell = false): ReactNode[] {
  return renderInlineChildren(buildTree(token.children ?? []), ctx, inCell);
}

/** 与 math.ts 的分隔符对应；公式出错时按原文显示要把分隔符带上。 */
const mathClose: Record<string, string> = { $: "$", "\\(": "\\)", $$: "$$", "\\[": "\\]" };

/**
 * 公式交给 KaTeX。这是本文件唯一使用 dangerouslySetInnerHTML 的地方，且只放 KaTeX 的输出：
 * trust:false 禁掉 \href / \url / \includegraphics 等，strict:"ignore" 不让宏警告打断，
 * KaTeX 自己转义公式里的文字；用户文本不会直接进入 innerHTML。
 * 用 throwOnError:true 再自己 catch，是为了坏公式按原文（--st-error 色）显示，而不是 KaTeX 的红色报错样式。
 */
function renderMath(token: Token, key: number, display: boolean, ctx: RenderContext): ReactNode {
  const className = display ? "md-math-block" : "md-math";
  const raw = `${token.markup}${display ? "\n" : ""}${token.content}${display ? "\n" : ""}${mathClose[token.markup] ?? ""}`;
  const tag = display ? "div" : "span";
  if (!ctx.katex) return h(tag, { key, className }, h("code", null, raw));
  try {
    const html = ctx.katex.renderToString(token.content, {
      displayMode: display,
      throwOnError: true,
      trust: false,
      strict: "ignore",
      output: "htmlAndMathml",
    });
    return h(tag, { key, className, dangerouslySetInnerHTML: { __html: html } });
  } catch {
    return h(tag, { key, className: `${className} md-math-error` }, raw);
  }
}

function renderChildNodes(nodes: readonly TreeNode[], ctx: RenderContext, closedFence: boolean): ReactNode[] {
  return nodes.map((child, index) => renderBlockNode(child, index, ctx, closedFence));
}

function richTitle(node: TreeNode, ctx: RenderContext, closedFence: boolean): ReactNode {
  const title = node.children.find((child) => isTitleToken(child.token));
  return title === undefined ? null : renderBlockNode(title, 0, ctx, closedFence);
}

function richBody(node: TreeNode): TreeNode[] {
  return node.children.filter((child) => !isTitleToken(child.token));
}

function groupPanels(
  body: readonly TreeNode[],
  memberKind: DirectiveInfo["kind"],
): { member: TreeNode; blocks: TreeNode[] }[] | undefined {
  const panels: { member: TreeNode; blocks: TreeNode[] }[] = [];
  const leading: TreeNode[] = [];
  for (const child of body) {
    const info = directiveInfo(child.token);
    if (child.token.type === "omp_open" && info?.kind === memberKind) {
      panels.push({ member: child, blocks: richBody(child) });
    } else if (panels.length > 0) {
      panels[panels.length - 1]!.blocks.push(child);
    } else {
      leading.push(child);
    }
  }
  if (panels.length === 0) return undefined;
  if (leading.length > 0) panels[0]!.blocks.unshift(...leading);
  return panels;
}

function panelList(
  panels: readonly { member: TreeNode; blocks: TreeNode[] }[],
  ctx: RenderContext,
  closedFence: boolean,
  fallbackLabel: ((index: number) => ReactNode) | null,
): RichPanel[] {
  return panels.map((panel, index) => {
    const title = richTitle(panel.member, ctx, closedFence);
    const content = renderChildNodes(panel.blocks, ctx, closedFence);
    return {
      title: title ?? (fallbackLabel === null ? null : fallbackLabel(index)),
      content,
    };
  });
}

function treeText(node: TreeNode): string {
  const { token } = node;
  switch (token.type) {
    case "text":
    case "code_inline":
    case "math_inline":
    case "image":
      return token.content;
    case "softbreak":
    case "hardbreak":
      return " ";
    default: {
      const text = node.children.map(treeText).join("");
      return text === "" && token.type === "inline" ? token.content : text;
    }
  }
}

function listItemText(item: TreeNode): string {
  return item.children.map(treeText).join(" ").replace(/\s+/g, " ").trim();
}

const STAT_NUMBER = /^([-+]?\d+(?:\.\d+)?)(.*)$/s;

function statDelta(before: string, after: string): number | undefined {
  const from = STAT_NUMBER.exec(before.trim());
  const to = STAT_NUMBER.exec(after.trim());
  if (!from || !to || from[2]!.trim() !== to[2]!.trim()) return undefined;
  const base = Number(from[1]);
  if (base === 0) return undefined;
  const pct = Math.round(((Number(to[1]) - base) / base) * 100);
  return pct === 0 ? undefined : pct;
}

function parseStat(source: string): StatItem {
  const cut = source.lastIndexOf(" · ");
  const value = cut < 0 ? source : source.slice(0, cut);
  const label = cut < 0 ? "" : source.slice(cut + 3);
  const arrow = /\s(?:→|->)\s/.exec(value);
  if (arrow === null) return { value, label };
  const before = value.slice(0, arrow.index).trim();
  const after = value.slice(arrow.index + arrow[0].length).trim();
  const delta = statDelta(before, after);
  return { before, after, label, ...(delta === undefined ? {} : { delta }) };
}

function findInlineNode(node: TreeNode): TreeNode | undefined {
  if (node.token.type === "inline") return node;
  for (const child of node.children) {
    const found = findInlineNode(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

function treeNodes(list: TreeNode, ctx: RenderContext, closedFence: boolean): TreeNodeData[] {
  const out: TreeNodeData[] = [];
  for (const item of list.children) {
    if (item.token.type !== "list_item_open") continue;
    let labelNode: TreeNode | undefined;
    const lists: TreeNode[] = [];
    const others: TreeNode[] = [];
    for (const child of item.children) {
      if (child.token.type === "bullet_list_open" || child.token.type === "ordered_list_open") {
        lists.push(child);
        continue;
      }
      if (labelNode === undefined) {
        labelNode = findInlineNode(child) ?? child;
        continue;
      }
      others.push(child);
    }
    const labelText = labelNode === undefined ? "" : treeText(labelNode);
    const children = lists.flatMap((child) => treeNodes(child, ctx, closedFence));
    const directory = children.length > 0 || labelText.trimEnd().endsWith("/");
    out.push({
      label: labelNode === undefined ? null : renderBlockNode(labelNode, 0, ctx, closedFence),
      directory,
      others: others.length === 0 ? null : renderChildNodes(others, ctx, closedFence),
      children,
    });
  }
  return out;
}

function renderSteps(body: readonly TreeNode[], ctx: RenderContext, closedFence: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  let number = 0;
  body.forEach((child, index) => {
    if (child.token.type !== "bullet_list_open" && child.token.type !== "ordered_list_open") {
      out.push(renderBlockNode(child, index, ctx, closedFence));
      return;
    }
    const items: StepItem[] = [];
    for (const item of child.children) {
      if (item.token.type !== "list_item_open") continue;
      const status = attr(item.token, "data-step");
      number += 1;
      items.push({
        status: status === "done" || status === "failed" ? status : "pending",
        number,
        content: renderChildNodes(item.children, ctx, closedFence),
      });
    }
    out.push(h(Steps, { key: index, items }));
  });
  return out;
}

function renderStats(body: readonly TreeNode[], ctx: RenderContext, closedFence: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  body.forEach((child, index) => {
    if (child.token.type !== "bullet_list_open" && child.token.type !== "ordered_list_open") {
      out.push(renderBlockNode(child, index, ctx, closedFence));
      return;
    }
    const items = child.children
      .filter((item) => item.token.type === "list_item_open")
      .map((item) => parseStat(listItemText(item)));
    out.push(h(Stats, { key: index, items }));
  });
  return out;
}

function renderTree(body: readonly TreeNode[], ctx: RenderContext, closedFence: boolean): ReactNode[] {
  const out: ReactNode[] = [];
  body.forEach((child, index) => {
    if (child.token.type === "bullet_list_open" || child.token.type === "ordered_list_open") {
      out.push(h(Tree, { key: index, nodes: treeNodes(child, ctx, closedFence) }));
    } else {
      out.push(renderBlockNode(child, index, ctx, closedFence));
    }
  });
  return out;
}

function renderRichBlock(node: TreeNode, key: number, ctx: RenderContext, closedFence: boolean): ReactNode {
  const info = directiveInfo(node.token);
  if (info === undefined) return h(Fragment, { key }, renderChildNodes(richBody(node), ctx, closedFence));
  const title = richTitle(node, ctx, closedFence);
  const body = richBody(node);
  switch (info.kind) {
    case "callout":
      return h(Callout, {
        key,
        tone: info.tone,
        label: info.label,
        title,
        children: renderChildNodes(body, ctx, closedFence),
      });
    case "fold":
      return h(Fold, { key, label: info.label, title, children: renderChildNodes(body, ctx, closedFence) });
    case "tabs":
    case "tab": {
      const panels = info.kind === "tabs" ? groupPanels(body, "tab") : [{ member: node, blocks: body }];
      if (panels === undefined) return h(Fragment, { key }, renderChildNodes(body, ctx, closedFence));
      return h(Tabs, {
        key,
        panels: panelList(panels, ctx, closedFence, (index) => `Tab ${index + 1}`),
      });
    }
    case "columns":
    case "column": {
      const panels = info.kind === "columns" ? groupPanels(body, "column") : [{ member: node, blocks: body }];
      if (panels === undefined) return h(Fragment, { key }, renderChildNodes(body, ctx, closedFence));
      return h(Columns, { key, panels: panelList(panels, ctx, closedFence, null) });
    }
    case "cards":
    case "card": {
      const panels = info.kind === "cards" ? groupPanels(body, "card") : [{ member: node, blocks: body }];
      if (panels === undefined) return h(Fragment, { key }, renderChildNodes(body, ctx, closedFence));
      return h(Cards, { key, panels: panelList(panels, ctx, closedFence, null) });
    }
    case "steps":
      return h(Fragment, { key }, renderSteps(body, ctx, closedFence));
    case "stats":
      return h(Fragment, { key }, renderStats(body, ctx, closedFence));
    case "tree":
      return h(Fragment, { key }, renderTree(body, ctx, closedFence));
    default:
      return h(Fragment, { key }, renderChildNodes(body, ctx, closedFence));
  }
}

function renderBlockNode(
  node: TreeNode,
  key: number,
  ctx: RenderContext,
  closedFence: boolean,
  lastItem = false,
  ordinal: number | null = null,
): ReactNode {
  const { token } = node;
  const kids = (): ReactNode[] => node.children.map((child, index) => renderBlockNode(child, index, ctx, closedFence));
  const listItems = (list: TreeNode, start: number | null = null): ReactNode[] =>
    list.children.map((child, index) =>
      renderBlockNode(
        child,
        index,
        ctx,
        closedFence,
        index === list.children.length - 1,
        start === null ? null : start + index,
      ),
    );
  switch (token.type) {
    case "omp_open":
      return renderRichBlock(node, key, ctx, closedFence);
    case "inline":
      return renderInlineToken(token, ctx);
    case "paragraph_open":
      return token.hidden ? kids() : h("p", { key }, kids());
    case "heading_open":
      return h(token.tag, { key }, kids());
    case "blockquote_open":
      return h("blockquote", { key }, kids());
    case "bullet_list_open":
      return h("ul", { key }, listItems(node));
    case "ordered_list_open": {
      const start = Number(token.attrGet("start") ?? 1);
      return h("ol", { key, start: start === 1 ? undefined : start }, listItems(node, start));
    }
    case "list_item_open": {
      const task = attr(token, "data-task");
      // 流式光标挂在"自己是列表最后一项、且直接子节点里没有嵌套列表"的 li 上（markdown.css 的 data-caret），不用 :has()。
      const nested = node.children.some(
        (child) => child.token.type === "bullet_list_open" || child.token.type === "ordered_list_open",
      );
      const caret = lastItem && !nested ? "" : undefined;
      if (task === null) {
        // 有序列表的序号写成真文字（不用 ::marker）：Chromium 复制选中文字时不带 ::marker，"1. 2. " 会丢（2026-10-27 实测）。
        const number = ordinal === null ? null : h("span", { className: "md-ol-n" }, `${ordinal}. `);
        return h("li", { key, "data-caret": caret }, number, kids());
      }
      // 任务列表：只读复选框。
      const checkbox = h("input", {
        type: "checkbox",
        checked: task === "done",
        readOnly: true,
        tabIndex: -1,
        "aria-hidden": true,
      });
      return h("li", { key, className: "md-task", "data-caret": caret }, checkbox, kids());
    }
    case "hr":
      return h("hr", { key });
    case "math_block":
      return renderMath(token, key, true, ctx);
    case "fence":
    case "code_block": {
      const lang = token.type === "fence" ? (token.info.trim().split(/\s+/)[0] ?? "") : "";
      const code = token.content.replace(/\n$/, "");
      const closed = token.type === "fence" ? closedFence : true;
      if (ctx.renderCode) return h("div", { key }, ctx.renderCode({ code, lang, closed }));
      return h("pre", { key }, h("code", null, code));
    }
    case "table_open":
      return h("div", { key, className: "md-table" }, h("table", null, kids()));
    case "thead_open":
      return h("thead", { key }, kids());
    case "tbody_open":
      return h("tbody", { key }, kids());
    case "tr_open":
      return h("tr", { key }, kids());
    case "th_open":
    case "td_open": {
      const cell = node.children.map((child) =>
        child.token.type === "inline"
          ? renderInlineToken(child.token, ctx, true)
          : renderBlockNode(child, 0, ctx, closedFence),
      );
      return h(token.type === "th_open" ? "th" : "td", { key, style: alignStyle(token) }, cell);
    }
    case "html_block":
      return h("p", { key }, token.content);
    default:
      return null;
  }
}

/** 渲染一个顶层块。已闭合块的 src 不变，调用方用 React.memo 按 src 跳过重渲染。 */
export function renderBlock(block: MarkdownBlock, ctx: RenderContext, sourceOffset = 0): ReactNode {
  const tokens = blockTokens(block);
  const markState =
    ctx.marks !== undefined && ctx.marks.length > 0
      ? buildBlockMarkState(block.src, tokens, sourceOffset, ctx.marks)
      : null;
  const localCtx = markState === null ? ctx : { ...ctx, markState };
  return buildTree(tokens).map((node, index) => renderBlockNode(node, index, localCtx, block.closed));
}
