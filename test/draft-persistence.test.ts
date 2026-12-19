// 草稿持久化的渲染侧纯函数（OMP-15）：结构转换 / 重启恢复、切换任务不互相覆盖、发送失败整份恢复和编号一致。
import { describe, expect, it } from "vitest";
import {
  appendDraft,
  buildSubmission,
  buildView,
  chipLabels,
  draftFromPersisted,
  EMPTY_DRAFT,
  insertFiles,
  insertImages,
  toPersistedDraft,
  type Draft,
  type DraftImage,
} from "../src/renderer/src/features/composer/composer-tokens.ts";
import {
  attachmentsOf,
  restoredDrafts,
  sameDraftAttachments,
} from "../src/renderer/src/features/composer/draft-persistence.ts";

const labels = chipLabels("lines", "chars");
const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
const image = (data = "AAAA", width = 10, height = 10): DraftImage => ({
  mimeType: "image/webp",
  data,
  width,
  height,
});
const file = (name: string, id = name, status?: "ok" | "missing" | "changed" | "unavailable") => ({
  id,
  name,
  size: 2048,
  ...(status !== undefined ? { status } : {}),
});

describe("结构化草稿往返（重启恢复）", () => {
  it("文字占位符、图片、文件状态、大段粘贴和编号关系都原样恢复，发送和芯片显示一致", () => {
    const draft: Draft = {
      text: "[Image #1, 10x10] [File #1, a.txt] [Paste #3, +12 lines] 尾巴 [Image #2, 8x6]",
      images: [image("AAAA", 10, 10), image("BBBB", 8, 6)],
      files: [file("a.txt", "id-a", "changed")],
      pastes: { 3: lines(12) },
      pasteCounter: 5,
    };
    const persisted = toPersistedDraft(draft);
    expect(persisted.pastes).toEqual({ "3": lines(12) });
    const restored = draftFromPersisted(persisted);
    expect(restored.text).toBe(draft.text);
    expect(restored.images).toEqual(draft.images);
    expect(restored.files).toEqual(draft.files);
    expect(restored.files[0]!.status).toBe("changed");
    expect(restored.pastes).toEqual(draft.pastes);
    expect(restored.pasteCounter).toBe(5);
    expect(buildSubmission(restored)).toEqual(buildSubmission(draft));
    expect(buildView(restored, labels)).toEqual(buildView(draft, labels));
  });

  it("占位符和附件对不上时清理：没引用的附件丢掉，编号补号，粘贴计数器不回退", () => {
    const restored = draftFromPersisted({
      text: "x [Image #2, 20x20] y",
      images: [image("one", 10, 10), image("two", 20, 20)],
      files: [file("orphan.txt")],
      pastes: { "1": lines(12), "4": lines(12) },
      pasteCounter: 7,
    });
    expect(restored.images.map((entry) => entry.data)).toEqual(["two"]);
    expect(restored.text).toBe("x [Image #1, 20x20] y");
    expect(restored.files).toEqual([]);
    expect(restored.pastes).toEqual({});
    expect(restored.pasteCounter).toBe(7);
  });
});

describe("切换任务", () => {
  it("启动恢复只填没被用户先改过的 key；不同任务各自独立，不互相覆盖", () => {
    const saved = {
      "task-a": toPersistedDraft({
        text: "[Image #1, 10x10] A",
        images: [image("AAAA")],
        files: [],
        pastes: {},
        pasteCounter: 0,
      }),
      "task-b": toPersistedDraft({ text: "磁盘上的 B", images: [], files: [], pastes: {}, pasteCounter: 0 }),
    };
    const typedB: Draft = { ...EMPTY_DRAFT, text: "用户在恢复前输入的 B" };
    const merged = restoredDrafts(saved, { "task-b": typedB }, new Set(["task-b"]));
    expect(merged["task-a"]).toMatchObject({ text: "[Image #1, 10x10] A" });
    expect(merged["task-a"]!.images).toHaveLength(1);
    expect(merged["task-b"]).toBe(typedB);
    expect(merged["task-c"]).toBeUndefined();

    // 改 task-a 的文字不碰附件引用；只有附件变了才需要重新发附件载荷。
    const withText: Draft = { ...merged["task-a"]!, text: "改字" };
    expect(sameDraftAttachments(merged["task-a"], withText)).toBe(true);
    expect(sameDraftAttachments(merged["task-a"], insertImages(merged["task-a"]!, [image("CCCC")], 0).draft)).toBe(
      false,
    );
    expect(attachmentsOf(withText)).toEqual({
      images: merged["task-a"]!.images,
      files: [],
      pastes: {},
      pasteCounter: 0,
    });
  });
});

describe("发送失败恢复", () => {
  it("整份草稿（文字、图片、文件、大段粘贴）接回空草稿后，发送结果和失败前一致", () => {
    const original: Draft = {
      text: "[Image #1, 10x10] 看 [File #1, a.txt] 和 [Paste #1, +12 lines]",
      images: [image("AAAA", 10, 10)],
      files: [file("a.txt", "id-a", "ok")],
      pastes: { 1: lines(12) },
      pasteCounter: 1,
    };
    const restored = appendDraft(EMPTY_DRAFT, original);
    expect(buildSubmission(restored)).toEqual(buildSubmission(original));
    expect(buildView(restored, labels)).toEqual(buildView(original, labels));
    expect(draftFromPersisted(toPersistedDraft(restored))).toEqual(restored);
  });

  it("接回已有草稿后面时编号顺延，附件和文件状态保留，发送内容包含两边", () => {
    const current: Draft = {
      ...EMPTY_DRAFT,
      text: "已有 [Image #1, 10x10]",
      images: [image("OLD")],
      pasteCounter: 1,
    };
    const failed: Draft = {
      text: "[Image #1, 8x6] [File #1, b.txt] [Paste #2, +12 lines]",
      images: [image("NEW", 8, 6)],
      files: [file("b.txt", "id-b", "missing")],
      pastes: { 2: lines(12) },
      pasteCounter: 2,
    };
    const restored = appendDraft(current, failed);
    expect(restored.text).toBe("已有 [Image #1, 10x10]\n\n[Image #2, 8x6] [File #1, b.txt] [Paste #3, +12 lines]");
    expect(restored.images.map((entry) => entry.data)).toEqual(["OLD", "NEW"]);
    expect(restored.files).toEqual([file("b.txt", "id-b", "missing")]);
    expect(restored.pastes).toEqual({ 3: lines(12) });
    expect(restored.pasteCounter).toBe(3);
    const submission = buildSubmission(restored);
    expect(submission.text).toContain("已有 [Image #1, 10x10]");
    expect(submission.text).toContain(lines(12));
    expect(submission.files.map((entry) => entry.id)).toEqual(["id-b"]);
    expect(buildView(restored, labels).text).toContain("#3");
  });

  it("插入图片 / 文件后编号和占位符保持对应，重新持久化再恢复不丢", () => {
    const withImage = insertImages(EMPTY_DRAFT, [image("AAAA", 8, 6)], 0).draft;
    const withFile = insertFiles(withImage, [file("a.txt")], withImage.text.length).draft;
    const restored = draftFromPersisted(toPersistedDraft(withFile));
    expect(restored.text).toBe(withFile.text);
    expect(buildSubmission(restored)).toEqual(buildSubmission(withFile));
  });
});
