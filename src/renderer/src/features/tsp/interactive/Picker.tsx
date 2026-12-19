// `picker`（规范 elements-lists.md#picker）：数据驱动的面板——搜索头（head / list / none / bar）、范围列（或 bar 的圆按钮 / 图标 rail）、
// 标签、事实列、虚拟滚动的行、tiles 横条、预览（side / below / aside）、策略条、档位滑杆（PickerLevel.tsx）、动作栏。
// 选中项、query、过滤和排序都在 omp：这边的指针操作发 select / activate / action，键盘（含搜索框打字、输入法）写进伪终端，
// omp 回 `set p {query, order, selected, …}`。`modal:false` 是贴着输入框的 modeless 面板：不画遮罩、不抢输入框焦点、窗口失焦时隐藏。
// `search:"list"` 把搜索放进列表的表头行（没有头一行）；`"bar"` 在列表旁放搜索药丸和范围圆钮；`flow:"up"` 从下往上排；
// `layout:"tiles"` 是横条瓦片；`anchor:{caret}` 按 studio 输入框的光标水平定位；`preview:"aside"` 在锚定面板旁另起一张玻璃卡。
// 不声明 terminal feature `window`：omp 仍发完整列表（这里不画占位、不发 range 事件）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cleanGlyphs } from "../span-tokens.ts";
import type {
  TspPickerAction,
  TspPickerColumn,
  TspPickerItem,
  TspPickerMark,
  TspPickerProps,
  TspPickerScope,
  TspTone,
} from "../../../../../shared/tsp/tsp.generated.ts";
import { useT } from "../../../i18n/use-t.ts";
import { Badge, Button, IconButton, type Tone } from "../../../ui/controls.tsx";
import { gateKeyHint } from "../fmt.ts";
import { resolveIconName, toolIconName } from "../icon-names.ts";
import { TspIcon } from "../icons.tsx";
import { nodeDomProps } from "../node-dom.ts";
import type { NodeProps } from "../node-props.ts";
import { TspSpans } from "../spans.tsx";
import { TspChildren } from "../TspChildren.tsx";
import { MarkedPlain, MarkedText } from "./MarkedText.tsx";
import {
  barCompletionOf,
  buildEntries,
  caretAnchorOf,
  compactNumber,
  emptyCatalog,
  lastTextFact,
  markHue,
  markInitials,
  pickerFactText,
  pickerFlow,
  pickerModal,
  pickerPreview,
  pickerSearch,
  splitMonoLabel,
  tileShortName,
  updateCatalog,
  visibleColumns,
  visibleRange,
  toolNameOfRole,
  type PickerCatalog,
  type PickerEntry,
} from "./picker-model.ts";
import { PickerLevel } from "./PickerLevel.tsx";
import { TerminalInput } from "./TerminalInput.tsx";
import { plainText, type HitRange } from "./text-model.ts";

const OVERSCAN = 6;
const SKELETON_ROWS = 8;

const isEscape = (a: TspPickerAction) => a.keys?.some((k) => k === "esc" || k === "escape") === true;

const ASIDE_MIN_WIDTH = 240;
const ASIDE_MAX_WIDTH = 320;
const ASIDE_GAP = 12;
const ASIDE_EDGE = 8;

/** 当前任务的 studio 输入框（和过程区同一个 main / panel）：modeless / caret anchor / aside 都以它为参照。 */
function composerOf(root: HTMLElement | null): { field: HTMLTextAreaElement; stack: HTMLElement } | null {
  if (root === null) return null;
  const panel = root.closest(".panel") ?? root.closest("main");
  if (panel === null) return null;
  const field = panel.querySelector<HTMLTextAreaElement>("[data-composer-input]");
  const stack = field?.closest<HTMLElement>(".composer-stack") ?? null;
  if (!field || !stack) return null;
  if (field.getClientRects().length === 0 || stack.getClientRects().length === 0) return null;
  return { field, stack };
}

/**
 * 文本框里光标在屏幕上的横坐标（viewport）。用同字体同宽、同 padding 的镜像量到光标前的文字：
 * textarea 没有原生的光标矩形，镜像和它一样按 pre-wrap 换行，量完立刻移除。
 */
function caretViewportX(field: HTMLTextAreaElement): number | null {
  const pos = Math.max(0, Math.min(field.value.length, field.selectionStart ?? field.value.length));
  const style = getComputedStyle(field);
  const rect = field.getBoundingClientRect();
  if (rect.width <= 0) return null;
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;box-sizing:border-box;border:0;margin:0;top:0;left:0;";
  mirror.style.left = `${rect.left}px`;
  mirror.style.top = `${rect.top - field.scrollTop}px`;
  mirror.style.width = `${field.clientWidth}px`;
  mirror.style.whiteSpace = style.whiteSpace;
  mirror.style.overflowWrap = style.overflowWrap;
  mirror.style.wordBreak = style.wordBreak;
  mirror.style.font = style.font;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.textTransform = style.textTransform;
  mirror.style.tabSize = style.tabSize;
  mirror.style.padding = style.padding;
  mirror.append(field.value.slice(0, pos));
  const marker = document.createElement("span");
  marker.style.display = "inline-block";
  marker.style.width = "0";
  marker.style.height = "1em";
  mirror.append(marker);
  document.body.append(mirror);
  try {
    const x = marker.getBoundingClientRect().left;
    return Number.isFinite(x) ? x : null;
  } finally {
    mirror.remove();
  }
}

export function Picker(props: NodeProps) {
  const { node, ctx } = props;
  const t = useT();
  const p = node.p as TspPickerProps;
  const layout = p.layout ?? "rows";
  const size = p.size ?? "lg";
  const noun = p.noun ?? "items";
  const state = p.state ?? "ready";
  const actions = p.actions ?? [];
  const closeAction = actions.find(isEscape)?.id ?? "close";
  const preview = pickerPreview(p);
  const modal = pickerModal(p);
  const searchMode = pickerSearch(p);
  const flow = pickerFlow(p);
  const caretAnchor = caretAnchorOf(p);
  const anchored = p.anchor !== undefined;

  const catalogRef = useRef<PickerCatalog>(emptyCatalog());
  const catalog = updateCatalog(catalogRef.current, p);
  const {
    entries,
    total: contentHeight,
    rows,
  } = useMemo(
    () => buildEntries(catalog.items, p.order, layout, p.density, flow),
    // 目录就地改：用三个补丁数组的引用 + order 判断变化。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.items, p.itemsAdd, p.itemsDel, p.order, layout, p.density, flow],
  );

  const send = (act: string, value?: string) =>
    ctx.send({ ev: "action", sf: ctx.sf, id: node.id, act, ...(value === undefined ? {} : { value }) });

  // 滚动窗口
  const scroller = useRef<HTMLDivElement>(null);
  /** 视口顶上那一条的 top（不是原始 scrollTop）：同一条里滚动值不变，不重画。 */
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(360);
  const [mainWidth, setMainWidth] = useState(640);
  const main = useRef<HTMLDivElement>(null);
  const pickerRoot = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const tileStrip = useRef<HTMLDivElement>(null);
  const [hoveredTile, setHoveredTile] = useState<string | null>(null);
  const [tileFit, setTileFit] = useState<"full" | "short" | "glyph">("full");
  const [blurred, setBlurred] = useState(false);
  const [caretPos, setCaretPos] = useState<{ left: number; width: number } | null>(null);
  const [asideBox, setAsideBox] = useState<{
    side: "left" | "right";
    left: number;
    top: number;
    width: number;
    height: number;
    hidden: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    const mainEl = main.current;
    if (!mainEl) return;
    const measure = () => {
      if (el) setViewport(el.clientHeight);
      setMainWidth(mainEl.clientWidth);
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (el) ro.observe(el);
    ro.observe(mainEl);
    return () => ro.disconnect();
  }, [layout]);

  // 选中项变了、布局变了：滚到最少需要的距离让它可见。
  const selected = p.selected ?? null;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || selected === null) return;
    const entry = entries.find((e) => e.kind === "row" && e.item.id === selected);
    if (!entry) return;
    if (entry.top < el.scrollTop) el.scrollTop = entry.top;
    else if (entry.top + entry.height > el.scrollTop + el.clientHeight)
      el.scrollTop = entry.top + entry.height - el.clientHeight;
  }, [selected, layout, entries, viewport]);

  const columns = useMemo(() => visibleColumns(p.columns ?? [], mainWidth - 240), [p.columns, mainWidth]);
  const [from, to] = visibleRange(entries, scrollTop, viewport, OVERSCAN);

  // 吸顶的分组头：窗口顶上那一行所属的组（flow up 的列表从底往上读，不吸顶）。
  const sticky = useMemo(() => {
    if (flow === "up") return null;
    let current: PickerEntry | null = null;
    for (const e of entries) {
      if (e.top > scrollTop) break;
      if (e.kind === "group") current = e;
    }
    return current;
  }, [entries, scrollTop, flow]);

  const lastClicked = useRef<string | null>(null);
  const lastActivated = useRef({ id: "", at: 0 });
  const activate = (item: TspPickerItem) => {
    const now = Date.now();
    if (lastActivated.current.id === item.id && now - lastActivated.current.at < 600) return;
    lastActivated.current = { id: item.id, at: now };
    ctx.send({ ev: "activate", sf: ctx.sf, id: node.id, item: item.id });
  };
  // 点已选中的行、点上一次点过的行、双击：激活（禁用的行只选不激活）。
  const clickRow = (item: TspPickerItem) => {
    const wasSelected = selected === item.id;
    const again = lastClicked.current === item.id;
    lastClicked.current = item.id;
    if ((wasSelected || again) && item.disabled === undefined) activate(item);
    else if (!wasSelected) ctx.send({ ev: "select", sf: ctx.sf, id: node.id, item: item.id });
  };
  const dblClickRow = (item: TspPickerItem) => {
    if (item.disabled === undefined) activate(item);
  };

  // modeless：窗口失焦（或页面藏起来）时隐藏，回来再显示；不拿键盘焦点。
  useEffect(() => {
    if (modal) {
      setBlurred(false);
      return undefined;
    }
    const hide = () => setBlurred(true);
    const show = () => setBlurred(false);
    const onVisibility = () => setBlurred(document.hidden);
    window.addEventListener("blur", hide);
    window.addEventListener("focus", show);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", hide);
      window.removeEventListener("focus", show);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [modal]);

  // caret anchor：贴着 studio 输入框的光标定位（水平夹在输入框范围内）；没有输入框就按没有 anchor 放。
  useLayoutEffect(() => {
    if (caretAnchor === null) {
      setCaretPos((prev) => (prev === null ? prev : null));
      return undefined;
    }
    const root = pickerRoot.current;
    if (!root) return undefined;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const composer = composerOf(root);
      if (composer === null) {
        setCaretPos((prev) => (prev === null ? prev : null));
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const stackRect = composer.stack.getBoundingClientRect();
      const width = Math.min(680, stackRect.width);
      if (rootRect.width <= 0 || width <= 0) {
        setCaretPos((prev) => (prev === null ? prev : null));
        return;
      }
      const caretX = caretViewportX(composer.field) ?? stackRect.left;
      const left = Math.max(stackRect.left, Math.min(caretX, stackRect.right - width)) - rootRect.left;
      setCaretPos((prev) =>
        prev !== null && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.width - width) < 0.5
          ? prev
          : { left, width },
      );
    };
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(measure);
    };
    measure();
    const ro = new ResizeObserver(schedule);
    ro.observe(root);
    const composer = composerOf(root);
    if (composer !== null) {
      ro.observe(composer.field);
      ro.observe(composer.stack);
    }
    window.addEventListener("resize", schedule);
    document.addEventListener("selectionchange", schedule);
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      ro.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("selectionchange", schedule);
    };
    // p / node 变化时重新量（输入框里的光标移动由 selectionchange 触发）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [caretAnchor, node, p, ctx.taskId]);

  // preview aside：锚定面板旁的玻璃卡，放自由空间多的一侧、和面板同高；放不下 / 没有子节点时隐藏（子节点仍挂着）。
  const asideActive = preview === "aside" && anchored;
  useLayoutEffect(() => {
    if (!asideActive) {
      setAsideBox((prev) => (prev === null ? prev : null));
      return undefined;
    }
    const root = pickerRoot.current;
    const sheet = sheetRef.current;
    if (!root || !sheet) return undefined;
    const measure = () => {
      // 用 offset*（不受弹入动画 transform 影响）量面板在实际布局里的位置。
      const rootWidth = root.clientWidth;
      const sheetLeft = sheet.offsetLeft;
      const sheetTop = sheet.offsetTop;
      const sheetWidth = sheet.offsetWidth;
      const sheetHeight = sheet.offsetHeight;
      if (rootWidth <= 0 || sheetWidth <= 0) {
        setAsideBox((prev) => (prev === null ? prev : null));
        return;
      }
      const spaceLeft = sheetLeft - ASIDE_GAP - ASIDE_EDGE;
      const spaceRight = rootWidth - (sheetLeft + sheetWidth) - ASIDE_GAP - ASIDE_EDGE;
      const right = spaceRight >= spaceLeft;
      const room = Math.max(0, right ? spaceRight : spaceLeft);
      const width = Math.min(ASIDE_MAX_WIDTH, room);
      const hidden = node.c.length === 0 || width < ASIDE_MIN_WIDTH;
      const top = sheetTop;
      const height = sheetHeight;
      const leftWanted = right ? sheetLeft + sheetWidth + ASIDE_GAP : sheetLeft - ASIDE_GAP - width;
      const left = Math.max(ASIDE_EDGE, Math.min(leftWanted, rootWidth - ASIDE_EDGE - width));
      const side = right ? "right" : "left";
      setAsideBox((prev) =>
        prev !== null &&
        prev.side === side &&
        prev.hidden === hidden &&
        Math.abs(prev.left - left) < 0.5 &&
        Math.abs(prev.top - top) < 0.5 &&
        Math.abs(prev.width - width) < 0.5 &&
        Math.abs(prev.height - height) < 0.5
          ? prev
          : { side, left, top, width, height, hidden },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    ro.observe(sheet);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asideActive, node, p, caretPos]);

  // tiles：太窄时先换成短名，再只剩图标（规范 tiles 的三档）。
  useLayoutEffect(() => {
    if (layout !== "tiles") return undefined;
    const strip = tileStrip.current;
    if (!strip) return undefined;
    const measure = () => {
      const width = strip.clientWidth;
      let next: "full" | "short" | "glyph" = "glyph";
      for (const mode of ["full", "short", "glyph"] as const) {
        strip.dataset["fit"] = mode;
        if (strip.scrollWidth <= width + 1) {
          next = mode;
          break;
        }
      }
      setTileFit((prev) => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(strip);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, entries, p.columns, mainWidth]);

  const hasCurrent = (p.current?.length ?? 0) > 0;
  const current = new Set(p.current ?? []);
  const query = p.query ?? null;
  const cursor = Math.max(0, Math.min((query ?? "").length, p.cursor ?? (query ?? "").length));
  const countText =
    state === "loading"
      ? "…"
      : p.total !== undefined && p.total !== rows
        ? t("tspi.countOf", { shown: rows, total: p.total.toLocaleString() })
        : String(rows);
  const tabs = p.tabs ?? [];
  const scopes = p.scopes ?? [];
  const noQuery = (query ?? "").trim() === "";
  const emptyState = state === "ready" && rows === 0;
  const tabAction = actions.find((a) => a.keys?.includes("tab"));
  const listSearch = searchMode === "list";
  const barSearch = searchMode === "bar";
  const noSearch = searchMode === "none";
  const rail = p.scopeStyle === "rail" && scopes.length > 0;
  const headActions = actions.filter((a) => a.head === true);
  const barActions = actions.filter((a) => a.head !== true);
  const headButtons =
    headActions.length > 0 ? (
      <span className="tspi-pk-hacts">
        {headActions.map((a) => (
          <HeadAction key={a.id} action={a} onPick={send} />
        ))}
      </span>
    ) : null;
  const showColHead =
    layout !== "tiles" && columns.some((c) => (c.head ?? "") !== "") && state === "ready" && !emptyState;
  const colHeads = (
    <>
      {columns.map((c) => (
        <span key={c.id} className={`tspi-pk-fact f-${c.format ?? "text"}`}>
          {c.head ?? ""}
        </span>
      ))}
      {hasCurrent ? <span className="tspi-pk-cur" /> : null}
    </>
  );
  const searchLabel = p.placeholder ?? t("tspi.searchPlaceholder", { noun });
  const search =
    searchMode === "none" || barSearch ? null : query !== null ? (
      <div className="tspi-pk-search">
        {query === "" ? (
          <>
            <span className="caret" />
            <span className="ph">{cleanGlyphs(searchLabel)}</span>
          </>
        ) : (
          <span className="q">
            {query.slice(0, cursor)}
            <span className="caret" />
            {query.slice(cursor)}
          </span>
        )}
        {modal ? <TerminalInput ctx={ctx} autoFocus label={searchLabel} /> : null}
      </div>
    ) : modal ? (
      <div className="tspi-pk-search tspi-pk-nosearch">
        <TerminalInput ctx={ctx} autoFocus label={p.title ?? noun} />
      </div>
    ) : null;

  const selectedItem = selected === null ? undefined : catalog.items.get(selected);
  const tileColumns = p.columns ?? [];
  const tileItems = layout === "tiles" ? entries.flatMap((entry) => (entry.kind === "row" ? [entry.item] : [])) : [];
  const tileLit =
    (hoveredTile === null ? undefined : tileItems.find((item) => item.id === hoveredTile)) ??
    tileItems.find((item) => item.id === selected) ??
    tileItems[0];
  const tileLitShort = tileLit === undefined ? "" : tileShortName(tileLit, tileColumns);
  const activeScope = scopes.find((scope) => scope.id === p.scope);
  const barQuery = query ?? "";
  const barSuffix = barQuery !== "" ? barCompletionOf(p.completion, selectedItem) : undefined;
  const pillFact = selectedItem === undefined ? "" : lastTextFact(selectedItem, tileColumns);
  const pillMeta =
    selectedItem !== undefined ? pillFact : activeScope?.count !== undefined ? activeScope.count.toLocaleString() : "";
  const activeScopeHasLead =
    activeScope !== undefined &&
    (activeScope.icon !== undefined || activeScope.mark !== undefined || activeScope.dot !== undefined);
  const selectedHasLead =
    selectedItem !== undefined &&
    (selectedItem.icon !== undefined || selectedItem.mark !== undefined || selectedItem.dot !== undefined);
  const pillLead =
    activeScope !== undefined && activeScopeHasLead ? (
      <Lead icon={activeScope.icon} mark={activeScope.mark} dot={activeScope.dot} />
    ) : selectedItem !== undefined && selectedHasLead ? (
      <Lead icon={selectedItem.icon} mark={selectedItem.mark} dot={selectedItem.dot} />
    ) : (
      <TspIcon name="search" size={14} />
    );
  const barSearchNode = barSearch ? (
    <div className={`tspi-pk-barsearch ${flow === "up" ? "at-bottom" : "at-top"}`}>
      <div className="tspi-pk-search tspi-pk-pill">
        <span className="tspi-pk-pill-ic">{pillLead}</span>
        {barQuery === "" ? (
          <>
            <span className="caret" />
            <span className="ph">{cleanGlyphs(searchLabel)}</span>
          </>
        ) : (
          <span className="q">
            {barQuery.slice(0, cursor)}
            <span className="caret" />
            {barQuery.slice(cursor)}
            {barSuffix !== undefined ? <span className="tspi-pk-pill-completion">{barSuffix}</span> : null}
          </span>
        )}
        {pillMeta !== "" ? <span className="tspi-pk-pill-meta">{pillMeta}</span> : null}
        {modal ? <TerminalInput ctx={ctx} autoFocus label={searchLabel} /> : null}
      </div>
      {scopes.length > 0 ? (
        <div className="tspi-pk-scopebtns" role="tablist">
          {scopes.map((scope) => {
            const label = plainText(scope.label);
            const hasLead = scope.icon !== undefined || scope.mark !== undefined || scope.dot !== undefined;
            const disabled = scope.disabled !== undefined;
            const tip =
              typeof scope.disabled === "string"
                ? scope.disabled
                : scope.count !== undefined
                  ? `${label} · ${scope.count.toLocaleString()}`
                  : label;
            return (
              <button
                type="button"
                key={scope.id}
                role="tab"
                aria-selected={scope.id === p.scope}
                aria-label={label}
                aria-disabled={disabled || undefined}
                className={["tspi-pk-scopebtn", scope.id === p.scope ? "on" : "", disabled ? "dis" : ""]
                  .filter(Boolean)
                  .join(" ")}
                title={tip}
                data-v={scope.id}
                onClick={() => send("scope", scope.id)}
              >
                {hasLead ? (
                  <Lead icon={scope.icon} mark={scope.mark} dot={scope.dot} />
                ) : (
                  <span>{[...label][0] ?? "·"}</span>
                )}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  ) : null;
  const tilesNode =
    layout === "tiles" && state === "ready" && !emptyState ? (
      <div className="tspi-pk-tiles-wrap">
        <div className="tspi-pk-tiles" ref={tileStrip} data-fit={tileFit} role="listbox">
          {tileItems.map((item) => {
            const off = item.disabled !== undefined;
            const short = tileShortName(item, tileColumns);
            const otherFacts = tileColumns.slice(1).flatMap((column) => {
              const text = pickerFactText(item, column);
              return text === "" ? [] : [{ column, text }];
            });
            return (
              <button
                type="button"
                key={item.id}
                className={["tspi-pk-tile", selected === item.id ? "sel" : "", off ? "off" : ""]
                  .filter(Boolean)
                  .join(" ")}
                role="option"
                aria-selected={selected === item.id}
                aria-disabled={off || undefined}
                data-v={item.id}
                title={typeof item.disabled === "string" ? item.disabled : item.title}
                onMouseEnter={() => setHoveredTile(item.id)}
                onMouseLeave={() => setHoveredTile((current) => (current === item.id ? null : current))}
                onClick={() => clickRow(item)}
                onDoubleClick={() => dblClickRow(item)}
              >
                <span className="tspi-pk-tile-ic">
                  <Lead icon={item.icon} mark={item.mark} dot={item.dot} />
                </span>
                <span className="tspi-pk-tile-label">
                  <MarkedText text={item.label} hits={p.hits?.[item.id] ?? item.hits} />
                </span>
                <span className="tspi-pk-tile-short">{short}</span>
                {otherFacts.map(({ column, text }) => (
                  <span key={column.id} className={`tspi-pk-tile-fact f-${column.format ?? "text"}`}>
                    {text}
                  </span>
                ))}
              </button>
            );
          })}
        </div>
        {tileLit !== undefined ? (
          <div className="tspi-pk-tile-desc">
            {tileLitShort !== "" ? <span className="short">{tileLitShort}</span> : null}
            {tileLit.detail !== undefined ? (
              <span className="detail">
                <TspSpans text={tileLit.detail} />
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    ) : null;
  const showHead = p.title !== undefined || (!listSearch && !barSearch) || (barSearch && actions.length > 0);

  const classes = [
    "tspi-picker",
    `sz-${size}`,
    `lay-${layout}`,
    `pv-${preview}`,
    hasCurrent ? "has-cur" : "",
    state === "loading" ? "st-loading" : "",
    state === "error" ? "st-error" : "",
    p.title === undefined ? "no-title" : "",
    query === null ? "no-query" : "",
    listSearch ? "srch-list" : "",
    barSearch ? "srch-bar" : "",
    noSearch ? "srch-none" : "",
    flow === "up" ? "fl-up" : "",
    modal ? "" : "modeless",
    !modal && blurred ? "is-blurred" : "",
    p.density === "snug" ? "dn-snug" : "",
    p.anchor === "composer" ? "anc-composer" : "",
    caretAnchor !== null && caretPos !== null ? "anc-caret" : "",
    asideActive ? "has-aside" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const rootDom = nodeDomProps(props, classes, { pointer: false, noTitle: true });
  const rootStyle = {
    ...rootDom.style,
    ...(caretPos !== null
      ? ({ "--tspi-caret-left": `${caretPos.left}px`, "--tspi-caret-w": `${caretPos.width}px` } as Record<
          string,
          string
        >)
      : {}),
  } as React.CSSProperties;

  return (
    <div {...rootDom} ref={pickerRoot} style={rootStyle}>
      {modal ? <div className="tspi-pk-dim" aria-hidden="true" onClick={() => send(closeAction)} /> : null}
      <div
        ref={sheetRef}
        className={`tspi-pk-sheet f-${p.focus ?? "list"}`}
        role="dialog"
        aria-modal={modal || undefined}
        aria-label={p.title ?? noun}
        // 点面板里的按钮不要把焦点从搜索框抢走（键盘一直归 omp）。
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest("input,textarea") === null) e.preventDefault();
        }}
      >
        {modal && noSearch ? <TerminalInput ctx={ctx} autoFocus label={p.title ?? noun} /> : null}
        {/* search:"list" 没有头一行（搜索在列表的表头行里、没有计数和 Esc）；search:"bar" 没有标题也没有动作时同样没有头一行；
            omp 只在出错时给标题，这时仍画出标题和错误。 */}
        {showHead ? (
          <div className="tspi-pk-head">
            <span className="tspi-pk-ic">
              <TspIcon name={p.icon ?? "list"} size={16} />
            </span>
            {p.title !== undefined ? (
              <div className="tspi-pk-title" title={size === "md" ? plainText(p.subtitle) || undefined : undefined}>
                <span className="t">{p.title}</span>
                {p.subtitle !== undefined && (size !== "md" || listSearch) ? (
                  <span className="sub">
                    <TspSpans text={p.subtitle} />
                  </span>
                ) : null}
              </div>
            ) : null}
            {listSearch || barSearch || noSearch ? <span className="grow" /> : search}
            {listSearch ? null : <span className="tspi-pk-count">{countText}</span>}
            {listSearch && rail ? null : headButtons}
            {listSearch || actions.some(isEscape) ? null : (
              <Button size="sm" variant="quiet" hint="Esc" onClick={() => send(closeAction)}>
                {t("tspi.close")}
              </Button>
            )}
          </div>
        ) : null}

        <div className="tspi-pk-body">
          {scopes.length > 0 && !barSearch ? (
            <Scopes
              scopes={scopes}
              active={p.scope}
              rail={rail}
              head={listSearch && rail ? headButtons : null}
              onPick={(id) => send("scope", id)}
            />
          ) : null}
          <div className="tspi-pk-center">
            <div className="tspi-pk-main" ref={main}>
              {tabs.length > 0 ? (
                <div className="ui-tabs tspi-pk-tabs" role="tablist">
                  {tabs.map((tab) => (
                    <button
                      type="button"
                      key={tab.id}
                      role="tab"
                      aria-selected={tab.id === p.tab}
                      className="ui-tab"
                      onClick={() => send("tab", tab.id)}
                    >
                      <TspSpans text={tab.label} />
                      {tab.count !== undefined ? <span className="ui-count">{tab.count}</span> : null}
                    </button>
                  ))}
                </div>
              ) : null}
              {listSearch ? (
                <div className="tspi-pk-colhead tspi-pk-lhead">
                  {search}
                  {showColHead ? colHeads : null}
                  {rail || p.title !== undefined ? null : headButtons}
                </div>
              ) : showColHead ? (
                <div className="tspi-pk-colhead">
                  <span className="grow" />
                  {colHeads}
                </div>
              ) : null}

              {barSearch && flow !== "up" ? barSearchNode : null}

              {layout === "tiles" ? (
                tilesNode
              ) : state === "ready" && !emptyState ? (
                <div className="tspi-pk-list">
                  {sticky?.kind === "group" ? (
                    <div className="tspi-pk-sticky tspi-pk-row grp">
                      <GroupLabel entry={sticky} />
                    </div>
                  ) : null}
                  <div
                    className="tspi-pk-scroll ui-scroll-fade"
                    ref={scroller}
                    onScroll={(e) => {
                      const first = visibleRange(entries, e.currentTarget.scrollTop, 0, 0)[0];
                      setScrollTop(entries[first]?.top ?? 0);
                    }}
                  >
                    <div className="tspi-pk-spacer" role="listbox" style={{ height: contentHeight }}>
                      {entries.slice(from, to).map((entry) =>
                        entry.kind === "group" ? (
                          <div
                            key={`g:${entry.group.group}`}
                            className="tspi-pk-row grp"
                            style={{ top: entry.top, height: entry.height }}
                          >
                            <GroupLabel entry={entry} />
                          </div>
                        ) : (
                          <Row
                            key={entry.item.id}
                            entry={entry}
                            layout={layout}
                            columns={columns}
                            selected={selected === entry.item.id}
                            current={current.has(entry.item.id)}
                            hasCurrent={hasCurrent}
                            hits={p.hits?.[entry.item.id] ?? entry.item.hits}
                            onClick={() => clickRow(entry.item)}
                            onDoubleClick={() => dblClickRow(entry.item)}
                          />
                        ),
                      )}
                    </div>
                  </div>
                  {p.confirm ? (
                    <div className="tspi-pk-confirm" role="alertdialog">
                      <span className="tspi-pk-ct">
                        <TspSpans text={p.confirm.text} />
                      </span>
                      <Button size="sm" variant="danger" onClick={() => send(p.confirm?.act ?? "confirm")}>
                        {p.confirm.label ?? t("tspi.delete")}
                      </Button>
                      <Button size="sm" onClick={() => send("cancel")}>
                        {t("tspi.keep")}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {state === "loading" ? (
                <div className="tspi-pk-state loading">
                  {Array.from({ length: SKELETON_ROWS }, (_, i) => (
                    <div key={i} className="tspi-pk-sk" />
                  ))}
                </div>
              ) : null}
              {state === "error" ? (
                <div className="tspi-pk-state error">
                  <div className="tspi-pk-err" role="alert">
                    <TspSpans text={p.message} />
                  </div>
                  {actions.some((a) => a.id === "retry") ? (
                    <Button size="sm" onClick={() => send("retry")}>
                      {t("tspi.retry")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {emptyState ? (
                <div className="tspi-pk-state empty">
                  <div className="tspi-pk-empty">
                    {noQuery ? (
                      p.empty !== undefined ? (
                        <TspSpans text={p.empty} />
                      ) : (
                        t("tspi.noYet", { noun })
                      )
                    ) : (
                      t("tspi.noMatch", { noun })
                    )}
                  </div>
                  {noQuery && tabAction ? (
                    <Button size="sm" onClick={() => send(tabAction.id)}>
                      {tabAction.label}
                    </Button>
                  ) : null}
                  {!noQuery ? (
                    <Button size="sm" onClick={() => send("clear")}>
                      {t("tspi.clearSearch")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {barSearch && flow === "up" ? barSearchNode : null}
            </div>

            {preview === "side" || preview === "below" ? (
              <div className="tspi-pk-pv">
                {node.c.length === 0 ? (
                  <span className="tspi-pk-pv-empty">{t("tspi.nothingToPreview")}</span>
                ) : (
                  <div className="tspi-pk-pv-slot">
                    <TspChildren node={node} ctx={ctx} />
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>

        {p.strip ? (
          <div className="tspi-pk-strip" role="toolbar">
            {p.strip.label !== undefined ? (
              <span className="tspi-pk-strip-l">
                <TspSpans text={p.strip.label} />
              </span>
            ) : null}
            {p.strip.items.map((chip) => (
              <button
                type="button"
                key={chip.id}
                className={["ui-btn", "tspi-pk-schip", p.strip?.selected === chip.id ? "sel" : ""]
                  .filter(Boolean)
                  .join(" ")}
                data-size="sm"
                aria-pressed={chip.on === true}
                onClick={() => send("strip", chip.id)}
              >
                {chip.dot !== undefined ? <span className="dot" data-dot={chip.dot} /> : null}
                <TspSpans text={chip.label} />
              </button>
            ))}
          </div>
        ) : null}

        {p.level ? <PickerLevel level={p.level} onPick={(step) => send("level", step)} /> : null}

        {barActions.length > 0 ? (
          <div className="tspi-pk-bar" role="toolbar">
            {barActions
              .filter((a) => a.end !== true && a.primary !== true)
              .map((a) => (
                <ActionButton key={a.id} action={a} onPick={send} />
              ))}
            <span className="tspi-pk-bar-fill" />
            {barActions
              .filter((a) => a.end === true && a.primary !== true)
              .map((a) => (
                <ActionButton key={a.id} action={a} onPick={send} />
              ))}
            {barActions
              .filter((a) => a.primary === true)
              .map((a) => (
                <ActionButton key={a.id} action={a} onPick={send} />
              ))}
          </div>
        ) : null}
      </div>
      {asideActive ? (
        <aside
          className="tspi-pk-aside"
          aria-hidden={asideBox === null || asideBox.hidden ? true : undefined}
          data-hidden={asideBox === null || asideBox.hidden ? "" : undefined}
          data-side={asideBox?.side}
          style={
            asideBox !== null && !asideBox.hidden
              ? {
                  left: asideBox.left,
                  top: asideBox.top,
                  width: asideBox.width,
                  height: asideBox.height,
                }
              : undefined
          }
        >
          {node.c.length === 0 ? null : (
            <div className="tspi-pk-aside-slot">
              <TspChildren node={node} ctx={ctx} />
            </div>
          )}
        </aside>
      ) : null}
    </div>
  );
}

function ActionButton({ action, onPick }: { action: TspPickerAction; onPick(act: string): void }) {
  const off = action.disabled !== undefined;
  const hint = action.keys?.map((k) => (k.length === 1 ? k.toUpperCase() : k[0]?.toUpperCase() + k.slice(1))).join("+");
  const title = typeof action.disabled === "string" ? action.disabled : hint;
  return (
    <Button
      size="sm"
      variant={action.primary ? "primary" : action.danger ? "danger" : "secondary"}
      className={action.on ? "tspi-pk-on" : undefined}
      aria-pressed={action.on}
      aria-disabled={off || undefined}
      title={title}
      onClick={() => {
        if (!off) onPick(action.id);
      }}
    >
      {action.label}
    </Button>
  );
}

/** 头上的动作（`head`）：只有图标的按钮（`icon`，没有就是名字的首字母），名字和键写在悬停提示里，`on` 时着色。 */
function HeadAction({ action, onPick }: { action: TspPickerAction; onPick(act: string): void }) {
  const off = action.disabled !== undefined;
  const keys = action.keys !== undefined && action.keys.length > 0 ? gateKeyHint(action.keys) : "";
  const tip = typeof action.disabled === "string" ? action.disabled : [action.label, keys].filter(Boolean).join("  ");
  const glyph = resolveIconName(action.icon) !== null ? <TspIcon name={action.icon} size={14} /> : null;
  return (
    <IconButton
      label={action.label}
      tip={tip}
      pressed={action.on}
      aria-disabled={off || undefined}
      className="tspi-pk-hact"
      data-act={action.id}
      onClick={() => {
        if (!off) onPick(action.id);
      }}
    >
      {glyph ?? <span className="tspi-pk-hact-init">{[...action.label][0]?.toUpperCase()}</span>}
    </IconButton>
  );
}

/** picker 的徽标 / 芯片色：只有 ui 的五种色有对应的样式，其余（pending、muted 等）用中性。 */
function isUiTone(tone: TspTone | undefined): tone is Tone {
  return tone === "neutral" || tone === "success" || tone === "accent" || tone === "warning" || tone === "error";
}

function GroupLabel({ entry }: { entry: Extract<PickerEntry, { kind: "group" }> }) {
  return (
    <>
      <span className="tspi-pk-gl">
        <TspSpans text={entry.group.label} />
      </span>
      {entry.group.count !== undefined ? (
        <span className="tspi-pk-gc">{entry.group.count.toLocaleString()}</span>
      ) : null}
    </>
  );
}

/**
 * 范围列。`rail`（scopeStyle "rail"）：只画图标，名字和数量写进悬停提示，`group` 变化处只画分隔线；
 * search:"list" 时头上的动作放在 rail 顶上（`head`）。
 */
function Scopes({
  scopes,
  active,
  rail,
  head,
  onPick,
}: {
  scopes: readonly TspPickerScope[];
  active: string | undefined;
  rail: boolean;
  head: React.ReactNode;
  onPick(id: string): void;
}) {
  const out: React.ReactNode[] = [];
  let lastGroup: string | undefined;
  scopes.forEach((scope, i) => {
    if (scope.group !== lastGroup) {
      if (scope.group !== undefined && !rail)
        out.push(
          <div key={`h:${scope.group}:${i}`} className="tspi-pk-sgh">
            {scope.group}
          </div>,
        );
      else if (i > 0 || !rail) out.push(<div key={`s:${i}`} className="tspi-pk-ssep" />);
      lastGroup = scope.group;
    }
    const disabled = scope.disabled !== undefined;
    const label = plainText(scope.label);
    const railTip = scope.count !== undefined ? `${label} · ${scope.count.toLocaleString()}` : label;
    out.push(
      <div
        key={scope.id}
        role="tab"
        aria-selected={scope.id === active}
        aria-label={rail ? label : undefined}
        className={["tspi-pk-scope", scope.id === active ? "on" : "", disabled ? "dis" : ""].filter(Boolean).join(" ")}
        title={typeof scope.disabled === "string" ? scope.disabled : rail ? railTip : undefined}
        data-v={scope.id}
        onClick={() => onPick(scope.id)}
      >
        <Lead icon={scope.icon} mark={scope.mark} dot={scope.dot} />
        {rail ? null : (
          <>
            <span className="lbl">
              <TspSpans text={scope.label} />
            </span>
            {scope.count !== undefined ? <span className="meta">{scope.count.toLocaleString()}</span> : null}
            {disabled ? <span className="tspi-pk-lock">🔒</span> : null}
          </>
        )}
      </div>,
    );
  });
  return (
    <div className={rail ? "tspi-pk-scopes rail ui-scroll-fade" : "tspi-pk-scopes ui-scroll-fade"} role="tablist">
      {head}
      {out}
    </div>
  );
}

function Lead({
  icon,
  mark,
  dot,
}: {
  icon: string | undefined;
  mark: TspPickerMark | undefined;
  dot: TspTone | undefined;
}) {
  if (mark !== undefined) {
    const known = mark.icon !== undefined && !mark.icon.startsWith("provider:");
    if (known) return <TspIcon name={mark.icon} size={16} />;
    return (
      <span
        className="tspi-pk-mark"
        style={{ "--tspi-hue": markHue(mark.seed ?? mark.text) } as React.CSSProperties}
        aria-hidden="true"
      >
        {markInitials(mark.text)}
      </span>
    );
  }
  if (icon !== undefined) return <TspIcon name={icon} size={16} />;
  if (dot !== undefined) return <span className="tspi-pk-dot" data-tone={dot} />;
  return <span className="tspi-pk-lead-gap" />;
}

interface RowProps {
  entry: Extract<PickerEntry, { kind: "row" }>;
  layout: NonNullable<TspPickerProps["layout"]>;
  columns: readonly TspPickerColumn[];
  selected: boolean;
  current: boolean;
  hasCurrent: boolean;
  hits: readonly HitRange[] | undefined;
  onClick(): void;
  onDoubleClick(): void;
}

function Row({ entry, layout, columns, selected, current, hasCurrent, hits, onClick, onDoubleClick }: RowProps) {
  const { item } = entry;
  const off = item.disabled !== undefined;
  const label = plainText(item.label);
  const split =
    item.mono === true && typeof item.label === "string" && label.includes("/") ? splitMonoLabel(label) : null;
  const badges = item.badges ?? [];
  const toolName = toolNameOfRole(item.role);
  const lead =
    toolName !== null ? (
      <TspIcon name={toolIconName(toolName)} size={14} />
    ) : layout === "timeline" ? (
      <span className={`tspi-pk-node n-${item.node ?? "assistant"}`} />
    ) : (
      <Lead icon={item.icon} mark={item.mark} dot={item.dot} />
    );
  return (
    <div
      className={["tspi-pk-row", selected ? "sel" : "", current ? "cur" : "", off ? "off" : ""]
        .filter(Boolean)
        .join(" ")}
      role="option"
      aria-selected={selected}
      aria-disabled={off || undefined}
      data-v={item.id}
      data-tone={item.tone}
      data-node={item.node}
      title={typeof item.disabled === "string" ? item.disabled : item.title}
      style={{
        top: entry.top,
        height: entry.height,
        ...(layout === "tree" ? ({ "--tspi-depth": item.depth ?? 0 } as React.CSSProperties) : {}),
      }}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
    >
      {layout === "tree" ? (
        <span className="tspi-pk-chev" data-open={item.open === undefined ? "leaf" : String(item.open)} />
      ) : null}
      <span className="tspi-pk-lead">{lead}</span>
      <div className="tspi-pk-txt">
        <div className="tspi-pk-l1">
          <span className={item.mono ? "tspi-pk-label mono" : "tspi-pk-label"}>
            {split !== null ? (
              <>
                <span className="dir">
                  <MarkedPlain text={split.dir} hits={hits} />
                </span>
                <span className="name">
                  <MarkedPlain text={split.name} hits={hits} offset={split.dir.length} />
                </span>
              </>
            ) : (
              <MarkedText text={item.label} hits={hits} />
            )}
          </span>
          {badges.length > 0 || (item.chips?.length ?? 0) > 0 ? (
            <span
              className="tspi-pk-tags"
              data-clip="row-tags"
              title={[...badges.map((b) => b.text), ...(item.chips ?? []).map((c) => c.text)].join(", ")}
            >
              {badges.slice(0, 3).map((b, i) => (
                <Badge key={i} tone={isUiTone(b.tone) ? b.tone : "neutral"} title={b.title}>
                  {b.text}
                </Badge>
              ))}
              {badges.length > 3 ? (
                <Badge title={badges.map((b) => b.text).join(", ")}>+{badges.length - 3}</Badge>
              ) : null}
              {(item.chips ?? []).map((c, i) => (
                <Badge key={`c${i}`} tone={c.on ? "accent" : "neutral"}>
                  {c.dot !== undefined ? <span className="dot" data-dot={c.dot} /> : null}
                  {c.text}
                </Badge>
              ))}
            </span>
          ) : null}
          {item.detail !== undefined && layout !== "cards" ? (
            <span className="tspi-pk-detail">
              <TspSpans text={item.detail} />
            </span>
          ) : null}
        </div>
        {item.detail !== undefined && layout === "cards" ? (
          <div className="tspi-pk-l2 tspi-pk-detail">
            <TspSpans text={item.detail} />
          </div>
        ) : null}
      </div>
      {columns.length > 0 ? (
        <div className="tspi-pk-facts">
          {columns.map((c) => (
            <Fact key={c.id} column={c} value={item.facts?.[c.id]} />
          ))}
        </div>
      ) : null}
      {hasCurrent ? <span className="tspi-pk-cur">{current ? "✓" : null}</span> : null}
    </div>
  );
}

function Fact({
  column,
  value,
}: {
  column: TspPickerColumn;
  value: NonNullable<TspPickerItem["facts"]>[string] | undefined;
}) {
  const format = column.format ?? "text";
  let content: React.ReactNode = null;
  if (typeof value === "number") {
    content =
      format === "bar" ? (
        <span className="tspi-pk-meter">
          <i style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
        </span>
      ) : (
        compactNumber(value)
      );
  } else if (value !== undefined) {
    content = <TspSpans text={value} />;
  }
  return <span className={`tspi-pk-fact f-${format}`}>{content}</span>;
}
