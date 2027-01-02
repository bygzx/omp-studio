// 共享编辑器 role 谓词（B2）：omp.editor / omp.editor.btw / omp.editor.btw-ask 都算普通可输入卡片，
// omp.editor.ask* 提问审批门与 omp.editor.bash 不算。点击旁路卡 btw-reply 后（fixtures/tsp/btw-19-9.jsonl）
// 输入框仍能被 findComposerEditor / findMessageTarget 找到。
import { describe, expect, it } from "vitest";
import { applyMessage, createDocument, type TspDocMessage, type TspDocument } from "../src/shared/tsp/document.ts";
import { isComposerEditorRole, findComposerCard } from "../src/shared/tsp/composer-state.ts";
import { findMessageTarget } from "../src/shared/tsp/gate.ts";
import { composerEditorState } from "../src/shared/tsp/secret-paste.ts";
import { findComposerEditor } from "../src/shared/tsp/session-tree.ts";
import { loadTspFixture, tspDocMessages } from "./tsp-fixtures.ts";

const frame = (s: number, ops: unknown[]): TspDocMessage =>
  ({ verb: "f", body: { sf: "s:1", s, ops } }) as TspDocMessage;

function dockDoc(cardRole: string, editorSendable = true): TspDocument {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline" } });
  applyMessage(
    doc,
    frame(1, [
      ["add", "main", "s:1", null, { id: "main", k: "col" }],
      ["add", "dock", "s:1", null, { id: "dock", k: "col" }],
      [
        "add",
        "dock/composer",
        "dock",
        null,
        {
          id: "dock/composer",
          k: "col",
          p: { role: cardRole },
          c: [
            {
              id: "dock/composer/line",
              k: "row",
              c: [{ id: "dock/composer/line/input", k: "editor", p: { sendable: editorSendable, text: "" } }],
            },
          ],
        },
      ],
    ]),
  );
  return doc;
}

describe("isComposerEditorRole", () => {
  it("接受普通编辑器态 omp.editor / omp.editor.btw / omp.editor.btw-ask", () => {
    for (const role of ["omp.editor", "omp.editor.btw", "omp.editor.btw-ask"])
      expect(isComposerEditorRole(role), role).toBe(true);
  });

  it("明确排除提问审批门与 bash 输入模式", () => {
    for (const role of [
      "omp.editor.ask",
      "omp.editor.ask.approval",
      "omp.editor.ask.hidden",
      "omp.editor.bash",
      "omp.btw.composer",
      "",
      null,
      undefined,
    ])
      expect(isComposerEditorRole(role), String(role)).toBe(false);
  });
});

describe("四处编辑器查找使用同一谓词", () => {
  it.each(["omp.editor", "omp.editor.btw", "omp.editor.btw-ask"])(
    "%s：findComposerCard / findComposerEditor / findMessageTarget 都能找到",
    (role) => {
      const doc = dockDoc(role);
      expect(findComposerCard(doc)?.card.id).toBe("dock/composer");
      expect(findComposerEditor(doc)).toEqual({ sf: "s:1", id: "dock/composer/line/input", text: "" });
      expect(findMessageTarget(doc)).toEqual({
        kind: "ready",
        sf: "s:1",
        id: "dock/composer/line/input",
        approval: false,
      });
      expect(composerEditorState(doc)).toEqual({
        sf: "s:1",
        id: "dock/composer/line/input",
        text: "",
        decor: [],
      });
    },
  );

  it.each(["omp.editor.ask", "omp.editor.ask.approval", "omp.editor.ask.hidden", "omp.editor.bash"])(
    "%s：不当作普通输入框（不会误判 ready）",
    (role) => {
      const doc = dockDoc(role);
      expect(findComposerCard(doc)).toBeNull();
      expect(findComposerEditor(doc)).toBeNull();
      expect(composerEditorState(doc)).toBeNull();
      expect(findMessageTarget(doc).kind).not.toBe("ready");
    },
  );
});

describe("btw-19-9.jsonl：点击 aside 卡的 btw-reply 后编辑器仍可被找到（非 pending）", () => {
  const messages = tspDocMessages(loadTspFixture("btw-19-9"));
  const doc = createDocument();
  let beforeReply: { role: string | null; target: ReturnType<typeof findMessageTarget> } | null = null;
  let afterReply: {
    role: string | null;
    editor: ReturnType<typeof findComposerEditor>;
    target: ReturnType<typeof findMessageTarget>;
    state: ReturnType<typeof composerEditorState>;
  } | null = null;
  for (const { message } of messages) {
    applyMessage(doc, message);
    const role = findComposerCard(doc)?.card.p["role"] as string | null;
    if (role === "omp.editor.btw") {
      afterReply = {
        role,
        editor: findComposerEditor(doc),
        target: findMessageTarget(doc),
        state: composerEditorState(doc),
      };
      break;
    }
    beforeReply = { role: role ?? null, target: findMessageTarget(doc) };
  }

  it("btw-reply 之前是普通 omp.editor；btw-reply 之后卡片 role 变成 omp.editor.btw 且仍非 pending", () => {
    expect(beforeReply?.role).toBe("omp.editor");
    expect(beforeReply?.target).toEqual({
      kind: "ready",
      sf: "s:1",
      id: "dock/composer/composer/line/input",
      approval: false,
    });
    expect(afterReply?.role).toBe("omp.editor.btw");
    expect(afterReply?.editor).toEqual({
      sf: "s:1",
      id: "dock/composer/composer/line/input",
      text: "",
    });
    expect(afterReply?.target).toEqual({
      kind: "ready",
      sf: "s:1",
      id: "dock/composer/composer/line/input",
      approval: false,
    });
    expect(afterReply?.state).toMatchObject({ sf: "s:1", id: "dock/composer/composer/line/input", text: "" });
  });

  it("aside 卡节点不隐藏且不被 findBtwNotes / findBtwView 当作旧便签/弹窗", () => {
    expect([...doc.surfaces.get("s:1")!.nodes.values()].some((node) => node.p["role"] === "omp.btw.aside")).toBe(true);
    expect(findMessageTarget(doc).kind).toBe("ready");
  });
});
