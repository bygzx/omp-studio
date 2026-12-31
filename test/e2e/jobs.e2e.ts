// 后台作业 e2e：omp 19.8 的 omp.jobs.tabs 回放（fixtures/tsp/jobs-19-8.jsonl）和 PATH 上真实 omp 19.8.0
// （隔离 HOME / PI_CODING_AGENT_DIR + 本地假 OpenAI 兼容服务，不调真实模型/账号）的后台 bash 全流程。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { findOmpOnPath } from "../../src/main/omp/discover.ts";
import { launchApp, testOmp, type LaunchedApp } from "./launch.ts";

const role = (page: Page, name: string) => page.locator(`[data-testid="tsp-view"] [data-role="${name}"]`);

async function sendFirst(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer-input").fill(text);
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("tsp-view")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("composer-stack")).toHaveAttribute("data-from-draft", "");
}

async function openProject(page: Page, launched: LaunchedApp, project: string): Promise<void> {
  await launched.app.evaluate(({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
  }, project);
  await page.getByTestId("sidebar-open-folder").click();
  await expect(page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
}

interface ProviderReply {
  text?: string;
  toolCalls?: { id?: string; name: string; arguments: string }[];
}

/** 本地假 OpenAI 兼容服务：按队列回 SSE，不联网（同 approval.e2e.ts / scripts/record-omp-tsp.ts）。 */
async function startFakeProvider() {
  const replies: ProviderReply[] = [];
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
      const raw = JSON.stringify(body);
      const titleRequest = raw.includes("title-request") || raw.includes("Name this session");
      const reply = titleRequest ? { text: "<title>Jobs probe</title>" } : (replies.shift() ?? { text: "PROBE-OK" });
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
    async close() {
      const closed = Promise.withResolvers<void>();
      server.closeAllConnections();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

/** 真实 omp 19.8.0 + 隔离配置 + 本地假 provider（默认 yolo，不出现审批门）。 */
async function startRealOmp() {
  test.skip((await findOmpOnPath().catch(() => null)) === null, "PATH 上没有 omp");
  const provider = await startFakeProvider();
  const work = await mkdtemp(path.join(os.tmpdir(), "omp jobs real e2e-"));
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
      "  approvalMode: yolo",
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
    await openProject(page, launched, project);
    return { launched, provider, page, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("后台作业 19.8 回放：tabs 带 icon/badge/状态，运行中 tab 有取消按钮，选中已完成作业显示命令和输出", async () => {
  test.setTimeout(90_000);
  const work = await mkdtemp(path.join(os.tmpdir(), "omp jobs e2e-"));
  const project = path.join(work, "项目 目录");
  const receivedLog = path.join(work, "omp-received.jsonl");
  await mkdir(project);
  const launched = await launchApp({ STUDIO_TEST_OMP: testOmp("jobs-19-8", { speed: 1, log: receivedLog }) });
  try {
    const { page } = launched;
    await openProject(page, launched, project);
    await sendFirst(page, "Start two background probe jobs.");
    await expect(page.getByTestId("tsp-view")).toContainText("STARTED", { timeout: 20_000 });
    // 19.8 hud 胶囊只有总数：未开弹窗时占位让药丸仍出现（数量来自第一行）。
    const pill = page.getByTestId("pill-jobs");
    await expect(pill).toBeVisible({ timeout: 20_000 });
    await expect(pill).toHaveAttribute("data-count", "1", { timeout: 15_000 });

    // 直接发 /jobs 事件（绕过 studio 的 /jobs 接管），回放里 omp 回 omp.overlay.jobs + omp.jobs.tabs。
    const taskId = await page.evaluate(async () => (await globalThis.studio.listTasks())[0]?.id ?? null);
    expect(taskId).not.toBeNull();
    await page.evaluate((id) => globalThis.studio.sendPrompt(id, { text: "/jobs", whenBusy: "steer" }), taskId!);

    const overlay = role(page, "omp.overlay.jobs");
    await expect(overlay).toBeVisible({ timeout: 20_000 });
    const tabs = role(page, "omp.jobs.tabs");
    const runningTab = tabs.locator('[role="tab"][data-tab="sleep-3"]');
    const doneTab = tabs.locator('[role="tab"][data-tab="sleep-1"]');
    await expect(runningTab).toBeVisible();
    await expect(runningTab).toContainText("sleep 30");
    await expect(runningTab).toContainText(/\d\.\ds/);
    await expect(runningTab).toHaveAttribute("data-tone", "pending");
    await expect(runningTab).toHaveAttribute("aria-label", /Running/);
    await expect(runningTab.locator(".tsp-ico")).toHaveCount(1);
    await expect(doneTab).toContainText("sleep 2");
    await expect(doneTab).toContainText("2.0s");
    await expect(doneTab).toHaveAttribute("data-tone", "success");
    await expect(doneTab).toHaveAttribute("aria-label", /Done/);
    // 只有运行中的作业带 ×；已完成作业没有。
    await expect(tabs.locator(".ui-tab-close")).toHaveCount(1);
    await expect(tabs.locator(`.tsp-tab-item:has([data-tab="sleep-3"]) .ui-tab-close`)).toHaveAttribute(
      "aria-label",
      "Cancel job: sleep 30",
    );
    await expect(tabs.locator(`.tsp-tab-item:has([data-tab="sleep-1"]) .ui-tab-close`)).toHaveCount(0);
    await expect(role(page, "omp.jobs.command")).toContainText("sleep 30");

    // 点已完成的 tab：发 select（id=tabs 节点、item=tab id），详情切到 sleep 2 和输出 exit 0。
    await doneTab.click();
    await expect(doneTab).toHaveAttribute("aria-selected", "true");
    await expect(runningTab).toHaveAttribute("aria-selected", "false");
    await expect(role(page, "omp.jobs.command")).toContainText("sleep 2");
    await expect(role(page, "omp.jobs.output")).toContainText("exit 0");

    // 19.8 的 /jobs 弹窗没有底栏 Close：右上角的 × 把 Esc 写给 omp（和按 Esc 同一件事）。
    const close = overlay.locator(".tspi-ov-close");
    await expect(close).toHaveAccessibleName(/Close|关闭/);
    await expect(close).toBeVisible();
    const card = overlay.locator(".tspi-ov-card");
    const cardBox = await card.boundingBox();
    const closeBox = await close.boundingBox();
    expect(cardBox).not.toBeNull();
    expect(closeBox).not.toBeNull();
    expect(closeBox!.x + closeBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width - 4);
    expect(closeBox!.y - cardBox!.y).toBeLessThan(24);
    await close.click();
    await expect
      .poll(async () => {
        const text = await readFile(receivedLog, "utf8").catch(() => "");
        return text
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line) as { kind: string; data?: string })
          .filter((record) => record.kind === "keys" && record.data === "\u001b").length;
      })
      .toBe(1);
  } finally {
    await launched.close().catch(() => undefined);
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("真实 omp 19.8 后台 bash：dock 行驱动药丸并隐藏原生重复行，jobs.open 打开 tabs，close-tab / jobs.cancel 分别取消对应作业", async () => {
  test.setTimeout(150_000);
  const { page, provider, cleanup } = await startRealOmp();
  try {
    provider.push(
      {
        toolCalls: [
          {
            id: "call_bg_1",
            name: "bash",
            arguments: JSON.stringify({ command: "sleep 30 & echo started", timeout: 60 }),
          },
          {
            id: "call_bg_2",
            name: "bash",
            arguments: JSON.stringify({ command: "sleep 40 & echo started", timeout: 60 }),
          },
        ],
      },
      { text: "STARTED" },
    );
    await sendFirst(page, "Start two background probe jobs.");
    const pill = page.getByTestId("pill-jobs");
    await expect(pill).toBeVisible({ timeout: 30_000 });
    await expect(pill).toHaveAttribute("data-count", "2", { timeout: 15_000 });
    // 原生 dock 作业行被隐藏（不跟 studio 药丸重复），但它们的 id / 命令已进药丸悬停卡片。
    await expect(role(page, "omp.hud.jobs")).toBeHidden();
    await expect(role(page, "omp.hud.job").first()).toBeHidden();
    await pill.hover();
    const card = page.getByTestId("jobs-card");
    await expect(card.getByTestId("jobs-card-tile")).toHaveCount(2, { timeout: 10_000 });
    await expect(card).toContainText("sleep 30");
    await expect(card).toContainText("sleep 40");
    await page.mouse.move(5, 5);

    // 点药丸：dock 有这一行就发 jobs.open=<id>，弹窗直接选中这个作业。
    await pill.click();
    const overlay = role(page, "omp.overlay.jobs");
    await expect(overlay).toBeVisible({ timeout: 20_000 });
    const tabs = role(page, "omp.jobs.tabs");
    const tabButtons = tabs.locator('[role="tab"]');
    await expect(tabButtons).toHaveCount(2, { timeout: 15_000 });
    const tabCount = await tabButtons.count();
    const ids: string[] = [];
    for (let index = 0; index < tabCount; index += 1) {
      ids.push((await tabButtons.nth(index).getAttribute("data-tab")) ?? "");
    }
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^sleep-\d+$/);
    await expect(tabs.locator(".ui-tab-close")).toHaveCount(2);
    await expect(role(page, "omp.jobs.command")).toContainText(/sleep (30|40)/);
    const firstId = ids[0]!;
    const secondId = ids[1]!;

    // 右上角的 × 和 Esc 一样关掉弹窗；再点药丸重新打开。
    await overlay.locator(".tspi-ov-close").click();
    await expect(overlay).toHaveCount(0, { timeout: 15_000 });
    await pill.click();
    await expect(overlay).toBeVisible({ timeout: 20_000 });
    await expect(tabs.locator('[role="tab"]')).toHaveCount(2, { timeout: 15_000 });

    // 点第一个运行中 tab 的 ×：close-tab 只取消它，另一个仍运行且还有 ×。
    await tabs.locator(`.tsp-tab-item:has([data-tab="${firstId}"]) .ui-tab-close`).click();
    await expect(tabs.locator(`[role="tab"][data-tab="${firstId}"]`)).toHaveAttribute("aria-label", /Cancelled/, {
      timeout: 20_000,
    });
    await expect(tabs.locator(".ui-tab-close")).toHaveCount(1);
    await expect(pill).toHaveAttribute("data-count", "1", { timeout: 15_000 });

    // /jobs kill <剩余 id>：dock 有这一行就发 jobs.cancel=<id>，最后一个作业也取消，药丸消失。
    const input = page.getByTestId("composer-input");
    await input.fill(`/jobs kill ${secondId}`);
    await input.press("Enter");
    await expect(tabs.locator(`[role="tab"][data-tab="${secondId}"]`)).toHaveAttribute("aria-label", /Cancelled/, {
      timeout: 20_000,
    });
    await expect(tabs.locator(".ui-tab-close")).toHaveCount(0);
    await expect(pill).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await cleanup();
  }
});
