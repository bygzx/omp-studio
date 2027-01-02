import { describe, expect, it } from "vitest";
import { modeCommandDone, type ComposerMode } from "../src/shared/tsp/composer-facts.ts";
import { applyMessage, createDocument } from "../src/shared/tsp/document.ts";
import { deriveTaskStatus, hasRunningWork, type TspTaskStatus } from "../src/shared/tsp/task-status.ts";
import { loadTspFixture, recordedUserEvents, tspDocMessages } from "./tsp-fixtures.ts";

/**
 * 每份录制逐条消息（o、f…，序号从 0 起；omp 18.13 及更早发的 `t` 调色板不算）重放，返回应用该消息之后的状态。
 * 期望值是对着录制里的节点树和用户操作时间核对出来的（见 task-status.ts 的依据）：
 * 序号 = 这一条消息应用之后状态变成它，直到下一个边界。
 */
function replay(name: string) {
  const lines = loadTspFixture(name);
  const messages = tspDocMessages(lines);
  const doc = createDocument();
  const steps = messages.map(({ t, message }) => {
    applyMessage(doc, message);
    return { t, ...deriveTaskStatus(doc), runningWork: hasRunningWork(doc) };
  });
  return { steps, user: recordedUserEvents(lines) };
}

/** [起点序号, 状态] 的分段表 → 每条消息的期望状态。 */
function expectSegments(steps: { status: TspTaskStatus }[], segments: [number, TspTaskStatus][]): void {
  const actual = steps.map((step) => step.status);
  const expected = actual.map((_, index) => segments.findLast(([from]) => from <= index)?.[1]);
  expect(actual).toEqual(expected);
}

describe("deriveTaskStatus：omp 18.12.3 的录制逐帧", () => {
  it("task：发出消息的那一帧起一直在跑（多个并行子代理、工具），最后一帧回到空闲", () => {
    const { steps } = replay("task");
    expect(steps).toHaveLength(144);
    expectSegments(steps, [
      [0, "idle"],
      [8, "running"],
      [142, "idle"],
    ]);
    // 回合结束那一帧，待办面板（omp.hud.activity）还在，但不是"在跑"。
    expect(steps[142]?.working).toBe(false);
    expect(steps.every((step) => step.ask === null)).toBe(true);
  });

  it("ask：提问期间 needs_you（带问题文字），答完回到 running，回答完毕后 idle", () => {
    const { steps, user } = replay("ask");
    expectSegments(steps, [
      [0, "idle"],
      [8, "running"],
      [18, "needs_you"],
      [20, "running"],
      [38, "idle"],
    ]);
    expect(steps[18]?.ask).toEqual({ title: "这个项目你最看重哪个方向?", approval: false });
    // 提问时 composer 被换掉，但运行状态行还在：任务没有结束。
    expect(steps[18]?.working).toBe(true);
    // 以用户回答的时间为准：回答之前最后一帧在等，之后第一帧不再等。
    const answeredAt = user.find((entry) => entry.event["ev"] === "activate")!.t;
    const before = steps.findLast((step) => step.t < answeredAt)!;
    const after = steps.find((step) => step.t > answeredAt)!;
    expect(before.status).toBe("needs_you");
    expect(after.status).toBe("running");
  });

  it("approval：审批门出现到点了 Approve 之间 needs_you，之后继续跑，结束 idle", () => {
    const { steps, user } = replay("approval");
    expectSegments(steps, [
      [0, "idle"],
      [8, "running"],
      [16, "needs_you"],
      [18, "running"],
      [21, "idle"],
    ]);
    expect(steps[16]?.ask).toEqual({ title: "Allow tool: bash", approval: true });
    const approvedAt = user.find((entry) => entry.event["act"] === "approve")!.t;
    expect(steps.findLast((step) => step.t < approvedAt)?.status).toBe("needs_you");
    expect(steps.find((step) => step.t > approvedAt)?.status).toBe("running");
  });

  it("approval-19-8：omp.approval 卡是审批门，批准后回到 running，最后 idle", () => {
    const { steps } = replay("approval-19-8");
    expectSegments(steps, [
      [0, "idle"],
      [4, "running"],
      [7, "needs_you"],
      [8, "running"],
      [11, "idle"],
    ]);
    expect(steps[7]?.ask).toEqual({ title: "bash", approval: true });
    // 审批时 omp.working 行还在：任务没有结束。
    expect(steps[7]?.working).toBe(true);
    expect(steps[8]?.ask).toBeNull();
  });

  it("picker、slash：选择器、斜杠菜单、设置面板（另一个 screen surface）都不是在跑也不是在等", () => {
    for (const name of ["picker", "slash"])
      expect(new Set(replay(name).steps.map((step) => step.status))).toEqual(new Set(["idle"]));
  });

  it("没有 dock 的文档（刚握手、surface 还没画）是 idle", () => {
    expect(deriveTaskStatus(createDocument())).toEqual({
      status: "idle",
      working: false,
      ask: null,
      loader: null,
      modal: null,
    });
  });
});

describe("hasRunningWork", () => {
  it("回合进行中有 pending 的工具/子代理卡片；回合结束后都是 done", () => {
    const { steps } = replay("task");
    expect(steps.slice(8, 142).some((step) => step.runningWork)).toBe(true);
    expect(steps[142]?.runningWork).toBe(false);
    expect(steps[143]?.runningWork).toBe(false);
  });
});

describe("hasRunningWork：--resume 之后（omp 18.12.6 录制 resume）", () => {
  it("重放出来的旧子代理写着 pending、它的 task 卡片已经 done：不算还有工作，任务可以关闭、回收", () => {
    const { steps } = replay("resume");
    expect(steps.at(-1)?.runningWork).toBe(false);
  });
});

describe("deriveTaskStatus：omp 19.9 的 dock 提问卡（测试内构造节点树）", () => {
  /** 19.9 形状：dock → omp.dock.dialog → omp.ask.card（body 里 legend 带题目）；可选再放一张 omp.approval 审批卡。 */
  function dockAskDoc(withApproval = false) {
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
            "dock/dialog",
            "dock",
            null,
            {
              id: "dock/dialog",
              k: "col",
              p: { role: "omp.dock.dialog" },
              c: [
                {
                  id: "dock/dialog/ask",
                  k: "col",
                  p: { role: "omp.ask.card" },
                  c: [
                    {
                      id: "dock/dialog/ask/body",
                      k: "col",
                      p: { role: "omp.ask.card.body" },
                      c: [
                        {
                          id: "dock/dialog/ask/body/legend",
                          k: "text",
                          p: { role: "omp.ask.legend", text: "Pick one" },
                        },
                      ],
                    },
                    { id: "dock/dialog/ask/actions", k: "row", p: { role: "omp.actions" } },
                  ],
                },
                ...(withApproval
                  ? [
                      {
                        id: "dock/dialog/approval",
                        k: "col" as const,
                        p: { role: "omp.approval" },
                        c: [
                          {
                            id: "dock/dialog/approval/title",
                            k: "text" as const,
                            p: { role: "omp.approval.title", text: "bash" },
                          },
                        ],
                      },
                    ]
                  : []),
              ],
            },
          ],
        ],
      },
    });
    return doc;
  }

  it("提问开着：needs_you，ask.approval 为 false，标题是 legend 文字", () => {
    const status = deriveTaskStatus(dockAskDoc());
    expect(status.status).toBe("needs_you");
    expect(status.ask).toEqual({ title: "Pick one", approval: false });
  });

  it("移除提问卡（del 同步清父 c 和 nodes）：没有其它运行迹象时为 idle，ask 为 null", () => {
    const doc = dockAskDoc();
    applyMessage(doc, {
      verb: "f",
      body: { sf: "s:1", s: 2, ops: [["del", "dock/dialog/ask"]] },
    });
    const status = deriveTaskStatus(doc);
    expect(status.ask).toBeNull();
    expect(status.status).toBe("idle");
    const sf = doc.surfaces.get("s:1")!;
    expect(sf.nodes.has("dock/dialog/ask")).toBe(false);
    expect(sf.nodes.get("dock/dialog")?.c).toEqual([]);
  });

  it("同时有 omp.approval 审批卡：移除提问卡后变成审批门（approval 为 true）", () => {
    const doc = dockAskDoc(true);
    applyMessage(doc, {
      verb: "f",
      body: { sf: "s:1", s: 2, ops: [["del", "dock/dialog/ask"]] },
    });
    const status = deriveTaskStatus(doc);
    expect(status.status).toBe("needs_you");
    expect(status.ask).toEqual({ title: "bash", approval: true });
  });
});

describe("deriveTaskStatus：omp 19.8 的 hook-confirm 确认框（hook-confirm）", () => {
  /** dock → dock/dialog（omp.dock.dialog）→ confirm（omp.overlay.hook-confirm），标题在 omp.hook-select.title。 */
  function hookConfirmDoc() {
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
            "dock/dialog",
            "dock",
            null,
            {
              id: "dock/dialog",
              k: "col",
              p: { role: "omp.dock.dialog" },
              c: [
                {
                  id: "dock/dialog/confirm",
                  k: "col",
                  p: { role: "omp.overlay.hook-confirm" },
                  c: [
                    {
                      id: "dock/dialog/confirm/title",
                      k: "text",
                      p: { role: "omp.hook-select.title", text: "Drop goal?" },
                    },
                    { id: "dock/dialog/confirm/yes", k: "button", p: { role: "omp.btn", text: "Yes" } },
                    { id: "dock/dialog/confirm/no", k: "button", p: { role: "omp.btn", text: "No" } },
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

  it("dock/dialog 下的 hook-confirm 是 modal：needs_you、标题取说明文字，不算提问", () => {
    const doc = hookConfirmDoc();
    const status = deriveTaskStatus(doc);
    expect(status.status).toBe("needs_you");
    expect(status.modal).toEqual({ title: "Drop goal?" });
    expect(status.ask).toBeNull();
    expect(status.working).toBe(false);
  });

  it("确认框打开时 /plan 的命令不误判完成，关掉后回到未完成", () => {
    const plan: ComposerMode = { kind: "plan", paused: false };
    const doc = hookConfirmDoc();
    const open = deriveTaskStatus(doc).modal !== null;
    expect(modeCommandDone("plan", plan, plan, open)).toBe(true);
    // 不是 hook-confirm 的任意弹窗不会让 modal 为真（这里只验证关掉后的基线）。
    applyMessage(doc, {
      verb: "f",
      body: { sf: "s:1", s: 2, ops: [["del", "dock/dialog/confirm"]] },
    });
    const closed = deriveTaskStatus(doc);
    expect(closed.modal).toBeNull();
    expect(closed.status).toBe("idle");
    expect(modeCommandDone("plan", plan, plan, closed.modal !== null)).toBe(false);
  });

  it("studio 自己驱动的 overlay（context report、/jobs、btwHistory）和审批、ask 录制全程不算 modal", () => {
    for (const name of [
      "context-report",
      "context-report-18.13",
      "scroll-report",
      "handoff-ok",
      "handoff-error",
      "button-ask",
      "jobs-19-8",
      "jobs-bash-18126",
      "jobs-chart",
      "jobs-kill",
      "hub-steer",
      "btw",
      "btw-19",
      "btw-error",
      "btw-stop",
      "ask",
      "approval",
      "approval-19-8",
    ]) {
      const { steps } = replay(name);
      expect(
        steps.every((step) => step.modal === null),
        name,
      ).toBe(true);
    }
  });
});
