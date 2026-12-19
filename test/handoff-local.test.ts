// `/handoff --local`（OMP-18）：命令文本与解析、版本门、omp 通知解析、主进程结局判定、TspCommands 等待和渲染进程分派。
// omp 的本地交接成功 / 失败通知按 omp 19.8 的 TSP 形状（`row role=omp.notice.info`）和旧版的 `toast` 两种构造。
import { describe, expect, it } from "vitest";
import { applyMessage, createDocument, type TspDocument } from "../src/shared/tsp/document.ts";
import {
  isLocalHandoffArgs,
  localHandoffMark,
  localHandoffOutcome,
  localHandoffVersionError,
  parseLocalHandoffNotice,
  resolveHandoffSlash,
  supportsLocalHandoff,
} from "../src/shared/tsp/local-handoff.ts";
import { parseTaskCommand, taskCommandText } from "../src/shared/omp-output/index.ts";
import { createT } from "../src/shared/i18n/index.ts";
import { describeError } from "../src/shared/ui/errors.ts";
import type { TspSession } from "../src/main/tsp/tsp-session.ts";
import { TspCommands, type TspCommandsHost } from "../src/main/tasks/tsp-commands.ts";

const NOTICE =
  "Local handoff: /tmp/agent/sessions/--proj--/handoff-1.json\n" +
  "Review it, then use /new in the same workspace and attach that file. No model was called; the original session is unchanged.";

function openDoc(): TspDocument {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline", title: "omp", role: "omp.session" } });
  applyMessage(doc, {
    verb: "f",
    body: {
      sf: "s:1",
      s: 1,
      ops: [
        ["add", "main", "s:1", null, { id: "main", k: "col" }],
        ["add", "dock", "s:1", null, { id: "dock", k: "col" }],
        ["add", "layer", "s:1", null, { id: "layer", k: "col" }],
      ],
    } as never,
  });
  return doc;
}

let frame = 10;
function applyOps(doc: TspDocument, ops: unknown[]): void {
  frame += 1;
  applyMessage(doc, { verb: "f", body: { sf: "s:1", s: frame, ops } } as never);
}

const infoNoticeOp = (id: string, text: string) => [
  "add",
  id,
  "main",
  null,
  {
    id,
    k: "row",
    p: { role: "omp.notice.info", tone: "info", gap: "sm", align: "start" },
    c: [
      { id: `${id}/0`, k: "icon", p: { name: "info" } },
      { id: `${id}/1`, k: "text", p: { grow: 1, shrink: 1, spans: [{ t: text }], wrap: "word" } },
    ],
  },
];
const toastOp = (id: string, text: string) => [
  "add",
  id,
  "main",
  null,
  { id, k: "toast", p: { text, ttl: 2400, role: "omp.toast.status" } },
];
const errorRowOp = (id: string, text: string) => [
  "add",
  id,
  "main",
  null,
  {
    id,
    k: "row",
    p: { role: "omp.notice.error", tone: "error", gap: "sm", align: "start" },
    c: [
      { id: `${id}/0`, k: "icon", p: { name: "error" } },
      { id: `${id}/1`, k: "text", p: { spans: [{ t: text }] } },
    ],
  },
];
const compactionOp = (id: string) => [
  "add",
  id,
  "main",
  null,
  { id, k: "section", p: { role: "omp.compaction" }, c: [] },
];

interface Harness {
  commands: TspCommands;
  doc: TspDocument;
  sent: string[];
  reply(handler: (text: string) => unknown[][]): void;
  awaitComposerCalls(): number;
}

function harness(options: { version?: string | null; doc?: TspDocument } = {}): Harness {
  const doc = options.doc ?? openDoc();
  const sent: string[] = [];
  let replyHandler: ((text: string) => unknown[][]) | null = null;
  let waiters: {
    check: (document: TspDocument) => unknown;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }[] = [];
  let awaitComposerCalls = 0;

  const notify = () => {
    const pending = waiters;
    waiters = [];
    for (const waiter of pending) {
      try {
        const value = waiter.check(doc);
        if (value !== null) waiter.resolve(value);
        else waiters.push(waiter);
      } catch (error) {
        waiter.reject(error);
      }
    }
  };

  const session = {
    document: doc,
    sendEvent(event: { ev: string; text?: string }) {
      if (event.ev !== "send" || typeof event.text !== "string") return;
      sent.push(event.text);
      queueMicrotask(() => {
        const ops = replyHandler?.(event.text!) ?? [];
        if (ops.length > 0) {
          applyOps(doc, ops);
          notify();
        }
      });
    },
  } as unknown as TspSession;

  const awaitDocument = <T>(
    check: (document: TspDocument) => T | null,
    _timeoutMs: number,
    _timeoutMessage: string,
    checkNow = true,
  ): Promise<T> => {
    try {
      if (checkNow) {
        const ready = check(doc);
        if (ready !== null) return Promise.resolve(ready);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    waiters.push({
      check: check as (document: TspDocument) => unknown,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    return promise;
  };

  const host: TspCommandsHost = {
    start: async () => undefined,
    session: () => session,
    liveSession: () => session,
    awaitComposer: async () => {
      awaitComposerCalls += 1;
      return { sf: "s:1", id: "ed" };
    },
    awaitDocument,
    exclusive: <T>(job: () => Promise<T>) => job(),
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
    setChosenKey: () => undefined,
    syncComposer: () => undefined,
    setSlowEnabled: () => undefined,
    setObservedThinkingLevels: () => undefined,
    commandMode: () => null,
    refreshSessionMode: async () => undefined,
    ...(options.version === undefined ? {} : { ompVersion: () => options.version ?? null }),
    goal: {} as TspCommandsHost["goal"],
  };
  return {
    commands: new TspCommands(host),
    doc,
    sent,
    reply(handler) {
      replyHandler = handler;
    },
    // 供版本门测试确认没有走到输入框
    awaitComposerCalls: () => awaitComposerCalls,
  };
}

describe("/handoff TaskCommand", () => {
  it("普通 /handoff 和 --local 的文本、解析都保持原样", () => {
    expect(taskCommandText({ kind: "handoff" })).toBe("/handoff");
    expect(parseTaskCommand({ kind: "handoff" })).toEqual({ kind: "handoff" });
    expect(taskCommandText({ kind: "handoff", local: true })).toBe("/handoff --local");
    expect(parseTaskCommand({ kind: "handoff", local: true })).toEqual({ kind: "handoff", local: true });
    expect(parseTaskCommand({ kind: "handoff", local: false })).toEqual({ kind: "handoff" });
  });

  it("拒绝非布尔的 local", () => {
    expect(() => parseTaskCommand({ kind: "handoff", local: "yes" })).toThrow();
    expect(() => parseTaskCommand({ kind: "handoff", local: 1 })).toThrow();
  });
});

describe("本地交接版本门", () => {
  it("19.5.0 起支持；预发布按核心版本算；更老和读不出版本都不支持", () => {
    expect(supportsLocalHandoff("19.5.0")).toBe(true);
    expect(supportsLocalHandoff("19.5.0-canary.1")).toBe(true);
    expect(supportsLocalHandoff("19.8.0")).toBe(true);
    expect(supportsLocalHandoff("20.0.0")).toBe(true);
    expect(supportsLocalHandoff("19.4.9")).toBe(false);
    for (const version of [null, undefined, "", "dev", "19.5", "19.5.x"]) {
      expect(supportsLocalHandoff(version), String(version)).toBe(false);
    }
  });

  it("不支持时给出带最低版本和当前版本的明确错误", () => {
    expect(localHandoffVersionError("19.5.0")).toBeNull();
    const unsupported = localHandoffVersionError("19.4.9");
    expect(unsupported).toMatch(/19\.5\.0.*19\.4\.9/);
    expect(describeError(createT("zh-CN"), new Error(unsupported ?? ""))).toBe("本地交接需要 omp 19.5.0 或更新版本。");
    expect(localHandoffVersionError(null)).toMatch(/19\.5\.0.*did not report/);
  });

  it("只有精确的 --local 由 studio 接管，普通 /handoff 和 focus instructions 留给 omp", () => {
    expect(isLocalHandoffArgs("--local")).toBe(true);
    expect(isLocalHandoffArgs("  --local  ")).toBe(true);
    expect(isLocalHandoffArgs("")).toBe(false);
    expect(isLocalHandoffArgs("focus on the parser")).toBe(false);
    expect(isLocalHandoffArgs("--local focus on the parser")).toBe(false);
  });
});

describe("本地交接通知解析", () => {
  it("取出 brief 路径和继续入口", () => {
    expect(parseLocalHandoffNotice(NOTICE)).toEqual({
      path: "/tmp/agent/sessions/--proj--/handoff-1.json",
      notice: NOTICE,
      continuation:
        "Review it, then use /new in the same workspace and attach that file. No model was called; the original session is unchanged.",
    });
  });

  it("路径带空格、只有一行时也能解析；不是本地交接通知返回 null", () => {
    expect(parseLocalHandoffNotice("Local handoff: C:\\My Sessions\\a b.json")).toEqual({
      path: "C:\\My Sessions\\a b.json",
      notice: "Local handoff: C:\\My Sessions\\a b.json",
      continuation: "",
    });
    expect(parseLocalHandoffNotice("No recorded task to hand off.")).toBeNull();
    expect(parseLocalHandoffNotice("Local handoff:   ")).toBeNull();
  });
});

describe("localHandoffOutcome（主进程等待的结局）", () => {
  it("19.8 形状：新的 omp.notice.info 行带 Local handoff 通知 = 成功", () => {
    const doc = openDoc();
    const before = localHandoffMark(doc);
    applyOps(doc, [infoNoticeOp("n1", NOTICE)]);
    expect(localHandoffOutcome(doc, before)).toMatchObject({
      ok: true,
      text: NOTICE,
      brief: { path: "/tmp/agent/sessions/--proj--/handoff-1.json" },
    });
  });

  it("旧版形状：状态 toast 带 Local handoff 通知 = 成功", () => {
    const doc = openDoc();
    const before = localHandoffMark(doc);
    applyOps(doc, [toastOp("t1", NOTICE)]);
    expect(localHandoffOutcome(doc, before)).toMatchObject({ ok: true, text: NOTICE });
  });

  it("没有可交接的任务（info 行或 toast）= 失败，原文返回", () => {
    for (const op of [
      infoNoticeOp("n2", "No recorded task to hand off."),
      toastOp("t2", "No recorded task to hand off."),
    ]) {
      const doc = openDoc();
      const before = localHandoffMark(doc);
      applyOps(doc, [op]);
      expect(localHandoffOutcome(doc, before)).toEqual({ ok: false, error: "No recorded task to hand off." });
    }
  });

  it("保存失败的错误行 = 失败，原文返回", () => {
    const doc = openDoc();
    const before = localHandoffMark(doc);
    applyOps(doc, [errorRowOp("e1", "Could not save the local handoff; the session has not been changed.")]);
    expect(localHandoffOutcome(doc, before)).toEqual({
      ok: false,
      error: "Could not save the local handoff; the session has not been changed.",
    });
  });

  it("发送前已有的通知和无关的 ambient toast 不算结局", () => {
    const doc = openDoc();
    applyOps(doc, [infoNoticeOp("old", NOTICE), toastOp("ambient", "xdev: xd://: mounted demo")]);
    const before = localHandoffMark(doc);
    expect(localHandoffOutcome(doc, before)).toBeNull();
    applyOps(doc, [toastOp("ambient2", "Background task bg_1 completed")]);
    expect(localHandoffOutcome(doc, before)).toBeNull();
  });
});

describe("TspCommands.handoffLocal：主进程等待", () => {
  it("支持版本：发 /handoff --local，等本地交接通知并返回原文（不经过压缩分隔）", async () => {
    const h = harness({ version: "19.8.0" });
    h.reply(() => [infoNoticeOp("n1", NOTICE)]);
    await expect(h.commands.handoffLocal()).resolves.toBe(NOTICE);
    expect(h.sent).toEqual(["/handoff --local"]);
  });

  it("不支持的版本：明确报错、不发命令、不碰会话", async () => {
    const h = harness({ version: "19.4.9" });
    await expect(h.commands.handoffLocal()).rejects.toThrow(/19\.5\.0.*19\.4\.9/);
    expect(h.sent).toEqual([]);
    expect(h.awaitComposerCalls()).toBe(0);
  });

  it("读不到版本：明确报错、不发命令", async () => {
    const h = harness({ version: null });
    await expect(h.commands.handoffLocal()).rejects.toThrow(/19\.5\.0.*did not report/);
    expect(h.sent).toEqual([]);
  });

  it("omp 报没有可交接的任务：以原文 reject", async () => {
    const h = harness({ version: "19.8.0" });
    h.reply(() => [infoNoticeOp("n2", "No recorded task to hand off.")]);
    await expect(h.commands.handoffLocal()).rejects.toThrow("No recorded task to hand off.");
    expect(h.sent).toEqual(["/handoff --local"]);
  });

  it("普通 handoff 仍发 /handoff 并等压缩分隔（不回归）", async () => {
    const h = harness({ version: "19.8.0" });
    h.reply(() => [compactionOp("c1")]);
    await expect(h.commands.handoff()).resolves.toBeUndefined();
    expect(h.sent).toEqual(["/handoff"]);
  });

  it("普通 handoff 的失败行仍以原文 reject（不回归）", async () => {
    const h = harness({ version: "19.8.0" });
    h.reply(() => [errorRowOp("e2", "Error: Handoff failed: Nothing to hand off (already compacted)")]);
    await expect(h.commands.handoff()).rejects.toThrow(
      "Error: Handoff failed: Nothing to hand off (already compacted)",
    );
  });
});

describe("/handoff 斜杠参数分派", () => {
  it("--local 转成 TaskCommand；其它参数（含空）交给 omp", () => {
    expect(resolveHandoffSlash("--local")).toEqual({
      kind: "command",
      command: { kind: "handoff", local: true },
    });
    expect(resolveHandoffSlash("")).toEqual({ kind: "omp" });
    expect(resolveHandoffSlash("focus on the parser")).toEqual({ kind: "omp" });
    expect(resolveHandoffSlash("--local extra")).toEqual({ kind: "omp" });
  });
});
