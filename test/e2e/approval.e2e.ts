// 审批门 e2e：omp 19.8 的 omp.approval 卡（旧 omp.editor.ask.approval 的回归仍在 tsp.e2e.ts）。
// 前两条用 fake-tsp-omp 回放 OMP-1 录制的 approval-19-8.jsonl（事件逐字核对）；
// 后面用 PATH 上的真实 omp 19.8.0 + 本地假 OpenAI 兼容服务（不调真实模型/账号，隔离 HOME / PI_CODING_AGENT_DIR）。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { findOmpOnPath } from "../../src/main/omp/discover.ts";
import { loadTspFixture, recordedUserEvents } from "../tsp-fixtures.ts";
import { launchApp, testOmp, type LaunchedApp } from "./launch.ts";

const role = (page: Page, name: string) => page.locator(`[data-testid="tsp-view"] [data-role="${name}"]`);
/** studio 的应用主修饰键：mac 是 Cmd，其他平台是 Ctrl（platform-keys.ts）。 */
const PRIMARY = process.platform === "darwin" ? "Meta" : "Control";
const recordedPrompt = (fixture: string): string =>
  recordedUserEvents(loadTspFixture(fixture)).find((entry) => entry.event["ev"] === "send")!.event["text"] as string;

/**
 * omp 的审批卡打开后 APPROVE_ARM_MS（500ms）内忽略批准和其它作用域选项（Deny 不受限）。
 * 界面没有"已上膛"状态，等过这段时间再点；留下余量避免机器慢时踩线。
 */
async function waitApprovalArmed(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 750)));
}

async function sendFirst(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer-input").fill(text);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("tsp-view")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("composer-stack")).toHaveAttribute("data-from-draft", "");
}

async function startReplay(fixture: string, speed: number) {
  const work = await mkdtemp(path.join(os.tmpdir(), "omp approval e2e-"));
  const project = path.join(work, "项目 目录");
  await mkdir(project);
  const log = path.join(work, "omp-received.jsonl");
  const launched = await launchApp({ STUDIO_TEST_OMP: testOmp(fixture, { log, speed }) });
  const received = async (): Promise<Record<string, unknown>[]> => {
    const text = await readFile(log, "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { kind: string; body?: Record<string, unknown> })
      .filter((record) => record.kind === "tsp" && record.body !== undefined)
      .map((record) => record.body as Record<string, unknown>)
      .filter((body) => ["send", "action", "activate", "select"].includes(String(body["ev"])));
  };
  const keys = async (): Promise<string[]> => {
    const text = await readFile(log, "utf8").catch(() => "");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { kind: string; data?: string })
      .filter((record) => record.kind === "keys" && typeof record.data === "string")
      .map((record) => record.data as string);
  };
  try {
    await launched.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, project);
    await launched.page.getByTestId("sidebar-open-folder").click();
    await expect(launched.page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
  } catch (error) {
    await launched.close().catch(() => {});
    await rm(work, { recursive: true, force: true });
    throw error;
  }
  return {
    launched,
    received,
    keys,
    async cleanup() {
      await launched.close();
      await rm(work, { recursive: true, force: true });
    },
  };
}

interface ProviderReply {
  text?: string;
  toolCalls?: { id?: string; name: string; arguments: string }[];
}

/** 本地假 OpenAI 兼容服务（和 scripts/record-omp-tsp.ts 的 FakeProvider 同一形状）：按队列回 SSE，不联网。 */
async function startFakeProvider() {
  const replies: ProviderReply[] = [];
  const requests: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.method === "GET" && url.pathname === "/v1/models") {
      json(200, { object: "list", data: [{ id: "probe-chat", object: "model", created: 0, owned_by: "probe" }] });
      return;
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      json(404, { error: { message: `no route ${url.pathname}` } });
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        json(400, { error: { message: "bad json" } });
        return;
      }
      requests.push(body);
      const raw = JSON.stringify(body);
      const titleRequest = raw.includes("title-request") || raw.includes("Name this session");
      const reply = titleRequest
        ? { text: "<title>Approval probe</title>" }
        : (replies.shift() ?? { text: "PROBE-OK" });
      const model = typeof body["model"] === "string" ? body["model"] : "probe-chat";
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
      if (reply.text) send({ ...base, choices: [{ index: 0, delta: { content: reply.text }, finish_reason: null }] });
      send({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: reply.toolCalls ? "tool_calls" : "stop" }],
      });
      send({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 8, total_tokens: 11 } });
      response.end("data: [DONE]\n\n");
    });
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return {
    baseUrl,
    push(...items: ProviderReply[]) {
      replies.push(...items);
    },
    requests,
    async close() {
      const closed = Promise.withResolvers<void>();
      server.closeAllConnections();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = body["messages"];
  if (!Array.isArray(messages)) return "";
  for (const message of messages.toReversed()) {
    if (typeof message !== "object" || message === null) continue;
    const roleName = (message as Record<string, unknown>)["role"];
    if (roleName !== "user") continue;
    const content = (message as Record<string, unknown>)["content"];
    if (typeof content === "string") return content;
    if (Array.isArray(content))
      return content
        .map((part: unknown) => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
        .join("");
  }
  return "";
}

/** 真实 omp 19.8.0 + 隔离配置 + 本地假 provider；tools.approvalMode = always-ask。 */
async function startRealOmp() {
  test.skip((await findOmpOnPath().catch(() => null)) === null, "PATH 上没有 omp");
  const provider = await startFakeProvider();
  const work = await mkdtemp(path.join(os.tmpdir(), "omp approval real e2e-"));
  const agentDir = path.join(work, "agent");
  const project = path.join(work, "项目 目录");
  await mkdir(agentDir, { recursive: true });
  await mkdir(project);
  await writeFile(
    path.join(agentDir, "models.yml"),
    [
      "providers:",
      "  probe:",
      `    baseUrl: ${provider.baseUrl}`,
      "    api: openai-completions",
      "    apiKey: fake-e2e-key",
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
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(agentDir, "config.yml"),
    [
      "startup:",
      "  setupWizard: false",
      "tools:",
      "  approvalMode: always-ask",
      "title:",
      "  icons: boring",
      "modelRoles:",
      "  default: probe/probe-chat",
      "",
    ].join("\n"),
    "utf8",
  );
  let launched: LaunchedApp | undefined;
  const cleanup = async () => {
    try {
      await launched?.close();
    } finally {
      await provider.close();
      await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  };
  try {
    launched = await launchApp({ PI_CODING_AGENT_DIR: agentDir, HOME: work, USERPROFILE: work });
    const { page } = launched;
    await launched.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, project);
    await page.getByTestId("sidebar-open-folder").click();
    await expect(page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
    return { launched, provider, page, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("审批 19.8 回放：omp.approval 门与唯一一组 Deny/Approve、鼠标批准发对节点和动作、草稿发送、Ctrl+O 回退", async () => {
  test.setTimeout(90_000);
  const { launched, received, keys, cleanup } = await startReplay("approval-19-8", 1);
  try {
    const { page } = launched;
    await sendFirst(page, recordedPrompt("approval-19-8"));
    const gate = role(page, "omp.approval");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "needs_you");
    const approve = gate.locator('button[data-role="omp.btn"]').filter({ hasText: /^Approve/ });
    const deny = gate.locator('button[data-role="omp.btn"]').filter({ hasText: /^Deny/ });
    await expect(approve).toHaveCount(1);
    await expect(deny).toHaveCount(1);
    await expect(approve).toBeVisible();
    await expect(deny).toBeVisible();
    await expect(gate.locator('[data-role="omp.approval.choice"]')).toHaveCount(1);
    const approveId = await approve.getAttribute("data-id");
    expect(approveId).toBe("dock/composer/approval/0/actions/approve");
    const input = page.getByTestId("composer-input");
    await expect(input).toHaveAttribute("placeholder", /Ctrl\+Enter|⌘↩/);
    // 带草稿 Enter：发 send 给还在的 omp 输入框（omp 语义 = 拒绝并说明理由）。
    await input.fill("先别跑这个");
    await input.press("Enter");
    await expect
      .poll(async () => (await received()).filter((event) => event["ev"] === "send" && event["text"] === "先别跑这个"))
      .toEqual([expect.objectContaining({ ev: "send", id: "dock/composer/composer/line/input" })]);
    // 原生 bash 审批卡没有 Details 按钮：Ctrl+O 回退成发给 omp 的 app.tools.expand 按键。
    await input.press(`${PRIMARY}+o`);
    await expect.poll(async () => (await keys()).some((data) => data.includes("\x0f"))).toBe(true);
    // 鼠标点 Approve：action 发给按钮节点。
    await approve.click();
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    expect((await received()).filter((event) => event["ev"] === "action")).toEqual([
      { ev: "action", sf: "s:1", id: approveId, act: "approve" },
    ]);
  } finally {
    await cleanup();
  }
});

test("审批 19.8 回放：Ctrl+Enter 批准发 action approve 给按钮节点，门消失后工具执行并结束", async () => {
  test.setTimeout(90_000);
  const { launched, received, cleanup } = await startReplay("approval-19-8", 1);
  try {
    const { page } = launched;
    await sendFirst(page, recordedPrompt("approval-19-8"));
    const gate = role(page, "omp.approval");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("composer-input").press("Control+Enter");
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    expect((await received()).filter((event) => event["ev"] === "action")).toEqual([
      { ev: "action", sf: "s:1", id: "dock/composer/approval/0/actions/approve", act: "approve" },
    ]);
  } finally {
    await cleanup();
  }
});

test("真实 omp 19.8 always-ask：Ctrl+Enter 批准、工具执行期间不误报等待、后续发送和模型操作恢复", async () => {
  test.setTimeout(120_000);
  const { page, provider, cleanup } = await startRealOmp();
  try {
    provider.push(
      {
        toolCalls: [
          {
            id: "call_approve_1",
            name: "bash",
            arguments: JSON.stringify({ command: "sleep 1; echo probe-approval-19-8", timeout: 10 }),
          },
        ],
      },
      { text: "APPROVED-OK" },
    );
    await sendFirst(page, "Run the approval probe command.");
    const gate = role(page, "omp.approval");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "needs_you");
    await expect(gate.locator('button[data-role="omp.btn"]').filter({ hasText: /^Approve/ })).toHaveCount(1);
    await expect(gate.locator('button[data-role="omp.btn"]').filter({ hasText: /^Deny/ })).toHaveCount(1);
    await expect(gate.locator('[data-role="omp.approval.choice"]')).toHaveCount(1);
    const input = page.getByTestId("composer-input");
    await waitApprovalArmed(page);
    await input.press("Control+Enter");
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    // 批准后工具还在 sleep 1：任务回到 running，不会一直停在 needs_you。
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "running", { timeout: 5_000 });
    await expect(page.getByTestId("task-row").first()).not.toHaveAttribute("data-status", "needs_you");
    await expect(page.getByTestId("tsp-view")).toContainText("APPROVED-OK", { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    // 门消失后模型操作和后续发送都恢复。
    const taskId = await page.evaluate(async () => {
      const tasks = await globalThis.studio.listTasks();
      return tasks[0]?.id ?? null;
    });
    expect(taskId).not.toBeNull();
    await page.evaluate((id) => globalThis.studio.setTaskThinkingLevel(id, "low"), taskId!);
    provider.push({ text: "FOLLOWUP-OK" });
    await input.fill("Follow up.");
    await input.press("Enter");
    await expect(page.getByTestId("tsp-view")).toContainText("FOLLOWUP-OK", { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
  } finally {
    await cleanup();
  }
});

test("真实 omp 19.8 always-ask：Deny 按钮、带草稿 Enter 拒绝、Ctrl+O 详情和额外授权选项", async () => {
  test.setTimeout(150_000);
  const { page, provider, cleanup } = await startRealOmp();
  try {
    const input = page.getByTestId("composer-input");
    // 1) 鼠标点 Deny。
    provider.push(
      {
        toolCalls: [
          { id: "call_deny_1", name: "bash", arguments: JSON.stringify({ command: "echo deny-probe", timeout: 10 }) },
        ],
      },
      { text: "DENIED-OK" },
    );
    await sendFirst(page, "Deny this call.");
    let gate = role(page, "omp.approval");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    await gate.locator('button[data-role="omp.btn"]').filter({ hasText: /^Deny/ }).click();
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("tsp-view")).toContainText("DENIED-OK", { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });

    // 2) 输入草稿后 Enter = 拒绝并把理由当插话。
    provider.push(
      {
        toolCalls: [
          { id: "call_draft_1", name: "bash", arguments: JSON.stringify({ command: "echo draft-probe", timeout: 10 }) },
        ],
      },
      { text: "REFUSED-OK" },
    );
    await input.fill("Deny with a reason.");
    await input.press("Enter");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    await input.fill("先别跑这个");
    await input.press("Enter");
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("tsp-view")).toContainText("REFUSED-OK", { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    expect(provider.requests.some((body) => lastUserText(body).includes("先别跑这个"))).toBe(true);

    // 3) 非 shell 工具的原生审批卡有 Details：Ctrl+O 发 action expand，按钮文字 Show all → Show less。
    provider.push(
      {
        toolCalls: [
          {
            id: "call_write_1",
            name: "write",
            arguments: JSON.stringify({ path: "probe.txt", content: "probe-approval-19-8\nsecond line\n" }),
          },
        ],
      },
      { text: "DETAILS-OK" },
    );
    await input.fill("Write a file.");
    await input.press("Enter");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    const details = gate.locator('button[data-role="omp.btn"]').filter({ hasText: /Show all|Details/ });
    await expect(details).toHaveCount(1, { timeout: 15_000 });
    await input.press(`${PRIMARY}+o`);
    await expect(gate.locator('button[data-role="omp.btn"]').filter({ hasText: /Show less|Less/ })).toHaveCount(1, {
      timeout: 15_000,
    });
    await waitApprovalArmed(page);
    await gate
      .locator('button[data-role="omp.btn"]')
      .filter({ hasText: /^Approve/ })
      .click();
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("tsp-view")).toContainText("DETAILS-OK", { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });

    // 4) 额外授权选项（session）点一下就提交。
    provider.push(
      {
        toolCalls: [
          {
            id: "call_session_1",
            name: "bash",
            arguments: JSON.stringify({ command: "echo session-probe", timeout: 10 }),
          },
        ],
      },
      { text: "SESSION-OK" },
    );
    await input.fill("Approve for session.");
    await input.press("Enter");
    await expect(gate).toBeVisible({ timeout: 30_000 });
    const choice = gate.locator('[data-role="omp.approval.choice"]').filter({ hasText: /for this session/i });
    await expect(choice).toHaveCount(1);
    await waitApprovalArmed(page);
    await choice.click();
    await expect(gate).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("tsp-view")).toContainText("SESSION-OK", { timeout: 30_000 });
    await expect(page.getByTestId("task-row").first()).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
  } finally {
    await cleanup();
  }
});
