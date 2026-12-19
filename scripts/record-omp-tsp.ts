// omp 19.8.0 真实 TSP 探针录制器：隔离 HOME/USERPROFILE/PI_CODING_AGENT_DIR，起本地假 OpenAI 兼容服务（不调真实模型），
// 用 TspSession 扮演 Tern 终端，把 omp 发出的 o/f/x/b（和 7501 OSC）与终端发出的 send/action/select/edit/按键记成
// fixtures/tsp/<场景>-19-8.jsonl。每条 out 帧来自身份真实的 omp 19.8.0；in 帧只留用户事件（ack/hello 回复不算）。
// 用法：node scripts/record-omp-tsp.ts [--out=<目录>] [--only=<场景名>] [--keep-temp]
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { findOmpOnPath, inspectOmp } from "../src/main/omp/discover.ts";
import { TspStreamParser } from "../src/main/tsp/stream.ts";
import { buildTspEnv, TspSession, type TspPty } from "../src/main/tsp/tsp-session.ts";
import { findComposerEditor } from "../src/shared/tsp/session-tree.ts";
import { findNode, liveSurfaces, nodeRole, type DocNode, type TspDocument } from "../src/shared/tsp/document.ts";
import type { TspEvent } from "../src/shared/tsp/tsp.generated.ts";

export const OMP_VERSION = "19.8.0";
export const PLACEHOLDER_ROOT = "/tmp/omp-probe-19-8";
export const PLACEHOLDER_SECRET = "sk-fake-probe-19-8-0123456789abcdefghijklmnopqrstuv";
const FAKE_API_KEY = "fake-probe-key-19-8";
const SESSION_PREFIX = "omp-tsp-probe-";

export interface RecordLine {
  t: number;
  dir: "out" | "in";
  verb: string;
  params?: Record<string, string>;
  body: unknown;
}

interface ProviderReply {
  text?: string;
  toolCalls?: { id?: string; name: string; arguments: string }[];
}

interface ProviderRequest {
  body: Record<string, unknown>;
}

/** 本地假 OpenAI 兼容服务：按队列回 SSE（文本或 tool_calls），不联网，不校验真实凭据。 */
class FakeProvider {
  readonly models = ["probe-chat"];
  readonly requests: ProviderRequest[] = [];
  #replies: ProviderReply[] = [];
  #server: http.Server | undefined;
  baseUrl = "";

  push(...replies: ProviderReply[]): void {
    this.#replies.push(...replies);
  }

  async start(): Promise<void> {
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      const json = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (request.method === "GET" && url.pathname === "/v1/models") {
        json(200, {
          object: "list",
          data: this.models.map((id) => ({ id, object: "model", created: 0, owned_by: "probe" })),
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          let body: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (typeof parsed !== "object" || parsed === null) {
              json(400, { error: { message: "bad json" } });
              return;
            }
            body = parsed as Record<string, unknown>;
          } catch {
            json(400, { error: { message: "bad json" } });
            return;
          }
          this.requests.push({ body });
          const raw = JSON.stringify(body);
          const titleRequest = raw.includes("title-request") || raw.includes("Name this session");
          const reply = titleRequest
            ? { text: "<title>Probe probe</title>" }
            : (this.#replies.shift() ?? { text: "PROBE-OK" });
          const model = typeof body["model"] === "string" ? body["model"] : "probe-chat";
          const stream = body["stream"] === true;
          if (!stream) {
            json(200, {
              id: "chatcmpl-probe",
              object: "chat.completion",
              created: 0,
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: reply.text ?? null,
                    ...(reply.toolCalls && {
                      tool_calls: reply.toolCalls.map((call, index) => ({
                        id: call.id ?? `call_probe_${index + 1}`,
                        type: "function",
                        function: { name: call.name, arguments: call.arguments },
                      })),
                    }),
                  },
                  finish_reason: reply.toolCalls ? "tool_calls" : "stop",
                },
              ],
              usage: { prompt_tokens: 3, completion_tokens: reply.toolCalls ? 8 : 2, total_tokens: 5 },
            });
            return;
          }
          response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          const base = { id: "chatcmpl-probe", object: "chat.completion.chunk", created: 0, model };
          const send = (data: unknown) => response.write(`data: ${JSON.stringify(data)}\n\n`);
          send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
          if (reply.toolCalls) {
            for (const [index, call] of reply.toolCalls.entries()) {
              send({
                ...base,
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index,
                          id: call.id ?? `call_probe_${index + 1}`,
                          type: "function",
                          function: { name: call.name, arguments: call.arguments },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              });
            }
          }
          const text = reply.text;
          if (text) {
            send({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
          }
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: reply.toolCalls ? "tool_calls" : "stop" }],
          });
          send({
            ...base,
            choices: [],
            usage: { prompt_tokens: 3, completion_tokens: reply.toolCalls ? 8 : 2, total_tokens: 5 },
          });
          response.end("data: [DONE]\n\n");
        });
        return;
      }
      json(404, { error: { message: `no route ${url.pathname}` } });
    });
    this.#server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 把临时目录和假凭据换成稳定占位值；只改文本，不改 JSON 结构，blob 保持真实 base64 与 sha256。 */
export function createNormalizer(replacements: readonly string[]): (text: string) => string {
  const pairs = replacements
    .filter((value) => value !== "")
    .flatMap((from) => {
      const slash = from.replaceAll("\\", "/");
      const forms = new Set([
        from,
        slash,
        from.replaceAll("\\", "\\\\"),
        slash.replaceAll("\\", "\\\\"),
        encodeURI(slash),
      ]);
      return [...forms].map((form) => ({ from: form, to: PLACEHOLDER_ROOT }));
    })
    .sort((a, b) => b.from.length - a.from.length);
  const pattern = pairs.length === 0 ? null : new RegExp(pairs.map((pair) => escapeRegExp(pair.from)).join("|"), "g");
  return (text) => {
    let out = pattern ? text.replace(pattern, PLACEHOLDER_ROOT) : text;
    out = out.replace(/(?<![A-Za-z0-9_*-])sk-(?:proj-|ant-)?[A-Za-z0-9_*-]{20,}(?![A-Za-z0-9_*-])/g, (match) =>
      match === PLACEHOLDER_SECRET ? match : PLACEHOLDER_SECRET,
    );
    out = out.replace(/sk-probe-[A-Za-z0-9_-]+/g, PLACEHOLDER_SECRET);
    return out;
  };
}

function normalizeValue(value: unknown, normalize: (text: string) => string): unknown {
  if (typeof value === "string") return normalize(value);
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, normalize));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = normalizeValue(item, normalize);
    return out;
  }
  return value;
}

/** out 方向要保留的 TSP 消息：文档帧、blob、blob 查询；hello 查询和调色板不回放（fake omp 自己握手）。 */
export function shouldRecordOut(verb: string, body: unknown): boolean {
  if (verb === "o" || verb === "f" || verb === "x" || verb === "b") return true;
  if (verb === "q" && body !== null && typeof body === "object" && (body as Record<string, unknown>)["q"] === "blobs")
    return true;
  return false;
}

/** 终端发出的用户事件：保留 send/action/select/edit/activate/toggle 等，过滤 ack、hello 回复和 error。 */
export function shouldRecordUserEvent(event: TspEvent): boolean {
  const ev = (event as unknown as Record<string, unknown>)["ev"];
  return typeof ev === "string" && !["ack", "hello", "error"].includes(ev);
}

interface TapHooks {
  onLine(line: RecordLine): void;
  normalize(text: string): string;
}

/** pty 代理：把 omp 的原始输出喂给解析器记录 out 帧，终端写进去的由 recorder 自己记。 */
function createTapPty(real: TspPty, hooks: TapHooks): TspPty {
  const parser = new TspStreamParser((event) => {
    if (event.type !== "tsp") return;
    let body: unknown = event.body;
    if (event.verb !== "b") {
      try {
        body = JSON.parse(event.body);
      } catch {
        return;
      }
    }
    if (!shouldRecordOut(event.verb, body)) return;
    const normalized = normalizeValue(body, hooks.normalize);
    hooks.onLine({
      t: Date.now(),
      dir: "out",
      verb: event.verb,
      ...(event.verb === "b" || event.verb === "q" ? { params: { ...event.params } } : {}),
      body: normalized,
    });
  });
  let oscBuffer = Buffer.alloc(0);
  const scanOsc = (bytes: Uint8Array): void => {
    oscBuffer = Buffer.concat([oscBuffer, Buffer.from(bytes)]);
    for (;;) {
      const start = oscBuffer.indexOf("\x1b]", 0, "latin1");
      if (start < 0) {
        if (oscBuffer.length > 4096) oscBuffer = oscBuffer.subarray(-2);
        return;
      }
      if (start > 0) oscBuffer = oscBuffer.subarray(start);
      const bel = oscBuffer.indexOf(0x07, 2);
      const st = oscBuffer.indexOf("\x1b\\", 2, "latin1");
      let end = -1;
      let terminator = 1;
      if (bel >= 0 && (st < 0 || bel < st)) {
        end = bel;
        terminator = 1;
      } else if (st >= 0) {
        end = st;
        terminator = 2;
      } else {
        if (oscBuffer.length > 262_144) oscBuffer = Buffer.alloc(0);
        return;
      }
      const body = oscBuffer.subarray(2, end).toString("utf8");
      oscBuffer = oscBuffer.subarray(end + terminator);
      if (!body.startsWith("7501;state=")) continue;
      hooks.onLine({
        t: Date.now(),
        dir: "out",
        verb: "osc",
        body: hooks.normalize(body),
      });
    }
  };
  return {
    pid: real.pid,
    onData(listener) {
      return real.onData((data) => {
        const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
        scanOsc(bytes);
        parser.write(bytes);
        listener(data);
      });
    },
    onExit(listener) {
      return real.onExit(listener);
    },
    write(data) {
      real.write(data);
    },
    resize(cols, rows) {
      real.resize(cols, rows);
    },
    kill() {
      real.kill();
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Recorder {
  readonly lines: RecordLine[] = [];
  #session: TspSession | undefined;
  readonly #normalize: (text: string) => string;

  constructor(normalize: (text: string) => string) {
    this.#normalize = normalize;
  }

  get session(): TspSession {
    if (!this.#session) throw new Error("recorder has not started");
    return this.#session;
  }

  async start(options: { omp: string; cwd: string; env: Record<string, string> }): Promise<void> {
    const session = await TspSession.start({
      launch: {
        command: options.omp,
        args: [],
        cwd: options.cwd,
        env: buildTspEnv(options.env, "0.13.1"),
      },
      cols: 120,
      appVersion: "0.13.1",
      appearance: { dark: true, reduceMotion: false },
      assignJob: () => () => undefined,
      spawn: async (launch, size) => {
        // node-pty 是可选原生模块，和 TspSession 里的真实 spawn 一样按需加载。
        const { spawn } = await import("node-pty");
        const pty = spawn(launch.command, [...launch.args], {
          name: "xterm-256color",
          cols: size.cols,
          rows: size.rows,
          cwd: launch.cwd,
          env: launch.env,
          useConptyDll: true,
          encoding: null,
        });
        return createTapPty(pty as unknown as TspPty, {
          normalize: this.#normalize,
          onLine: (line) => this.lines.push(line),
        });
      },
      onBatch: () => undefined,
      onExit: () => undefined,
    });
    this.#session = session;
  }

  get document(): TspDocument {
    return this.session.document;
  }

  sendEvent(event: TspEvent): void {
    if (!shouldRecordUserEvent(event)) throw new Error(`refusing to record non-user event ${String(event)}`);
    const normalized = normalizeValue(event, this.#normalize) as TspEvent;
    this.lines.push({ t: Date.now(), dir: "in", verb: "e", params: {}, body: normalized });
    this.session.sendEvent(event);
  }

  sendKeys(data: string): void {
    const normalized = this.#normalize(data);
    this.lines.push({ t: Date.now(), dir: "in", verb: "k", body: normalized });
    this.session.sendKeys(data);
  }

  async waitFor(
    label: string,
    predicate: (document: TspDocument) => boolean,
    timeoutMs = 20_000,
  ): Promise<TspDocument> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const doc = this.session.document;
      if (predicate(doc)) return doc;
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for ${label}; tail=${JSON.stringify(
            [...this.session.document.surfaces.values()]
              .flatMap((sf) => [...sf.nodes.values()])
              .slice(-8)
              .map((n) => ({ id: n.id, k: n.k, role: nodeRole(n) })),
          )}`,
        );
      }
      await sleep(25);
    }
  }

  async sendText(text: string): Promise<void> {
    const editor = findComposerEditor(this.document);
    if (!editor) throw new Error("no composer editor");
    this.sendEvent({ ev: "send", sf: editor.sf, id: editor.id, text });
  }

  sendAction(node: DocNode, sf: string, act: string): void {
    this.sendEvent({ ev: "action", sf, id: node.id, act });
  }

  sendSelect(node: DocNode, sf: string, item: string): void {
    this.sendEvent({ ev: "select", sf, id: node.id, item });
  }

  find(doc: TspDocument, predicate: (node: DocNode) => boolean): { sf: string; node: DocNode } | null {
    for (const surface of liveSurfaces(doc)) {
      const node = findNode(surface, predicate);
      if (node) return { sf: surface.id, node };
    }
    return null;
  }
}

function nodesByRole(
  doc: TspDocument,
  predicate: (role: string, node: DocNode) => boolean,
): { sf: string; node: DocNode }[] {
  const out: { sf: string; node: DocNode }[] = [];
  for (const surface of liveSurfaces(doc)) {
    for (const node of surface.nodes.values()) {
      const role = nodeRole(node);
      if (role !== null && predicate(role, node)) out.push({ sf: surface.id, node });
    }
  }
  return out;
}

function buttonWithClick(doc: TspDocument, click: string): { sf: string; node: DocNode } | null {
  return (
    nodesByRole(doc, (role, node) => {
      if (role !== "omp.btn") return false;
      const actions = node.p["actions"];
      return typeof actions === "object" && actions !== null && (actions as Record<string, unknown>)["click"] === click;
    })[0] ?? null
  );
}

async function writeConfigFiles(
  root: string,
  provider: FakeProvider,
  options: {
    approvalMode?: string | undefined;
    compactThinking?: boolean | undefined;
    thinking?: string | undefined;
    codexModel?: boolean | undefined;
  },
): Promise<{ agentDir: string; workDir: string }> {
  const agentDir = path.join(root, "agent");
  const workDir = path.join(root, "work");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workDir, { recursive: true });
  const config = [
    "startup:",
    "  setupWizard: false",
    ...(options.approvalMode ? ["tools:", `  approvalMode: ${options.approvalMode}`] : []),
    ...(options.compactThinking === false ? ["statusLine:", "  compactThinkingLevel: false"] : []),
    ...(options.thinking ? [`defaultThinkingLevel: ${options.thinking}`] : []),
    "title:",
    "  icons: boring",
    "modelRoles:",
    options.codexModel ? "  default: openai-codex/gpt-6.3-astra" : "  default: probe/probe-chat",
    "",
  ].join("\n");
  const models = options.codexModel
    ? [
        "providers:",
        "  openai-codex:",
        `    baseUrl: ${provider.baseUrl.replace(/\/v1$/, "")}`,
        "    api: openai-codex-responses",
        `    apiKey: ${FAKE_API_KEY}`,
        "    models:",
        "      - id: gpt-6.3-astra",
        "        name: GPT-6.3 Astra",
        "        contextWindow: 272000",
        "        maxTokens: 128000",
        "        input: [text]",
        "        cost:",
        "          input: 0",
        "          output: 0",
        "          cacheRead: 0",
        "          cacheWrite: 0",
        "",
      ].join("\n")
    : [
        "providers:",
        "  probe:",
        `    baseUrl: ${provider.baseUrl}`,
        "    api: openai-completions",
        `    apiKey: ${FAKE_API_KEY}`,
        "    compat:",
        "      thinkingFormat: openai",
        "      reasoningDisableMode: omit",
        "    models:",
        "      - id: probe-chat",
        "        name: Probe Chat",
        "        reasoning: true",
        "        thinking:",
        "          mode: effort",
        "          efforts: [low, high]",
        "        contextWindow: 128000",
        "        maxTokens: 8192",
        "        input: [text]",
        "        cost:",
        "          input: 0",
        "          output: 0",
        "          cacheRead: 0",
        "          cacheWrite: 0",
        "",
      ].join("\n");
  await writeFile(path.join(agentDir, "config.yml"), config, "utf8");
  await writeFile(path.join(agentDir, "models.yml"), models, "utf8");
  return { agentDir, workDir };
}

function isolatedEnv(root: string, agentDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  const home = path.join(root, "home");
  env["HOME"] = home;
  env["USERPROFILE"] = home;
  env["PI_CODING_AGENT_DIR"] = agentDir;
  env["STUDIO_USER_DATA"] = path.join(root, "studio");
  env["OMP_DAEMON_IDLE_GRACE_MS"] = "50";
  for (const key of Object.keys(env)) {
    if (
      /^(?:OPENAI|ANTHROPIC|DEEPSEEK|GOOGLE|GEMINI|XAI|MISTRAL|GROQ|OPENROUTER|COHERE|PERPLEXITY|AZURE|AWS|GITHUB|GH)_/i.test(
        key,
      ) ||
      /_(?:API_KEY|TOKEN)$/i.test(key)
    )
      delete env[key];
  }
  return env;
}

function composerReady(doc: TspDocument): boolean {
  const editor = findComposerEditor(doc);
  if (!editor) return false;
  const surface = doc.surfaces.get(editor.sf);
  const node = surface?.nodes.get(editor.id);
  return node?.p["sendable"] === true;
}

function docContains(doc: TspDocument, text: string): boolean {
  for (const surface of liveSurfaces(doc)) {
    for (const node of surface.nodes.values()) {
      if (JSON.stringify(node).includes(text)) return true;
    }
  }
  return false;
}

interface Scenario {
  name: string;
  run(rec: Recorder, provider: FakeProvider, workDir: string): Promise<void>;
  /** 起 omp 前在隔离工作目录里放的文件（mention 补全等需要）。 */
  files?: readonly (readonly [string, string])[];
}

const SCENARIOS: Scenario[] = [
  {
    name: "approval-19-8",
    async run(rec, provider) {
      provider.push(
        {
          toolCalls: [
            {
              id: "call_probe_approval_1",
              name: "bash",
              arguments: JSON.stringify({ command: "echo probe-approval-19-8", timeout: 10 }),
            },
          ],
        },
        { text: "APPROVED-OK" },
      );
      await rec.waitFor("composer ready", composerReady);
      await rec.sendText("Run the approval probe command.");
      let doc = await rec.waitFor(
        "omp.approval",
        (d) => nodesByRole(d, (role) => role === "omp.approval" || role.startsWith("omp.approval.")).length > 0,
      );
      rec.find(doc, (node) => nodeRole(node) === "omp.approval");
      const detailsButton = buttonWithClick(doc, "expand");
      if (detailsButton) {
        rec.sendAction(detailsButton.node, detailsButton.sf, "expand");
        await sleep(400);
        doc = rec.document;
      }
      // 审批按钮打开后 500ms 内不响应（APPROVE_ARM_MS）。
      await sleep(700);
      const approve = buttonWithClick(doc, "approve");
      if (!approve) throw new Error("omp.approval has no approve button");
      rec.sendAction(approve.node, approve.sf, "approve");
      await rec.waitFor(
        "approval resolved",
        (d) => nodesByRole(d, (role) => role === "omp.approval").length === 0 && docContains(d, "APPROVED-OK"),
        20_000,
      );
      await sleep(300);
    },
  },
  {
    name: "jobs-19-8",
    async run(rec, provider) {
      provider.push(
        {
          toolCalls: [
            {
              id: "call_probe_job_running",
              name: "bash",
              arguments: JSON.stringify({ command: "sleep 30 & echo started", timeout: 60 }),
            },
            {
              id: "call_probe_job_done",
              name: "bash",
              arguments: JSON.stringify({ command: "sleep 2 & echo started", timeout: 60 }),
            },
          ],
        },
        { text: "STARTED" },
      );
      await rec.waitFor("composer ready", composerReady);
      await rec.sendText("Start two background probe jobs.");
      await rec.waitFor("assistant STARTED", (d) => docContains(d, "STARTED"), 20_000);
      await sleep(3_000);
      await rec.sendText("/jobs");
      const doc = await rec.waitFor(
        "jobs sheet tabs",
        (d) =>
          nodesByRole(d, (role) => role === "omp.jobs.tabs").length > 0 &&
          nodesByRole(d, (role) => role === "omp.overlay.jobs").length > 0,
        20_000,
      );
      const tabs = nodesByRole(doc, (role) => role === "omp.jobs.tabs")[0];
      const items = tabs?.node.p["items"];
      if (Array.isArray(items)) {
        const second = items[1] as { id?: unknown } | undefined;
        if (typeof second?.id === "string" && tabs) {
          rec.sendSelect(tabs.node, tabs.sf, second.id);
          await rec.waitFor("second job detail", (d) => docContains(d, "sleep 2"), 10_000).catch(() => undefined);
        }
      }
      await sleep(300);
    },
  },
  {
    name: "modes-19-8",
    async run(rec, provider) {
      provider.push({ text: "OK" });
      await rec.waitFor("composer ready", composerReady);
      await rec.waitFor(
        "persistent effort in composer",
        (d) => nodesByRole(d, (role) => role === "omp.composer.effort").length > 0,
      );
      await rec.sendText("/precise");
      await rec.waitFor("precise fact", (d) => docContains(d, "Precise"), 15_000);
      await sleep(300);
      await rec.sendText("/precise");
      await rec.waitFor("precise disabled", (d) => !docContains(d, "Precise"), 15_000);
      await sleep(300);
    },
  },
  {
    name: "secret-19-8",
    async run(rec, provider) {
      provider.push({ text: "SECRET-ACK" });
      await rec.waitFor("composer ready", composerReady);
      rec.sendKeys(`\x1b[200~${PLACEHOLDER_SECRET}\x1b[201~`);
      await rec.waitFor(
        "secret prompt",
        (d) =>
          nodesByRole(d, (role) => role === "omp.secret-paste.line").length > 0 || docContains(d, "Secret detected"),
        15_000,
      );
      rec.sendKeys("\r");
      await rec.waitFor(
        "secret chip",
        (d) =>
          nodesByRole(d, (role) => role === "omp.composer.chip").length > 0 ||
          nodesByRole(d, (role) => role === "omp.secret-paste.line").length === 0,
        15_000,
      );
      await sleep(300);
    },
  },
  {
    name: "rich-text-19-8",
    async run(rec, provider, workDir) {
      provider.push({ text: "RICH-ACK" });
      const imagePath = path.join(workDir, "probe.png");
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      await writeFile(imagePath, png);
      await rec.waitFor("composer ready", composerReady);
      rec.sendKeys(`\x1b[200~"${imagePath}"\x1b[201~`);
      const withChip = await rec.waitFor(
        "image chip loaded",
        (d) => nodesByRole(d, (role) => role === "omp.composer.chip").length > 0 && docContains(d, '"blob":"'),
        15_000,
      );
      const chip = nodesByRole(withChip, (role) => role === "omp.composer.chip")[0];
      const head = chip?.node.p["head"];
      let label = "";
      if (Array.isArray(head)) {
        const parts: string[] = [];
        for (const span of head) {
          if (span !== null && typeof span === "object" && "t" in span && typeof span.t === "string")
            parts.push(span.t);
        }
        label = parts.join(" ");
      }
      if (label !== "") {
        const editor = findComposerEditor(rec.document);
        if (editor) {
          const len = editor.text.length;
          const addition = ` ${label} ${label}`;
          rec.sendEvent({
            ev: "edit",
            sf: editor.sf,
            id: editor.id,
            from: len,
            to: len,
            text: addition,
            cursor: len + addition.length,
            len,
          });
          await rec.waitFor("duplicate reference typed", (d) => {
            const current = findComposerEditor(d);
            return current !== null && current.text.includes(`${label} ${label}`);
          });
        }
      }
      await sleep(300);
      const editorAfter = findComposerEditor(rec.document);
      if (editorAfter) rec.sendEvent({ ev: "action", sf: editorAfter.sf, id: editorAfter.id, act: "submit" });
      await rec.waitFor(
        "user message with marks",
        (d) => docContains(d, "RICH-ACK") || docContains(d, "omp.user"),
        20_000,
      );
      await sleep(1_000);
    },
  },
  {
    name: "markdown-blocks-19-8",
    files: [
      [
        "src/demo.ts",
        ["export const alpha = 1;", "export const beta = 2;", "const gamma = 3;", "line four;", "line five;"].join(
          "\n",
        ) + "\n",
      ],
      ["README.md", "# Probe project\n"],
    ],
    async run(rec, provider) {
      provider.push({
        text: [
          "Here is a review of the markdown probe.",
          "",
          ":::warning Careful",
          "The parser must keep raw HTML as text, not executable DOM.",
          ":::",
          "",
          ":::details Implementation notes",
          "Nested blocks and streaming closures stay consistent with **full-document** parsing.",
          ":::",
          "",
          ":::tabs",
          ":::tab Overview",
          "The column reference is `src/demo.ts:3:2`.",
          ":::",
          ":::tab Details",
          "The range src/demo.ts:4-5 spans two lines.",
          ":::",
          ":::",
          "",
          ":::columns",
          ":::column Before",
          "The old path rendered plain text.",
          ":::",
          ":::column After",
          "Locations become clickable chips.",
          ":::",
          ":::",
          "",
          ":::cards",
          ":::card Option A",
          "Fast incremental parse.",
          ":::",
          ":::card Option B",
          "Compact tree output.",
          ":::",
          ":::",
          "",
          ":::steps",
          "- ✓ Parsed blocks",
          "- [x] Rendered tabs",
          "- [!] Edge cases pending",
          ":::",
          "",
          ":::stats",
          "- 40 ms → 2 ms · parse time",
          "- 682 · tests passing",
          ":::",
          "",
          ":::tree",
          "- src/",
          "  - demo.ts: probe fixture",
          "- README.md",
          ":::",
          "",
          "Claim [INFERENCE]: `src/demo.ts:3:2` is the column reference and src/demo.ts:4-5 is the range.",
        ].join("\n"),
      });
      await rec.waitFor("composer ready", composerReady);
      await rec.sendText("Review src/demo.ts and summarize with rich markdown blocks.");
      await rec.waitFor(
        "assistant markdown blocks",
        (d) => docContains(d, "Here is a review of the markdown probe.") && docContains(d, "src/demo.ts:4-5"),
        20_000,
      );
      await sleep(1_000);
    },
  },
  {
    name: "mention-19-8",
    files: [
      ["README.md", "# Probe project\n"],
      ["crates/probe.ts", "export const probe = 1;\n"],
    ],
    async run(rec, provider) {
      provider.push({ text: "MENTION-ACK" });
      await rec.waitFor("composer ready", composerReady);
      rec.sendKeys("@");
      await rec.waitFor(
        "mention picker",
        (d) => rec.find(d, (node) => node.k === "picker" && node.p["modal"] === false) !== null,
        20_000,
      );
      await sleep(300);
      rec.sendKeys("cr");
      await rec.waitFor(
        "mention query",
        (d) =>
          rec.find(d, (node) => node.k === "picker" && node.p["modal"] === false && node.p["query"] === "cr") !== null,
        15_000,
      );
      await sleep(400);
      rec.sendKeys("\x1b[A");
      await sleep(300);
      rec.sendKeys("\x1b");
      await sleep(500);
    },
  },
  {
    name: "model-picker-19-8",
    async run(rec, provider) {
      provider.push({ text: "MODEL-ACK" });
      await rec.waitFor("composer ready", composerReady);
      rec.sendKeys("\x1bp");
      await rec.waitFor(
        "model picker",
        (d) =>
          rec.find(
            d,
            (node) => node.k === "picker" && node.p["anchor"] === "composer" && node.p["preview"] === "aside",
          ) !== null,
        20_000,
      );
      await sleep(400);
      rec.sendKeys("\x1b");
      await sleep(500);
    },
  },
];

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 读隔离 home 的 omp 日志，找出这次起的 __omp_worker_daemon，等它空闲退出，超时就结束它。 */
async function stopDaemon(root: string): Promise<void> {
  const logDir = path.join(root, "home", ".omp", "logs");
  const pids = new Set<number>();
  try {
    for (const file of await readdir(logDir)) {
      if (!file.endsWith(".log")) continue;
      const text = await readFile(path.join(logDir, file), "utf8");
      for (const match of text.matchAll(/"pid":(\d+),"message":"omp daemon listening"/g)) pids.add(Number(match[1]));
    }
  } catch {
    return;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && [...pids].some(pidAlive)) await sleep(100);
  for (const pid of pids) {
    if (!pidAlive(pid)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 已经退出。
    }
  }
  await sleep(100);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string): string | undefined =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const only = flag("only");
  const outDir = path.resolve(flag("out") ?? path.join(import.meta.dirname, "..", "fixtures", "tsp"));
  const keepTemp = args.includes("--keep-temp");
  const ompPath = await findOmpOnPath();
  if (!ompPath) throw new Error("omp is not on PATH");
  const omp = await inspectOmp(ompPath);
  if (omp.version !== OMP_VERSION) throw new Error(`omp on PATH is ${omp.version}, expected ${OMP_VERSION}`);
  console.log(`omp: ${omp.path} (${omp.version})`);
  await mkdir(outDir, { recursive: true });
  const scenarios = only ? SCENARIOS.filter((scenario) => scenario.name === only) : SCENARIOS;
  if (scenarios.length === 0) throw new Error(`no scenario named ${only}`);
  for (const scenario of scenarios) {
    const root = await mkdtemp(path.join(os.tmpdir(), SESSION_PREFIX));
    const provider = new FakeProvider();
    let rec: Recorder | undefined;
    try {
      await provider.start();
      const { agentDir, workDir } = await writeConfigFiles(root, provider, {
        approvalMode: scenario.name === "approval-19-8" ? "always-ask" : undefined,
        compactThinking: scenario.name === "modes-19-8" ? false : undefined,
        thinking: scenario.name === "modes-19-8" ? "persistent" : undefined,
        codexModel: scenario.name === "modes-19-8",
      });
      for (const [relative, content] of scenario.files ?? []) {
        const target = path.join(workDir, relative);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content, "utf8");
      }
      const env = isolatedEnv(root, agentDir);
      const realRoot = await realpath(root);
      const normalize = createNormalizer([
        root,
        realRoot,
        path.join(root, "home"),
        path.join(realRoot, "home"),
        path.join(root, "agent"),
        path.join(realRoot, "agent"),
      ]);
      rec = new Recorder(normalize);
      await rec.start({ omp: omp.path, cwd: workDir, env });
      await scenario.run(rec, provider, workDir);
      const allLines = [...rec.lines].sort((a, b) => a.t - b.t);
      const pathOut = path.join(outDir, `${scenario.name}.jsonl`);
      await writeFile(pathOut, `${allLines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
      console.log(`${scenario.name}: ${allLines.length} lines -> ${pathOut}`);
    } finally {
      await rec?.session.close().catch(() => undefined);
      await provider.close().catch(() => undefined);
      await stopDaemon(root);
      if (!keepTemp) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      else console.log(`kept temp dir: ${root}`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
