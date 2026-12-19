// omp 19.8.0 探针录制（fixtures/tsp/*-19-8.jsonl，隔离 HOME + 本地假 OpenAI 兼容 provider，不调真实模型）
// 逐份经 fake-tsp-omp + TspSession 回放，核对真实帧里的
// role、状态、范围 mark 和用户事件；录制器自身的规范化和过滤规则也在这里测。
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createNormalizer,
  PLACEHOLDER_ROOT,
  PLACEHOLDER_SECRET,
  shouldRecordOut,
  shouldRecordUserEvent,
} from "../scripts/record-omp-tsp.ts";
import { liveSurfaces, nodeRole, type DocNode, type TspDocument } from "../src/shared/tsp/document.ts";
import { deriveComposerInfo, findComposerTargets } from "../src/shared/tsp/composer-state.ts";
import { buildTspEnv, TspSession, type TspSessionBatch, type TspSessionExit } from "../src/main/tsp/tsp-session.ts";
import type { TspEvent } from "../src/shared/tsp/tsp.generated.ts";
import { loadTspFixture, recordedUserEvents, type TspRecordLine } from "./tsp-fixtures.ts";

const root = path.resolve(import.meta.dirname, "..");
const fakeTsp = path.join(root, "test", "fake-omp", "fake-tsp-omp.ts");
const fixtureNames = [
  "approval-19-8",
  "jobs-19-8",
  "modes-19-8",
  "secret-19-8",
  "rich-text-19-8",
  "markdown-blocks-19-8",
] as const;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-probe-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface SeenNode {
  k: string;
  id: string;
  role: string | null;
  p: Record<string, unknown>;
}

const INTERESTING_ROLE =
  /^omp\.(?:approval|btn|jobs|secret-paste|hook-select|composer\.(?:effort|fact)|overlay\.jobs|user|assistant|tool\.bash)/;

function allNodes(doc: TspDocument): DocNode[] {
  const out: DocNode[] = [];
  for (const surface of liveSurfaces(doc)) for (const node of surface.nodes.values()) out.push(node);
  return out;
}

function nodesByRole(doc: TspDocument, role: string): DocNode[] {
  return allNodes(doc).filter((node) => nodeRole(node) === role);
}

let replayCounter = 0;

interface Replay {
  session: TspSession;
  batches: TspSessionBatch[];
  seen: SeenNode[];
  roles: Set<string>;
}

async function replay(name: string): Promise<Replay> {
  replayCounter += 1;
  const lines = loadTspFixture(name);
  const log = path.join(scratch, `${name}-${replayCounter}.jsonl`);
  const batches: TspSessionBatch[] = [];
  const seen: SeenNode[] = [];
  const roles = new Set<string>();
  const exited = Promise.withResolvers<TspSessionExit>();
  const session = await TspSession.start({
    launch: {
      command: process.execPath,
      args: [fakeTsp, name, "--speed=1000", `--log=${log}`, "--exit-after-end"],
      cwd: scratch,
      env: { ...buildTspEnv(process.env, "9.9.9") },
    },
    cols: 120,
    appVersion: "9.9.9",
    appearance: { dark: true, reduceMotion: false },
    assignJob: () => () => undefined,
    onBatch: (batch) => batches.push(batch),
    onExit: (exit) => exited.resolve(exit),
    onChange: (doc) => {
      for (const node of allNodes(doc)) {
        const role = nodeRole(node);
        if (role !== null) roles.add(role);
        const interesting = role !== null && INTERESTING_ROLE.test(role);
        const marked = node.k === "md" && Array.isArray(node.p["marks"]) && node.p["marks"].length > 0;
        if (!interesting && !marked) continue;
        seen.push({
          k: node.k,
          id: node.id,
          role,
          p: JSON.parse(JSON.stringify(node.p)) as Record<string, unknown>,
        });
      }
    },
  });
  try {
    await session.ready;
    for (const line of lines) {
      if (line.dir !== "in") continue;
      if (line.verb === "k") {
        session.sendKeys(String(line.body));
        await sleep(60);
      } else if (line.verb === "e" && typeof line.body === "object" && line.body !== null) {
        const event = line.body as Record<string, unknown>;
        if (event["ev"] === "ack") continue;
        session.sendEvent(line.body as unknown as TspEvent);
        await sleep(20);
      }
    }
    const exit = await exited.promise;
    expect(exit.closing).toBe(false);
    expect(exit.exitCode).toBe(0);
    return { session, batches, seen, roles };
  } finally {
    await session.close().catch(() => undefined);
  }
}

function inputLines(lines: readonly TspRecordLine[]): TspRecordLine[] {
  return lines.filter(
    (line) =>
      line.dir === "in" &&
      (line.verb === "k" ||
        (line.verb === "e" &&
          typeof line.body === "object" &&
          line.body !== null &&
          (line.body as Record<string, unknown>)["ev"] !== "ack")),
  );
}

describe("录制器规则", () => {
  it("规范化临时路径和假凭据，blob 文本不动", () => {
    const normalize = createNormalizer(["/tmp/omp-probe-run-abc", "/private/tmp/omp-probe-run-abc"]);
    const text = JSON.stringify({
      path: "/tmp/omp-probe-run-abc/work/probe.png",
      real: "/private/tmp/omp-probe-run-abc/home",
      key: "sk-live-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGH",
    });
    const normalized = normalize(text);
    expect(normalized).toContain(`${PLACEHOLDER_ROOT}/work/probe.png`);
    expect(normalized).toContain(`${PLACEHOLDER_ROOT}/home`);
    expect(normalized).toContain(`"key":"${PLACEHOLDER_SECRET}"`);
    expect(normalize(PLACEHOLDER_SECRET)).toBe(PLACEHOLDER_SECRET);
  });

  it("out 只保留可回放的文档帧、blob 和 blob 查询", () => {
    expect(shouldRecordOut("o", {})).toBe(true);
    expect(shouldRecordOut("f", {})).toBe(true);
    expect(shouldRecordOut("x", {})).toBe(true);
    expect(shouldRecordOut("b", "AA==")).toBe(true);
    expect(shouldRecordOut("q", { q: "blobs", ids: [] })).toBe(true);
    expect(shouldRecordOut("q", { q: "hello", v: [1] })).toBe(false);
    expect(shouldRecordOut("t", {})).toBe(false);
    expect(shouldRecordOut("s", {})).toBe(false);
  });

  it("in 只保留用户事件，过滤 ack、hello 回复和 error", () => {
    const event = (body: Record<string, unknown>): TspEvent => body as unknown as TspEvent;
    expect(shouldRecordUserEvent(event({ ev: "send", sf: "s:1", id: "x", text: "hi" }))).toBe(true);
    expect(shouldRecordUserEvent(event({ ev: "action", sf: "s:1", id: "x", act: "approve" }))).toBe(true);
    expect(shouldRecordUserEvent(event({ ev: "select", sf: "s:1", id: "x", item: "i" }))).toBe(true);
    expect(shouldRecordUserEvent(event({ ev: "edit", sf: "s:1", id: "x" }))).toBe(true);
    expect(shouldRecordUserEvent(event({ ev: "ack", sf: "s:1", s: 1 }))).toBe(false);
    expect(shouldRecordUserEvent(event({ ev: "hello" }))).toBe(false);
    expect(shouldRecordUserEvent(event({ ev: "error", msg: "x" }))).toBe(false);
  });
});

describe("录制好的 fixture 通用要求", () => {
  it.each(fixtureNames)("%s 含用户事件，不含真实路径或凭据", async (name) => {
    const lines = loadTspFixture(name);
    expect(inputLines(lines).length).toBeGreaterThan(0);
    const raw = await readFile(path.join(root, "fixtures", "tsp", `${name}.jsonl`), "utf8");
    expect(raw).not.toMatch(/\/Users\/|\/var\/folders\/|omp-tsp-probe-/);
    expect(raw).not.toContain(os.homedir());
    const secrets = raw.match(/sk-(?:proj-|ant-)?[A-Za-z0-9_-]{3,}/g) ?? [];
    for (const secret of secrets) expect(PLACEHOLDER_SECRET.startsWith(secret)).toBe(true);
  });
});

describe("omp 19.8.0 真实探针 fixture 回放", () => {
  it("approval-19-8：omp.approval 卡、详情和 Approve/Deny 按钮，批准后工具执行并回复", async () => {
    const lines = loadTspFixture("approval-19-8");
    const { session, seen, roles } = await replay("approval-19-8");
    expect([...roles]).toEqual(
      expect.arrayContaining([
        "omp.approval",
        "omp.approval.title",
        "omp.approval.details",
        "omp.approval.shell",
        "omp.approval.choices",
        "omp.btn",
      ]),
    );
    const approvalTitle = seen.find((node) => node.role === "omp.approval.title");
    expect(approvalTitle?.p["text"]).toBe("bash");
    const buttons = seen.filter((node) => node.role === "omp.btn");
    expect(buttons.map((node) => node.p["text"])).toEqual(expect.arrayContaining(["Approve", "Deny"]));
    expect(buttons.map((node) => (node.p["actions"] as Record<string, unknown>)["click"])).toEqual(
      expect.arrayContaining(["approve", "deny"]),
    );
    const shell = seen.find((node) => node.role === "omp.approval.shell");
    expect(JSON.stringify(shell?.p)).toContain("probe-approval-19-8");

    const events = recordedUserEvents(lines).map(({ event }) => event);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ev: "send", text: "Run the approval probe command." }),
        expect.objectContaining({ ev: "action", act: "approve" }),
      ]),
    );
    const output = nodesByRole(session.document, "omp.tool.bash.output");
    expect(output.map((node) => node.p["text"])).toContain("probe-approval-19-8");
    const assistantText = allNodes(session.document)
      .filter((node) => node.k === "md")
      .map((node) => String(node.p["text"] ?? ""));
    expect(assistantText).toContain("APPROVED-OK");
  });

  it("jobs-19-8：运行中和已完成作业同屏，tabs 带状态/图标，选中完成后切到已完成详情", async () => {
    const lines = loadTspFixture("jobs-19-8");
    const { session, seen, roles } = await replay("jobs-19-8");
    expect([...roles]).toEqual(
      expect.arrayContaining([
        "omp.overlay.jobs",
        "omp.jobs.tabs",
        "omp.jobs.detail",
        "omp.jobs.command",
        "omp.jobs.facts",
        "omp.jobs.output",
      ]),
    );
    const tabs = seen.filter((node) => node.role === "omp.jobs.tabs");
    const items = tabs.flatMap((node) =>
      Array.isArray(node.p["items"]) ? (node.p["items"] as Record<string, unknown>[]) : [],
    );
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ icon: "bash", tone: "pending", aria: expect.stringContaining("Running") }),
        expect.objectContaining({ icon: "bash", tone: "success", aria: expect.stringContaining("Done") }),
      ]),
    );
    const commands = seen.filter((node) => node.role === "omp.jobs.command").map((node) => node.p["text"]);
    expect(commands).toEqual(expect.arrayContaining(["sleep 30", "sleep 2"]));
    const events = recordedUserEvents(lines).map(({ event }) => event);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ev: "send", text: "/jobs" }),
        expect.objectContaining({ ev: "select", item: expect.stringMatching(/^sleep-/) }),
      ]),
    );
    expect(nodesByRole(session.document, "omp.overlay.jobs")).toHaveLength(1);
    expect(nodesByRole(session.document, "omp.jobs.tabs")).toHaveLength(1);
  });

  it("modes-19-8：Precise 事实可开关，persistent + compactThinkingLevel=false 走 omp.composer.effort 行", async () => {
    const lines = loadTspFixture("modes-19-8");
    const { session, seen, roles } = await replay("modes-19-8");
    expect(roles.has("omp.composer.effort")).toBe(true);
    expect(roles.has("omp.composer.model.effort")).toBe(false);
    const facts = seen.filter((node) => node.role === "omp.composer.fact");
    expect(facts.some((node) => JSON.stringify(node.p["spans"]).includes("Precise"))).toBe(true);
    expect(nodesByRole(session.document, "omp.composer.fact")).toHaveLength(0);

    const effort = nodesByRole(session.document, "omp.composer.effort")[0];
    expect(effort?.p["title"]).toContain("Thinking effort: persistent");
    const surface = [...liveSurfaces(session.document)][0]!;
    const children = effort?.c.map((id) => surface.nodes.get(id)!) ?? [];
    expect(children.map((node) => node.k)).toEqual(["effort"]);
    expect(children[0]?.p["level"]).toBe("persistent");
    expect(children[0]?.p["levels"]).toEqual(expect.arrayContaining(["off", "auto", "low", "persistent"]));

    // studio 的输入框状态读取与真实 omp 帧一致：当前档位、可选档位、thinking.cycle 目标。
    expect(deriveComposerInfo(session.document)).toMatchObject({
      effort: "persistent",
      effortLevels: ["off", "auto", "low", "medium", "high", "xhigh", "max", "persistent"],
    });
    const targets = findComposerTargets(session.document);
    expect(targets?.effort).toBe(effort?.id);
    expect(surface.nodes.get(targets!.effort!)?.p["actions"]).toEqual({ click: "thinking.cycle" });

    const events = recordedUserEvents(lines).map(({ event }) => event);
    expect(events.filter((event) => event["ev"] === "send" && event["text"] === "/precise")).toHaveLength(2);
  });

  it("secret-19-8：括号粘贴假凭据触发 omp.secret-paste 确认，回车后输入框留下 secret atom", async () => {
    const lines = loadTspFixture("secret-19-8");
    const { session, seen, roles } = await replay("secret-19-8");
    expect([...roles]).toEqual(
      expect.arrayContaining([
        "omp.overlay.hook-select",
        "omp.secret-paste.line",
        "omp.hook-select.title",
        "omp.secret-paste.facts",
      ]),
    );
    const title = seen.find((node) => node.role === "omp.hook-select.title");
    expect(JSON.stringify(title?.p["spans"])).toContain("Secret detected");
    const facts = seen.find((node) => node.role === "omp.secret-paste.facts");
    expect(JSON.stringify(facts?.p["spans"])).toContain("Credential · 51 chars");
    const keys = lines.filter((line) => line.dir === "in" && line.verb === "k");
    expect(keys).toHaveLength(2);
    expect(String(keys[0]?.body)).toContain("\u001b[200~");
    expect(String(keys[0]?.body)).toContain(PLACEHOLDER_SECRET);
    expect(String(keys[0]?.body)).toContain("\u001b[201~");
    expect(keys[1]?.body).toBe("\r");

    const editor = allNodes(session.document).find((node) => node.k === "editor");
    const decor = editor?.p["decor"];
    expect(Array.isArray(decor)).toBe(true);
    expect(JSON.stringify(decor)).toContain('"type":"secret"');
    expect(JSON.stringify(decor)).toContain('"ephemeral":true');
    for (const line of lines) {
      if (line.dir === "out") expect(JSON.stringify(line.body)).not.toContain(PLACEHOLDER_SECRET);
    }
  });

  it("markdown-blocks-19-8：本地假 provider 驱动的真实 19.8 助手回答保留富文本块和 path:line 原文", async () => {
    const lines = loadTspFixture("markdown-blocks-19-8");
    const { session, seen } = await replay("markdown-blocks-19-8");
    const markdown = allNodes(session.document)
      .filter((node) => node.k === "md")
      .map((node) => String(node.p["text"] ?? ""));
    const answer = markdown.find((text) => text.includes(":::warning Careful"));
    expect(answer).toBeDefined();
    for (const opener of [
      ":::warning Careful",
      ":::details Implementation notes",
      ":::tabs",
      ":::columns",
      ":::cards",
      ":::steps",
      ":::stats",
      ":::tree",
    ]) {
      expect(answer).toContain(opener);
    }
    expect(answer).toContain("src/demo.ts:3:2");
    expect(answer).toContain("src/demo.ts:4-5");
    expect(seen.some((node) => node.role === "omp.assistant")).toBe(true);
    const events = recordedUserEvents(lines).map(({ event }) => event);
    expect(events).toEqual([
      expect.objectContaining({
        ev: "send",
        text: "Review src/demo.ts and summarize with rich markdown blocks.",
      }),
    ]);
  });

  it("rich-text-19-8：真实 blob 内容寻址，RichText from/to 范围 mark 在重复引用前仍指向原文", async () => {
    const lines = loadTspFixture("rich-text-19-8");
    const { session, seen } = await replay("rich-text-19-8");
    const blobs = lines.filter((line) => line.dir === "out" && line.verb === "b");
    expect(blobs).toHaveLength(1);
    const blob = blobs[0]!;
    const blobId = blob.params?.["id"] ?? "";
    expect(blobId).toBe(
      createHash("sha256")
        .update(Buffer.from(String(blob.body), "base64"))
        .digest("hex"),
    );
    expect(session.document.blobs.has(blobId)).toBe(true);

    const marked = seen.filter(
      (node) => node.k === "md" && Array.isArray(node.p["marks"]) && node.p["marks"].length > 0,
    );
    expect(marked.length).toBeGreaterThan(0);
    const md = marked.at(-1)!;
    const text = String(md.p["text"] ?? "");
    const marks = md.p["marks"] as Record<string, unknown>[];
    const mark = marks.find((entry) => typeof entry["t"] === "string" && entry["t"].includes("#1"));
    expect(mark).toBeDefined();
    expect(typeof mark?.["from"]).toBe("number");
    expect(typeof mark?.["to"]).toBe("number");
    const from = Number(mark?.["from"]);
    const to = Number(mark?.["to"]);
    expect(text.slice(from, to)).toBe(mark?.["t"]);
    expect(text.split(String(mark?.["t"])).length - 1).toBeGreaterThanOrEqual(2);
    expect(mark?.["fg"]).toBe("#ffb366");
    expect(mark?.["href"]).toBe(`file://${PLACEHOLDER_ROOT}/work/probe.png`);
    expect(JSON.stringify(mark?.["hovercard"])).toContain(blobId);

    const events = recordedUserEvents(lines).map(({ event }) => event);
    expect(events.map((event) => event["ev"])).toEqual(["edit", "action"]);
    expect(events[1]).toMatchObject({ act: "submit" });
    const key = lines.find((line) => line.dir === "in" && line.verb === "k");
    expect(String(key?.body)).toContain(`${PLACEHOLDER_ROOT}/work/probe.png`);
  });
});
