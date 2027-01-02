// omp 状态回执既可能是 `toast` 节点，也可能是 `row role="omp.notice.info"`（omp `showStatus` 默认 `statusDelivery` 为 inline）。
// 实测 omp 19.9.1 上 `/extended-context on` 和 `/reload keep`（空闲与排队）的回执都是 `row role="omp.notice.info"`：
// `runSessionCommand` 和会话开关同步都必须读到它们，且不能因为回执留在对话里就把旧行当成新回执。
import { describe, expect, it } from "vitest";
import { createDocument, applyMessage, type TspDocument } from "../src/shared/tsp/document.ts";
import { statusNoticeRowTexts, statusToastTexts } from "../src/shared/tsp/composer-state.ts";
import type { TspSession } from "../src/main/tsp/tsp-session.ts";
import { TspCommands, type TspCommandsHost } from "../src/main/tasks/tsp-commands.ts";
import { TspComposerObserver } from "../src/main/tasks/tsp-composer-observer.ts";
import type { TspDocScans } from "../src/main/tasks/tsp-doc-scans.ts";
import type { TaskId } from "../src/shared/ipc.ts";
import type { TaskRecord } from "../src/main/tasks/task-registry.ts";

function baseDoc(): TspDocument {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline" } } as never);
  applyMessage(doc, {
    verb: "f",
    body: {
      sf: "s:1",
      s: 1,
      ops: [
        ["add", "main", "s:1", null, { id: "main", k: "col" }],
        ["add", "dock", "s:1", null, { id: "dock", k: "col" }],
        ["add", "ed", "dock", null, { id: "ed", k: "col", p: { role: "omp.editor" } }],
      ],
    },
  } as never);
  return doc;
}

let seq = 1;
/** 按 omp 19.9.1 `<Notice tone="info">` 的形状加一行：row role=omp.notice.info，子节点有 icon 和 col>text。 */
function addNoticeRow(doc: TspDocument, id: string, text: string, role = "omp.notice.info"): void {
  seq += 1;
  applyMessage(doc, {
    verb: "f",
    body: {
      sf: "s:1",
      s: seq,
      ops: [
        [
          "add",
          id,
          "main",
          null,
          {
            id,
            k: "row",
            p: { role },
            c: [
              { id: `${id}/icon`, k: "icon", p: { name: "info", aria: "info" } },
              {
                id: `${id}/col`,
                k: "col",
                c: [{ id: `${id}/text`, k: "text", p: { text } }],
              },
            ],
          },
        ],
      ],
    },
  } as never);
}

function commandsFor(doc: TspDocument, onSend: (text: string) => void): TspCommands {
  const session = {
    document: doc,
    sendEvent: (event: { text: string }) => onSend(event.text),
  } as unknown as TspSession;
  const host: TspCommandsHost = {
    start: async () => {},
    session: () => session,
    liveSession: () => session,
    awaitComposer: async () => ({ sf: "s:1", id: "ed" }),
    awaitDocument: async (check) => {
      const value = check(doc);
      if (value === null) throw new Error("omp did not confirm");
      return value;
    },
    exclusive: (job) => job(),
    composerInfo: () => ({
      modelName: null,
      effort: null,
      effortLevels: null,
      context: null,
      cost: null,
      subagentCost: null,
      fast: false,
    }),
    chosenKey: () => null,
    setChosenKey: () => {},
    syncComposer: () => {},
    setSlowEnabled: () => {},
    setObservedThinkingLevels: () => {},
    commandMode: () => null,
    refreshSessionMode: async () => {},
    goal: {} as TspCommandsHost["goal"],
  };
  return new TspCommands(host);
}

describe("runSessionCommand：识别 inline 的 omp.notice.info 回执", () => {
  it("row role=omp.notice.info 回执能返回原文（omp 19.9.1 的 extended-context 与 Reload queued）", async () => {
    const replies = ["Extended context enabled for this session.", "Reload queued; it runs once the agent yields."];
    let index = 0;
    const doc = baseDoc();
    const commands = commandsFor(doc, () => {
      const text = replies[index++]!;
      addNoticeRow(doc, `n/${index}`, text);
    });
    expect(await commands.runSessionCommand("/extended-context on")).toBe(replies[0]);
    expect(await commands.runSessionCommand("/reload keep")).toBe(replies[1]);
  });

  it("同一句话连续回两次都认得；发送前的旧行和 AMBIENT 噪音行不算新回执", async () => {
    const doc = baseDoc();
    addNoticeRow(doc, "n/old", "Reloaded. Old row.");
    addNoticeRow(doc, "n/ambient0", "Background task 1 completed");
    let count = 0;
    const commands = commandsFor(doc, () => {
      count += 1;
      addNoticeRow(doc, `n/a${count}`, "Background task 2 completed");
      addNoticeRow(doc, `n/r${count}`, "Reloaded. Changes apply with the next request.");
    });
    const first = await commands.runSessionCommand("/reload keep");
    const second = await commands.runSessionCommand("/reload keep");
    expect(first).toBe("Reloaded. Changes apply with the next request.");
    expect(second).toBe(first);
    expect(count).toBe(2);
  });

  it("窗口内混入无关 omp.notice.warning 行时不当成回执也不误判失败", async () => {
    const doc = baseDoc();
    const commands = commandsFor(doc, () => {
      addNoticeRow(doc, "n/warn", "Background advisor warning", "omp.notice.warning");
      addNoticeRow(doc, "n/ok", "Reloaded. Changes apply with the next request.");
    });
    expect(await commands.runSessionCommand("/reload keep")).toBe("Reloaded. Changes apply with the next request.");
  });

  it("旧版 toast（k=toast role=omp.toast.status）回执继续兼容", async () => {
    const doc = baseDoc();
    const commands = commandsFor(doc, () => {
      applyMessage(doc, {
        verb: "f",
        body: {
          sf: "s:1",
          s: (seq += 1),
          ops: [
            [
              "add",
              "t/new",
              "main",
              null,
              {
                id: "t/new",
                k: "toast",
                p: { role: "omp.toast.status", text: "Skill listing enabled for this session." },
              },
            ],
          ],
        },
      } as never);
    });
    expect(await commands.runSessionCommand("/skillful on")).toBe("Skill listing enabled for this session.");
  });
});

describe("statusNoticeRowTexts：只拼接文本子节点，不含 icon", () => {
  it("把 col 里的 text 拼成一句话，忽略 icon 的 aria 与其它节点", () => {
    const doc = baseDoc();
    addNoticeRow(doc, "n/1", "Extended context enabled for this session.");
    expect(statusNoticeRowTexts(doc)).toEqual(["Extended context enabled for this session."]);
    expect(statusToastTexts(doc)).toEqual([]);
  });
});

describe("会话开关同步：从 inline 的 omp.notice.info 行读开关状态", () => {
  function observer(doc: TspDocument): TspComposerObserver {
    let record = { id: "t1", thinkingLevel: null } as unknown as TaskRecord;
    return new TspComposerObserver({
      taskId: "t1" as TaskId,
      record: () => record,
      persistRecord: async (patch) => {
        record = { ...record, ...patch };
      },
      ownModel: () => null,
      catalog: () => [],
      knownModels: () => [],
      disposed: () => false,
      scans: () => ({ todoPhases: [], toastTexts: statusToastTexts(doc) }) as unknown as TspDocScans,
      readSessionFile: async () => null,
      publish: () => {},
    });
  }

  it("omp.notice.info 行触发 extendedContext 更新，后续 off 不被旧 on 行覆盖，resetSession 重置基准", () => {
    const doc = baseDoc();
    const watcher = observer(doc);
    addNoticeRow(doc, "n/on", "Extended context enabled for this session.");
    watcher.observe(doc);
    expect(watcher.toggles.extendedContext).toBe(true);

    addNoticeRow(doc, "n/off", "Extended context disabled for this session.");
    watcher.observe(doc);
    expect(watcher.toggles.extendedContext).toBe(false);

    // 再次观察同一文档（没有新增行）不能把旧的 on/off 再重放一遍。
    watcher.observe(doc);
    expect(watcher.toggles.extendedContext).toBe(false);

    // 会话中途菜单重开/进程重置走 resetSession：重置开关，并重新按当前文档顺序合并一次得到最后一行状态。
    watcher.resetSession();
    expect(watcher.toggles.extendedContext).toBeNull();
    watcher.observe(doc);
    expect(watcher.toggles.extendedContext).toBe(false);
  });

  it("发送前的旧 omp.notice.info 行不会在用户后续操作别的开关时被当成刚发的回执", () => {
    const doc = baseDoc();
    addNoticeRow(doc, "n/init", "Extended context is off.");
    const watcher = observer(doc);
    watcher.observe(doc);
    expect(watcher.toggles.extendedContext).toBe(false);

    addNoticeRow(doc, "n/skillful", "Skill listing enabled for this session.");
    watcher.observe(doc);
    expect(watcher.toggles.skillful).toBe(true);
    expect(watcher.toggles.extendedContext).toBe(false);
  });
});
