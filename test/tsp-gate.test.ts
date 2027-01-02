import { describe, expect, it } from "vitest";
import { applyMessage, createDocument, nodeRole } from "../src/shared/tsp/document.ts";
import {
  GATE_ACTION_APPROVE,
  GATE_ACTION_DENY,
  GATE_ACTION_DETAILS,
  findGateButton,
  findMessageTarget,
  hasLiveScreen,
  isApprovalDuplicateButton,
  type TspMessageTarget,
} from "../src/shared/tsp/gate.ts";
import { deriveTaskStatus } from "../src/shared/tsp/task-status.ts";
import { loadTspFixture, recordedUserEvents, tspDocMessages } from "./tsp-fixtures.ts";

/** 每份录制逐条消息重放，返回应用该消息之后的每一步（用法同 tsp-task-status.test.ts）。 */
function replay(name: string) {
  const doc = createDocument();
  return tspDocMessages(loadTspFixture(name)).map(({ message }) => {
    applyMessage(doc, message);
    return {
      target: findMessageTarget(doc),
      ask: deriveTaskStatus(doc).ask,
      approve: findGateButton(doc, GATE_ACTION_APPROVE),
      deny: findGateButton(doc, GATE_ACTION_DENY),
      details: findGateButton(doc, GATE_ACTION_DETAILS),
      screen: hasLiveScreen(doc),
    };
  });
}

const kinds = (steps: { target: TspMessageTarget }[]) => steps.map((step) => step.target.kind);

describe("approval.jsonl：审批期间输入框还在，发消息 = 拒绝并说明理由", () => {
  const steps = replay("approval");
  const waiting = steps.filter((step) => step.ask !== null);

  it("审批卡出现后 composer 的编辑器仍是发送目标，并标明有审批在等", () => {
    expect(waiting.length).toBeGreaterThan(0);
    for (const step of waiting) {
      expect(step.ask).toEqual({ title: "Allow tool: bash", approval: true });
      expect(step.target).toEqual({ kind: "ready", sf: "s:1", id: "j.line/input", approval: true });
    }
  });

  it("审批前后是普通的可发送状态；启动时编辑器还没 sendable 是 pending", () => {
    expect(steps[0]?.target.kind).toBe("pending");
    const first = steps.findIndex((step) => step.ask !== null);
    const last = steps.findLastIndex((step) => step.ask !== null);
    expect(steps[first - 1]?.target).toEqual({ kind: "ready", sf: "s:1", id: "j.line/input", approval: false });
    expect(steps[last + 1]?.target).toEqual({ kind: "ready", sf: "s:1", id: "j.line/input", approval: false });
  });

  it("Details / Deny / Approve 三个按钮按动作名找到，门关掉后找不到", () => {
    for (const step of waiting) {
      expect(step.details).toEqual({ sf: "s:1", id: "t.actions/expand" });
      expect(step.deny).toEqual({ sf: "s:1", id: "t.actions/deny" });
      expect(step.approve).toEqual({ sf: "s:1", id: "t.actions/approve" });
    }
    const last = steps.findLastIndex((step) => step.ask !== null);
    expect(steps.slice(last + 1).every((step) => step.approve === null && step.deny === null)).toBe(true);
    expect(
      steps
        .slice(
          0,
          steps.findIndex((step) => step.ask !== null),
        )
        .every((step) => step.approve === null),
    ).toBe(true);
  });

  it("没有全屏面板", () => {
    expect(steps.every((step) => !step.screen)).toBe(true);
  });

  it("不画的只有底栏的 Deny / Approve：Details、选项、提问对话框和旁路提问的按钮都照画", () => {
    const hidden = (name: string) => {
      const doc = createDocument();
      const ids = new Set<string>();
      const buttons = new Set<string>();
      for (const { message } of tspDocMessages(loadTspFixture(name))) {
        applyMessage(doc, message);
        for (const sf of doc.live)
          for (const node of doc.surfaces.get(sf)!.nodes.values()) {
            if (nodeRole(node) === "omp.btn") buttons.add(node.id);
            if (isApprovalDuplicateButton(node, doc.surfaces.get(sf)!)) ids.add(node.id);
          }
      }
      return { hidden: [...ids].sort(), buttons: buttons.size };
    };
    expect(hidden("approval").hidden).toEqual(["t.actions/approve", "t.actions/deny"]);
    for (const name of ["ask", "ask-multi", "btw"]) {
      const result = hidden(name);
      expect(result.buttons).toBeGreaterThan(0);
      expect(result.hidden).toEqual([]);
    }
  });
});

describe("button-approval.jsonl（omp 18.18.6，hello 声明了 button）：门上的按钮是 button 节点，规则照旧", () => {
  const steps = replay("button-approval");
  const waiting = steps.filter((step) => step.ask !== null);

  it("Details / Deny / Approve 按动作名找得到（k=button），Ctrl+Enter 发的 approve 就是录制里 studio 发的那个", () => {
    expect(waiting.length).toBeGreaterThan(0);
    for (const step of waiting) {
      expect(step.details).toEqual({ sf: "s:1", id: "t.actions/expand" });
      expect(step.approve).toEqual({ sf: "s:1", id: "t.actions/approve" });
    }
    const sent = recordedUserEvents(loadTspFixture("button-approval")).map((entry) => entry.event);
    expect(sent).toContainEqual({ ev: "action", sf: "s:1", id: "t.actions/approve", act: "approve" });
  });

  it("isApprovalDuplicateButton 认得 button 节点：不画的还是 Deny / Approve", () => {
    const doc = createDocument();
    const hidden = new Set<string>();
    const kinds = new Set<string>();
    for (const { message } of tspDocMessages(loadTspFixture("button-approval"))) {
      applyMessage(doc, message);
      const surface = doc.surfaces.get("s:1")!;
      for (const node of surface.nodes.values()) {
        if (nodeRole(node) === "omp.btn") kinds.add(node.k);
        if (isApprovalDuplicateButton(node, surface)) hidden.add(`${node.k} ${node.id}`);
      }
    }
    expect([...kinds]).toEqual(["button"]);
    expect([...hidden].sort()).toEqual(["button t.actions/approve", "button t.actions/deny"]);
  });
});

describe("approval-19-8.jsonl（omp 19.8 原生审批）：omp.approval 卡、Deny/Approve 按钮是唯一入口", () => {
  const steps = replay("approval-19-8");
  const waiting = steps.filter((step) => step.ask !== null);

  it("omp.approval 卡被识别为审批门；composer 仍是发送目标并标明审批在等", () => {
    expect(waiting.length).toBe(1);
    for (const step of waiting) {
      expect(step.ask).toEqual({ title: "bash", approval: true });
      expect(step.target).toEqual({
        kind: "ready",
        sf: "s:1",
        id: "dock/composer/composer/line/input",
        approval: true,
      });
      expect(step.approve).toEqual({ sf: "s:1", id: "dock/composer/approval/0/actions/approve" });
      expect(step.deny).toEqual({ sf: "s:1", id: "dock/composer/approval/0/actions/deny" });
      // bash 的原生审批卡直接展示命令，没有 Details 按钮。
      expect(step.details).toBeNull();
    }
    const last = steps.findLastIndex((step) => step.ask !== null);
    expect(steps.slice(last + 1).every((step) => step.approve === null && step.deny === null)).toBe(true);
    expect(steps[last + 1]?.target).toMatchObject({ kind: "ready", approval: false });
  });

  it("Deny / Approve 不再被当成重复按钮隐藏（选项列表只有额外作用域）；旧审批仍隐藏重复按钮", () => {
    const doc = createDocument();
    const ids = new Set<string>();
    const buttons = new Set<string>();
    for (const { message } of tspDocMessages(loadTspFixture("approval-19-8"))) {
      applyMessage(doc, message);
      const surface = doc.surfaces.get("s:1")!;
      for (const node of surface.nodes.values()) {
        if (nodeRole(node) === "omp.btn") buttons.add(node.id);
        if (isApprovalDuplicateButton(node, surface)) ids.add(node.id);
      }
    }
    expect([...buttons].sort()).toEqual([
      "dock/composer/approval/0/actions/approve",
      "dock/composer/approval/0/actions/deny",
    ]);
    expect([...ids]).toEqual([]);
  });

  it("原生审批卡有 Details 按钮（如非 shell 工具）时能找到它，且不隐藏", () => {
    const doc = createDocument();
    applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline" } });
    applyMessage(doc, {
      verb: "f",
      body: {
        sf: "s:1",
        s: 1,
        ops: [
          ["add", "dock", "s:1", null, { id: "dock", k: "col" }],
          [
            "add",
            "dock/approval",
            "dock",
            null,
            {
              id: "dock/approval",
              k: "col",
              p: { role: "omp.approval" },
              c: [
                {
                  id: "dock/approval/bar",
                  k: "row",
                  p: { role: "omp.approval.bar" },
                  c: [
                    {
                      id: "dock/approval/bar/expand",
                      k: "button",
                      p: { role: "omp.btn", text: "Show all", actions: { click: "expand" } },
                    },
                  ],
                },
                {
                  id: "dock/approval/actions",
                  k: "row",
                  p: { role: "omp.actions" },
                  c: [
                    {
                      id: "dock/approval/actions/approve",
                      k: "button",
                      p: { role: "omp.btn", text: "Approve", actions: { click: "approve" } },
                    },
                  ],
                },
              ],
            },
          ],
        ],
      },
    });
    expect(findGateButton(doc, GATE_ACTION_DETAILS)).toEqual({ sf: "s:1", id: "dock/approval/bar/expand" });
    expect(findGateButton(doc, GATE_ACTION_APPROVE)).toEqual({ sf: "s:1", id: "dock/approval/actions/approve" });
    const surface = doc.surfaces.get("s:1")!;
    for (const node of surface.nodes.values()) expect(isApprovalDuplicateButton(node, surface)).toBe(false);
  });
});

describe("ask.jsonl：提问把输入框换掉，没有可发的地方", () => {
  const steps = replay("ask");
  const asking = steps.filter((step) => step.ask !== null);

  it("提问期间发送目标是 ask（不是审批），提问卡上没有审批按钮", () => {
    expect(asking.length).toBeGreaterThan(0);
    for (const step of asking) {
      expect(step.ask?.approval).toBe(false);
      expect(step.target).toEqual({ kind: "ask" });
      expect(step.approve).toBeNull();
    }
  });

  it("答完后恢复可发送", () => {
    const last = steps.findLastIndex((step) => step.ask !== null);
    expect(steps[last + 1]?.target.kind).toBe("ready");
  });
});

describe("slash.jsonl：/settings 开出 mode=screen 的 surface 盖住会话", () => {
  const steps = replay("slash");

  it("全屏面板开着的那几帧发送目标是 panel（不往主会话的 composer 发），关掉后恢复", () => {
    const opened = steps.findIndex((step) => step.screen);
    expect(opened).toBeGreaterThan(0);
    const closed = steps.findIndex((step, index) => index > opened && !step.screen);
    expect(closed).toBeGreaterThan(opened);
    expect(kinds(steps.slice(opened, closed))).toEqual(Array<string>(closed - opened).fill("panel"));
    expect(steps[opened - 1]?.target.kind).toBe("ready");
    expect(steps[closed]?.target.kind).toBe("ready");
  });
});

describe("hub-steer.jsonl（omp 18.12.5）：Agent Hub 是 layer 里的 picker，聚焦子代理后 send 就是 steer 它", () => {
  const lines = loadTspFixture("hub-steer");
  const messages = tspDocMessages(lines);
  const doc = createDocument();
  const steps = messages.map(({ t, message }) => {
    applyMessage(doc, message);
    return { t, target: findMessageTarget(doc) };
  });
  const user = recordedUserEvents(lines);
  const at = (predicate: (event: Record<string, unknown>) => boolean) =>
    user.find((entry) => predicate(entry.event))!.t;

  it("Hub 打开期间（agents.open → activate）输入框不是发送目标，打开前和聚焦子代理后都能发", () => {
    const opened = at((event) => event["act"] === "agents.open");
    const activated = at((event) => event["ev"] === "activate" && event["item"] === "Beta");
    const during = steps.filter((step) => step.t > opened + 10 && step.t < activated);
    expect(during.length).toBeGreaterThan(0);
    expect(during.every((step) => step.target.kind === "panel")).toBe(true);
    expect(steps.findLast((step) => step.t < opened)?.target.kind).toBe("ready");
    // 聚焦后（omp 把输入框的 send 交给子代理）：目标是同一个编辑器。
    const sent = at((event) => event["ev"] === "send" && event["text"] === "Also say PINEAPPLE in your final reply.");
    expect(steps.findLast((step) => step.t < sent)?.target).toEqual({
      kind: "ready",
      sf: "s:1",
      id: "j.line/input",
      approval: false,
    });
  });
});

describe("btw-19-9.jsonl：点击 aside 卡 btw-reply 后 composer 变 omp.editor.btw，仍是 ready（非 pending）", () => {
  it("btw-reply 前是 omp.editor、之后是 omp.editor.btw；两次 findMessageTarget 都是同一个编辑器节点", () => {
    const doc = createDocument();
    const targets: TspMessageTarget[] = [];
    let sawBtwEditor = false;
    for (const { message } of tspDocMessages(loadTspFixture("btw-19-9"))) {
      applyMessage(doc, message);
      targets.push(findMessageTarget(doc));
      const card = [...doc.surfaces.get("s:1")!.nodes.values()].find((n) => n.id === "dock/composer/composer");
      if (card !== undefined && nodeRole(card) === "omp.editor.btw") {
        sawBtwEditor = true;
        break;
      }
    }
    // 首条 open surface 消息还没有节点，输入框挂载后（首个 ready 起）在 omp.editor 与 omp.editor.btw 下都保持 ready。
    expect(sawBtwEditor).toBe(true);
    const readyTargets = targets.slice(targets.findIndex((target) => target.kind === "ready"));
    expect(readyTargets.length).toBeGreaterThan(2);
    expect(readyTargets[0]).toEqual({
      kind: "ready",
      sf: "s:1",
      id: "dock/composer/composer/line/input",
      approval: false,
    });
    expect(readyTargets.at(-1)).toEqual({
      kind: "ready",
      sf: "s:1",
      id: "dock/composer/composer/line/input",
      approval: false,
    });
    expect(readyTargets.every((target) => target.kind === "ready")).toBe(true);
  });
});

describe("omp 19.9 的 dock 提问卡：findMessageTarget 返回 ask，移除后恢复 ready", () => {
  /** 19.9 形状：main 空；dock 里有 composer（editor sendable）和 omp.dock.dialog 下的 omp.ask.card；可选再放一张 omp.approval。 */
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
            "dock/composer",
            "dock",
            null,
            {
              id: "dock/composer",
              k: "col",
              p: { role: "omp.editor" },
              c: [{ id: "dock/composer/input", k: "editor", p: { sendable: true } }],
            },
          ],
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

  it("提问卡在 dock 的 omp.dock.dialog 下：findMessageTarget 返回 { kind: 'ask' }", () => {
    const doc = dockAskDoc();
    expect(deriveTaskStatus(doc).ask).toEqual({ title: "Pick one", approval: false });
    expect(findMessageTarget(doc)).toEqual({ kind: "ask" });
  });

  it("移除提问卡后恢复 ready；有审批卡时 approval 为 true", () => {
    const doc = dockAskDoc(true);
    applyMessage(doc, {
      verb: "f",
      body: { sf: "s:1", s: 2, ops: [["del", "dock/dialog/ask"]] },
    });
    expect(findMessageTarget(doc)).toEqual({
      kind: "ready",
      sf: "s:1",
      id: "dock/composer/input",
      approval: true,
    });
  });
});
