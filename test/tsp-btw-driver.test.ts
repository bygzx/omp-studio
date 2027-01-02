// TSP 任务的旁路提问控制器（src/main/tasks/tsp-btw.ts）路线 B：不再等 note/view、不再驱动 btwHistory 弹窗追问链。
// 覆盖：发 /btw 后短轮询磁盘拿真 id（拿不到给临时 id 不报假超时）、追问走原生 aside 卡 btw-reply + omp.editor.btw 输入框、
// 取消向回答中的 aside 卡发 btw-stop、yieldToMain 直接 resolve、reset 标 interrupted、磁盘历史读写。
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isBtwRunning, type BtwHistoryRecord, type BtwUiEvent } from "../src/shared/btw.ts";
import { applyMessage, createDocument, type TspDocument } from "../src/shared/tsp/document.ts";
import { findBtwNotes, findBtwView } from "../src/shared/tsp/btw.ts";
import type { TspEvent } from "../src/shared/tsp/tsp.generated.ts";
import { BTW_STILL_RUNNING, TspBtw, type BtwHost } from "../src/main/tasks/tsp-btw.ts";
import { loadTspFixture, tspDocMessages } from "./tsp-fixtures.ts";

let scratch: string;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-btw-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

class TestHost implements BtwHost {
  readonly doc: TspDocument;
  readonly sent: Record<string, unknown>[] = [];
  readonly driving: boolean[] = [];
  readonly emitted: BtwUiEvent[] = [];
  sessionFilePath: string | null = null;
  /** 收到事件时调用（测试在这里写磁盘 / 切输入框 role）。 */
  onSend: (event: TspEvent) => void = () => {};
  btw!: TspBtw;

  constructor(doc: TspDocument = createDocument()) {
    this.doc = doc;
  }

  document(): TspDocument {
    return this.doc;
  }

  sendEvent(event: TspEvent): void {
    this.sent.push(event as unknown as Record<string, unknown>);
    this.onSend(event);
  }

  awaitDocument<T>(check: (document: TspDocument) => T | null, _timeoutMs: number, message: string): Promise<T> {
    const value = check(this.doc);
    return value === null ? Promise.reject(new Error(message)) : Promise.resolve(value);
  }

  composer(): Promise<{ sf: string; id: string }> {
    return Promise.resolve({ sf: "s:1", id: "dock/composer/composer/line/input" });
  }

  exclusive<T>(job: () => Promise<T>): Promise<T> {
    return job();
  }

  sessionFile(): string | null {
    return this.sessionFilePath;
  }

  emit(event: BtwUiEvent): void {
    this.emitted.push(event);
  }

  setDriving(on: boolean): void {
    this.driving.push(on);
  }
}

const ids = { pong: "15af3d5a2937f9fd", ping: "15af3d67d7b7f9ff" } as const;

function baseDoc(): TspDocument {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline" } });
  applyMessage(doc, {
    verb: "f",
    body: {
      sf: "s:1",
      s: 1,
      ops: [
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
            c: [
              {
                id: "dock/composer/composer",
                k: "col",
                p: { role: "omp.editor" },
                c: [
                  {
                    id: "dock/composer/composer/line",
                    k: "row",
                    c: [
                      {
                        id: "dock/composer/composer/line/input",
                        k: "editor",
                        p: { sendable: true, text: "" },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      ],
    },
  });
  return doc;
}

function asideFixtureDoc(): TspDocument {
  const doc = createDocument();
  for (const { message } of tspDocMessages(loadTspFixture("btw-19-9"))) {
    applyMessage(doc, message);
    // 停在 btw-reply 之前（aside 卡已出现、composer 还是 omp.editor）。
    if (doc.surfaces.get("s:1")?.nodes.has("main/1")) break;
  }
  return doc;
}

async function writeEntry(dir: string, record: Partial<BtwHistoryRecord> & { id: string }): Promise<void> {
  const history = path.join(dir, "btw-history");
  await mkdir(history, { recursive: true });
  const now = Date.now();
  await writeFile(
    path.join(history, `entry-${record.id}.json`),
    JSON.stringify({
      question: "q",
      answer: "",
      status: "running",
      createdAt: now,
      updatedAt: now,
      leafId: "leaf",
      ...record,
    }),
  );
}

describe("TspBtw · 路线 B（不再等 note/view 8s 假超时）", () => {
  it("发起新话题：发 /btw <问题> 后短轮询磁盘拿真 id，records / 事件同步；不再驱动弹窗", async () => {
    const host = new TestHost(baseDoc());
    const dir = path.join(scratch, "ask");
    host.sessionFilePath = `${dir}.jsonl`;
    host.btw = new TspBtw(host);
    host.onSend = (event) => {
      if (event.ev !== "send" || !("text" in event) || event.text !== "/btw Reply with exactly the word: pong") return;
      const history = path.join(dir, "btw-history");
      mkdirSync(history, { recursive: true });
      const now = Date.now();
      writeFileSync(
        path.join(history, `entry-${ids.pong}.json`),
        JSON.stringify({
          question: "Reply with exactly the word: pong",
          answer: "pong",
          status: "complete",
          createdAt: now,
          updatedAt: now,
          id: ids.pong,
          leafId: "leaf",
        }),
      );
    };

    expect(await host.btw.ask("Reply with exactly the word: pong", undefined)).toBe(ids.pong);
    expect(host.sent).toEqual([
      {
        ev: "send",
        sf: "s:1",
        id: "dock/composer/composer/line/input",
        text: "/btw Reply with exactly the word: pong",
      },
    ]);
    expect(host.driving).toEqual([true, false]);
    expect(host.btw.records[0]).toMatchObject({ id: ids.pong, answer: "pong", status: "complete" });
    expect(host.emitted.some((event) => event.type === "records")).toBe(true);
  });

  it("没有会话文件 / 磁盘记录没落下来：返回临时 id，不抛 omp did not open the side question", async () => {
    const host = new TestHost(baseDoc());
    host.btw = new TspBtw(host);
    const id = await host.btw.ask("Reply with exactly the word: pong", undefined);
    expect(id).toMatch(/^live:\d+$/);
    expect(host.sent).toEqual([
      {
        ev: "send",
        sf: "s:1",
        id: "dock/composer/composer/line/input",
        text: "/btw Reply with exactly the word: pong",
      },
    ]);
    expect(host.btw.records).toEqual([]);
  });

  it("本地拒绝：空问题、不认识的话题、已有一问在跑", async () => {
    const host = new TestHost(baseDoc());
    const dir = path.join(scratch, "reject");
    host.sessionFilePath = `${dir}.jsonl`;
    await writeEntry(dir, { id: ids.pong, question: "running", status: "running" });
    host.btw = new TspBtw(host);
    await expect(host.btw.ask("   ", undefined)).rejects.toThrow("btw requires a non-empty question");
    await expect(host.btw.ask("hi", "nope")).rejects.toThrow("Unknown /btw topic: nope");
    await expect(host.btw.ask("another", undefined)).rejects.toThrow(BTW_STILL_RUNNING);
    expect(host.sent).toEqual([]);
  });

  it("追问（recordId）：点原生 aside 卡的 btw-reply 图标，再往 omp.editor.btw 的编辑器子节点发 send", async () => {
    const host = new TestHost(asideFixtureDoc());
    const dir = path.join(scratch, "followup");
    host.sessionFilePath = `${dir}.jsonl`;
    await writeEntry(dir, {
      id: ids.pong,
      question: "Reply with exactly the word: pong",
      answer: "pong",
      status: "complete",
    });
    host.btw = new TspBtw(host);
    host.onSend = (event) => {
      if (event.ev === "action" && event.act === "btw-reply") {
        applyMessage(host.doc, {
          verb: "f",
          body: { sf: "s:1", s: 100, ops: [["set", "dock/composer/composer", { role: "omp.editor.btw" }]] },
        });
      }
    };

    expect(await host.btw.ask("Say gamma", ids.pong)).toBe(ids.pong);
    expect(host.sent).toEqual([
      { ev: "action", sf: "s:1", id: "main/1/head/tools/reply", act: "btw-reply" },
      { ev: "send", sf: "s:1", id: "dock/composer/composer/line/input", text: "Say gamma" },
    ]);
  });

  it("追问时没有原生 aside 卡：明确报错，不打开 btwHistory 弹窗、不超时", async () => {
    const host = new TestHost(baseDoc());
    const dir = path.join(scratch, "followup-missing");
    host.sessionFilePath = `${dir}.jsonl`;
    await writeEntry(dir, { id: ids.pong, question: "q", answer: "a", status: "complete" });
    host.btw = new TspBtw(host);
    await expect(host.btw.ask("again", ids.pong)).rejects.toThrow("side-question card");
    expect(host.sent).toEqual([]);
  });

  it("cancel：回答中的原生 aside 卡（有 spinner）向根节点发 btw-stop；没有在跑返回 false", async () => {
    const doc = asideFixtureDoc();
    const surface = doc.surfaces.get("s:1")!;
    const root = [...surface.nodes.values()].find((node) => node.p["role"] === "omp.btw.aside")!;
    applyMessage(doc, {
      verb: "f",
      body: {
        sf: "s:1",
        s: 100,
        ops: [["add", `${root.id}/spinner`, root.id, null, { id: `${root.id}/spinner`, k: "spinner" }]],
      },
    });
    const host = new TestHost(doc);
    const dir = path.join(scratch, "cancel");
    host.sessionFilePath = `${dir}.jsonl`;
    await writeEntry(dir, { id: ids.pong, question: "Reply with exactly the word: pong", status: "running" });
    host.btw = new TspBtw(host);
    await host.btw.reload();

    expect(host.btw.cancel(ids.ping)).toBe(false);
    expect(host.btw.cancel(ids.pong)).toBe(true);
    expect(host.sent).toEqual([{ ev: "action", sf: "s:1", id: root.id, act: "btw-stop" }]);
    expect(host.btw.cancel(undefined)).toBe(true);
    expect(host.sent).toHaveLength(2);
  });

  it("yieldToMain 立即 resolve 且不发事件；sync 不镜像旧便签/弹窗", async () => {
    const host = new TestHost(createDocument());
    host.btw = new TspBtw(host);
    await host.btw.yieldToMain();
    expect(host.sent).toEqual([]);
    const doc = createDocument();
    for (const { message } of tspDocMessages(loadTspFixture("btw-19"))) applyMessage(doc, message);
    expect(findBtwNotes(doc).length).toBeGreaterThan(0);
    host.btw.sync(findBtwView(doc), findBtwNotes(doc));
    expect(host.btw.records).toEqual([]);
    expect(host.emitted).toEqual([]);
  });

  it("history/reload 以磁盘收尾为准：磁盘 running 更新为 complete 后下一次 reload 变成 complete 并解除运行锁", async () => {
    const host = new TestHost(baseDoc());
    const dir = path.join(scratch, "disk-settle");
    host.sessionFilePath = `${dir}.jsonl`;
    await writeEntry(dir, { id: ids.pong, question: "q", status: "running" });
    host.btw = new TspBtw(host);
    expect((await host.btw.history())[0]).toMatchObject({ status: "running" });
    await writeEntry(dir, { id: ids.pong, question: "q", answer: "done", status: "complete" });
    await host.btw.reload();
    expect(host.btw.records[0]).toMatchObject({ status: "complete", answer: "done" });
    expect(isBtwRunning(host.btw.records)).toBe(false);
  });

  it("history 读磁盘；进程退出 reset 把还在回答的一问标成 interrupted 并推 records", async () => {
    const host = new TestHost(baseDoc());
    const dir = path.join(scratch, "reset");
    host.sessionFilePath = `${dir}.jsonl`;
    await writeEntry(dir, { id: ids.pong, question: "q", status: "running" });
    host.btw = new TspBtw(host);
    expect((await host.btw.history()).map((record) => [record.id, record.status])).toEqual([[ids.pong, "running"]]);
    expect(isBtwRunning(host.btw.records)).toBe(true);
    host.btw.reset();
    expect(host.btw.records[0]).toMatchObject({ status: "interrupted" });
    expect(host.emitted.at(-1)).toMatchObject({ type: "records" });
  });
});

// 旧夹具里查找函数保持可用（路线 B 下仅用于取消旧弹窗/旧便签与回归）。
describe("旧夹具兼容：findBtwView / findBtwNotes 仍可读", () => {
  it("btw.jsonl 的弹窗和 btw-19.jsonl 的便签仍解析", () => {
    const viewDoc = createDocument();
    let sawView = false;
    for (const { message } of tspDocMessages(loadTspFixture("btw"))) {
      applyMessage(viewDoc, message);
      if (findBtwView(viewDoc) !== null) sawView = true;
    }
    expect(sawView).toBe(true);
    const noteDoc = createDocument();
    for (const { message } of tspDocMessages(loadTspFixture("btw-19"))) applyMessage(noteDoc, message);
    expect(findBtwNotes(noteDoc).length).toBeGreaterThan(0);
  });
});
