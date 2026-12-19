// md.marks（omp 19.8 RichText 范围 mark）：原始 Markdown UTF-16 from/to → 渲染文字、重复引用、行内代码/链接/实体/中文/代理对、
// 范围失效不吞正文、只有缺范围才走字面回退；以及 fg/href/status/hovercard/expansion 的解析和安全链接路由。
import { createElement as h, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { applyMessage, createDocument, type TspDocument } from "../src/shared/tsp/document.ts";
import { loadTspFixture, tspDocMessages } from "./tsp-fixtures.ts";
import { parseBlocks, parseStreaming, stabilizeStreaming } from "../src/renderer/src/markdown/parse.ts";
import { renderBlock, type RenderContext } from "../src/renderer/src/markdown/render.ts";
import { locateBlocks } from "../src/renderer/src/markdown/mark-source.ts";
import {
  fleetRefOfHref,
  markHrefKind,
  resolveMarks,
  safeMarkColor,
  splitMarks,
  type TextMark,
} from "../src/renderer/src/markdown/marks.ts";
import { mdMarks, prepareMdText } from "../src/renderer/src/features/tsp/span-tokens.ts";

const testMark = (text: string, mark: TextMark): ReactNode =>
  h(
    "mark",
    {
      "data-class": mark.className,
      "data-fg": mark.fg,
      "data-href": mark.href,
      "data-status": mark.status,
      "data-hovercard": mark.hovercard === undefined ? undefined : "1",
      "data-expansion": mark.expansion,
    },
    text,
  );

function renderWithMarks(
  raw: string,
  marks: unknown,
  renderMark: ((text: string, mark: TextMark) => ReactNode) | undefined = testMark,
): string {
  const prepared = prepareMdText(raw, marks);
  const resolved = resolveMarks(prepared.source, prepared.marks);
  const blocks = parseBlocks(prepared.source);
  const offsets = locateBlocks(prepared.source, blocks);
  const ctx: RenderContext = {
    openLink: () => {},
    marks: resolved,
    renderMark,
    katex: null,
  };
  return renderToStaticMarkup(
    h(
      Fragment,
      null,
      blocks.map((block, index) =>
        h("div", { key: index, className: "md-block" }, renderBlock(block, ctx, offsets[index])),
      ),
    ),
  );
}

function fixtureRichTextDoc(): TspDocument {
  const doc = createDocument();
  for (const { message } of tspDocMessages(loadTspFixture("rich-text-19-8"))) applyMessage(doc, message);
  return doc;
}

function markedNode(doc: TspDocument): { text: string; marks: unknown } {
  for (const surface of doc.surfaces.values()) {
    for (const node of surface.nodes.values()) {
      if (node.k === "md" && Array.isArray(node.p["marks"]) && node.p["marks"].length > 0) {
        return { text: String(node.p["text"] ?? ""), marks: node.p["marks"] };
      }
    }
  }
  throw new Error("fixture has no marked md node");
}

describe("omp 19.8 rich-text fixture 的范围 mark", () => {
  it("真实帧里重复的图标引用只标 from=0..4 的第一处，并保留 fg/href/hovercard", () => {
    const { text, marks } = markedNode(fixtureRichTextDoc());
    expect(text).toBe("\uF03E #1  \uF03E #1 \uF03E #1");
    const out = renderWithMarks(text, marks);
    expect(out.match(/<mark/g)).toHaveLength(1);
    expect(out).toContain(">#1</mark>");
    expect(out).toContain('data-class="tsp-t-accent tsp-t-strong"');
    expect(out).toContain('data-fg="#ffb366"');
    expect(out).toContain('data-href="file:///tmp/omp-probe-19-8/work/probe.png"');
    expect(out).toContain('data-hovercard="1"');
    // 去掉标记标签后正文原样，没有吞字。
    expect(out.replace(/<[^>]+>/g, "")).toBe("#1   #1  #1");
  });

  it("相同文字的图片/粘贴/模型/mention 引用按各自范围落到各自的重复项", () => {
    const source = "重复 图标 #1 和 图标 #1 再 模型 Opus 和 模型 Opus";
    const first = source.indexOf("#1");
    const second = source.indexOf("#1", first + 1);
    const model1 = source.indexOf("Opus");
    const model2 = source.indexOf("Opus", model1 + 1);
    const out = renderWithMarks(source, [
      { t: "#1", s: "accent strong", from: second, to: second + 2 },
      { t: "Opus", s: "statusLineModel strong", from: model2, to: model2 + 4 },
    ]);
    expect(out).toContain(
      '重复 图标 #1 和 图标 <mark data-class="tsp-t-accent tsp-t-strong">#1</mark> 再 模型 Opus 和 模型 <mark data-class="tsp-t-accent tsp-t-strong">Opus</mark>',
    );
  });
});

describe("范围映射穿越 Markdown 内联结构", () => {
  it("行内代码、链接标签、实体、中文和代理对之后的 from/to 都精确", () => {
    const source = '中文 `code` [链接](https://a.test/x "t") x &amp; y 😀 tail';
    const codeAt = source.indexOf("code");
    const linkAt = source.indexOf("链接");
    const entityAt = source.indexOf("&amp;");
    const afterAt = source.indexOf("tail");
    const out = renderWithMarks(source, [
      { t: "code", s: "code", from: codeAt, to: codeAt + 4 },
      { t: "链接", s: "link", from: linkAt, to: linkAt + 2 },
      { t: "&amp;", s: "ins", from: entityAt, to: entityAt + 5 },
      { t: "tail", s: "muted", from: afterAt, to: afterAt + 4 },
    ]);
    expect(out).toContain('<code class="md-code-inline"><mark data-class="tsp-t-code">code</mark></code>');
    expect(out).toContain('<a href="https://a.test/x"');
    expect(out).toContain('<mark data-class="tsp-t-link">链接</mark></a>');
    expect(out).toContain('<mark data-class="tsp-t-ins">&amp;</mark> y');
    expect(out).toContain('<mark data-class="tsp-t-muted">tail</mark>');
    expect(out).not.toContain("&amp;amp;");
  });

  it("代理对（emoji）前后和中文边界按 UTF-16 计数", () => {
    const source = "😀😀 世界 end";
    const secondEmoji = 2;
    const world = source.indexOf("世界");
    const end = source.indexOf("end");
    const out = renderWithMarks(source, [
      { t: "😀", s: "accent", from: secondEmoji, to: 4 },
      { t: "世界", s: "strong", from: world, to: world + 2 },
      { t: "end", s: "muted", from: end, to: end + 3 },
    ]);
    expect(out).toContain(
      '😀<mark data-class="tsp-t-accent">😀</mark> <mark data-class="tsp-t-strong">世界</mark> <mark data-class="tsp-t-muted">end</mark>',
    );
  });

  it("列表、引用、表格和第二个顶层的跨块偏移都对得上", () => {
    const source = [
      "- 项 @a",
      "- 项 @b",
      "",
      "> 引用 @c",
      "",
      "| 列 | 列 |",
      "| --- | --- |",
      "| `x` @d | a\\|b |",
      "",
      "最后 @z",
    ].join("\n");
    const at = (needle: string, from = 0) => source.indexOf(needle, from);
    const out = renderWithMarks(source, [
      { t: "@a", s: "accent", from: at("@a"), to: at("@a") + 2 },
      { t: "@b", s: "accent", from: at("@b"), to: at("@b") + 2 },
      { t: "@c", s: "accent", from: at("@c"), to: at("@c") + 2 },
      { t: "@d", s: "accent", from: at("@d"), to: at("@d") + 2 },
      { t: "a\\|b", s: "accent", from: at("a\\|b"), to: at("a\\|b") + 4 },
      { t: "@z", s: "accent", from: at("@z"), to: at("@z") + 2 },
    ]);
    expect(out.match(/<mark/g)).toHaveLength(6);
    expect(out).toContain('<mark data-class="tsp-t-accent">@a</mark>');
    expect(out).toContain('<mark data-class="tsp-t-accent">@b</mark>');
    expect(out).toContain('<mark data-class="tsp-t-accent">@c</mark>');
    expect(out).toContain('<mark data-class="tsp-t-accent">@d</mark>');
    expect(out).toContain('<mark data-class="tsp-t-accent">a|b</mark>');
    expect(out).toContain('<mark data-class="tsp-t-accent">@z</mark>');
  });

  it("行内代码去首尾空格/换行折叠，autolink 和裸网址之后的范围不偏移", () => {
    const source = "前 ` a ` 中 <https://a.test/x> 和 https://b.test/y 后";
    const a = source.indexOf(" a ");
    const afterAuto = source.indexOf(" 和 ");
    const afterBare = source.indexOf(" 后");
    const out = renderWithMarks(source, [
      { t: " a ", s: "code", from: a, to: a + 3 },
      { t: "和", s: "accent", from: afterAuto + 1, to: afterAuto + 2 },
      { t: "后", s: "strong", from: afterBare + 1, to: afterBare + 2 },
    ]);
    expect(out).toContain('<code class="md-code-inline"><mark data-class="tsp-t-code">a</mark></code>');
    expect(out).toContain('<mark data-class="tsp-t-accent">和</mark>');
    expect(out).toContain('<mark data-class="tsp-t-strong">后</mark>');
    expect(out).toContain('href="https://a.test/x"');
    expect(out).toContain('href="https://b.test/y"');
  });

  it("转义（含反斜杠自身）和实体整体映射到渲染字符，后面的范围不偏移", () => {
    const source = "\\* \\& \\\\ end";
    const out = renderWithMarks(source, [
      { t: "\\*", s: "ins", from: 0, to: 2 },
      { t: "\\&", s: "accent", from: 3, to: 5 },
      { t: "\\\\", s: "strong", from: 6, to: 8 },
      { t: "end", s: "muted", from: 9, to: 12 },
    ]);
    expect(out).toContain('<mark data-class="tsp-t-ins">*</mark>');
    expect(out).toContain('<mark data-class="tsp-t-accent">&amp;</mark>');
    expect(out).toContain('<mark data-class="tsp-t-strong">\\</mark>');
    expect(out).toContain('<mark data-class="tsp-t-muted">end</mark>');
  });

  it("键盘图标替换成键帽文字后，后面的 from/to 仍按原文 UTF-16 落到正确字符", () => {
    const raw = "\u{F12B7} foo";
    const at = raw.indexOf("foo");
    const out = renderWithMarks(raw, [{ t: "foo", s: "accent", from: at, to: at + 3 }]);
    expect(out).toContain("Esc ");
    expect(out).toContain('<mark data-class="tsp-t-accent">foo</mark>');
  });

  it("范围覆盖多个 inline token（粗体内的标签/代码里的字面）不会漏标", () => {
    const source = "前 **粗体** 后";
    const at = source.indexOf("粗体");
    const out = renderWithMarks(source, [{ t: "粗体", s: "strong", from: at, to: at + 2 }]);
    expect(out).toContain("<strong><mark");
    expect(out).toContain(">粗体</mark></strong>");
  });
});

it("引用定义行里的同名字面不会被当成顶层块位置，行首对齐后块偏移仍准确", () => {
  const source = "[x]: https://a.test/foo\n\nfoo\n\nfoo";
  const firstBlock = source.indexOf("\n\nfoo") + 2;
  const out = renderWithMarks(source, [{ t: "foo", s: "accent", from: firstBlock, to: firstBlock + 3 }]);
  expect(out.match(/<mark/g)).toHaveLength(1);
  expect(out).toContain('<mark data-class="tsp-t-accent">foo</mark>');
  expect(out).toContain("<p>foo</p>");
});

it("流式增量解析重建块偏移：旧范围只标原来那处，不会套到追加出来的重复引用", () => {
  const mark = { t: "#1", s: "accent", from: 2, to: 4 };
  let prev = null;
  for (const source of ["前 #1", "前 #1 和后", "前 #1 和后 #1"]) {
    const prepared = prepareMdText(source, [mark]);
    const resolved = resolveMarks(prepared.source, prepared.marks);
    const stable = stabilizeStreaming(prepared.source);
    prev = parseStreaming(prev, stable);
    const offsets = locateBlocks(stable, prev.blocks);
    const ctx: RenderContext = { openLink: () => {}, marks: resolved, renderMark: testMark, katex: null };
    const out = renderToStaticMarkup(
      h(
        Fragment,
        null,
        prev.blocks.map((block, index) => h("div", { key: index }, renderBlock(block, ctx, offsets[index]))),
      ),
    );
    expect(out.match(/<mark/g)).toHaveLength(1);
    expect(out).toContain('<mark data-class="tsp-t-accent">#1</mark>');
    expect(out.replace(/<[^>]+>/g, "")).toBe(source);
  }
});

describe("范围失效与字面回退", () => {
  it("只有缺 from/to 的标记才走字面回退", () => {
    const out = renderWithMarks("看 @src/a.ts 和 @src/a.ts", [{ t: "@src/a.ts", s: "accent" }]);
    expect(out.match(/<mark/g)).toHaveLength(2);
    expect(out).toContain(">@src/a.ts</mark>");
    // 给了范围但源文对不上：整条丢掉，不回退成字面匹配，正文完整。
    const stale = renderWithMarks("看 @src/a.ts 和 @src/a.ts", [{ t: "@src/a.ts", s: "accent", from: 0, to: 9 }]);
    expect(stale).not.toContain("<mark");
    expect(stale.replace(/<[^>]+>/g, "")).toBe("看 @src/a.ts 和 @src/a.ts");
  });

  it("流式追加后旧范围只对仍在原位置的文字生效，改了前缀就失效且不吞正文", () => {
    const mark = { t: "abc", s: "accent", from: 0, to: 3 };
    const appended = renderWithMarks("abcdef #1", [mark]);
    expect(appended).toContain('<mark data-class="tsp-t-accent">abc</mark>');
    expect(appended.replace(/<[^>]+>/g, "")).toBe("abcdef #1");
    const changed = renderWithMarks("XYZabc #1", [mark]);
    expect(changed).not.toContain("<mark");
    expect(changed.replace(/<[^>]+>/g, "")).toBe("XYZabc #1");
  });

  it("越界/倒序/只给一端/形状不对的范围都丢掉而不回落字面匹配", () => {
    const raw = [
      { t: "abc", s: "accent", from: 0, to: 99 },
      { t: "abc", s: "accent", from: 3, to: 1 },
      { t: "abc", s: "accent", from: 0 },
      { t: "abc", s: "accent", from: 0.5, to: 3 },
    ];
    // 形状不对的（只给一端 / 非整数 / 倒序）mdMarks 直接丢掉；越界的留到按源码再验。
    expect(mdMarks(raw)).toHaveLength(1);
    expect(prepareMdText("abc", raw).marks).toBeUndefined();
    const out = renderWithMarks("abc", raw);
    expect(out).not.toContain("<mark");
    expect(out.replace(/<[^>]+>/g, "")).toBe("abc");
  });
});

describe("mark 字段解析、链接分类和调用目标", () => {
  it("mdMarks 保留 fg/fx/href/status/hovercard/expansion；非法颜色/状态丢掉", () => {
    const hovercard = { k: "text", p: { text: "卡片" } };
    const marks = mdMarks([
      {
        t: "\uF03E #1",
        s: "accent strong statusLineModel",
        fg: "#ffb366",
        fx: "shimmer",
        href: "file:///tmp/a.png",
        status: "running",
        hovercard,
        expansion: "完整粘贴内容",
      },
      { t: "bad", s: "accent", fg: "url(javascript:alert(1))", status: "bogus", fx: "bogus" },
    ])!;
    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatchObject({
      t: "#1",
      className: "tsp-t-accent tsp-t-strong",
      fg: "#ffb366",
      fx: "shimmer",
      href: "file:///tmp/a.png",
      status: "running",
      hovercard,
      expansion: "完整粘贴内容",
    });
    expect(marks[1]).toEqual({ t: "bad", rawT: "bad", sourceT: "bad", className: "tsp-t-accent" });
  });

  it("href 分类只放行 http/https、本地文件路径和 fleet；危险协议和网络共享都不成链接", () => {
    expect(markHrefKind("https://example.com/a")).toBe("external");
    expect(markHrefKind("file:///tmp/a.png")).toBe("file");
    expect(markHrefKind("src/a.ts")).toBe("file");
    expect(markHrefKind("agent://agent-1")).toBe("fleet");
    expect(markHrefKind("job://bg_1")).toBe("fleet");
    expect(markHrefKind("proc://bg_1")).toBe("fleet");
    expect(markHrefKind("javascript:alert(1)")).toBe("none");
    expect(markHrefKind("data:text/html,<script>")).toBe("none");
    expect(markHrefKind("file://server/share/a")).toBe("none");
    expect(markHrefKind("//server/share/a")).toBe("none");
    expect(markHrefKind("#top")).toBe("none");
    expect(markHrefKind(undefined)).toBe("none");
    expect(fleetRefOfHref("agent://agent-1")).toEqual({ scheme: "agent", id: "agent-1" });
    expect(fleetRefOfHref("job://sleep-2")).toEqual({ scheme: "job", id: "sleep-2" });
    expect(fleetRefOfHref("proc://sleep-2")).toEqual({ scheme: "proc", id: "sleep-2" });
    expect(fleetRefOfHref("https://example.com")).toBeNull();
    expect(safeMarkColor("#ffb366")).toBe("#ffb366");
    expect(safeMarkColor("#abc")).toBe("#abc");
    expect(safeMarkColor("red")).toBeUndefined();
    expect(safeMarkColor("url(x)")).toBeUndefined();
  });

  it("splitMarks 的旧字面切分保持最长匹配和多次命中", () => {
    expect(
      splitMarks("@a/b", [
        { t: "@a", className: "short" },
        { t: "@a/b", className: "long" },
      ]),
    ).toEqual([{ text: "@a/b", className: "long" }]);
    expect(splitMarks("@src/a.ts@src/a.ts", [{ t: "@src/a.ts", className: "ref" }])).toEqual([
      { text: "@src/a.ts", className: "ref" },
      { text: "@src/a.ts", className: "ref" },
    ]);
  });
});
