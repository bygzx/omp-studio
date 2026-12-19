// 代码块（spec 4.10）：头部语言名 + 复制；围栏闭合后才高亮（只改颜色）；全文显示（omp 的 md 节点不限行数）。
// ```svg 和 ```mermaid 围栏闭合后画成图，头部多一个切回源码的按钮。
// 任务对话区里（CodeQuoteCtx，spec 4.11）复制后面还有"引用到输入框"：围栏闭合后才出现；
// html / svg / mermaid / markdown 再多一个"在侧栏预览"（CodePreviewCtx，code-preview.ts）。
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "../i18n/use-t.ts";
import { Code, PanelRight, Quote } from "../icons.tsx";
import { CopyGlyph, useCopy } from "../ui/CopyGlyph.tsx";
import { previewKind, usePreviewCode } from "./code-preview.ts";
import { useQuoteCode } from "./code-quote.ts";
import { onThemeChange } from "../ui/theme-change.ts";
import { useHighlighted } from "./highlight.ts";
import { resolveLanguage } from "./highlight-languages.ts";
import { tokenProps, type HighlightToken } from "./highlight-tokens.ts";
import { useMermaid } from "./mermaid.ts";
import { figurePalette, prepareMermaidSvg, prepareSvg, svgDataUrl } from "./svg-figure.ts";
import type { SourceLocation } from "./location.ts";

function lineClass(line: string, isDiff: boolean): string {
  if (!isDiff) return "md-line";
  if (line.startsWith("+") && !line.startsWith("+++")) return "md-line md-diff-add";
  if (line.startsWith("-") && !line.startsWith("---")) return "md-line md-diff-del";
  return "md-line";
}

interface CodeBlockProps {
  code: string;
  lang: string;
  closed: boolean;
  /**
   * 图（svg / mermaid）显示图还是源码由外面定（侧栏预览页的 `渲染 / 源码`），头部不再有自己的 <> 按钮；
   * 缺省时由头部的 <> 切换。
   */
  view?: "figure" | "source" | undefined;
  /** 回答里 path:line 打开的位置：滚动到该行，高亮行/范围并标出列。 */
  focus?: SourceLocation | undefined;
}

/** 一行代码的正文：有列号时把目标列包成 mark（保留高亮 token），否则原样画。 */
function lineContent(line: string, highlight: HighlightToken[] | undefined, column: number | undefined): ReactNode {
  if (column === undefined || column < 1 || column > line.length) {
    return highlight
      ? highlight.map((token, index) => (
          <span key={index} {...tokenProps(token)}>
            {token.text}
          </span>
        ))
      : line;
  }
  const target = column - 1;
  if (highlight === undefined) {
    const length = line.codePointAt(target)! > 0xffff ? 2 : 1;
    return (
      <>
        {line.slice(0, target)}
        <span className="md-col-focus">{line.slice(target, target + length)}</span>
        {line.slice(target + length)}
      </>
    );
  }
  const pieces: ReactNode[] = [];
  let cursor = 0;
  for (const [index, token] of highlight.entries()) {
    const text = token.text;
    if (target >= cursor && target < cursor + text.length) {
      const rel = target - cursor;
      const length = text.codePointAt(rel)! > 0xffff ? 2 : 1;
      const before = text.slice(0, rel);
      const char = text.slice(rel, rel + length);
      const after = text.slice(rel + length);
      if (before !== "")
        pieces.push(
          <span key={`b${index}`} {...tokenProps(token)}>
            {before}
          </span>,
        );
      pieces.push(
        <span key={`c${index}`} className="md-col-focus">
          {char}
        </span>,
      );
      if (after !== "")
        pieces.push(
          <span key={`a${index}`} {...tokenProps(token)}>
            {after}
          </span>,
        );
    } else {
      pieces.push(
        <span key={index} {...tokenProps(token)}>
          {text}
        </span>,
      );
    }
    cursor += text.length;
  }
  return pieces;
}

export const CodeBlock = memo(function CodeBlock({ code, lang, closed, view, focus }: CodeBlockProps) {
  const t = useT();
  const { copied, copy } = useCopy();
  const quote = useQuoteCode();
  const preview = usePreviewCode();
  const previewAs = preview !== null && closed ? previewKind(lang) : null;
  // ```svg 围栏闭合后画成图（svg-figure.ts）；```mermaid 先在 worker 里画成 SVG（mermaid.ts），画好之前照常显示源码。
  // 头部的 <> 切回源码，画不出来时也退回源码。
  const kind = closed ? lang.toLowerCase() : "";
  const figure = kind === "svg" || kind === "mermaid";
  const mermaid = useMermaid(kind === "mermaid" ? code : null);
  const [showSource, setShowSource] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const failed = imageFailed || (mermaid !== null && "error" in mermaid);
  const mermaidSvg = mermaid !== null && "svg" in mermaid ? mermaid.svg : null;
  const prepare = useCallback(
    (style: CSSStyleDeclaration) =>
      mermaidSvg === null
        ? prepareSvg(code, figurePalette(style))
        : prepareMermaidSvg(mermaidSvg, { bg: token(style, "--bg-tool"), fg: token(style, "--text") }),
    [code, mermaidSvg],
  );
  const ready = figure && !failed && (kind === "svg" || mermaidSvg !== null);
  const drawing = ready && (view === undefined ? !showSource : view === "figure");
  const tokens = useHighlighted(code, closed && !drawing ? lang : null);
  const lines = code.split("\n");
  const isDiff = resolveLanguage(lang) === "diff";
  const root = useRef<HTMLDivElement>(null);
  const focusKey =
    focus === undefined ? "" : `${focus.line}:${focus.column ?? ""}:${focus.endLine ?? ""}:${focus.endColumn ?? ""}`;
  useEffect(() => {
    if (focusKey === "") return;
    root.current?.querySelector<HTMLElement>(".md-line-focus")?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [focusKey, code]);
  const focusEnd = focus === undefined ? 0 : Math.max(focus.line, focus.endLine ?? focus.line);

  return (
    <div
      ref={root}
      className="md-codeblock"
      data-anchor
      data-testid="codeblock"
      data-figure={drawing || undefined}
      data-focus-line={focus?.line}
    >
      <div className="md-codehead">
        <span className="md-codelang">{lang === "" ? "text" : lang}</span>
        <span className="md-codeactions">
          {ready && view === undefined && (
            <button
              type="button"
              className="md-codebtn"
              aria-pressed={showSource}
              aria-label={t("code.source")}
              title={t("code.source")}
              data-testid="codeblock-source"
              onClick={() => setShowSource((value) => !value)}
            >
              <Code size={14} />
            </button>
          )}
          <button
            type="button"
            className="md-codebtn"
            onClick={() => copy(code)}
            aria-label={t("code.copy")}
            title={t("code.copy")}
          >
            <CopyGlyph copied={copied} size={14} />
          </button>
          {quote !== null && closed && (
            <button
              type="button"
              className="md-codebtn"
              onClick={() => quote(code, lang)}
              aria-label={t("code.quote")}
              title={t("code.quote")}
              data-testid="codeblock-quote"
            >
              <Quote size={14} />
            </button>
          )}
          {preview !== null && previewAs !== null && (
            <button
              type="button"
              className="md-codebtn"
              onClick={() => preview(code, previewAs)}
              aria-label={t("code.preview")}
              title={t("code.preview")}
              data-testid="codeblock-preview"
            >
              <PanelRight size={14} />
            </button>
          )}
        </span>
      </div>
      {drawing ? (
        <>
          <FigureImage prepare={prepare} alt={t("code.figure")} onFail={() => setImageFailed(true)} />
          {/* 回答"复制纯文本"时取这份源码（markdown.css 的 data-copying） */}
          <pre className="md-figure-source">{code}</pre>
        </>
      ) : (
        <>
          {failed && <p className="md-figure-note">{t("code.figureFailed")}</p>}
          <pre className="md-codebody">
            <code>
              {lines.map((line, index) => {
                const lineNumber = index + 1;
                const focused = focus !== undefined && lineNumber >= focus.line && lineNumber <= focusEnd;
                const column = focused && lineNumber === focus.line ? focus.column : undefined;
                return (
                  <span
                    key={index}
                    className={`${lineClass(line, isDiff)}${focused ? " md-line-focus" : ""}`}
                    data-focus={focused ? "" : undefined}
                    data-column={column}
                  >
                    {lineContent(line, tokens?.[index], column)}
                    {"\n"}
                  </span>
                );
              })}
            </code>
          </pre>
        </>
      )}
    </div>
  );
});

function token(style: CSSStyleDeclaration, name: string): string {
  return style.getPropertyValue(name).trim();
}

/** 图本身：<img> 显示（不执行脚本、不加载外部资源）；切换主题时按新颜色重画。 */
function FigureImage({
  prepare,
  alt,
  onFail,
}: {
  prepare: (style: CSSStyleDeclaration) => string;
  alt: string;
  onFail: () => void;
}) {
  const [theme, setTheme] = useState(0);
  useEffect(() => onThemeChange(() => setTheme((value) => value + 1)), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const src = useMemo(() => svgDataUrl(prepare(getComputedStyle(document.documentElement))), [prepare, theme]);
  return (
    <div className="md-figure">
      <img src={src} alt={alt} data-testid="codeblock-figure" onError={onFail} />
    </div>
  );
}
