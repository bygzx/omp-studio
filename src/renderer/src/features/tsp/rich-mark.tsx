// md.marks 的 RichText 交互：fg 颜色、链接安全放行、fleet 状态字形/配色、agent/job 动作路由、
// 悬停卡片（TspPropNode 树）和折叠粘贴的 expansion 展开。范围映射在 markdown/mark-source.ts，这里只画切好的片段。
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { TaskId } from "../../../../shared/ipc.ts";
import type { TspPropNode, TspText } from "../../../../shared/tsp/tsp.generated.ts";
import { isRecord } from "../../../../shared/type-guards.ts";
import { Markdown } from "../../markdown/index.ts";
import { useFigurePalette, themedSvgUrl } from "../../markdown/figure-palette.ts";
import { fleetRefOfHref, markHrefKind, safeMarkColor, type TextMark } from "../../markdown/marks.ts";
import { openHref } from "./actions.ts";
import { extentToCss } from "./fmt.ts";
import { TspIcon } from "./icons.tsx";
import type { TspContext } from "./node-props.ts";
import { asNumber, asString } from "./props-util.ts";
import { TspSpans } from "./spans.tsx";
import { useTspBlob } from "./tsp-store.ts";

const STATUS_GLYPHS: Readonly<Record<string, string>> = {
  failed: "▲",
  queued: "○",
  running: "●",
  done: "✓",
  stopped: "■",
};

const HOVER_DELAY_MS = 350;
const HOVER_GRACE_MS = 120;

function gapStyle(p: Readonly<Record<string, unknown>>): CSSProperties {
  const gap = asString(p.gap);
  const space: Readonly<Record<string, string>> = {
    none: "0",
    xs: "var(--space-1)",
    sm: "var(--space-1-5)",
    md: "var(--space-2)",
    lg: "var(--space-3)",
    xl: "var(--space-4)",
  };
  return gap !== undefined && space[gap] !== undefined ? { gap: space[gap] } : {};
}

function extentStyle(p: Readonly<Record<string, unknown>>, key: "max" | "min"): CSSProperties {
  const extent = isRecord(p[key]) ? p[key] : undefined;
  if (extent === undefined) return {};
  const w = extentToCss(extent["w"], "w");
  const h = extentToCss(extent["h"], "h");
  const style: CSSProperties = {};
  if (w !== undefined) style[key === "max" ? "maxWidth" : "minWidth"] = w;
  if (h !== undefined) style[key === "max" ? "maxHeight" : "minHeight"] = h;
  return style;
}

function PropImage({ p, taskId }: { p: Readonly<Record<string, unknown>>; taskId: TaskId }) {
  const blob = useTspBlob(taskId, asString(p.blob));
  const palette = useFigurePalette();
  const src = blob === null ? null : blob.kind === "svg" ? themedSvgUrl(blob.svg, palette) : blob.url;
  const size = isRecord(p.size) ? p.size : undefined;
  const width = asNumber(size?.["w"]) ?? asNumber(p.w);
  const height = asNumber(size?.["h"]) ?? asNumber(p.h);
  const style: CSSProperties = { ...extentStyle(p, "max") };
  if (src === null) {
    return (
      <div className="md-pn-img-missing" title={asString(p.alt)}>
        <TspIcon name="image" />
        <span>{asString(p.alt) ?? "Image loading"}</span>
      </div>
    );
  }
  return (
    <img
      className="md-pn-img"
      src={src}
      alt={asString(p.alt) ?? ""}
      width={width}
      height={height}
      style={style}
      draggable={false}
    />
  );
}

function PropMeter({ p }: { p: Readonly<Record<string, unknown>> }) {
  const value = asNumber(p.value);
  const percent = value === null || value === undefined ? 0 : Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className="md-pn-meter" aria-hidden="true">
      <span style={{ width: `${percent}%` }} />
    </div>
  );
}

function propText(p: Readonly<Record<string, unknown>>): TspText | undefined {
  if (Array.isArray(p.spans)) return p.spans as TspText;
  return typeof p.text === "string" ? p.text : undefined;
}

/** 悬停卡片里的 TspPropNode 树（无 id，不能走 tsp-store 的节点表）：画常见布局、文字、代码、图片、meter 和图标。 */
function TspPropNodeView({ node, taskId }: { node: TspPropNode; taskId: TaskId }): ReactNode {
  const p = isRecord(node.p) ? (node.p as Readonly<Record<string, unknown>>) : {};
  const kids = node.c?.map((child, index) => <TspPropNodeView key={child.key ?? index} node={child} taskId={taskId} />);
  switch (node.k) {
    case "row":
      return (
        <div
          className="md-pn-row"
          style={{
            ...gapStyle(p),
            alignItems: asString(p.align) === "center" ? "center" : undefined,
            justifyContent:
              asString(p.justify) === "between"
                ? "space-between"
                : asString(p.justify) === "end"
                  ? "flex-end"
                  : undefined,
            flexWrap: p.wrap === true ? "wrap" : undefined,
          }}
        >
          {kids}
        </div>
      );
    case "col":
    case "card":
    case "section":
      return (
        <div
          className={node.k === "col" ? "md-pn-col" : "md-pn-card"}
          style={{ ...gapStyle(p), ...extentStyle(p, "max") }}
        >
          {propText(p) !== undefined && <TspSpans text={propText(p)} />}
          {kids}
        </div>
      );
    case "text":
      return (
        <div className="md-pn-text">
          <TspSpans text={propText(p)} />
        </div>
      );
    case "md":
      return (
        <div className="md-pn-md">
          <Markdown source={asString(p.text) ?? ""} />
        </div>
      );
    case "code":
      return <pre className="md-pn-code">{asString(p.text) ?? ""}</pre>;
    case "image":
      return <PropImage p={p} taskId={taskId} />;
    case "meter":
      return <PropMeter p={p} />;
    case "icon":
      return (
        <span className="md-pn-icon">
          <TspIcon name={asString(p.name)} />
        </span>
      );
    case "badge":
      return <span className="md-pn-badge">{asString(p.text) ?? ""}</span>;
    case "kbd": {
      const keys = Array.isArray(p.keys) ? p.keys.filter((key): key is string => typeof key === "string") : [];
      return <kbd className="md-pn-kbd">{keys.join(" ")}</kbd>;
    }
    case "rule":
      return <hr className="md-pn-rule" />;
    case "spacer":
      return <div className="md-pn-spacer" />;
    default:
      if (kids && kids.length > 0) return <div className="md-pn-col">{kids}</div>;
      return propText(p) === undefined ? null : <TspSpans text={propText(p)} />;
  }
}

/** 贴在 mark 下方/上方的浮层卡片；位置按锚点和卡片尺寸夹在窗口里。 */
function MarkCard({
  anchor,
  role,
  testId,
  cardRef,
  onPointerEnter,
  onPointerLeave,
  children,
}: {
  anchor: HTMLElement | null;
  role: "tooltip" | "dialog";
  testId: string;
  cardRef: RefObject<HTMLDivElement | null>;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  children: ReactNode;
}) {
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });
  useLayoutEffect(() => {
    const rect = anchor?.getBoundingClientRect();
    const card = cardRef.current;
    if (rect === undefined || card === null) return;
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    let top = rect.bottom + 6;
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
    setPlace({ left, top });
  }, [anchor, cardRef, children]);
  return createPortal(
    <div
      ref={cardRef}
      className="md-mark-card"
      data-floating=""
      data-testid={testId}
      role={role}
      style={place}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      {children}
    </div>,
    document.body,
  );
}

/**
 * 一个 mark 片段：样式/颜色、链接（外部/文件/fleet）、状态字形、悬停卡片和 expansion。
 * `ctx` 用来把 fleet.thread 动作发回 omp 的 md 节点。
 */
export function TspMark({
  text,
  mark,
  nodeId,
  ctx,
}: {
  text: string;
  mark: TextMark;
  nodeId: string;
  ctx: TspContext;
}): ReactNode {
  const anchorRef = useRef<HTMLElement | null>(null);
  const setAnchor = (node: HTMLElement | null): void => {
    anchorRef.current = node;
  };
  const hoverCardRef = useRef<HTMLDivElement | null>(null);
  const expansionCardRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [expansionOpen, setExpansionOpen] = useState(false);

  const hovercard = isRecord(mark.hovercard) ? (mark.hovercard as unknown as TspPropNode) : undefined;
  const expansion = mark.expansion;
  const fleet = fleetRefOfHref(mark.href);
  const hrefKind = markHrefKind(mark.href);
  const color = safeMarkColor(mark.fg);
  const statusGlyph = mark.status === undefined ? undefined : STATUS_GLYPHS[mark.status];
  const interactive = expansion !== undefined || hrefKind !== "none";

  const clearTimer = (): void => {
    if (timer.current !== undefined) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
    }
  };
  const schedule = (fn: () => void, ms: number): void => {
    clearTimer();
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      fn();
    }, ms);
  };

  useEffect(() => {
    if (!hoverOpen) return;
    const close = (): void => setHoverOpen(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
    };
  }, [hoverOpen]);

  useEffect(() => {
    if (!expansionOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (anchorRef.current?.contains(target) === true) return;
      if (expansionCardRef.current?.contains(target) === true) return;
      setExpansionOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setExpansionOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [expansionOpen]);

  useEffect(() => () => clearTimer(), []);

  const hoverEnter = (): void => {
    if (hovercard === undefined || expansionOpen) return;
    clearTimer();
    schedule(() => setHoverOpen(true), HOVER_DELAY_MS);
  };
  const hoverLeave = (): void => {
    if (!hoverOpen) clearTimer();
    else schedule(() => setHoverOpen(false), HOVER_GRACE_MS);
  };
  const cardEnter = (): void => clearTimer();
  const cardLeave = (): void => schedule(() => setHoverOpen(false), HOVER_GRACE_MS);

  const openMarkHref = (): void => {
    if (mark.href === undefined || hrefKind === "none") return;
    openHref(mark.href, { taskId: ctx.taskId });
  };
  const sendFleetAction = (): void => {
    if (fleet === null) return;
    ctx.send({ ev: "action", sf: ctx.sf, id: nodeId, act: `fleet.thread=${fleet.id}` });
  };
  const onClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    setHoverOpen(false);
    if (expansion !== undefined) {
      setExpansionOpen((open) => !open);
      return;
    }
    if (fleet !== null) sendFleetAction();
    else openMarkHref();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    if (expansion !== undefined) {
      setExpansionOpen((open) => !open);
      return;
    }
    if (fleet !== null) sendFleetAction();
    else openMarkHref();
  };

  const classes = ["md-mark", mark.className].filter(
    (value): value is string => typeof value === "string" && value !== "",
  );
  if (mark.fx === "shimmer" || mark.fx === "pulse") classes.push(`tsp-fx-${mark.fx}`);
  if (interactive) classes.push("md-mark-click");
  if (hrefKind === "external" || hrefKind === "file") classes.push("md-link");
  if (mark.status !== undefined) classes.push("md-mark-fleet");
  const style: CSSProperties | undefined = color === undefined ? undefined : { color };
  const title = hovercard !== undefined ? undefined : mark.href;
  const glyph =
    statusGlyph === undefined ? null : (
      <span className="md-mark-glyph" aria-hidden="true">
        {statusGlyph}
      </span>
    );
  const body = (
    <>
      {glyph}
      {text}
    </>
  );
  const common = {
    className: classes.join(" "),
    style,
    title,
    onPointerEnter: hovercard === undefined ? undefined : hoverEnter,
    onPointerLeave: hovercard === undefined ? undefined : hoverLeave,
    onPointerDown: () => {
      clearTimer();
      setHoverOpen(false);
    },
  };
  const statusAttr = mark.status === undefined ? undefined : mark.status;

  let element: ReactNode;
  if (expansion !== undefined) {
    element = (
      <a
        {...common}
        ref={setAnchor}
        role="button"
        tabIndex={0}
        data-status={statusAttr}
        aria-expanded={expansionOpen}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {body}
      </a>
    );
  } else if (fleet !== null) {
    element = (
      <a
        {...common}
        ref={setAnchor}
        role="link"
        tabIndex={0}
        data-href={mark.href}
        data-status={statusAttr}
        data-fleet-ref={fleet.id}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {body}
      </a>
    );
  } else if (hrefKind === "external" || hrefKind === "file") {
    const href = mark.href!;
    element = (
      <a
        {...common}
        ref={setAnchor}
        href={href}
        rel="noreferrer noopener"
        data-status={statusAttr}
        onClick={onClick}
        onKeyDown={onKeyDown}
      >
        {body}
      </a>
    );
  } else {
    element = (
      <span {...common} ref={setAnchor} data-status={statusAttr}>
        {body}
      </span>
    );
  }

  return (
    <>
      {element}
      {hoverOpen && hovercard !== undefined && (
        <MarkCard
          anchor={anchorRef.current}
          role="tooltip"
          testId="md-mark-hovercard"
          cardRef={hoverCardRef}
          onPointerEnter={cardEnter}
          onPointerLeave={cardLeave}
        >
          <TspPropNodeView node={hovercard} taskId={ctx.taskId} />
        </MarkCard>
      )}
      {expansionOpen && expansion !== undefined && (
        <MarkCard anchor={anchorRef.current} role="dialog" testId="md-mark-expansion" cardRef={expansionCardRef}>
          <pre className="md-mark-expansion">{expansion}</pre>
        </MarkCard>
      )}
    </>
  );
}
