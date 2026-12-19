// secret 粘贴保护：用真实 omp（隔离 HOME / PI_CODING_AGENT_DIR + 本地假 provider，假凭据）驱动 TspRunner 的发送路径，
// 覆盖命名保护 / 仅本会话 / 按普通文字 / 取消 / 图片消息；不含真实凭据或真实模型请求。
// 没有 omp 的环境跳过（其余 secret 规则由 test/secret-paste.test.ts 的纯函数单测覆盖）。
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { PromptSendResult, ProjectId, StudioSettings, TaskId, TaskState } from "../src/shared/ipc.ts";
import { findSecretPastePrompt } from "../src/shared/tsp/secret-paste.ts";
import { findComposerEditor } from "../src/shared/tsp/session-tree.ts";
import { restoreDocument } from "../src/shared/tsp/document.ts";
import { TaskPool } from "../src/main/tasks/task-pool.ts";
import { TaskRegistry } from "../src/main/tasks/task-registry.ts";
import { findOmpOnPath, inspectOmp } from "../src/main/omp/discover.ts";

const SECRET = "sk-fake-probe-19-8-0123456789abcdefghijklmnopqrstuv";
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class FakeProvider {
  readonly models = ["probe-chat"];
  readonly requests: Record<string, unknown>[] = [];
  readonly baseUrl: string;
  #server: http.Server;
  #hold: ReturnType<typeof Promise.withResolvers<void>> | null = null;

  constructor(server: http.Server, baseUrl: string) {
    this.#server = server;
    this.baseUrl = baseUrl;
  }

  static async start(): Promise<FakeProvider> {
    let provider: FakeProvider | undefined;
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.method === "GET" && url.pathname === "/v1/models") {
        json(200, {
          object: "list",
          data: (provider?.models ?? ["probe-chat"]).map((id) => ({
            id,
            object: "model",
            created: 0,
            owned_by: "probe",
          })),
        });
        return;
      }
      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        json(404, { error: { message: `no route ${url.pathname}` } });
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        provider?.requests.push(body);
        const raw = JSON.stringify(body);
        const titleRequest =
          raw.includes("title-request") || raw.includes("Name this session") || raw.includes("composer-prediction");
        if (!titleRequest && provider && raw.includes("Hold this turn open")) await provider.hold();
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const base = { id: "chatcmpl-probe", object: "chat.completion.chunk", created: 0, model: "probe-chat" };
        const send = (data: unknown) => response.write(`data: ${JSON.stringify(data)}\n\n`);
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        send({
          ...base,
          choices: [
            { index: 0, delta: { content: titleRequest ? "<title>Probe</title>" : "PROBE-OK" }, finish_reason: null },
          ],
        });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        send({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
        response.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    provider = new FakeProvider(server, `http://127.0.0.1:${port}/v1`);
    return provider;
  }

  /** 第一条非标题请求先挂住，用来测试运行中排队。 */
  holdFirst = false;
  #held = false;

  async hold(): Promise<void> {
    if (!this.holdFirst || this.#held) return;
    this.#held = true;
    this.#hold = Promise.withResolvers<void>();
    await this.#hold.promise;
  }

  release(): void {
    this.#hold?.resolve();
    this.#hold = null;
  }

  async close(): Promise<void> {
    this.release();
    await new Promise<void>((resolve) => {
      this.#server.closeAllConnections();
      this.#server.close(() => resolve());
    });
  }
}

const settings: StudioSettings = {
  locale: "zh-CN",
  theme: "system",
  reduceMotion: false,
  enterWhileRunning: "steer",
  soundOnDone: false,
  copyOnSelect: true,
  toolHeadsOnly: false,
  groupToolCalls: true,
  terminalShell: null,
  fontSize: 15,
  yoloConfirmed: false,
  petEnabled: false,
  petTalk: false,
  promptEnhance: { style: "polish", customInstruction: "", includeHistory: true, includeGit: false },
  backdrop: "theme",
  backdropStrength: "medium",
  customBackdrop: null,
  glass: false,
};

let scratch: string;
let omp: { path: string; version: string } | null = null;
const pools: TaskPool[] = [];
let provider: FakeProvider;
let projectDir: string;

beforeAll(async () => {
  const pathOnSystem = await findOmpOnPath().catch(() => null);
  omp = pathOnSystem ? await inspectOmp(pathOnSystem) : null;
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-secret-paste-"));
  provider = await FakeProvider.start();
  projectDir = path.join(scratch, "project");
  await mkdir(projectDir, { recursive: true });
});

async function writeAgentDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "config.yml"),
    [
      "startup:",
      "  setupWizard: false",
      "title:",
      "  icons: boring",
      "modelRoles:",
      "  default: probe/probe-chat",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(dir, "models.yml"),
    [
      "providers:",
      "  probe:",
      `    baseUrl: ${provider.baseUrl}`,
      "    api: openai-completions",
      "    apiKey: fake-probe-key",
      "    models:",
      "      - id: probe-chat",
      "        name: Probe Chat",
      "        contextWindow: 128000",
      "        maxTokens: 8192",
      "        input: [text]",
      "        cost:",
      "          input: 0",
      "          output: 0",
      "          cacheRead: 0",
      "          cacheWrite: 0",
      "",
    ].join("\n"),
  );
}

afterEach(async () => {
  provider.release();
  provider.requests.length = 0;
  await Promise.all(pools.splice(0).map((pool) => pool.shutdown().catch(() => undefined)));
});

afterAll(async () => {
  await provider.close().catch(() => undefined);
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
});

interface Harness {
  pool: TaskPool;
  projectId: ProjectId;
  states: TaskState[];
  tasksFile: string;
  agentDir: string;
}

async function harness(): Promise<Harness> {
  if (!omp) throw new Error("omp not available");
  const states: TaskState[] = [];
  const userDir = await mkdtemp(path.join(scratch, "ud-"));
  const tasksFile = path.join(userDir, "tasks.json");
  const agentDir = path.join(await mkdtemp(path.join(scratch, "agent-")), "agent");
  await writeAgentDir(agentDir);
  const registry = new TaskRegistry(tasksFile);
  const pool = new TaskPool({
    registry,
    getSettings: async () => settings,
    events: {
      state: (state) => states.push(state),
      notice: () => {},
      taskRemoved: () => {},
      tspBatch: () => {},
    },
    listModels: async () => [],
    newTaskDefaults: async () => ({ model: null, thinkingLevel: null, ompDefault: null }),
    tsp: {
      buildLaunch: async (record, project) => ({
        command: omp!.path,
        args: [],
        cwd: record.worktreePath ?? project.path,
        env: {
          ...process.env,
          HOME: path.join(scratch, "home"),
          USERPROFILE: path.join(scratch, "home"),
          PI_CODING_AGENT_DIR: agentDir,
          OMP_DAEMON_IDLE_GRACE_MS: "50",
        },
      }),
      session: {
        appVersion: "0.13.1",
        appearance: () => ({ dark: true, reduceMotion: false }),
        assignJob: () => () => undefined,
      },
    },
  });
  pools.push(pool);
  await pool.init();
  const project = await pool.ensureProject(projectDir);
  return { pool, projectId: project.id, states, tasksFile, agentDir };
}

async function createIdle(h: Harness): Promise<TaskId> {
  const created = await h.pool.createTask({ projectId: h.projectId });
  const deadline = Date.now() + 60_000;
  for (;;) {
    const state = h.states.findLast((candidate) => candidate.id === created.id);
    if (state?.status === "idle") return created.id;
    if (state?.status === "error") throw new Error(`omp failed: ${state.error?.message}`);
    if (Date.now() > deadline) throw new Error("timed out waiting for the task to become idle");
    await sleep(25);
  }
}

function documentOf(h: Harness, id: TaskId) {
  return restoreDocument(h.pool.getTspSnapshot(id).document);
}

async function waitFor<T>(label: string, read: () => T | null | undefined | false, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

async function waitPrompt(h: Harness, id: TaskId) {
  return waitFor("secret prompt", () => {
    const doc = documentOf(h, id);
    const prompt = findSecretPastePrompt(doc);
    return prompt ? { prompt, sf: prompt.sf } : null;
  });
}

async function sendPrompt(
  h: Harness,
  id: TaskId,
  input: Parameters<TaskPool["sendPrompt"]>[1],
): Promise<PromptSendResult> {
  return h.pool.sendPrompt(id, input);
}

async function waitSettled(h: Harness, id: TaskId): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (findComposerEditor(documentOf(h, id))?.text === "") return;
    if (Date.now() > deadline) throw new Error("composer did not settle");
    await sleep(25);
  }
}

async function readAllFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await readAllFiles(file)));
    else out.push(await readFile(file, "utf8").catch(() => ""));
  }
  return out;
}

/** studio 自己的文件（任务记录、草稿、历史、日志）和 omp 会话文件里不能出现被保护的明文；omp 自己的密钥库除外。 */
async function expectNoSecretInArtifacts(h: Harness): Promise<void> {
  for (const content of await readAllFiles(path.dirname(h.tasksFile))) expect(content).not.toContain(SECRET);
  for (const content of await readAllFiles(path.join(h.agentDir, "sessions"))) expect(content).not.toContain(SECRET);
}

describe("TspRunner secret 粘贴保护（真实 omp）", () => {
  it("命名保护：omp 弹出 secret 确认，输入名字确认后提交；模型 / 会话 / tasks 记录里都没有明文", async () => {
    if (!omp) return;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const sending = sendPrompt(h, id, { text: `Use ${SECRET} in the request`, whenBusy: "steer" });
      const { prompt } = await waitPrompt(h, id);
      expect(prompt.title).toContain("Secret detected");
      expect(JSON.stringify(prompt)).not.toContain(SECRET);
      expect(prompt.inputId).not.toBeNull();
      expect(prompt.confirmId).not.toBeNull();
      // 输入名字并确认（和 studio TSP 输入框 / 按钮发的是同一组事件）。
      h.pool.sendTspEvent(id, {
        ev: "edit",
        sf: prompt.sf,
        id: prompt.inputId!,
        from: 0,
        to: 0,
        text: "probe-key",
        cursor: 9,
        len: 0,
      });
      await waitFor("name field", () => {
        const next = findSecretPastePrompt(documentOf(h, id));
        return next?.inputText === "probe-key" ? next : null;
      });
      h.pool.sendTspEvent(id, { ev: "action", sf: prompt.sf, id: prompt.confirmId!, act: "confirm" });
      const result = await sending;
      expect(result).toEqual({ protected: true });
      await waitFor("model request", () => provider.requests.some((request) => JSON.stringify(request).includes("$$")));
      const delivered = provider.requests.filter((request) => JSON.stringify(request).includes("Use "));
      expect(delivered.length).toBeGreaterThan(0);
      for (const request of delivered) expect(JSON.stringify(request)).not.toContain(SECRET);
      expect(JSON.stringify(provider.requests)).toContain("probe-key");
      await expectNoSecretInArtifacts(h);
    } finally {
      provider.release();
    }
  }, 120_000);

  it("仅本会话：确认框留空回车 / 点确认（不发命名编辑）；提交的是 ephemeral 占位，明文字节不出现在出站消息与文件里", async () => {
    if (!omp) return;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const sending = sendPrompt(h, id, { text: `Session ${SECRET} please`, whenBusy: "steer" });
      const { prompt } = await waitPrompt(h, id);
      h.pool.sendTspEvent(id, { ev: "action", sf: prompt.sf, id: prompt.confirmId!, act: "confirm" });
      const result = await sending;
      expect(result.protected).toBe(true);
      await waitFor("model request", () =>
        provider.requests.some((request) => JSON.stringify(request).includes("please")),
      );
      const delivered = provider.requests.filter((request) => JSON.stringify(request).includes("Session "));
      expect(delivered.length).toBeGreaterThan(0);
      for (const request of delivered) expect(JSON.stringify(request)).not.toContain(SECRET);
      await expectNoSecretInArtifacts(h);
    } finally {
      provider.release();
    }
  }, 120_000);

  it("按普通文字：选 Not a secret 不伪装成保护，result.protected=false，模型收到原文", async () => {
    if (!omp) return;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const sending = sendPrompt(h, id, { text: `Plain ${SECRET} text`, whenBusy: "steer" });
      const { prompt } = await waitPrompt(h, id);
      expect(prompt.listId).not.toBeNull();
      expect(prompt.plainItemId).not.toBeNull();
      h.pool.sendTspEvent(id, { ev: "activate", sf: prompt.sf, id: prompt.listId!, item: prompt.plainItemId! });
      const result = await sending;
      expect(result).toEqual({ protected: false });
      await waitFor("model request", () =>
        provider.requests.some((request) => JSON.stringify(request).includes(SECRET)),
      );
    } finally {
      provider.release();
    }
  }, 120_000);

  it("取消：不提交、omp 输入框清空；取消后没有把消息发给模型", async () => {
    if (!omp) return;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const before = provider.requests.length;
      const sending = sendPrompt(h, id, { text: `Cancel ${SECRET} now`, whenBusy: "steer" });
      await waitPrompt(h, id);
      expect(await h.pool.cancelSecretPaste(id)).toBe(true);
      await expect(sending).rejects.toThrow("secret_cancelled");
      await waitSettled(h, id);
      await sleep(800);
      expect(provider.requests.slice(before)).toEqual([]);
    } finally {
      provider.release();
    }
  }, 120_000);

  it("失败（等待确认时 omp 进程退出）：不提交、不发送，错误抛回渲染进程恢复草稿", async () => {
    if (!omp) return;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const before = provider.requests.length;
      const sending = sendPrompt(h, id, { text: `Fail ${SECRET} now`, whenBusy: "steer" });
      await waitPrompt(h, id);
      await h.pool.closeTask(id);
      await expect(sending).rejects.toThrow(/omp process exited|task was removed/i);
      await sleep(800);
      expect(provider.requests.slice(before)).toEqual([]);
    } finally {
      provider.release();
    }
  }, 120_000);

  it("带图片的消息：文字 secret 同样触发确认，保护后图片和占位一起提交", async () => {
    if (!omp) return;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ).toString("base64");
      const sending = sendPrompt(h, id, {
        text: `Describe [Image #1, 1x1] using ${SECRET}`,
        images: [{ mimeType: "image/png", data: png }],
        whenBusy: "steer",
      });
      const { prompt } = await waitPrompt(h, id);
      h.pool.sendTspEvent(id, { ev: "action", sf: prompt.sf, id: prompt.confirmId!, act: "confirm" });
      const result = await sending;
      expect(result.protected).toBe(true);
      await waitFor("model request", () =>
        provider.requests.some((request) => JSON.stringify(request).includes("Describe")),
      );
      const delivered = provider.requests.filter((request) => JSON.stringify(request).includes("Describe"));
      for (const request of delivered) expect(JSON.stringify(request)).not.toContain(SECRET);
      expect(JSON.stringify(delivered)).toContain("image");
    } finally {
      provider.release();
    }
  }, 120_000);

  it("运行中排队（whenBusy=followUp）：follow-up 键提交，ephemeral secret 不丢", async () => {
    if (!omp) return;
    provider.holdFirst = true;
    const h = await harness();
    try {
      const id = await createIdle(h);
      const first = sendPrompt(h, id, { text: "Hold this turn open", whenBusy: "steer" });
      await waitFor("first request held", () =>
        provider.requests.some((request) => JSON.stringify(request).includes("Hold this turn open")),
      );
      const second = sendPrompt(h, id, { text: `Queued ${SECRET} later`, whenBusy: "followUp" });
      const { prompt } = await waitPrompt(h, id);
      h.pool.sendTspEvent(id, { ev: "action", sf: prompt.sf, id: prompt.confirmId!, act: "confirm" });
      const result = await second;
      expect(result.protected).toBe(true);
      provider.holdFirst = false;
      provider.release();
      await first;
      await waitFor("queued message delivered", () =>
        provider.requests.some((request) => JSON.stringify(request).includes("Queued ")),
      );
      const delivered = provider.requests.filter((request) => JSON.stringify(request).includes("Queued "));
      expect(delivered.length).toBeGreaterThan(0);
      for (const request of delivered) expect(JSON.stringify(request)).not.toContain(SECRET);
      expect(JSON.stringify(delivered[0])).not.toContain("Queued  later");
    } finally {
      provider.holdFirst = false;
      provider.release();
    }
  }, 120_000);
});
