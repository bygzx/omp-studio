// picker 的纯逻辑：目录补丁、可见条目（分组头 + 行）及其定位、事实列显示、头像颜色。规范 elements-lists.md#picker。
import type {
  TspPickerColumn,
  TspPickerGroup,
  TspPickerItem,
  TspPickerLevel,
  TspPickerProps,
  TspText,
} from "../../../../../shared/tsp/tsp.generated.ts";

/** 搜索放在哪儿：缺省在头一行（`"head"`）。 */
export function pickerSearch(p: Pick<TspPickerProps, "search">): NonNullable<TspPickerProps["search"]> {
  return p.search ?? "head";
}

/** 列表方向：缺省向下（`"down"`），只有 `"up"` 才倒过来。 */
export function pickerFlow(p: Pick<TspPickerProps, "flow">): NonNullable<TspPickerProps["flow"]> {
  return p.flow === "up" ? "up" : "down";
}

/** 模态弹层（缺省 true）；modal:false 是贴着输入框的 modeless 面板。 */
export function pickerModal(p: Pick<TspPickerProps, "modal">): boolean {
  return p.modal !== false;
}

/** 预览位置：缺省 md 没有、其余在侧面；没有 anchor 时 aside 退化成 side（规范）。 */
export function pickerPreview(
  p: Pick<TspPickerProps, "preview" | "size" | "anchor">,
): NonNullable<TspPickerProps["preview"]> {
  const preview = p.preview ?? (p.size === "md" ? "none" : "side");
  if (preview === "aside" && p.anchor === undefined) return "side";
  return preview;
}

/** `{ caret }` 锚点（caret anchor）；不是就返回 null。 */
export function caretAnchorOf(p: Pick<TspPickerProps, "anchor">): { caret: string; query?: [number, number] } | null {
  return typeof p.anchor === "object" && p.anchor !== null && "caret" in p.anchor ? p.anchor : null;
}

/** 目录：`items` 整体替换；`itemsAdd` 按 id 增补 / 覆盖；`itemsDel` 按 id 删除。 */
export interface PickerCatalog {
  items: Map<string, TspPickerItem>;
  /** 上次处理过的三个数组（按引用判断有没有新补丁；节点记录不可变，没变的 prop 引用不变）。 */
  seen: { items: unknown; add: unknown; del: unknown };
}

export function emptyCatalog(): PickerCatalog {
  return { items: new Map(), seen: { items: undefined, add: undefined, del: undefined } };
}

/** 把这一版 props 里的新补丁并进目录（就地改并返回同一个对象；同一个补丁重复调用无副作用）。 */
export function updateCatalog(
  catalog: PickerCatalog,
  p: Pick<TspPickerProps, "items" | "itemsAdd" | "itemsDel">,
): PickerCatalog {
  if (p.items !== catalog.seen.items) {
    catalog.items = new Map((p.items ?? []).map((item) => [item.id, item]));
    catalog.seen.items = p.items;
  }
  if (p.itemsDel !== catalog.seen.del) {
    for (const id of p.itemsDel ?? []) catalog.items.delete(id);
    catalog.seen.del = p.itemsDel;
  }
  if (p.itemsAdd !== catalog.seen.add) {
    for (const item of p.itemsAdd ?? []) if (item.id) catalog.items.set(item.id, item);
    catalog.seen.add = p.itemsAdd;
  }
  return catalog;
}

export type PickerEntry =
  | { kind: "group"; group: TspPickerGroup; top: number; height: number }
  | { kind: "row"; item: TspPickerItem; top: number; height: number };

/** 分组头高度：regular 32，`density: "snug"` 26（规范 TspPickerProps.density）。 */
function groupHeight(density: TspPickerProps["density"]): number {
  return density === "snug" ? 26 : 32;
}

function rowHeight(layout: TspPickerProps["layout"], density: TspPickerProps["density"], item: TspPickerItem): number {
  switch (layout) {
    case "cards":
      return 54;
    case "timeline":
      return item.node === "user" ? 34 : 26;
    case "tree":
      return 24;
    default:
      return density === "snug" ? 30 : 36;
  }
}

/** 按 `order`（缺省为目录顺序）展开成条目并算出每条的位置；order 里不认识的 id 跳过。 */
export function buildEntries(
  catalog: Map<string, TspPickerItem>,
  order: TspPickerProps["order"],
  layout: TspPickerProps["layout"],
  density?: TspPickerProps["density"],
  flow?: TspPickerProps["flow"],
): { entries: PickerEntry[]; total: number; rows: number } {
  const entries: PickerEntry[] = [];
  let top = 0;
  let rows = 0;
  const groupH = groupHeight(density);
  const source: readonly (string | TspPickerGroup)[] = order ?? [...catalog.keys()];
  for (const entry of source) {
    if (typeof entry === "string") {
      const item = catalog.get(entry);
      if (!item) continue;
      const height = rowHeight(layout, density, item);
      entries.push({ kind: "row", item, top, height });
      top += height;
      rows += 1;
    } else if (typeof entry === "object" && "group" in entry) {
      entries.push({ kind: "group", group: entry, top, height: groupH });
      top += groupH;
    }
  }
  return { entries: flow === "up" ? flowUpEntries(entries) : entries, total: top, rows };
}

/**
 * `flow:"up"`（bar 搜索从下往上读）：最下面一行是第一个条目，往上依次排；分组头放在本组条目的上方，
 * 所以从上到下看是后进来的组 / 条目在前。位置从底边往上算好后再按 top 递增排好（和普通列表一样）。
 */
export function flowUpEntries(entries: readonly PickerEntry[]): PickerEntry[] {
  const blocks: PickerEntry[][] = [];
  let block: PickerEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "group" && block.length > 0) {
      blocks.push(block);
      block = [entry];
    } else block.push(entry);
  }
  if (block.length > 0) blocks.push(block);
  const bottomUp: PickerEntry[] = [];
  for (const groupBlock of blocks) {
    for (const entry of groupBlock) if (entry.kind === "row") bottomUp.push(entry);
    for (const entry of groupBlock) if (entry.kind === "group") bottomUp.push(entry);
  }
  let bottom = bottomUp.reduce((sum, entry) => sum + entry.height, 0);
  const positioned = bottomUp.map((entry) => {
    bottom -= entry.height;
    return { ...entry, top: bottom };
  });
  return positioned.sort((a, b) => a.top - b.top);
}

/** 档位滑杆（`level`）的当前格：`value` 在 `steps` 里的下标；不在里面时取 0。 */
export function levelIndex(level: Pick<TspPickerLevel, "steps" | "value">): number {
  return Math.max(
    0,
    level.steps.findIndex((step) => step.id === level.value),
  );
}

/** 第 `index` 格在轨道上的位置（0–1）：格子均匀分布，只有一格时在最右。 */
export function levelFraction(index: number, count: number): number {
  return count <= 1 ? 1 : Math.max(0, Math.min(1, index / (count - 1)));
}

/** 指针在轨道上的横坐标（相对轨道左缘）→ 最近的一格。 */
export function stepAtPointer(x: number, width: number, count: number): number {
  if (count <= 1 || width <= 0) return 0;
  return Math.max(0, Math.min(count - 1, Math.round((x / width) * (count - 1))));
}

/**
 * 轨道的"热度"（规范：从低到高越来越热，先是颜色、再是动效）：按格子在梯子上的位置分三段，
 * 前段 cool（中性色），中段 warm（主色），最后约四分之一 hot（主色到琥珀 + 动效）。
 */
export function levelHeat(index: number, count: number): "cool" | "warm" | "hot" {
  const f = levelFraction(index, count);
  if (count > 1 && f >= 0.75) return "hot";
  return f >= 0.4 ? "warm" : "cool";
}

/** 滚动窗口内的条目下标范围（含上下各 overscan 行）。 */
export function visibleRange(
  entries: readonly Pick<PickerEntry, "top" | "height">[],
  scrollTop: number,
  viewport: number,
  overscan: number,
): [number, number] {
  let first = 0;
  let lo = 0;
  let hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const e = entries[mid];
    if (e && e.top + e.height <= scrollTop) lo = mid + 1;
    else {
      first = mid;
      hi = mid - 1;
    }
  }
  let last = first;
  while (last < entries.length && (entries[last]?.top ?? Infinity) < scrollTop + viewport) last += 1;
  return [Math.max(0, first - overscan), Math.min(entries.length, last + overscan)];
}

const COLUMN_WIDTH: Readonly<Record<string, number>> = {
  text: 96,
  num: 52,
  price: 76,
  bar: 44,
  time: 44,
  elapsed: 52,
  dim: 64,
};

const LABEL_MIN_WIDTH = 260;

function columnWidth(column: TspPickerColumn): number {
  return COLUMN_WIDTH[column.format ?? "text"] ?? 96;
}

/** 宽度不够时按 priority 从低到高藏事实列，直到标签有 260px。返回保留的列（保持原顺序）。 */
export function visibleColumns(columns: readonly TspPickerColumn[], width: number): TspPickerColumn[] {
  const kept = columns.slice(0, 8);
  const byPriority = [...kept].sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  let used = kept.reduce((sum, c) => sum + columnWidth(c), 0);
  const hidden = new Set<TspPickerColumn>();
  for (const column of byPriority) {
    if (width - used >= LABEL_MIN_WIDTH) break;
    hidden.add(column);
    used -= columnWidth(column);
  }
  return kept.filter((c) => !hidden.has(c));
}

/** 数字的紧凑写法：272000 → 272k，1600000 → 1.6M。 */
export function compactNumber(n: number): string {
  const abs = Math.abs(n);
  const trim = (v: number) => String(Math.round(v * 10) / 10);
  if (abs >= 1e9) return `${trim(n / 1e9)}B`;
  if (abs >= 1e6) return `${trim(n / 1e6)}M`;
  if (abs >= 1e3) return `${trim(n / 1e3)}k`;
  return trim(n);
}

/** TspText 的纯文字（spans 直接拼）。 */
function plainPickerText(text: TspText | undefined): string {
  if (text === undefined) return "";
  return typeof text === "string" ? text : text.map((span) => span.t).join("");
}

/** 一个事实列的值写成纯文字（tiles 短名 / bar pill 的事实）：bar 写成百分比，数字用紧凑写法。 */
export function pickerFactText(item: TspPickerItem, column: TspPickerColumn): string {
  const value = item.facts?.[column.id];
  if (value === undefined) return "";
  if (typeof value === "number") {
    if (column.format === "bar") return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
    return compactNumber(value);
  }
  return plainPickerText(value);
}

/** tiles 的短名：第一列的事实（规范）。 */
export function tileShortName(item: TspPickerItem, columns: readonly TspPickerColumn[]): string {
  const first = columns[0];
  return first === undefined ? "" : pickerFactText(item, first);
}

/** bar 的 pill 里代替 scope 计数的事实：最后一个 text 列（没写 format 或 format "text"）的值。 */
export function lastTextFact(item: TspPickerItem, columns: readonly TspPickerColumn[]): string {
  for (let i = columns.length - 1; i >= 0; i -= 1) {
    const column = columns[i];
    if (column === undefined || (column.format !== undefined && column.format !== "text")) continue;
    const text = pickerFactText(item, column);
    if (text !== "") return text;
  }
  return "";
}

/** bar pill 里 query 后面那段补全：优先 `completion`，没给就用选中项的 label。 */
export function barCompletionOf(
  completion: TspPickerProps["completion"],
  selected: TspPickerItem | undefined,
): string | undefined {
  if (completion !== undefined && completion !== "") return completion;
  if (selected === undefined) return undefined;
  const label = plainPickerText(selected.label);
  return label === "" ? undefined : label;
}

/** 头像：`text` 的前两个非空白字符。 */
export function markInitials(text: string): string {
  return [...text.replace(/\s+/g, "")].slice(0, 2).join("");
}

/** 头像色相：同一个 seed 永远同一种颜色。 */
export function markHue(seed: string): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360;
  return h;
}

/** mono 标签里的 `dir/name` 拆分：最后一个 `/` 之前（含）是 dir。没有 `/` 时 dir 为空。 */
export function splitMonoLabel(label: string): { dir: string; name: string } {
  const at = label.lastIndexOf("/");
  return at < 0 ? { dir: "", name: label } : { dir: label.slice(0, at + 1), name: label.slice(at + 1) };
}

/** 行的前导图标 role（`omp.tool.grep` → `grep`）：omp 在 tree / timeline 行上给的 `item.role`；不是工具 role 返回 null。 */
export function toolNameOfRole(role: string | undefined): string | null {
  return /^omp\.tool\.([^.\s]+)/.exec(role ?? "")?.[1] ?? null;
}
