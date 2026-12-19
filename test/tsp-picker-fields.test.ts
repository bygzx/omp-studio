// OMP-12：picker 的 modal / caret anchor / search none|bar / flow / tiles / window 回退与 menu hidden 的纯逻辑。
import { describe, expect, it } from "vitest";
import {
  barCompletionOf,
  buildEntries,
  caretAnchorOf,
  flowUpEntries,
  lastTextFact,
  pickerFactText,
  pickerFlow,
  pickerModal,
  pickerPreview,
  pickerSearch,
  tileShortName,
  type PickerEntry,
} from "../src/renderer/src/features/tsp/interactive/picker-model.ts";
import { contextEntries, menuModel } from "../src/renderer/src/features/tsp/nodes/menu-model.ts";
import type { TspPickerColumn, TspPickerItem } from "../src/shared/tsp/tsp.generated.ts";

const item = (id: string, extra: Partial<TspPickerItem> = {}): TspPickerItem => ({ id, label: id, ...extra });

describe("picker 字段缺省", () => {
  it("modal 缺省 true、search 缺省 head、flow 缺省 down；no anchor 的 aside 退化成 side", () => {
    expect(pickerModal({})).toBe(true);
    expect(pickerModal({ modal: false })).toBe(false);
    expect(pickerSearch({})).toBe("head");
    expect(pickerSearch({ search: "bar" })).toBe("bar");
    expect(pickerSearch({ search: "none" })).toBe("none");
    expect(pickerFlow({})).toBe("down");
    expect(pickerFlow({ flow: "up" })).toBe("up");
    expect(pickerPreview({})).toBe("side");
    expect(pickerPreview({ size: "md" })).toBe("none");
    expect(pickerPreview({ preview: "aside" })).toBe("side");
    expect(pickerPreview({ preview: "aside", anchor: "composer" })).toBe("aside");
    expect(pickerPreview({ preview: "aside", anchor: { caret: "line/input" } })).toBe("aside");
    expect(caretAnchorOf({ anchor: { caret: "line/input", query: [1, 3] } })).toEqual({
      caret: "line/input",
      query: [1, 3],
    });
    expect(caretAnchorOf({ anchor: "composer" })).toBeNull();
    expect(caretAnchorOf({})).toBeNull();
  });
});

describe("flow up 的列表顺序与位置", () => {
  const catalog = new Map([
    ["a", item("a")],
    ["b", item("b")],
    ["c", item("c")],
  ]);

  it("第一项在最下面；分组头在本组条目上方（从上到下看后进来的组 / 条目在前）", () => {
    const order = [{ group: "g1", label: "G1" }, "a", "b", { group: "g2", label: "G2" }, "c"];
    const { entries, total, rows } = buildEntries(catalog, order, "rows", "snug", "up");
    expect(rows).toBe(3);
    expect(total).toBe(26 + 30 + 30 + 26 + 30);
    expect(entries.map((e) => (e.kind === "group" ? `g:${e.group.group}` : e.item.id))).toEqual([
      "g:g2",
      "c",
      "g:g1",
      "b",
      "a",
    ]);
    expect(entries.map((e) => e.top)).toEqual([0, 26, 56, 82, 112]);
    const bottom = entries.reduce((best, e) => (e.top > best.top ? e : best));
    expect(bottom.kind === "row" && bottom.item.id).toBe("a");
    // 每条紧挨着下一条，没有空洞。
    let expected = total;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      expected -= entries[i]!.height;
      expect(entries[i]!.top).toBe(expected);
    }
  });

  it("没有分组时也是最下面第一项、往上依次", () => {
    const { entries } = buildEntries(catalog, ["a", "b", "c"], "rows", "snug", "up");
    expect(entries.map((e) => (e.kind === "row" ? e.item.id : "g"))).toEqual(["c", "b", "a"]);
    expect(entries.map((e) => e.top)).toEqual([0, 30, 60]);
  });

  it("flow down / 缺省保持原来的顺序，flowUpEntries 不改输入", () => {
    const order = [{ group: "g1", label: "G1" }, "a", "b"];
    const down = buildEntries(catalog, order, "rows");
    expect(down.entries.map((e) => (e.kind === "row" ? e.item.id : "g"))).toEqual(["g", "a", "b"]);
    const entries: PickerEntry[] = down.entries;
    const up = flowUpEntries(entries);
    expect(entries.map((e) => (e.kind === "row" ? e.item.id : "g"))).toEqual(["g", "a", "b"]);
    expect(up.map((e) => (e.kind === "row" ? e.item.id : "g"))).toEqual(["g", "b", "a"]);
  });
});

describe("tiles 与 bar 的事实文本", () => {
  const columns: TspPickerColumn[] = [
    { id: "short", format: "text" },
    { id: "count", format: "num" },
    { id: "note" },
    { id: "ctx", format: "bar" },
  ];
  const model = item("x", {
    label: "X",
    facts: { short: [{ t: "sh" }, { t: "ort" }], count: 272000, note: "last", ctx: 0.42 },
  });

  it("第一列事实是 tiles 的短名，其它列数字紧凑 / bar 百分比，最后文本列取 note", () => {
    expect(tileShortName(model, columns)).toBe("short");
    expect(pickerFactText(model, columns[1]!)).toBe("272k");
    expect(pickerFactText(model, columns[3]!)).toBe("42%");
    expect(lastTextFact(model, columns)).toBe("last");
    expect(lastTextFact(item("plain", { facts: { short: "S" } }), [columns[0]!])).toBe("S");
    expect(lastTextFact(item("none"), columns)).toBe("");
  });

  it("bar 补全优先 completion，没给时用选中项 label", () => {
    expect(barCompletionOf("es/", item("files:crates/", { label: "crates/" }))).toBe("es/");
    expect(barCompletionOf(undefined, item("files:crate.md", { label: "crate.md" }))).toBe("crate.md");
    expect(barCompletionOf("", item("a", { label: "A" }))).toBe("A");
    expect(barCompletionOf(undefined, undefined)).toBeUndefined();
  });
});

describe("menu hidden", () => {
  it("actions.menu 的 hidden 行不显示，分隔线仍然收尾 / 去重", () => {
    expect(
      contextEntries([
        "open",
        "-",
        { id: "copy", label: "Copy", hidden: true },
        "-",
        { id: "drop", label: "Drop" },
        { id: "gone", hidden: true },
      ]),
    ).toEqual([{ kind: "row", act: "open" }, { kind: "separator" }, { kind: "row", act: "drop", label: "Drop" }]);
    expect(
      contextEntries([
        { id: "copy", hidden: true },
        { id: "more", hidden: true },
      ]),
    ).toEqual([]);
  });

  it("menu 节点的 hidden 行 / 子菜单项也被跳过", () => {
    expect(
      menuModel([
        "first",
        { id: "hidden-row", hidden: true },
        { id: "more", label: "More", items: ["a", { id: "b", hidden: true }, "c"] },
        { id: "hidden-sub", label: "Gone", hidden: true, items: ["x"] },
      ]),
    ).toEqual([
      { kind: "row", id: "first", label: "First" },
      { kind: "separator" },
      { kind: "header", label: "More" },
      { kind: "row", id: "a", label: "A" },
      { kind: "row", id: "c", label: "C" },
    ]);
  });
});
