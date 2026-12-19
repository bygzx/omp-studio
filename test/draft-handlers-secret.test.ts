// drafts.json 的落盘边界：凭据候选片段不写明文；普通文字原样保存、删除、恢复。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({ userData: "" }));
vi.mock("electron", () => ({ app: { getPath: () => hoisted.userData } }));

const { draftHandlers } = await import("../src/main/ipc/draft-handlers.ts");
const { SECRET_REDACTED } = await import("../src/shared/tsp/secret-paste.ts");

const SECRET = "sk-fake-draft-19-8-0123456789abcdefghijklmnopqrstuv";

describe("drafts.json 的 secret 边界", () => {
  beforeAll(async () => {
    hoisted.userData = await mkdtemp(path.join(os.tmpdir(), "omp-studio-draft-secret-"));
  });
  afterAll(async () => {
    await rm(hoisted.userData, { recursive: true, force: true, maxRetries: 5 });
  });

  it("保存含凭据的草稿时落盘为占位符；普通草稿原样保存；清空后删除条目", async () => {
    await draftHandlers.saveDraft("task-secret", `Use ${SECRET} now`);
    const disk = await readFile(path.join(hoisted.userData, "drafts.json"), "utf8");
    expect(disk).not.toContain(SECRET);
    expect(disk).toContain(SECRET_REDACTED);
    expect((await draftHandlers.getDrafts())["task-secret"]).toBe(`Use ${SECRET_REDACTED} now`);

    await draftHandlers.saveDraft("task-plain", "普通草稿");
    expect((await draftHandlers.getDrafts())["task-plain"]).toBe("普通草稿");

    await draftHandlers.saveDraft("task-secret", "");
    expect((await draftHandlers.getDrafts())["task-secret"]).toBeUndefined();
    expect(await readFile(path.join(hoisted.userData, "drafts.json"), "utf8")).not.toContain(SECRET);
  });
});
