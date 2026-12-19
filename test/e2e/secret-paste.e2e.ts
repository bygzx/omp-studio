// secret 粘贴保护 e2e：真实 omp 19.8.0 + 隔离 HOME / PI_CODING_AGENT_DIR + 本地假 provider（不发真实模型请求，假凭据）。
// 覆盖：纯文字 send 触发 omp 原生 secret 确认框、命名保护、按普通文字、studio 取消并恢复草稿；drafts / input-history / 日志不落保护明文。
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { findOmpOnPath } from "../../src/main/omp/discover.ts";
import { launchApp, type LaunchedApp } from "./launch.ts";

const SECRET = "sk-fake-probe-19-8-0123456789abcdefghijklmnopqrstuv";
const SECRET_NAMED = "sk-fake-19-8-named-0123456789abcdefghijklmnopqrstuvwxyz";
const SECRET_PLAIN = "sk-fake-19-8-plain-0123456789abcdefghijklmnopqrstuvwxyz";
const SECRET_CANCEL = "sk-fake-19-8-cancel-0123456789abcdefghijklmnopqrstuvwxyz";

interface Provider {
  baseUrl: string;
  requests: Record<string, unknown>[];
  close(): Promise<void>;
}

async function startFakeProvider(): Promise<Provider> {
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
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push(body);
      const raw = JSON.stringify(body);
      const titleRequest =
        raw.includes("title-request") || raw.includes("Name this session") || raw.includes("composer-prediction");
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const base = { id: "chatcmpl-probe", object: "chat.completion.chunk", created: 0, model: "probe-chat" };
      const send = (data: unknown) => response.write(`data: ${JSON.stringify(data)}\n\n`);
      send({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
      send({
        ...base,
        choices: [
          {
            index: 0,
            delta: { content: titleRequest ? "<title>Secret probe</title>" : "PROBE-OK" },
            finish_reason: null,
          },
        ],
      });
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      send({ ...base, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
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

async function startRealOmp() {
  test.skip((await findOmpOnPath().catch(() => null)) === null, "PATH 上没有 omp");
  const provider = await startFakeProvider();
  const work = await mkdtemp(path.join(os.tmpdir(), "omp secret e2e-"));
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
  await writeFile(
    path.join(agentDir, "config.yml"),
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

async function sendAndAwaitDialog(page: Page, text: string): Promise<void> {
  const input = page.getByTestId("composer-input");
  await input.fill(text);
  await input.press("Enter");
  await expect(page.getByTestId("tsp-view")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("secret-paste-bar")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid="tsp-view"] [data-role="omp.secret-paste.line"]')).toBeVisible({
    timeout: 30_000,
  });
}

test("secret 粘贴：命名保护 / 仅本会话 / 普通文字 / 取消都不混淆，本地落盘无保护明文", async () => {
  test.setTimeout(150_000);
  const { launched, provider, page, cleanup } = await startRealOmp();
  try {
    const { userDataDir } = launched;
    const receivedText = () => provider.requests.map((request) => JSON.stringify(request)).join("\n");
    // 1) 命名保护：在 omp 的确认框里输入名字并回车。
    await sendAndAwaitDialog(page, `Use ${SECRET_NAMED} in the request`);
    const field = page.locator('[data-testid="tsp-view"] [data-role="omp.hook-select.field"] textarea');
    await field.click();
    await field.fill("probe-key");
    await field.press("Enter");
    await expect(page.getByTestId("secret-paste-bar")).toHaveCount(0, { timeout: 20_000 });
    await expect.poll(receivedText, { timeout: 30_000 }).toContain("probe-key");
    expect(receivedText()).not.toContain(SECRET_NAMED);
    await expect
      .poll(async () => readAllFiles(userDataDir), { timeout: 10_000 })
      .toEqual(expect.not.arrayContaining([expect.stringContaining(SECRET_NAMED)]));
    const tasks = await readFile(path.join(userDataDir, "tasks.json"), "utf8");
    expect(tasks).not.toContain(SECRET_NAMED);

    // 2) 按普通文字：点 Not a secret；模型收到原文，历史记录也是原文（不伪装成保护）。
    await sendAndAwaitDialog(page, `Plain ${SECRET_PLAIN} text`);
    const plain = page.locator('[data-testid="tsp-view"] [data-role="omp.hook-select.options"] [role="option"]');
    await plain.getByText("Not a secret").click();
    await expect(page.getByTestId("secret-paste-bar")).toHaveCount(0, { timeout: 20_000 });
    await expect.poll(receivedText, { timeout: 30_000 }).toContain(SECRET_PLAIN);
    await expect
      .poll(async () => readFile(path.join(userDataDir, "input-history.json"), "utf8").catch(() => ""), {
        timeout: 10_000,
      })
      .toContain(SECRET_PLAIN);
    const history = await readFile(path.join(userDataDir, "input-history.json"), "utf8");
    expect(history).toContain("Plain ");
    expect(history).toContain(SECRET_PLAIN);

    // 3) 取消：不发消息，草稿完整放回输入框（含原文），本地落盘仍然没有明文。
    await sendAndAwaitDialog(page, `Cancel ${SECRET_CANCEL} here`);
    await page.getByTestId("secret-cancel").click();
    await expect(page.getByTestId("secret-paste-bar")).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByTestId("composer-input")).toHaveValue(`Cancel ${SECRET_CANCEL} here`, { timeout: 10_000 });
    {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 800);
      await promise;
    }
    // omp 会自己发标题 / 预测等旁路请求；这里只确认没有被取消的这条用户消息进入模型请求。
    const sent = provider.requests.map((request) => JSON.stringify(request)).join("\n");
    expect(sent).not.toContain(SECRET_CANCEL);
    expect(sent).not.toContain("Cancel ");
    expect(await readAllFiles(path.join(userDataDir, "logs"))).not.toEqual(
      expect.arrayContaining([expect.stringContaining(SECRET_CANCEL)]),
    );
    expect(await readFile(path.join(userDataDir, "drafts.json"), "utf8").catch(() => "")).not.toContain(SECRET_CANCEL);
    expect(await readFile(path.join(userDataDir, "input-history.json"), "utf8").catch(() => "")).not.toContain(
      SECRET_CANCEL,
    );
  } finally {
    await cleanup();
  }
});

test("secret 粘贴：仅本会话（确认框留空确认）提交 ephemeral 占位，不落明文", async () => {
  test.setTimeout(120_000);
  const { launched, provider, page, cleanup } = await startRealOmp();
  try {
    const { userDataDir } = launched;
    await sendAndAwaitDialog(page, `Session ${SECRET} please`);
    // 点 omp 确认框的确认按钮（字段留空 = 仅本会话）。
    await page
      .locator('[data-testid="tsp-view"] button')
      .filter({ hasText: /Protect|保护/ })
      .click();
    await expect(page.getByTestId("secret-paste-bar")).toHaveCount(0, { timeout: 20_000 });
    await expect
      .poll(() => provider.requests.map((request) => JSON.stringify(request)).join("\n"), { timeout: 30_000 })
      .toContain("Session ");
    expect(provider.requests.map((request) => JSON.stringify(request)).join("\n")).not.toContain(SECRET);
    await expect
      .poll(async () => readAllFiles(userDataDir), { timeout: 10_000 })
      .toEqual(expect.not.arrayContaining([expect.stringContaining(SECRET)]));
  } finally {
    await cleanup();
  }
});
