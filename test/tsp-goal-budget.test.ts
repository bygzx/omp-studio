// 目标预算调整（OMP-17）：TspCommands.setGoalBudget 发 omp 的 `/goal budget <n|off>`，等 omp 确认；
// 成功后的预算 / 用量 / budget-limited 状态从输入框卡片的事实行回读（TspGoalTracker），omp 拒绝时原文抛出且目标状态不变。
// 文档初始帧取自真实录制 fixtures/tsp/goal-budget.jsonl（omp 18.12.5）；omp 的回应帧按它和 19.8 源码的格式构造。
import { describe, expect, it } from "vitest";
import { deriveComposerFacts } from "../src/shared/tsp/composer-facts.ts";
import { applyMessage, createDocument, type TspDocument, type TspDocMessage } from "../src/shared/tsp/document.ts";
import type { TspSession } from "../src/main/tsp/tsp-session.ts";
import { TspCommands, type TspCommandsHost } from "../src/main/tasks/tsp-commands.ts";
import { TspGoalTracker } from "../src/main/tasks/tsp-goal.ts";
import { loadTspFixture, tspDocMessages } from "./tsp-fixtures.ts";

function seedUntil(predicate: (doc: TspDocument) => boolean): TspDocument {
  const doc = createDocument();
  for (const { message } of tspDocMessages(loadTspFixture("goal-budget"))) {
    applyMessage(doc, message);
    if (predicate(doc)) return doc;
  }
  throw new Error("goal-budget fixture never reached the expected state");
}

function goalFact(doc: TspDocument) {
  const facts = deriveComposerFacts(doc);
  return facts.mode?.kind === "goal" ? facts.mode.fact : null;
}

function activeWithBudget(): TspDocument {
  return seedUntil((doc) => {
    const fact = goalFact(doc);
    return fact?.status === "active" && fact.budgetLabel === "1.5K";
  });
}

function budgetLimited(): TspDocument {
  return seedUntil((doc) => goalFact(doc)?.status === "budget-limited");
}

function goalFactNodeId(doc: TspDocument): string {
  const surface = doc.surfaces.get("s:1");
  if (!surface) throw new Error("fixture has no surface");
  for (const node of surface.nodes.values()) {
    if (node.k === "seg" && node.p["role"] === "omp.composer.fact") return node.id;
  }
  throw new Error("fixture has no goal fact node");
}

const toastOp = (id: string, text: string) => [
  "add",
  id,
  "main",
  null,
  { id, k: "toast", p: { text, ttl: 2400, role: "omp.toast.status" } },
];

const factOp = (doc: TspDocument, spans: { t: string; s: string }[], icon = "goal", tone?: string) => [
  "set",
  goalFactNodeId(doc),
  { spans, icon, ...(tone === undefined ? {} : { tone }) },
];

const noticeOps = (id: string, tone: "warning" | "error", text: string) => [
  ["add", id, "main", null, { id, k: "row", p: { role: `omp.notice.${tone}` }, c: [] }],
  ["add", `${id}.text`, id, null, { id: `${id}.text`, k: "text", p: { spans: [{ t: text }] } }],
];

/** omp 19.8 的 inline notice：row role=omp.notice.<tone> + 图标 + text（Budget / 警告 / 错误都是这个形状）。 */
const infoNoticeOps = (id: string, text: string, tone: "info" | "warning" | "error" = "info") => [
  ["add", id, "main", null, { id, k: "row", p: { role: `omp.notice.${tone}`, tone }, c: [] }],
  ["add", `${id}.icon`, id, null, { id: `${id}.icon`, k: "icon", p: { name: tone === "info" ? "info" : tone } }],
  ["add", `${id}.text`, id, null, { id: `${id}.text`, k: "text", p: { spans: [{ t: text }] } }],
];

interface SentEvent {
  ev: string;
  text?: string;
  sf?: string;
  id?: string;
  item?: string;
  act?: string;
}

interface Harness {
  commands: TspCommands;
  tracker: TspGoalTracker;
  sent: string[];
  events: SentEvent[];
  /** 下一次（或每次）发送事件时 omp 的回应；在微任务里应用，模拟 omp 的异步帧。 */
  reply(handler: (event: SentEvent) => unknown[][]): void;
}

function harness(doc: TspDocument): Harness {
  const tracker = new TspGoalTracker({ sessionFile: () => null, changed: () => {}, completed: () => {} });
  tracker.observe(deriveComposerFacts(doc));
  const sent: string[] = [];
  const events: SentEvent[] = [];
  let frame = 200;
  let replyHandler: ((event: SentEvent) => unknown[][]) | null = null;
  let waiters: {
    check: (document: TspDocument) => unknown;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }[] = [];

  const notify = () => {
    const pending = waiters;
    waiters = [];
    for (const waiter of pending) {
      let settled = false;
      try {
        const value = waiter.check(doc);
        if (value !== null) {
          waiter.resolve(value);
          settled = true;
        }
      } catch (error) {
        waiter.reject(error);
        settled = true;
      }
      if (!settled) waiters.push(waiter);
    }
  };

  const applyReply = (event: SentEvent) => {
    const ops = replyHandler?.(event) ?? [];
    if (ops.length === 0) return;
    applyMessage(doc, { verb: "f", body: { sf: "s:1", s: frame++, ops } } as unknown as TspDocMessage);
    tracker.observe(deriveComposerFacts(doc));
    notify();
  };

  const session = {
    document: doc,
    sendEvent(event: SentEvent) {
      events.push(event);
      if (event.ev === "send" && typeof event.text === "string") sent.push(event.text);
      queueMicrotask(() => applyReply(event));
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

  const host = {
    start: async () => undefined,
    session: () => session,
    liveSession: () => session,
    awaitComposer: async () => ({ sf: "s:1", id: "j.line/input" }),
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
    goal: tracker,
  } as unknown as TspCommandsHost;

  return {
    commands: new TspCommands(host),
    tracker,
    sent,
    events,
    reply(handler) {
      replyHandler = handler;
    },
  };
}

describe("TspCommands.setGoalBudget：调整 / 清除目标预算", () => {
  it("发 /goal budget 5000，预算和状态从 omp 事实行回读", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    expect(h.tracker.goal).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: 1500 });
    h.reply(() => [toastOp("budget-ok", "Goal budget set to 5000."), factOp(doc, [{ t: "Goal 443/5K", s: "accent" }])]);

    const updated = await h.commands.setGoalBudget(5000);
    expect(h.sent).toEqual(["/goal budget 5000"]);
    expect(updated).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: 5000 });
    expect(h.tracker.goal).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: 5000 });
  });

  it("off 清除预算：发 /goal budget off，回读为没有预算", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    h.reply(() => [toastOp("budget-cleared", "Goal budget cleared."), factOp(doc, [{ t: "Goal 443", s: "accent" }])]);

    const updated = await h.commands.setGoalBudget(null);
    expect(h.sent).toEqual(["/goal budget off"]);
    expect(updated).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: null });
    expect(h.tracker.goal?.tokenBudget).toBeNull();
  });

  it("预算耗尽时调高预算：从 omp 事实行回读为进行中、新预算和新用量", async () => {
    const doc = budgetLimited();
    const h = harness(doc);
    expect(h.tracker.goal).toMatchObject({ status: "budget-limited", tokensUsed: 2100, tokenBudget: 1500 });
    h.reply(() => [
      toastOp("budget-raised", "Goal budget set to 5000."),
      factOp(doc, [{ t: "Goal 2.1K/5K", s: "accent" }]),
    ]);

    const updated = await h.commands.setGoalBudget(5000);
    expect(h.sent).toEqual(["/goal budget 5000"]);
    expect(updated).toMatchObject({ status: "active", tokensUsed: 2100, tokenBudget: 5000 });
  });

  it("omp 警告行拒绝（已暂停 / 没有进行中的目标）：原文抛出，目标状态不变", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    h.reply(() => noticeOps("warn-1", "warning", "Resume the goal before adjusting the budget."));

    await expect(h.commands.setGoalBudget(5000)).rejects.toThrow("Resume the goal before adjusting the budget.");
    expect(h.tracker.goal).toEqual(before);
  });

  it("omp 错误行拒绝（非法预算）：原文抛出，目标状态不变", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    h.reply(() => noticeOps("err-1", "error", "Goal budget must be a positive integer or `off`."));

    await expect(h.commands.setGoalBudget(5000)).rejects.toThrow("Goal budget must be a positive integer or `off`.");
    expect(h.tracker.goal).toEqual(before);
  });

  it("omp 用别的状态 toast 拒绝（例如目标已完成）：原文抛出，目标状态不变", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    h.reply(() => [toastOp("complete-toast", "Goal is already complete.")]);

    await expect(h.commands.setGoalBudget(5000)).rejects.toThrow("Goal is already complete.");
    expect(h.tracker.goal).toEqual(before);
  });

  it("本地先拒绝非法预算：不向 omp 发命令，目标状态不变", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(h.commands.setGoalBudget(invalid)).rejects.toThrow(
        "goal token_budget must be a positive integer when provided",
      );
    }
    expect(h.sent).toEqual([]);
    expect(h.tracker.goal).toEqual(before);
  });
});

describe("TspCommands.setGoalBudget：omp 19.8 的 omp.notice.info", () => {
  it("设置 / 清除预算的成功回执是 omp.notice.info，并从事实行回读", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    h.reply((event) => {
      if (event.text === "/goal budget 5000")
        return [
          ...infoNoticeOps("budget-19-8", "Goal budget set to 5000."),
          factOp(doc, [{ t: "Goal 443/5K", s: "accent" }]),
        ];
      if (event.text === "/goal budget off")
        return [
          ...infoNoticeOps("cleared-19-8", "Goal budget cleared."),
          factOp(doc, [{ t: "Goal 443", s: "accent" }]),
        ];
      return [];
    });

    const updated = await h.commands.setGoalBudget(5000);
    expect(updated).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: 5000 });
    const cleared = await h.commands.setGoalBudget(null);
    expect(cleared).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: null });
    expect(h.sent).toEqual(["/goal budget 5000", "/goal budget off"]);
  });

  it("预算耗尽后调高预算：notice.info 成功，事实行回读为进行中", async () => {
    const doc = budgetLimited();
    const h = harness(doc);
    expect(h.tracker.goal).toMatchObject({ status: "budget-limited", tokensUsed: 2100, tokenBudget: 1500 });
    h.reply(() => [
      ...infoNoticeOps("budget-raised-19-8", "Goal budget set to 5000."),
      factOp(doc, [{ t: "Goal 2.1K/5K", s: "accent" }]),
    ]);

    const updated = await h.commands.setGoalBudget(5000);
    expect(updated).toMatchObject({ status: "active", tokensUsed: 2100, tokenBudget: 5000 });
  });

  it("其它 notice.info 或 warning / error 原文抛出，目标状态不变", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    for (const [text, ops] of [
      ["Goal is already complete.", infoNoticeOps("complete-19-8", "Goal is already complete.")],
      ["Goal budget set to 1500.", infoNoticeOps("wrong-budget-19-8", "Goal budget set to 1500.")],
      [
        "Resume the goal before adjusting the budget.",
        infoNoticeOps("warn-19-8", "Resume the goal before adjusting the budget.", "warning"),
      ],
      [
        "Goal budget must be a positive integer or `off`.",
        infoNoticeOps("error-19-8", "Goal budget must be a positive integer or `off`.", "error"),
      ],
    ] as const) {
      h.reply(() => ops);
      await expect(h.commands.setGoalBudget(5000)).rejects.toThrow(text);
      expect(h.tracker.goal).toEqual(before);
    }
  });
});

describe("TspCommands.goal pause / resume：以 TspGoalTracker 事实状态确认", () => {
  it("omp 19.8 没有 toast / notice：事实行变成 paused / 回到 active 即成功", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    h.reply((event) => {
      if (event.text === "/goal pause")
        return [factOp(doc, [{ t: "Goal 443/1.5K", s: "warning" }], "pause", "warning")];
      if (event.text === "/goal resume") return [factOp(doc, [{ t: "Goal 443/1.5K", s: "accent" }], "goal")];
      return [];
    });

    const paused = await h.commands.goal("pause");
    expect(paused).toMatchObject({ status: "paused", tokensUsed: 443, tokenBudget: 1500 });
    const resumed = await h.commands.goal("resume");
    expect(resumed).toMatchObject({ status: "active", tokensUsed: 443, tokenBudget: 1500 });
    expect(h.sent).toEqual(["/goal pause", "/goal resume"]);
  });

  it("旧结构：成功 toast 加事实行变化同样接受", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    h.reply(() => [
      toastOp("pause-toast", "Goal mode paused."),
      factOp(doc, [{ t: "Goal 443/1.5K", s: "warning" }], "pause", "warning"),
    ]);
    const paused = await h.commands.goal("pause");
    expect(paused).toMatchObject({ status: "paused" });
  });

  it("失败警告原文抛出，事实行不变（不假成功）", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    h.reply(() => noticeOps("pause-warn", "warning", "No active goal to pause."));
    await expect(h.commands.goal("pause")).rejects.toThrow("No active goal to pause.");
    expect(h.tracker.goal).toEqual(before);

    const pausedDoc = activeWithBudget();
    const h2 = harness(pausedDoc);
    h2.reply((event) => {
      if (event.text === "/goal pause")
        return [factOp(pausedDoc, [{ t: "Goal 443/1.5K", s: "warning" }], "pause", "warning")];
      if (event.text === "/goal resume") return noticeOps("resume-warn", "warning", "No paused goal to resume.");
      return [];
    });
    await h2.commands.goal("pause");
    const pausedBefore = h2.tracker.goal;
    await expect(h2.commands.goal("resume")).rejects.toThrow("No paused goal to resume.");
    expect(h2.tracker.goal).toEqual(pausedBefore);
  });
});

const dropConfirmOps = () => [
  ["add", "drop-dialog", "dock", null, { id: "drop-dialog", k: "col", p: { role: "omp.dock.dialog" } }],
  [
    "add",
    "drop-confirm",
    "drop-dialog",
    null,
    { id: "drop-confirm", k: "col", p: { role: "omp.overlay.hook-confirm" } },
  ],
  [
    "add",
    "drop-confirm/title",
    "drop-confirm",
    null,
    { id: "drop-confirm/title", k: "text", p: { role: "omp.hook-select.title", spans: [{ t: "Drop goal?" }] } },
  ],
  [
    "add",
    "drop-confirm/no",
    "drop-confirm",
    null,
    { id: "drop-confirm/no", k: "button", p: { role: "omp.btn", text: "No", actions: { click: "pick:1" } } },
  ],
  [
    "add",
    "drop-confirm/yes",
    "drop-confirm",
    null,
    { id: "drop-confirm/yes", k: "button", p: { role: "omp.btn", text: "Yes", actions: { click: "pick:0" } } },
  ],
];

describe("TspCommands.goal drop：omp 19.8 hook-confirm 与旧 picker", () => {
  it("hook-confirm：对 Yes 按钮发 action pick:0，确认框移除且目标消失后返回 null", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    h.reply((event) => {
      if (event.ev === "send" && event.text === "/goal drop") return dropConfirmOps();
      if (event.ev === "action" && event.act === "pick:0")
        return [
          ["del", "drop-dialog"],
          ["del", goalFactNodeId(doc)],
        ];
      return [];
    });

    await expect(h.commands.goal("drop")).resolves.toBeNull();
    expect(h.events).toEqual([
      { ev: "send", sf: "s:1", id: "j.line/input", text: "/goal drop" },
      { ev: "action", sf: "s:1", id: "drop-confirm/yes", act: "pick:0" },
    ]);
    expect(h.tracker.goal).toBeNull();
  });

  it("没有目标时 omp 的 warning 原文抛出，不等待选择器超时", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    h.reply(() => noticeOps("drop-warn", "warning", "No goal to drop."));
    await expect(h.commands.goal("drop")).rejects.toThrow("No goal to drop.");
    expect(h.tracker.goal).toEqual(before);
  });

  it("创建时已有目标：omp 19.8 的 omp.notice.info 拒绝原文抛出", async () => {
    const doc = activeWithBudget();
    const h = harness(doc);
    const before = h.tracker.goal;
    h.reply(() =>
      infoNoticeOps(
        "already-active",
        "Goal mode is already active. Use /goal to manage it, or /goal drop to start over.",
      ),
    );
    await expect(h.commands.goal("create", "another")).rejects.toThrow(
      "Goal mode is already active. Use /goal to manage it, or /goal drop to start over.",
    );
    expect(h.tracker.goal).toEqual(before);
  });
});
