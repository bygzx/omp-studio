// Precise 模式与会话文件模式回读（OMP-8）：composer.bar 默认时模式来自文档事实片段；用户把 mode 从 composer.bar 移除后
// omp 不再发那个片段，改从会话文件最后一条 mode_change 补齐（omp 19.8 实测：/precise 成功不动文档、冲突写
// row role=omp.notice.warning "Exit plan mode first." / "Exit precise mode first."）。
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyMessage, createDocument, type TspDocument } from "../src/shared/tsp/document.ts";
import type { ComposerFacts, ComposerMode } from "../src/shared/tsp/composer-facts.ts";
import { readSessionFile } from "../src/main/tsp/session-files.ts";
import { TspComposerFactsTracker } from "../src/main/tasks/tsp-composer-facts.ts";
import { TspCommands, type TspCommandsHost } from "../src/main/tasks/tsp-commands.ts";
import type { TspSession } from "../src/main/tsp/tsp-session.ts";
import { parseTaskCommand, taskCommandText } from "../src/shared/omp-output/index.ts";

const baseFacts: ComposerFacts = {
  composer: true,
  mode: null,
  extStatuses: [],
  interrupted: false,
  retry: null,
  compaction: null,
  focus: null,
  rate: null,
};

const goal: ComposerMode = { kind: "goal", fact: { status: "active", usedLabel: "0", budgetLabel: null } };

describe("TspComposerFactsTracker：文档事实优先，缺失时从会话文件补持久模式", () => {
  it("没有 mode 片段时用 mode_change 的 precise / plan，模式片段出现后以片段为准", () => {
    const tracker = new TspComposerFactsTracker();
    expect(tracker.observe(baseFacts)).toBe(false);
    expect(tracker.mode).toBeNull();

    expect(tracker.observeSessionMode({ kind: "precise" })).toBe(true);
    expect(tracker.mode).toEqual({ kind: "precise" });
    expect(tracker.commandMode).toEqual({ kind: "precise" });

    // 文档里有事实片段时忽略会话文件旧值，并清掉它。
    expect(tracker.observe({ ...baseFacts, mode: { kind: "plan", paused: false } })).toBe(true);
    expect(tracker.mode).toEqual({ kind: "plan", paused: false });
    expect(tracker.observeSessionMode({ kind: "vibe" })).toBe(false);
    expect(tracker.mode).toEqual({ kind: "plan", paused: false });

    // 片段消失后再按会话文件补齐。
    expect(tracker.observe(baseFacts)).toBe(true);
    expect(tracker.mode).toBeNull();
    expect(tracker.observeSessionMode({ kind: "vibe" })).toBe(true);
    expect(tracker.mode).toEqual({ kind: "vibe" });
  });

  it("goal 不算 composerMode，但 commandMode 保留它给互斥检查；卡片被弹窗换掉时沿用上一次的值", () => {
    const tracker = new TspComposerFactsTracker();
    tracker.observe(baseFacts);
    tracker.observeSessionMode({ kind: "precise" });
    expect(tracker.observe({ ...baseFacts, mode: goal })).toBe(true);
    expect(tracker.mode).toBeNull();
    expect(tracker.commandMode).toEqual(goal);
    // 目标开着时模式片段是 goal，会话文件里的旧模式不能盖过来。
    expect(tracker.observeSessionMode({ kind: "precise" })).toBe(false);
    expect(tracker.mode).toBeNull();

    tracker.observe({ ...baseFacts, mode: null });
    tracker.observeSessionMode({ kind: "vibe" });
    expect(tracker.mode).toEqual({ kind: "vibe" });
    // 卡片被选择器 / 审批换掉：保留上一次的值。
    expect(tracker.observe({ ...baseFacts, composer: false })).toBe(false);
    expect(tracker.mode).toEqual({ kind: "vibe" });
    tracker.reset();
    expect(tracker.mode).toBeNull();
    expect(tracker.commandMode).toBeNull();
  });
});

describe("SessionModeTracker：增量读会话文件的 mode_change", () => {
  let scratch: string;
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-mode-session-"));
  });
  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("按追加顺序更新 plan → precise → vibe → none；goal 覆盖掉 composerMode", async () => {
    const file = path.join(scratch, "session.jsonl");
    const line = (entry: object) => `${JSON.stringify(entry)}\n`;
    await writeFile(
      file,
      line({ type: "session", version: 3, id: "s", timestamp: "2026-12-18T00:00:00.000Z", cwd: scratch }) +
        line({ type: "mode_change", id: "m1", mode: "plan" }),
    );
    expect((await readSessionFile(file)).mode.current()).toEqual({ kind: "plan", paused: false });
    await appendFile(file, line({ type: "mode_change", id: "m2", mode: "precise" }));
    expect((await readSessionFile(file)).mode.current()).toEqual({ kind: "precise" });
    await appendFile(file, line({ type: "mode_change", id: "m3", mode: "goal" }));
    expect((await readSessionFile(file)).mode.current()).toBeNull();
    await appendFile(file, line({ type: "mode_change", id: "m4", mode: "vibe" }));
    expect((await readSessionFile(file)).mode.current()).toEqual({ kind: "vibe" });
    await appendFile(file, line({ type: "mode_change", id: "m5", mode: "none" }));
    expect((await readSessionFile(file)).mode.current()).toBeNull();
  });
});

function composerDoc(): TspDocument {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline", title: "omp", role: "omp.session" } } as never);
  applyMessage(doc, {
    verb: "f",
    body: { sf: "s:1", s: 1, ops: [["add", "main", "s:1", null, { id: "main", k: "col", p: {} }]] },
  } as never);
  return doc;
}

function addWarning(doc: TspDocument, text: string, frame: number, id = "z"): void {
  applyMessage(doc, {
    verb: "f",
    body: {
      sf: "s:1",
      s: frame,
      ops: [
        [
          "add",
          id,
          "main",
          null,
          {
            id,
            k: "row",
            p: { role: "omp.notice.warning", tone: "warning", gap: "sm", align: "start" },
            c: [
              { id: `${id}.0`, k: "icon", p: { name: "warning", tone: "warning", aria: "Warning" } },
              { id: `${id}.1`, k: "text", p: { wrap: "word", grow: 1, shrink: 1, spans: [{ t: text }] } },
            ],
          },
        ],
      ],
    },
  } as never);
}

function commandHost(options: {
  mode: () => ComposerMode | null;
  onSend?: (event: Record<string, unknown>) => void;
  doc?: TspDocument;
}): { host: TspCommandsHost; sent: Record<string, unknown>[] } {
  const doc = options.doc ?? createDocument();
  const sent: Record<string, unknown>[] = [];
  const session = {
    document: doc,
    sendEvent: (event: Record<string, unknown>) => {
      sent.push(event);
      options.onSend?.(event);
    },
  } as unknown as TspSession;
  const host: TspCommandsHost = {
    start: async () => {},
    session: () => session,
    liveSession: () => session,
    awaitComposer: async () => ({ sf: "s:1", id: "ed" }),
    awaitDocument: async (check) => {
      const value = check(doc);
      if (value === null) throw new Error("timeout");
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
    commandMode: options.mode,
    refreshSessionMode: async () => {},
    goal: {} as TspCommandsHost["goal"],
  };
  return { host, sent };
}

describe("runModeCommand：omp 19.8 用警告行拒绝，发之前按当前模式拦截", () => {
  it("omp 写 row role=omp.notice.warning：把原文作为拒绝原因抛出，不误报超时", async () => {
    const doc = composerDoc();
    const { host, sent } = commandHost({
      mode: () => null,
      doc,
      onSend: () => addWarning(doc, "Exit plan mode first.", 2),
    });
    const commands = new TspCommands(host);
    await expect(commands.runModeCommand("precise", "/precise")).rejects.toThrow("Exit plan mode first.");
    expect(sent).toEqual([{ ev: "send", sf: "s:1", id: "ed", text: "/precise" }]);
  });

  it("当前是 plan 时 /precise 不发出去，直接报 omp 的拒绝原因；当前是 precise 时可以发（退出）", async () => {
    const doc = composerDoc();
    addWarning(doc, "Old warning.", 2);
    let mode: ComposerMode | null = { kind: "plan", paused: false };
    const { host, sent } = commandHost({
      mode: () => mode,
      doc,
      onSend: () => {
        mode = null;
      },
    });
    const commands = new TspCommands(host);
    await expect(commands.runModeCommand("precise", "/precise")).rejects.toThrow("Exit plan mode first.");
    expect(sent).toEqual([]);

    mode = { kind: "precise" };
    await expect(commands.runModeCommand("precise", "/precise")).resolves.toBe("");
    expect(sent).toHaveLength(1);
  });

  it("/goal 在 precise 模式下被拒时把 omp 的警告行原文抛出（Exit precise mode first.）", async () => {
    const doc = composerDoc();
    const { host } = commandHost({
      mode: () => ({ kind: "precise" }),
      doc,
      onSend: () => addWarning(doc, "Exit precise mode first.", 2),
    });
    host.goal = { goal: null, expectObjective: () => {} } as TspCommandsHost["goal"];
    const commands = new TspCommands(host);
    await expect(commands.goal("create", "Ship it")).rejects.toThrow("Exit precise mode first.");
  });

  it("轮询 refreshSessionMode：composer.bar 去掉 mode 时等会话文件回读变成预期模式", async () => {
    vi.useFakeTimers();
    try {
      let mode: ComposerMode | null = null;
      const { host } = commandHost({ mode: () => mode });
      let reads = 0;
      const checkReady = Promise.withResolvers<void>();
      let check: (() => unknown) | null = null;
      const result = Promise.withResolvers<unknown>();
      host.refreshSessionMode = async () => {
        reads += 1;
        if (reads < 2) return;
        mode = { kind: "precise" };
        const value = check?.();
        if (value !== null && value !== undefined) result.resolve(value);
      };
      host.awaitDocument = <T>(runCheck: (document: TspDocument) => T | null): Promise<T> => {
        check = () => runCheck(createDocument());
        checkReady.resolve();
        return result.promise as Promise<T>;
      };
      const commands = new TspCommands(host);
      const pending = commands.runModeCommand("precise", "/precise");
      await checkReady.promise;
      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toBe("");
      expect(reads).toBeGreaterThan(1);
      expect(mode).toEqual({ kind: "precise" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("模式命令发送的文本", () => {
  it("parseTaskCommand 接受 sealed precise（别的 kind 仍被拒）", () => {
    expect(taskCommandText(parseTaskCommand({ kind: "precise" }))).toBe("/precise");
    expect(() => parseTaskCommand({ kind: "precise2" })).toThrow();
  });
});
