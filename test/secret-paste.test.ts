// secret 粘贴保护的纯逻辑：候选路由、落盘打码、omp secret 确认框解析、decor secret 原子识别。
import { describe, expect, it } from "vitest";
import { applyMessage, createDocument, type TspDocument } from "../src/shared/tsp/document.ts";
import {
  composerEditorState,
  editorHasSecretAtoms,
  findSecretPastePrompt,
  mayContainSecret,
  pasteKeys,
  redactSecretCandidates,
  SECRET_REDACTED,
  secretCandidateSpans,
} from "../src/shared/tsp/secret-paste.ts";
import { EMPTY_DRAFT, historyText, persistedText } from "../src/renderer/src/features/composer/composer-tokens.ts";
import { loadTspFixture, tspDocMessages } from "./tsp-fixtures.ts";

const SECRET = "sk-fake-probe-19-8-0123456789abcdefghijklmnopqrstuv";

describe("凭据候选路由（只选路由，权威检测仍在 omp）", () => {
  it("识别常见凭据形状和 URL 密码；普通中英文 / 代码路径不触发", () => {
    for (const text of [
      SECRET,
      `Use ${SECRET} here`,
      "AKIAIOSFODNN7EXAMPLE",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345",
      "postgres://app:pmovmskb128-public@primary",
      "-----BEGIN PRIVATE KEY-----\nMIIBVQ==\n-----END PRIVATE KEY-----",
      "Zq8vJp2LmN4rSt6Wx9Yb",
    ]) {
      expect(mayContainSecret(text), text).toBe(true);
    }
    for (const text of [
      "Run the approval probe command.",
      "用 bash 运行测试并检查结果",
      "Describe the color of this image in one short sentence. [Image #1, 64x64] ",
      "/modelpreset list",
      "src/main/tasks/tsp-runner.ts",
    ]) {
      expect(mayContainSecret(text), text).toBe(false);
    }
  });

  it("URL 密码只取密码段，打码不破坏之外的文字；普通文本原样返回", () => {
    const text = "connect postgres://app:pmovmskb128-public@primary now";
    expect(secretCandidateSpans(text)[0]).toMatchObject({ value: "pmovmskb128-public" });
    expect(redactSecretCandidates(text)).toBe(`connect postgres://app:${SECRET_REDACTED}@primary now`);
    expect(redactSecretCandidates("普通文字")).toBe("普通文字");
  });

  it("括号粘贴按键用 omp 的 bracketed paste 序列", () => {
    expect(pasteKeys("a\nb")).toBe("\x1b[200~a\nb\x1b[201~");
  });
});

describe("草稿 / 历史里的明文边界", () => {
  it("草稿落盘把候选凭据打码，内存里的历史文本仍是可选的原文（普通文字不打码）", () => {
    const draft = { ...EMPTY_DRAFT, text: `Use ${SECRET} please` };
    expect(persistedText(draft, 200_000)).toBe(`Use ${SECRET_REDACTED} please`);
    expect(persistedText(draft, 200_000)).not.toContain(SECRET);
    expect(historyText(draft)).toBe(`Use ${SECRET} please`);
    expect(persistedText({ ...EMPTY_DRAFT, text: "普通文字" }, 200_000)).toBe("普通文字");
  });
});

function replayUntilPrompt(): TspDocument {
  const lines = loadTspFixture("secret-19-8");
  const doc = createDocument();
  for (const { message } of tspDocMessages(lines)) {
    applyMessage(doc, message);
    if (findSecretPastePrompt(doc) !== null) break;
  }
  return doc;
}

describe("omp secret 粘贴确认框（fixtures/tsp/secret-19-8.jsonl 的真实帧）", () => {
  it("解析标题、遮掩后的首尾、字段、Not a secret 选项和确认按钮；不含明文", () => {
    const doc = replayUntilPrompt();
    const prompt = findSecretPastePrompt(doc);
    expect(prompt).not.toBeNull();
    expect(prompt!.title).toContain("Secret detected");
    expect(prompt!.head).toBe("sk-fake-");
    expect(prompt!.tail).toBe("stuv");
    expect(prompt!.facts).toContain("Credential · 51 chars");
    expect(prompt!.inputId).toContain("/field/name");
    expect(prompt!.listId).toContain("/list");
    expect(prompt!.plainItemId).toContain("/plain");
    expect(prompt!.confirmId).toContain("/actions/confirm");
    expect(JSON.stringify(prompt)).not.toContain(SECRET);
  });

  it("确认后输入框留下 secret atom（decor.richAtom），对话框消失；编辑器文字不含明文", () => {
    const doc = replayUntilPrompt();
    const lines = loadTspFixture("secret-19-8");
    for (const { message } of tspDocMessages(lines)) {
      applyMessage(doc, message);
    }
    expect(findSecretPastePrompt(doc)).toBeNull();
    expect(editorHasSecretAtoms(doc)).toBe(true);
    const editor = composerEditorState(doc);
    expect(editor).not.toBeNull();
    expect(editor!.text).not.toContain(SECRET);
    expect(JSON.stringify(editor!.decor)).toContain('"type":"secret"');
  });
});
