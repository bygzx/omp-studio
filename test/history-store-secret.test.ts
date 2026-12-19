// 输入历史落盘边界：secret 候选先记占位符，omp 确认成“按普通文字”后换成原文；InputHistoryStore.replace 同步替换文件里的那一条。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InputHistoryStore } from "../src/main/tasks/input-history-store.ts";
import { redactSecretCandidates } from "../src/shared/tsp/secret-paste.ts";

const SECRET = "sk-fake-history-19-8-0123456789abcdefghijklmnopqrstuv";

describe("input-history.json 的 secret 边界", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "omp-history-secret-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("InputHistoryStore.replace：把最近一条候选占位换成普通文字；找不到不动", async () => {
    const file = path.join(dir, "input-history.json");
    const store = new InputHistoryStore(file);
    const plain = `Use ${SECRET} please`;
    const redacted = redactSecretCandidates(plain);
    expect(redacted).not.toContain(SECRET);
    await store.record("p1", redacted);
    await store.record("p1", "ordinary message");
    await store.replace("p1", redacted, plain);
    expect(await store.get("p1")).toEqual([plain, "ordinary message"]);
    expect(await readFile(file, "utf8")).toContain(SECRET);
    await store.replace("p1", "missing", "changed");
    expect(await store.get("p1")).toEqual([plain, "ordinary message"]);
    // 重新打开文件读到同一份。
    expect(await new InputHistoryStore(file).get("p1")).toEqual([plain, "ordinary message"]);
  });
});
