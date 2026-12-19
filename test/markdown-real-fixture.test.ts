// OMP-11：真实 omp 19.8.0 助手回答 fixture（fixtures/tsp/markdown-blocks-19-8.jsonl，隔离 HOME + 本地假 OpenAI 兼容 provider
// 录制，不调真实模型）经现有 Markdown 解析/渲染管线，验证全部富文本块和 path:line 引用。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./markdown-static.ts";
import { loadTspFixture } from "./tsp-fixtures.ts";
import { isRecord } from "../src/shared/type-guards.ts";
import type { RenderContext } from "../src/renderer/src/markdown/render.ts";
import { blockTokens, parseBlocks } from "../src/renderer/src/markdown/parse.ts";
import { directiveInfo, type DirectiveKind } from "../src/renderer/src/markdown/directives.ts";

/** 从真实录制的 TSP 帧里取出 omp.assistant 节点的 md 原文。 */
function assistantMarkdown(): string {
  for (const line of loadTspFixture("markdown-blocks-19-8")) {
    if (line.dir !== "out" || line.verb !== "f" || !isRecord(line.body)) continue;
    const ops = line.body["ops"];
    if (!Array.isArray(ops)) continue;
    for (const op of ops) {
      if (!Array.isArray(op) || op[0] !== "add" || !isRecord(op[4])) continue;
      const node = op[4];
      if (!isRecord(node["p"]) || node["p"]["role"] !== "omp.assistant") continue;
      const children = node["c"];
      if (!Array.isArray(children)) continue;
      const md = children.find((child) => isRecord(child) && child["k"] === "md");
      if (isRecord(md) && isRecord(md["p"]) && typeof md["p"]["text"] === "string") return md["p"]["text"];
    }
  }
  throw new Error("markdown-blocks-19-8 has no omp.assistant md frame");
}

const ctx = (openFile?: (href: string) => void): RenderContext => ({
  openLink: () => {},
  ...(openFile === undefined ? {} : { openFile }),
});

describe("真实 omp 19.8.0 助手 md fixture（markdown-blocks-19-8）", () => {
  const source = assistantMarkdown();

  it("fixture 保留助手 md 原文、全部代表性富文本块和位置引用", () => {
    expect(source).toContain("Here is a review of the markdown probe.");
    for (const opener of [
      ":::warning Careful",
      ":::details Implementation notes",
      ":::tabs",
      ":::columns",
      ":::cards",
      ":::steps",
      ":::stats",
      ":::tree",
    ]) {
      expect(source).toContain(opener);
    }
    expect(source).toContain("`src/demo.ts:3:2`");
    expect(source).toContain("src/demo.ts:4-5");
    expect(source).toContain("[INFERENCE]");
    expect(source).not.toMatch(/<script|onerror=/i);
  });

  it("经过现有 Markdown 管线解析出所有富文本块类型", () => {
    const kinds = new Set<DirectiveKind>();
    for (const block of parseBlocks(source)) {
      for (const token of blockTokens(block)) {
        const info = directiveInfo(token);
        if (info) kinds.add(info.kind);
      }
    }
    expect([...kinds].sort()).toEqual(
      ["callout", "card", "cards", "column", "columns", "fold", "stats", "steps", "tab", "tabs", "tree"].sort(),
    );
  });

  it("渲染出预期结构和可点位置，无原始 HTML 注入", () => {
    const opened: string[] = [];
    const html = renderToStaticMarkup(
      renderMarkdown(
        source,
        ctx((href) => opened.push(href)),
      ),
    );
    expect(html).toContain('class="md-callout"');
    expect(html).toContain('data-tone="warning"');
    expect(html).toContain("Careful");
    expect(html).toContain('class="md-fold"');
    expect(html).toContain('data-open="false"');
    expect(html).toContain("Implementation notes");
    expect(html).toContain("<strong>full-document</strong>");
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    expect(html).toContain("Overview");
    expect(html).toContain("Details");
    expect(html.match(/class="md-column"/g)).toHaveLength(2);
    expect(html).toContain("Before");
    expect(html).toContain("After");
    expect(html.match(/class="md-card"/g)).toHaveLength(2);
    expect(html).toContain("Option A");
    expect(html).toContain("Option B");
    expect(html.match(/class="md-step"/g)).toHaveLength(3);
    expect(html.match(/data-status="done"/g)).toHaveLength(2);
    expect(html.match(/data-status="failed"/g)).toHaveLength(1);
    expect(html).toContain("(−95%)");
    expect(html).toContain("682");
    expect(html).toContain("tests passing");
    expect(html).toContain("md-tree-dir");
    expect(html).toContain("src/");
    expect(html).toContain('class="md-tag"');
    expect(html).toContain(">inference<");
    expect(html.match(/data-location="src\/demo\.ts:3:2"/g)).toHaveLength(2);
    expect(html.match(/data-location="src\/demo\.ts:4-5"/g)).toHaveLength(2);
    expect(html).not.toMatch(/<script|onerror=/i);
    expect(opened).toEqual([]);
  });
});
