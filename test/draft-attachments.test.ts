// 草稿附件持久化（OMP-15）：重启恢复、切换任务隔离、外部文件缺失 / 变化 / 不可访问、上限与写入失败、secret 落盘边界、归档 / 删除清理。
// 只写测试代码；验证留待统一阶段。
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ userData: "", failWriteFor: null as string | null }));

vi.mock("electron", () => ({ app: { getPath: () => hoisted.userData } }));
vi.mock("../src/main/tasks/atomic-write.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/main/tasks/atomic-write.ts")>();
  return {
    ...actual,
    writeFileAtomic: async (file: string, content: string, suffix: string, ops?: unknown) => {
      if (hoisted.failWriteFor !== null && file.includes(hoisted.failWriteFor)) throw new Error("simulated disk full");
      return actual.writeFileAtomic(file, content, suffix, ops as never);
    },
  };
});

async function loadModules() {
  const handlers = await import("../src/main/ipc/draft-handlers.ts");
  const files = await import("../src/main/files/composer-files.ts");
  const tokens = await import("../src/renderer/src/features/composer/composer-tokens.ts");
  return { ...handlers, ...files, ...tokens };
}

let mod = await loadModules();
let work = "";
let userData = "";

const attachmentFile = (key: string) =>
  path.join(userData, "draft-attachments", `${createHash("sha256").update(key).digest("hex")}.json`);
const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");
const image = (data = "AAAA", width = 10, height = 10) => ({
  mimeType: "image/webp" as const,
  data,
  width,
  height,
});

async function attach(name: string, content = "hello") {
  const filePath = path.join(work, name);
  await writeFile(filePath, content);
  const { files } = await mod.registerComposerFiles([filePath]);
  return { file: files[0]!, path: filePath };
}

interface DraftInput {
  text: string;
  images: ReturnType<typeof image>[];
  files: { id: string; name: string; size: number }[];
  pastes: Record<string, string>;
  pasteCounter: number;
}

async function saveDraft(key: string, draft: DraftInput) {
  await mod.draftHandlers.saveDraft(key, draft.text);
  return mod.draftHandlers.saveDraftAttachments(key, {
    images: draft.images,
    files: draft.files,
    pastes: draft.pastes,
    pasteCounter: draft.pasteCounter,
  });
}

beforeEach(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), "omp-draft-work-"));
  userData = await mkdtemp(path.join(os.tmpdir(), "omp-draft-user-"));
  hoisted.userData = userData;
  hoisted.failWriteFor = null;
  vi.resetModules();
  mod = await loadModules();
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true, maxRetries: 5 });
  await rm(userData, { recursive: true, force: true, maxRetries: 5 });
});

describe("重启后恢复完整草稿", () => {
  it("文字、图片、文件、大段粘贴、芯片位置和编号关系都恢复；发送结果和重启前一致", async () => {
    const { file, path: filePath } = await attach("报告 final.txt", "hello");
    const images = [image("AAAA", 10, 10), image("BBBB", 8, 6)];
    const pastes = { "2": lines(12) };
    const text =
      "看 [Image #1, 10x10] 和 [Image #2, 8x6] 以及 [File #1, 报告 final.txt]，再看 [Paste #2, +12 lines] 结尾";
    const draft = { text, images, files: [file], pastes, pasteCounter: 2 };
    const before = mod.buildSubmission(mod.draftFromPersisted(mod.toPersistedDraft(draft)));

    await saveDraft("task-restart", draft);

    // 文字在 drafts.json；图片 / 粘贴在单独的附件文件里；文件路径只在主进程。
    const draftsJson = await readFile(path.join(userData, "drafts.json"), "utf8");
    expect(draftsJson).toContain("task-restart");
    expect(draftsJson).toContain("报告 final.txt");
    expect(draftsJson).not.toContain("AAAA");
    const attachmentsJson = await readFile(attachmentFile("task-restart"), "utf8");
    expect(attachmentsJson).toContain("BBBB");
    expect(attachmentsJson).toContain("line 12");

    const statesBefore = await mod.draftHandlers.getDraftStates();
    expect(JSON.stringify(statesBefore)).not.toContain(filePath);
    expect(statesBefore["task-restart"]!.files).toEqual([
      { id: file.id, name: "报告 final.txt", size: 5, status: "ok" },
    ]);

    // 模拟应用重启：模块缓存（含主进程登记表、草稿缓存）全部清空，只留下磁盘文件。
    vi.resetModules();
    mod = await loadModules();
    const states = await mod.draftHandlers.getDraftStates();
    const restored = mod.draftFromPersisted(states["task-restart"]!);
    expect(restored.text).toBe(text);
    expect(restored.images).toEqual(images);
    expect(restored.files).toEqual([{ ...file, status: "ok" }]);
    expect(restored.pastes).toEqual({ 2: lines(12) });
    expect(restored.pasteCounter).toBe(2);
    expect(mod.buildSubmission(restored)).toEqual(before);
    expect(mod.buildView(restored, mod.chipLabels("lines", "chars"))).toEqual(
      mod.buildView(mod.draftFromPersisted(mod.toPersistedDraft(draft)), mod.chipLabels("lines", "chars")),
    );
    // 重启后主进程仍能用登记的文件 id 换回路径（路径不出主进程）。
    expect(await mod.resolveComposerFiles([file.id])).toEqual([filePath]);
  });

  it("旧的字符串草稿条目读入时迁移成结构化草稿", async () => {
    await writeFile(path.join(userData, "drafts.json"), JSON.stringify({ "task-old": "旧文字" }));
    vi.resetModules();
    mod = await loadModules();
    const states = await mod.draftHandlers.getDraftStates();
    expect(states["task-old"]).toEqual({
      text: "旧文字",
      images: [],
      files: [],
      pastes: {},
      pasteCounter: 0,
    });
    expect(await mod.draftHandlers.getDrafts()).toEqual({ "task-old": "旧文字" });
  });
});

describe("切换任务与清理", () => {
  it("不同任务的文字和附件互不串；归档 / 删除只清理对应任务的持久化附件", async () => {
    const first = await attach("a.txt", "aaa");
    const second = await attach("b.txt", "bbbb");
    await saveDraft("task-a", {
      text: "[Image #1, 10x10] [File #1, a.txt] [Paste #1, +12 lines]",
      images: [image("AAAA")],
      files: [first.file],
      pastes: { "1": lines(12) },
      pasteCounter: 1,
    });
    await saveDraft("task-b", {
      text: "[File #1, b.txt] 另一个任务",
      images: [],
      files: [second.file],
      pastes: {},
      pasteCounter: 0,
    });

    const states = await mod.draftHandlers.getDraftStates();
    expect(Object.keys(states).sort()).toEqual(["task-a", "task-b"]);
    expect(states["task-a"]!.images).toHaveLength(1);
    expect(states["task-b"]!.images).toHaveLength(0);
    expect(states["task-b"]!.text).toBe("[File #1, b.txt] 另一个任务");

    // 改 task-b 不影响 task-a 的附件文件。
    const beforeA = await readFile(attachmentFile("task-a"), "utf8");
    await saveDraft("task-b", {
      text: "改过的 task-b",
      images: [],
      files: [],
      pastes: {},
      pasteCounter: 0,
    });
    expect(await readFile(attachmentFile("task-a"), "utf8")).toBe(beforeA);
    await expect(stat(attachmentFile("task-b"))).rejects.toThrow();

    // 归档 / 删除任务走的清理路径：forgetDraft 删条目和对应附件文件，其他任务完整保留。
    await mod.forgetDraft("task-a");
    const after = await mod.draftHandlers.getDraftStates();
    expect(after["task-a"]).toBeUndefined();
    expect(after["task-b"]!.text).toBe("改过的 task-b");
    await expect(stat(attachmentFile("task-a"))).rejects.toThrow();
    expect((await mod.draftHandlers.getDrafts())["task-a"]).toBeUndefined();
  });
});

describe("外部文件恢复状态", () => {
  it("已删除、已变化、不可访问都明确标出，不静默替换；发送时同样拒绝", async () => {
    const { file, path: filePath } = await attach("数据.csv", "a,b\n1,2\n");
    await saveDraft("task-file", {
      text: "[File #1, 数据.csv] 看这个",
      images: [],
      files: [file],
      pastes: {},
      pasteCounter: 0,
    });

    expect((await mod.draftHandlers.getDraftStates())["task-file"]!.files[0]!.status).toBe("ok");

    // 变化：大小 / mtime 变了。
    await writeFile(filePath, "a,b\n1,2\n3,4\n");
    const changed = await mod.draftHandlers.getDraftStates();
    expect(changed["task-file"]!.files[0]!.status).toBe("changed");
    expect(JSON.stringify(changed)).not.toContain(filePath);
    await expect(mod.resolveComposerFiles([file.id])).rejects.toThrow(/changed/);

    // 删除。
    await rm(filePath);
    const missing = await mod.draftHandlers.getDraftStates();
    expect(missing["task-file"]!.files[0]!.status).toBe("missing");
    await expect(mod.resolveComposerFiles([file.id])).rejects.toThrow(/gone/);

    // 不可访问 / 路径不合法：恢复时直接标 unavailable，不登记。
    expect(await mod.inspectComposerFile("relative/not-absolute.txt", { size: 1, mtimeMs: 1 })).toBe("unavailable");
    const unavailable = await mod.restoreComposerFile({
      id: "bad-path",
      path: "relative/not-absolute.txt",
      name: "bad.txt",
      size: 1,
      snapshot: { size: 1, mtimeMs: 1 },
    });
    expect(unavailable).toBe("unavailable");
  });
});

describe("附件上限与写入失败", () => {
  it("图片 / 粘贴超限时裁掉超限附件并返回警告，文字仍然保存", async () => {
    const images = Array.from({ length: 9 }, (_, index) => image(`IMG${index}`, 10, 10));
    const pastes = Object.fromEntries(
      Array.from({ length: 51 }, (_, index) => [String(index + 1), lines(12) + `\n#${index + 1}`]),
    );
    const result = await saveDraft("task-limit", {
      text: "文字不能丢 [Image #1, 10x10] [Paste #1, +12 lines]",
      images,
      files: [],
      pastes,
      pasteCounter: 51,
    });
    expect(result.warnings).toEqual(expect.arrayContaining(["images", "pastes"]));
    const state = (await mod.draftHandlers.getDraftStates())["task-limit"]!;
    expect(state.text).toBe("文字不能丢 [Image #1, 10x10] [Paste #1, +12 lines]");
    expect(state.images).toHaveLength(8);
    expect(Object.keys(state.pastes)).toHaveLength(50);
    expect(state.pasteCounter).toBe(51);
  });

  it("未知文件 id 不落盘路径并返回 files 警告，文字仍保存", async () => {
    const result = await saveDraft("task-unknown-file", {
      text: "文字还在 [File #1, forged.txt]",
      images: [],
      files: [{ id: "forged-id", name: "forged.txt", size: 1 }],
      pastes: {},
      pasteCounter: 0,
    });
    expect(result.warnings).toContain("files");
    const state = (await mod.draftHandlers.getDraftStates())["task-unknown-file"]!;
    expect(state.text).toBe("文字还在 [File #1, forged.txt]");
    expect(state.files).toEqual([]);
  });

  it("文字超限 reject 时旧的落盘文字不被覆盖；写盘失败只 reject，不破坏已有文字", async () => {
    await mod.draftHandlers.saveDraft("task-safe", "已经存好的文字");
    await expect(mod.draftHandlers.saveDraft("task-safe", "x".repeat(200_001))).rejects.toThrow(/200000/);
    expect((await mod.draftHandlers.getDraftStates())["task-safe"]!.text).toBe("已经存好的文字");

    // 附件写入失败：文字仍能保存；内存缓存里的旧文字不被半截写入覆盖。
    hoisted.failWriteFor = "draft-attachments";
    await expect(
      mod.draftHandlers.saveDraftAttachments("task-safe", {
        images: [image("AAAA")],
        files: [],
        pastes: {},
        pasteCounter: 0,
      }),
    ).rejects.toThrow(/simulated disk full/);
    await mod.draftHandlers.saveDraft("task-safe", "附件失败后文字还在");
    expect((await mod.draftHandlers.getDraftStates())["task-safe"]!.text).toBe("附件失败后文字还在");

    // 文字写入失败：主进程缓存的旧文字保持不变，下一次正常保存仍能写进去。
    hoisted.failWriteFor = "drafts.json";
    await expect(mod.draftHandlers.saveDraft("task-safe", "这次写不进去")).rejects.toThrow(/simulated disk full/);
    expect((await mod.draftHandlers.getDraftStates())["task-safe"]!.text).toBe("附件失败后文字还在");
    hoisted.failWriteFor = null;
    await mod.draftHandlers.saveDraft("task-safe", "恢复后写进去");
    expect((await mod.draftHandlers.getDraftStates())["task-safe"]!.text).toBe("恢复后写进去");
  });
});

describe("secret 落盘边界（依赖 OMP-7）", () => {
  const SECRET = "sk-proj-draft15a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0";

  it("文字和大段粘贴里的凭据候选都打码，不新增明文副本；普通内容原样；清空时删附件文件", async () => {
    const { SECRET_REDACTED } = await import("../src/shared/tsp/secret-paste.ts");
    await saveDraft("task-secret", {
      text: `Use ${SECRET} now [Paste #1, +12 lines]`,
      images: [image("AAAA")],
      files: [],
      pastes: { "1": `${lines(12)}\n${SECRET}` },
      pasteCounter: 1,
    });
    const diskDrafts = await readFile(path.join(userData, "drafts.json"), "utf8");
    const diskAttachments = await readFile(attachmentFile("task-secret"), "utf8");
    for (const disk of [diskDrafts, diskAttachments]) {
      expect(disk).not.toContain(SECRET);
      expect(disk).toContain(SECRET_REDACTED);
    }
    const state = (await mod.draftHandlers.getDraftStates())["task-secret"]!;
    expect(state.text).toBe(`Use ${SECRET_REDACTED} now [Paste #1, +12 lines]`);
    expect(state.pastes["1"]!).toContain(SECRET_REDACTED);
    expect(state.pastes["1"]!).toContain("line 12");
    expect(state.images).toEqual([image("AAAA")]);

    await mod.draftHandlers.saveDraft("task-secret", "");
    expect((await mod.draftHandlers.getDraftStates())["task-secret"]).toBeUndefined();
    await expect(stat(attachmentFile("task-secret"))).rejects.toThrow();
  });
});
