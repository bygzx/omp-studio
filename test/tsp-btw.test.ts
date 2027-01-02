// 旁路提问（/btw）读 TSP 文档的纯函数（src/shared/tsp/btw.ts）：用 omp 18.12.5 的真实录制逐帧验证——
//   fixtures/tsp/btw.jsonl       主轮在流式输出时提问 pong → 再问 ping → 裸 /btw 选回第一个话题追问 → 取消一个长回答
//   fixtures/tsp/btw-error.jsonl 无效 API key：提问失败（Failed + omp.btw.error）、对失败的话题追问
// 以及磁盘上的 btw-history/entry-*.json（同一次录制的原文）。
import { describe, expect, it } from "vitest";
import type { BtwHistoryRecord } from "../src/shared/btw.ts";
import { applyMessage, createDocument } from "../src/shared/tsp/document.ts";
import { findMessageTarget, hasBlockingPanel } from "../src/shared/tsp/gate.ts";
import {
  btwButtonEvent,
  btwStatusFromMeta,
  btwViewRunning,
  findBtwView,
  findBtwNotes,
  isBtwNode,
  normalizeBtwQuestion,
  parseBtwEntry,
  resolveViewRecordId,
  type BtwView,
} from "../src/shared/tsp/btw.ts";
import { loadTspFixture, recordedUserEvents, tspDocMessages } from "./tsp-fixtures.ts";

interface Step {
  /** 这一帧之前录制里用户的操作数（含第一句话）。 */
  userEvents: number;
  view: BtwView | null;
  /** 这一帧时文档的几项读数（文档是原地更新的，之后再读就变了）。 */
  overlayParent: string | null;
  userMessages: string[];
  target: ReturnType<typeof findMessageTarget>;
  blocking: boolean;
}

/** 逐帧放录制，每帧之后读一次弹窗。 */
function replay(name: string): { steps: Step[]; events: Record<string, unknown>[] } {
  const lines = loadTspFixture(name);
  const events = recordedUserEvents(lines);
  const doc = createDocument();
  const steps: Step[] = [];
  let seenEvents = 0;
  for (const line of lines) {
    if (line.dir === "in" && typeof line.body === "object" && line.body !== null) {
      if ((line.body as Record<string, unknown>)["ev"] !== "ack") seenEvents += 1;
      continue;
    }
    const message = tspDocMessages([line])[0]?.message;
    if (!message) continue;
    applyMessage(doc, message);
    const surface = doc.surfaces.get("s:1");
    const nodes = surface ? [...surface.nodes.values()] : [];
    steps.push({
      userEvents: seenEvents,
      view: findBtwView(doc),
      overlayParent: nodes.find((node) => node.k === "overlay" && isBtwNode(node))?.parent ?? null,
      userMessages: nodes.filter((node) => node.p["role"] === "omp.user").map((node) => JSON.stringify(node.p)),
      target: findMessageTarget(doc),
      blocking: hasBlockingPanel(doc),
    });
  }
  return { steps, events: events.map((entry) => entry.event) };
}

const pong = replay("btw");
const failed = replay("btw-error");

/** 弹窗存在的帧里，第一问是 `question` 的最后一次读到的视图。 */
function lastViewOf(steps: readonly Step[], question: string): BtwView {
  const view = steps.findLast((step) => step.view?.turns[0]?.question === question)?.view;
  if (!view) throw new Error(`no view for ${question}`);
  return view;
}

describe("弹窗节点（btw.jsonl，omp 18.12.5）", () => {
  it("isBtwNode：识别旁路 overlay、旧便签和 aside 卡根节点，不误判其它节点", () => {
    expect(isBtwNode({ p: { role: "omp.overlay.btwHistory" } })).toBe(true);
    expect(isBtwNode({ p: { role: "omp.btw.note" } })).toBe(true);
    expect(isBtwNode({ p: { role: "omp.btw.note.folded" } })).toBe(true);
    expect(isBtwNode({ p: { role: "omp.btw.aside" } })).toBe(true);
    expect(isBtwNode({ p: { role: "omp.btw.aside.answer" } })).toBe(true);
    expect(isBtwNode({ p: { role: "omp.btw.note.turn" } })).toBe(false);
    expect(isBtwNode({ p: { role: "omp.overlay.jobs" } })).toBe(false);
    expect(isBtwNode({ p: {} })).toBe(false);
  });

  it("提问时 main 里什么也不加（没有 omp.user / 排队），弹窗只在 layer 里；输入框照常是发送目标", () => {
    const open = pong.steps.filter((step) => step.view !== null);
    expect(open.length).toBeGreaterThan(0);
    for (const step of open) {
      expect(step.overlayParent).toBe("layer");
      // "/btw" 这句话没有被 omp 当成用户消息回显到 main 里。
      for (const message of step.userMessages) expect(message).not.toContain("/btw");
      expect(step.blocking).toBe(false);
      expect(step.target).toMatchObject({ kind: "ready", sf: "s:1", id: "j.line/input" });
    }
  });

  it("回答中：第一问 = 问题、状态 running、有 stop 和 close 按钮、没有话题列表；收尾后 stop 换成 follow-up", () => {
    const running = pong.steps.filter(
      (step) => step.view?.turns[0]?.question === "Reply with exactly the word: pong" && btwViewRunning(step.view),
    );
    expect(running.length).toBeGreaterThan(0);
    const first = running[0]!.view!;
    expect(first.list).toBeNull();
    expect(first.turns).toEqual([
      {
        kind: "question",
        question: "Reply with exactly the word: pong",
        status: "running",
        answer: "",
        error: undefined,
      },
    ]);
    expect(Object.keys(first.buttons).sort()).toEqual(["close", "stop"]);
    const done = lastViewOf(pong.steps, "Reply with exactly the word: pong");
    expect(done.turns[0]).toMatchObject({ status: "complete", answer: "pong" });
    expect(Object.keys(done.buttons).sort()).toEqual(["close", "follow-up"]);
  });

  it("答案是流式追加的：每帧的答案都是后一帧答案的前缀", () => {
    const essay = pong.steps
      .map((step) => step.view)
      .filter((view): view is BtwView => view?.turns[0]?.question === "Write a 400 word essay about trees.");
    expect(essay.length).toBeGreaterThan(10);
    const answers = essay.map((view) => view.turns[0]!.answer);
    for (let i = 1; i < answers.length; i += 1) expect(answers[i]!.startsWith(answers[i - 1]!)).toBe(true);
    expect(answers.at(-1)!.length).toBeGreaterThan(answers[0]!.length);
  });

  it("取消（stop）→ 状态 Cancelled，保留已收到的部分答案；之后不再回答中", () => {
    const cancelled = lastViewOf(pong.steps, "Write a 400 word essay about trees.");
    expect(cancelled.turns[0]).toMatchObject({ status: "cancelled" });
    expect(cancelled.turns[0]!.answer.startsWith("# Trees")).toBe(true);
    expect(btwViewRunning(cancelled)).toBe(false);
  });

  it("两个话题起：左边有 list，item id 的最后一段是话题 id，selected 是新的那个；右边只有选中话题的问答", () => {
    const withList = pong.steps.find(
      (step) => step.view?.list && step.view.turns[0]?.question === "Reply with exactly the word: ping",
    )!.view!;
    expect(withList.list!.items.map((item) => item.question)).toEqual([
      "Reply with exactly the word: ping",
      "Reply with exactly the word: pong",
    ]);
    expect(withList.list!.selected).toBe(withList.list!.items[0]!.recordId);
    expect(withList.list!.items[0]!.running).toBe(true);
    expect(withList.list!.items[1]!.running).toBe(false);
    expect(withList.turns).toHaveLength(1);
  });
});

describe("驱动弹窗的事件和录制逐字相同", () => {
  const select = pong.events.find((event) => event["ev"] === "select")!;
  const actions = pong.events.filter((event) => event["ev"] === "action");

  it("历史列表有两个话题，选中前默认是当前新话题（ping）", () => {
    const history = pong.steps.findLast(
      (step) => step.userEvents === pong.events.indexOf(select) && step.view?.list,
    )!.view!;
    expect(history.list!.items).toHaveLength(2);
    expect(history.list!.items.map((item) => item.recordId)).toContain(history.list!.selected);
    expect(history.turns[0]!.question).toBe("Reply with exactly the word: ping");
  });

  it("选中后右边换成被选话题（pong）的问答，并有 follow-up 按钮", () => {
    const selected = pong.steps.find(
      (step) => step.userEvents > pong.events.indexOf(select) && step.view?.turns[0]?.question.endsWith("pong"),
    )!.view!;
    expect(selected.list!.selected).toBe(selected.list!.items.find((item) => item.question.endsWith("pong"))!.recordId);
    expect(selected.turns[0]).toMatchObject({ status: "complete", answer: "pong" });
    expect(selected.buttons["follow-up"]).toBeDefined();
  });

  it("追问：点 follow-up → 出现输入框（空）→ edit 填字 → 点 send → 新的一问 running → 收尾", () => {
    const followIndex = pong.events.findIndex((event) => event["act"] === "follow-up");
    const composing = pong.steps.find((step) => step.userEvents === followIndex + 1 && step.view?.composer)!.view!;
    expect(composing.composer).toMatchObject({ text: "" });
    expect(btwButtonEvent(composing, "send")).toEqual(actions.find((event) => event["act"] === "send"));
    const asked = pong.steps.find(
      (step) => step.view?.turns.length === 2 && step.view.turns[1]!.question === "Say gamma",
    )!.view!;
    expect(asked.turns[1]).toMatchObject({ kind: "followUp", status: "running" });
    const done = lastViewOf(pong.steps, "Reply with exactly the word: pong");
    expect(done.turns[1]).toMatchObject({
      kind: "followUp",
      question: "Say gamma",
      status: "complete",
      answer: "gamma",
    });
  });

  it("close / stop / follow-up 的 action 事件和录制相同", () => {
    expect(actions.map((event) => event["act"])).toEqual([
      "close",
      "close",
      "follow-up",
      "send",
      "close",
      "stop",
      "close",
    ]);
    const stopAt = pong.events.findIndex((event) => event["act"] === "stop");
    const stopStep = pong.steps.findLast((step) => step.userEvents === stopAt)!;
    expect(btwButtonEvent(stopStep.view!, "stop")).toEqual(actions.find((event) => event["act"] === "stop"));
  });
});

describe("状态词和失败（btw-error.jsonl，无效 API key）", () => {
  it("meta 状态词：Answering / Cancelled / Failed / Interrupted；只有时间 = complete", () => {
    expect(btwStatusFromMeta("Oct 21, 2026, 18:27  ·  ● Answering")).toBe("running");
    expect(btwStatusFromMeta("Oct 21, 2026, 18:22  ·  Cancelled")).toBe("cancelled");
    expect(btwStatusFromMeta("Oct 21, 2026, 18:27  ·  Failed")).toBe("error");
    expect(btwStatusFromMeta("Oct 21, 2026, 18:27  ·  Interrupted")).toBe("interrupted");
    expect(btwStatusFromMeta("Oct 21, 2026, 18:14")).toBe("complete");
  });

  it("失败的一问：状态 error，错误文字取 omp.btw.error；仍可 follow-up，没有 stop", () => {
    const view = lastViewOf(
      failed.steps.filter((step) => step.userEvents <= 1),
      "Reply with exactly the word: pong",
    );
    expect(view.turns[0]).toMatchObject({ status: "error", answer: "" });
    expect(view.turns[0]!.error).toMatch(/^401 Authentication Fails/);
    expect(view.buttons["follow-up"]).toBeDefined();
    expect(view.buttons["stop"]).toBeUndefined();
  });

  it("对失败话题追问也失败：两问都是 error，error 字段各自带着", () => {
    const view = failed.steps.findLast((step) => step.view?.turns.length === 2)!.view!;
    expect(view.turns.map((turn) => [turn.kind, turn.status])).toEqual([
      ["question", "error"],
      ["followUp", "error"],
    ]);
    expect(view.turns[0]!.error).toMatch(/401/);
    expect(view.turns[1]).toMatchObject({ kind: "followUp", question: "again", status: "error" });
    expect(view.turns[1]!.error).toMatch(/401/);
  });
});

describe("视图 id 解析与问题文字规整", () => {
  it("resolveViewRecordId：有 list 用选中项的 id；只有一个话题时按第一问找最新的同问话题", () => {
    const single = pong.steps.find(
      (step) => step.view?.list === null && step.view?.turns[0]?.question === "Reply with exactly the word: pong",
    )!.view!;
    const topic = (id: string, createdAt: number): BtwHistoryRecord => ({
      id,
      leafId: null,
      question: "Reply with  exactly the word: pong ",
      answer: "",
      status: "complete",
      createdAt,
      updatedAt: createdAt,
    });
    expect(resolveViewRecordId(single, [topic("old", 1), topic("new", 2)])).toBe("new");
    expect(resolveViewRecordId(single, [])).toBeNull();
    const withList = pong.steps.find((step) => step.view?.list)!.view!;
    expect(resolveViewRecordId(withList, [])).toBe(withList.list!.selected);
  });

  it("normalizeBtwQuestion：空白折叠、去首尾", () => {
    expect(normalizeBtwQuestion("  a \n b\t c ")).toBe("a b c");
  });
});

// omp 18.12.5 实测落盘的 btw-history/entry-<id>.json（录制 btw.jsonl 同一次运行，两个话题；第一个带追问）。
const ENTRY_PONG = `{"question":"Reply with exactly the word: pong","answer":"pong","status":"complete","createdAt":1792607787172,"updatedAt":1792607788252,"id":"15af3d5a2937f9fd","leafId":"128a0b51","followUps":[{"question":"Say gamma","answer":"gamma","status":"complete","createdAt":1792607813434,"updatedAt":1792607814500}]}`;
const ENTRY_PING = `{"question":"Reply with exactly the word: ping","answer":"ping","status":"complete","createdAt":1792607801182,"updatedAt":1792607802244,"id":"15af3d67d7b7f9ff","leafId":"eb55420a"}`;

describe("磁盘上的 btw-history", () => {
  it("parseBtwEntry：话题 + 追问；缺 leafId 当 null；认不出的返回 null", () => {
    const record = parseBtwEntry(ENTRY_PONG)!;
    expect(record).toMatchObject({ id: "15af3d5a2937f9fd", leafId: "128a0b51", status: "complete" });
    expect(record.followUps).toEqual([
      {
        question: "Say gamma",
        answer: "gamma",
        status: "complete",
        createdAt: 1792607813434,
        updatedAt: 1792607814500,
      },
    ]);
    expect(parseBtwEntry(ENTRY_PING)!.followUps).toBeUndefined();
    const noLeaf = { ...JSON.parse(ENTRY_PING), leafId: undefined };
    expect(parseBtwEntry(JSON.stringify(noLeaf))!.leafId).toBeNull();
    expect(parseBtwEntry("{")).toBeNull();
    expect(parseBtwEntry(JSON.stringify({ ...JSON.parse(ENTRY_PING), status: "weird" }))).toBeNull();
    expect(parseBtwEntry(JSON.stringify({ ...JSON.parse(ENTRY_PING), id: "" }))).toBeNull();
    expect(parseBtwEntry(JSON.stringify({ ...JSON.parse(ENTRY_PING), followUps: [{}] }))).toBeNull();
  });
});

describe("便签（btw-19.jsonl，omp 19.0.1）", () => {
  /** 逐帧放录制，每帧读一次便签。 */
  const frames = (() => {
    const doc = createDocument();
    const out: ReturnType<typeof findBtwNotes>[] = [];
    for (const { message } of tspDocMessages(loadTspFixture("btw-19"))) {
      applyMessage(doc, message);
      out.push(findBtwNotes(doc));
    }
    return out;
  })();
  const final = frames.at(-1)!;

  it("每个新问题一张便签，按提问顺序；收尾后第一问 = 问题、答案是 omp 的回复、没有状态词即 complete", () => {
    expect(final.map((note) => note.turns[0]?.question)).toEqual([
      "Reply with exactly the word: pong",
      "Reply with exactly the word: ping",
      "Write a 400 word essay about trees.",
    ]);
    expect(final[1]!.turns).toEqual([
      {
        kind: "question",
        question: "Reply with exactly the word: ping",
        status: "complete",
        answer: "ping",
        error: undefined,
      },
    ]);
  });

  it("回答中：状态 running，答案还没到时是空串（Thinking… 不算答案）", () => {
    const first = frames.find((notes) => notes.length === 1)!;
    expect(first[0]!.turns[0]).toMatchObject({ status: "running", answer: "" });
  });

  it("经历史弹窗追问后，便签里多一问（kind followUp，问题是追问的原文）", () => {
    expect(final[0]!.turns.map((turn) => [turn.kind, turn.question, turn.answer, turn.status])).toEqual([
      ["question", "Reply with exactly the word: pong", "pong", "complete"],
      ["followUp", "Now reply with exactly the word: again", "again", "complete"],
    ]);
  });

  it("取消便签上最新一问后最新状态词是 cancelled", () => {
    expect(final[2]!.turns[0]).toMatchObject({ status: "cancelled" });
  });
});
