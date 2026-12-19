// OMP-11：omp 富文本块（callout/details/tabs/columns/cards/steps/stats/tree/别名/内联标签）、嵌套与流式未闭合解析、
// path:line[:column]/range 的安全位置，以及原始 HTML 不执行、现有代码块/表格/公式/图片不回归。
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown-static.ts";
import {
  blockTokens,
  parseBlocks,
  parseStreaming,
  stabilizeStreaming,
  type BlockParse,
} from "../src/renderer/src/markdown/parse.ts";
import {
  findLocations,
  isSafeLocationPath,
  parseLocation,
  splitLocationHref,
  type SourceLocation,
} from "../src/renderer/src/markdown/location.ts";
import { directiveInfo } from "../src/renderer/src/markdown/directives.ts";
import type { RenderContext } from "../src/renderer/src/markdown/render.ts";

const ctx = (openFile?: (href: string) => void): RenderContext => ({
  openLink: () => {},
  ...(openFile === undefined ? {} : { openFile }),
});
const html = (source: string, openFile?: (href: string) => void): string =>
  renderToStaticMarkup(renderMarkdown(source, ctx(openFile)));
const text = (source: string, openFile?: (href: string) => void): string =>
  html(source, openFile).replace(/<[^>]+>/g, "");

/** React 元素树里所有 md-location 链接（测试点击参数）。 */
function locationElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) locationElements(child, out);
    return out;
  }
  if (!isValidElement<{ className?: unknown; children?: ReactNode }>(node)) return out;
  const props = node.props;
  if (typeof props.className === "string" && props.className.split(/\s+/).includes("md-location")) out.push(node);
  if (props.children !== undefined) locationElements(props.children, out);
  return out;
}

describe("omp 富文本块：词表、别名和基础呈现", () => {
  it.each([
    ["note", "md-callout", "accent", "Note"],
    ["info", "md-callout", "accent", "Note"],
    ["tip", "md-callout", "success", "Tip"],
    ["hint", "md-callout", "success", "Tip"],
    ["important", "md-callout", "violet", "Important"],
    ["warning", "md-callout", "warning", "Warning"],
    ["warn", "md-callout", "warning", "Warning"],
    ["caution", "md-callout", "error", "Caution"],
    ["danger", "md-callout", "error", "Caution"],
    ["error", "md-callout", "error", "Caution"],
    ["insight", "md-callout", "teal", "Insight"],
  ])("callout 名字/别名：%s", (name, className, tone, label) => {
    const out = html(`:::${name}\nBody text.\n:::`);
    expect(out).toContain(`class="${className}"`);
    expect(out).toContain(`data-tone="${tone}"`);
    expect(out).toContain(`>${label}<`);
    expect(out).toContain("Body text.");
  });

  it("标题支持行内 Markdown 和方括号写法；details 默认折叠；fold 是别名", () => {
    const hint = html(":::hint[Use **this**]\nok\n:::");
    expect(hint).toContain("<strong>this</strong>");
    expect(hint).toContain(">Use ");
    const fold = html(":::fold More info\nHidden **text**.\n:::");
    expect(fold).toContain('class="md-fold"');
    expect(fold).toContain('data-open="false"');
    expect(fold).toContain("More info");
    expect(fold).toContain("<strong>text</strong>");
    const plainFold = html(":::details\nx\n:::");
    expect(plainFold).toContain("Details");
  });

  it("GitHub alert `> [!warning]` 与 `:::warning` 等价；details/tabs 的 alert 仍是引用", () => {
    expect(html("> [!warning] Breaking change\n> Old API is gone.")).toBe(
      html(":::warning Breaking change\nOld API is gone.\n:::"),
    );
    const detailsAlert = html("> [!details]\n> x");
    expect(detailsAlert).toContain("<blockquote>");
    expect(detailsAlert).not.toContain("md-fold");
    expect(html("> [!tabs] T\n> x")).not.toContain("md-tabs");
  });

  it("HTML <details><summary> 与 :::details 同构，跨行 summary 也认，别的 HTML 仍转义", () => {
    const source = "<details><summary>More info</summary>\n\nHidden **text**.\n\n- item\n\n</details>\n\nAfter";
    const out = html(source);
    expect(out).toContain('class="md-fold"');
    expect(out).toContain('<span class="md-fold-title">More info</span>');
    expect(out).toContain("<strong>text</strong>");
    expect(out).toContain('<li data-caret="">item</li>');
    expect(out).toContain("After");
    expect(html("<details>\n<summary>Next line</summary>\nBody\n</details>")).toContain("Next line");
  });

  it("别名和自闭合词表对应到 steps/stats/tree/cards：timeline/metrics/grid", () => {
    expect(html(":::timeline\n- ✓ ok\n:::")).toContain('class="md-step"');
    expect(html(":::metrics\n- 3 · count\n:::")).toContain('class="md-stat"');
    expect(html(":::grid\n:::card A\na\n:::\n:::")).toContain('class="md-card"');
    expect(html(":::tree\n- src/\n  - a.ts\n:::")).toContain('class="md-tree"');
  });
});

describe("嵌套、闭合和块内 Markdown", () => {
  it("平铺和 Pandoc 闭合一致；tabs 内嵌 callout 和 tab；代码围栏里的 ::: 是代码", () => {
    const flat = ":::tabs\n:::tab A\nalpha\n:::\n:::tab B\nbeta\n:::\n:::\nafter";
    const pandoc = "::::tabs\n:::tab A\nalpha\n:::\n:::tab B\nbeta\n::::\nafter";
    const flatText = text(flat);
    const pandocText = text(pandoc);
    expect(flatText).toBe(pandocText);
    expect(flatText).toContain("A");
    expect(flatText).toContain("B");
    expect(flatText).toContain("alpha");
    expect(flatText).toContain("beta");
    expect(flatText.endsWith("after")).toBe(true);

    const nested = "::::tabs\n:::tab A\n:::note\ninside\n:::\n:::\n:::tab B\nbeta\n:::\n::::";
    const nestedOut = html(nested);
    expect(nestedOut).toContain("md-tabs");
    expect(nestedOut).toContain("md-callout");
    expect(nestedOut).toContain("inside");

    const code = ":::note\n```md\n:::\n```\n:::\nafter";
    expect(html(code)).toContain("md-callout");
    expect(text(code)).toContain(":::");
    expect(text(code).endsWith("after")).toBe(true);
    expect(html(":::note\n~~~\n::::\n~~~\n    :::\n:::")).toContain("md-callout");
  });

  it("未知名字保持文字（含更外层），已知 opener 可打断段落", () => {
    const unknown = html(":::foo Bar\ntext\n:::");
    expect(unknown).toContain(":::foo Bar");
    expect(unknown).toContain(":::");
    expect(unknown).not.toContain("md-callout");
    const inside = text(":::note\n:::foo\nx\n:::\nstill note\n:::");
    expect(inside).toContain(":::foo");
    expect(inside).toContain("still note");
    expect(html("Some text\n:::tip\nDo this.\n:::")).toContain("md-callout");
  });

  it("块内保留代码块、表格、公式和本地图片", () => {
    const source = [
      ":::note",
      "| a | b |",
      "| - | - |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "$x^2$",
      "",
      "![图](tmp/a.png)",
      ":::",
    ].join("\n");
    const out = html(source, () => {});
    expect(out).toContain("<table>");
    expect(out).toContain("const x = 1;");
    expect(out).toContain("md-math");
    expect(out).toContain('href="tmp/a.png"');
  });

  it("隐式成组：连续同类 tab/column/card 各自成组，孤立的 tab 也成组，tabs 前导块归第一个 tab", () => {
    const tabs = html(":::tab macOS\nbrew install x\n:::\n\n:::tab Linux\napt install x\n:::");
    expect(tabs.match(/role="tab"/g)).toHaveLength(2);
    expect(text(tabs)).toContain("macOS");
    expect(text(tabs)).toContain("Linux");
    const lone = html(":::tab\na\n:::");
    expect(lone).toContain("Tab 1");
    expect(lone.match(/role="tab"/g)).toHaveLength(1);
    const prelude = html(":::tabs\nIntro\n:::tab A\nx\n:::\n:::");
    expect(prelude).toContain("Intro");
    expect(text(prelude)).toContain("A");
    const columns = html(":::columns\n:::column Left\nalpha\n:::\n:::column Right\nbeta\n:::");
    expect(columns.match(/class="md-column"/g)).toHaveLength(2);
    expect(columns).toContain("Left");
    expect(columns).toContain("Right");
    const cards = html(":::cards\n:::card A\na\n:::\n:::card B\nb\n:::");
    expect(cards.match(/class="md-card"/g)).toHaveLength(2);
  });

  it("steps 读状态标记（✓/✗/○/[x]/[ ]/[!]/无标记）并连续编号", () => {
    const out = html(
      ":::steps\n7. ✓ Reproduced\n8. [x] Fixed\n9. [!] Suite failed\n10. [ ] Bench\n11. Unmarked\n12. ✗ Lint\n:::",
    );
    expect(out.match(/data-status="done"/g)).toHaveLength(2);
    expect(out.match(/data-status="failed"/g)).toHaveLength(2);
    expect(out.match(/data-status="pending"/g)).toHaveLength(2);
    const plain = text(
      ":::steps\n7. ✓ Reproduced\n8. [x] Fixed\n9. [!] Suite failed\n10. [ ] Bench\n11. Unmarked\n12. ✗ Lint\n:::",
    );
    expect(plain).toContain("1.");
    expect(plain).toContain("6.");
    expect(plain).toContain("Reproduced");
    expect(plain).toContain("Fixed");
    expect(plain).toContain("Unmarked");
    expect(plain).not.toContain("[x]");
    expect(plain).not.toContain("[!]");
    expect(plain).not.toContain("[ ]");
  });

  it("stats 在最后一个 ` · ` 拆分，箭头前后算百分比，单位不同/起点 0/四舍五入为 0 不算差", () => {
    const source = [
      ":::stats",
      "- 40 ms → 2 ms · p50 latency",
      "- 1.2 GB → 300 MB · peak memory",
      "- 682 · tests passing",
      "- a · b · c",
      "- 10 → 11.2 · up",
      "- 5 s -> 4 s · down",
      "- 1.2 GB → 300 MB · units",
      "- 0 ms → 5 ms · zero",
      "- 1000 ms → 1004 ms · flat",
      ":::",
    ].join("\n");
    const plain = text(source).replace(/\s+/g, " ");
    expect(plain).toContain("40 ms → 2 ms (−95%) p50 latency");
    expect(plain).toContain("1.2 GB → 300 MB peak memory");
    expect(plain).toContain("682 tests passing");
    expect(plain).toContain("a · b c");
    expect(plain).toContain("10 → 11.2 (+12%) up");
    expect(plain).toContain("5 s → 4 s (−20%) down");
    expect(plain).not.toContain("units (");
    expect(plain).not.toContain("zero (");
    expect(plain).not.toContain("flat (");
  });

  it("tree 画分支，目录（/ 结尾或有子项）加粗，子项递归", () => {
    const source = ":::tree\n- src/\n  - main.rs: entry point\n  - parse/\n    - block.rs\n- Cargo.toml\n:::";
    const out = html(source);
    expect(out).toContain("├──");
    expect(out).toContain("└──");
    expect(text(source)).toContain("src/");
    expect(text(source)).toContain("main.rs: entry point");
    expect(out.match(/class="md-tree-dir"/g)).toHaveLength(2);
  });

  it("原始 HTML 不执行：块和 details 里的 script/img 仍是文字", () => {
    const out = html(
      ':::warning\n<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n:::\n\n<details><summary><img src=x onerror=alert(1)></summary>\n<b onclick="x()">bold</b>\n</details>',
    );
    expect(out).not.toMatch(/<script|<img|<b[ >]/i);
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(out).toContain("&lt;b onclick=");
  });

  it("行内 [INFERENCE] 是 warning 标签；链接标签、引用定义和代码里的不算", () => {
    const tag = html("Claim [INFERENCE] here.");
    expect(tag).toContain('class="md-tag"');
    expect(tag).toContain(">inference<");
    expect(html("a [inference] b")).toContain('class="md-tag"');
    expect(html("[INFERENCE](https://example.com)")).not.toContain("md-tag");
    expect(html("[INFERENCE][ref]\n\n[ref]: https://example.com")).not.toContain("md-tag");
    expect(html("`[INFERENCE]`\n\n```\n[INFERENCE]\n```")).not.toContain("md-tag");
    expect(html("See [INFERENCE].\n\n[inference]: https://example.com")).not.toContain("md-tag");
  });
});

describe("流式：未闭合块与整篇解析一致", () => {
  const docs: Record<string, string> = {
    嵌套标签页:
      "前文\n\n::::tabs\n:::tab A\n:::warning Careful\nalpha\n\nbeta\n:::\n:::\n:::tab B\ngamma\n:::\n::::\n\n尾",
    未闭合callout: "开始\n\n:::warning Careful\nFirst line\n\n- item\n\n```ts\nconst x = 1;\n```\n:::\n\n结尾",
    未闭合details: "Intro\n\n<details><summary>More</summary>\n\nHidden **text**.\n\n- item\n\n</details>\n\nAfter",
    引用提示: "前置\n\n> [!note] 标题\n> 一行\n> \n> 后一段\n\n尾",
    隐式卡片: "开头\n\n:::card A\na\n:::\n\n:::card B\nb\n:::\n\n结尾",
  };
  for (const [name, doc] of Object.entries(docs)) {
    it(`${name}：每个前缀的增量解析与整篇解析相同，stabilize 后也相同`, () => {
      let raw: BlockParse | null = null;
      let stable: BlockParse | null = null;
      for (let end = 0; end <= doc.length; end += 1) {
        const prefix = doc.slice(0, end);
        raw = parseStreaming(raw, prefix);
        expect(raw.blocks).toEqual(parseBlocks(prefix));
        const shown = stabilizeStreaming(prefix);
        stable = parseStreaming(stable, shown);
        expect(stable.blocks).toEqual(parseBlocks(shown));
      }
    });
  }

  it("未闭合的块照常解析成未闭合 callout，闭合后 body 相同且 closed 变 true", () => {
    const open = parseBlocks("前文\n\n:::warning Careful\nbody **bold**");
    expect(open).toHaveLength(2);
    const openToken = blockTokens(open[1]!)[0];
    expect(directiveInfo(openToken)).toMatchObject({ name: "warning", kind: "callout", closed: false });
    // 只有顶层 fence 的 closed 表示围栏闭合；其它顶层块恒为 true（parse.ts 原有约定）。
    expect(open[1]?.closed).toBe(true);
    const closed = parseBlocks("前文\n\n:::warning Careful\nbody **bold**\n:::");
    const closedToken = blockTokens(closed[1]!)[0];
    expect(directiveInfo(closedToken)).toMatchObject({ name: "warning", kind: "callout", closed: true });
    expect(html("前文\n\n:::warning Careful\nbody **bold**")).toContain("<strong>bold</strong>");
  });

  it("前面已定型的块在富文本块后仍复用同一对象", () => {
    const initial = "# 标题\n\n第一段。\n\n:::note\n";
    const doc = `${initial}正文\n:::`;
    let state = parseStreaming(null, initial);
    const heading = state.blocks[0];
    const paragraph = state.blocks[1];
    for (let end = state.source.length + 1; end <= doc.length; end += 1)
      state = parseStreaming(state, doc.slice(0, end));
    expect(state.blocks[0]).toBe(heading);
    expect(state.blocks[1]).toBe(paragraph);
    expect(state.blocks).toEqual(parseBlocks(doc));
  });

  it("流式暂存会等到 ::: 这样的未完成行结束再放出", () => {
    expect(stabilizeStreaming("前文\n\n::")).toBe("前文\n\n");
    expect(stabilizeStreaming("前文\n\n:::")).toBe("前文\n\n");
  });
});

describe("path:line 位置解析与安全边界", () => {
  const cases: [string, SourceLocation][] = [
    ["src/foo.ts:42", { path: "src/foo.ts", line: 42 }],
    ["./a/b.rs:3:7", { path: "./a/b.rs", line: 3, column: 7 }],
    ["src/x.ts:4-9", { path: "src/x.ts", line: 4, endLine: 9 }],
    ["view/file/disk.rs:108,234", { path: "view/file/disk.rs", line: 108 }],
    ["src/cache.custom:2", { path: "src/cache.custom", line: 2 }],
  ];
  it.each(cases)("parseLocation：%s", (source, expected) => {
    expect(parseLocation(source)).toEqual(expected);
    expect(findLocations(`see ${source} now`)).toEqual([{ start: 4, end: 4 + source.length, location: expected }]);
  });

  it.each([
    "Makefile:3",
    "localhost:8080",
    "0.0.0.0:3000",
    "foo.ts:0",
    "foo.ts:42abc",
    "www.example.com/a.ts:3",
    "../outside/a.ts:1",
    "/etc/passwd:1",
    "//server/share/a.ts:1",
    "file:///tmp/a.ts:1",
    "~/a.ts:1",
  ])("不把 %s 当位置：parseLocation 拒绝、findLocations 跳过", (source) => {
    expect(parseLocation(source)).toBeUndefined();
    expect(findLocations(`see ${source} now`)).toEqual([]);
  });

  it.each([
    ["src/foo.ts", true],
    ["./src/foo.ts", true],
    ["foo.ts", true],
    ["../foo.ts", false],
    ["src/../foo.ts", false],
    ["/abs/foo.ts", false],
    ["~/.ssh/config", false],
    ["//server/share/a.ts", false],
    ["file:///tmp/a.ts", false],
    ["C:/x/a.ts", false],
    ["src\\..\\a.ts", false],
  ])("isSafeLocationPath：%s = %s", (path, safe) => {
    expect(isSafeLocationPath(path)).toBe(safe);
  });

  it("splitLocationHref 拆路径和行列/范围，兼容 file:// 和 #L 片段", () => {
    expect(splitLocationHref("src/a.ts:12")).toEqual({
      path: "src/a.ts",
      location: { path: "src/a.ts", line: 12 },
    });
    expect(splitLocationHref("src/a.ts:12:5-20")).toEqual({
      path: "src/a.ts",
      location: { path: "src/a.ts", line: 12, column: 5, endLine: 20 },
    });
    expect(splitLocationHref("src/a.ts#L3-L5")).toEqual({
      path: "src/a.ts",
      location: { path: "src/a.ts", line: 3, endLine: 5 },
    });
    expect(splitLocationHref("file:///C:/a/%E6%8A%A5.ts:9:2")).toEqual({
      path: "C:/a/报.ts",
      location: { path: "C:/a/报.ts", line: 9, column: 2 },
    });
    expect(splitLocationHref("file:///C:/a/plain.ts")).toEqual({ path: "C:/a/plain.ts" });
    expect(splitLocationHref("../outside/a.ts:4")).toEqual({
      path: "../outside/a.ts",
      location: { path: "../outside/a.ts", line: 4 },
    });
  });

  it("回答里裸位置和整段行内代码位置渲染成 chip，点击把原文（含行列/范围）交给 openFile", () => {
    const opened: string[] = [];
    const out = html("see src/foo.ts:42, `src/x.ts:4-9` and ./a/b.rs:3:7.", (href) => opened.push(href));
    expect(out.match(/md-location/g)).toHaveLength(3);
    expect(out).toContain('data-location="src/foo.ts:42"');
    expect(out).toContain('data-location="src/x.ts:4-9"');
    expect(out).toContain('data-location="./a/b.rs:3:7"');
    const elements = locationElements(
      renderMarkdown(
        "see src/foo.ts:42, `src/x.ts:4-9` and ./a/b.rs:3:7.",
        ctx((href) => opened.push(href)),
      ),
    );
    expect(elements).toHaveLength(3);
    interface FakeClickEvent {
      preventDefault(): void;
      stopPropagation(): void;
    }
    const click = (element: ReactElement): void => {
      const props: unknown = element.props;
      if (typeof props !== "object" || props === null || !("onClick" in props)) return;
      const onClick = props.onClick;
      if (typeof onClick !== "function") return;
      // React DOM 元素的 onClick 在测试里用伪造事件调用；只验证点击把位置原文交给 openFile。
      const handler = onClick as (event: FakeClickEvent) => void;
      handler({ preventDefault: () => {}, stopPropagation: () => {} });
    };
    for (const element of elements) click(element);
    expect(opened).toEqual(["src/foo.ts:42", "src/x.ts:4-9", "./a/b.rs:3:7"]);
  });

  it.each([
    "Makefile:3",
    "localhost:8080",
    "x=foo.ts:42 and foo.ts:42abc and foo.ts:0",
    "[open foo.ts:1](https://example.com)",
    "https://example.com/src/foo.ts:42",
    "www.example.com/a.ts:3",
    "```\nfoo.ts:42\n```",
    "`../outside/a.ts:1`",
    "../outside/a.ts:1",
    "/etc/passwd:1",
    "//server/share/a.ts:1",
    "~/a.ts:1",
  ])("不该成链接的 %s 不画 md-location", (source) => {
    const out = html(source, () => {});
    expect(out).not.toContain("md-location");
    expect(out).not.toContain("data-location");
  });

  it("没有 openFile 时位置保持纯文字/代码（不生成链接）", () => {
    const out = html("see src/foo.ts:42 and `src/x.ts:4-9`");
    expect(out).toContain("src/foo.ts:42");
    expect(out).toContain('<code class="md-code-inline">src/x.ts:4-9</code>');
    expect(out).not.toContain("md-location");
  });

  it("明确写出的 Markdown 链接仍可用，位置 text 里带冒号不破坏行内语法", () => {
    const out = html("[文件](src/foo.ts:12)", () => {});
    expect(out).toContain('href="src/foo.ts:12"');
    expect(out.match(/md-location/g)).toBeNull();
  });
});
