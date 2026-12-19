// RichText 范围 mark 的 Electron e2e：回放真实 omp 19.8 录制的 fixtures/tsp/rich-text-19-8.jsonl（去掉等待用户输入的 in 行），
// 再在末尾补一帧合成 md 节点，覆盖 fg/href/status/hovercard/expansion、危险链接和 agent/job 的 fleet.thread 动作路由。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { launchApp, testOmp } from "./launch.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const recorded = path.join(root, "fixtures", "tsp", "rich-text-19-8.jsonl");

function syntheticFrame(text: string, marks: Record<string, unknown>[]): string {
  return JSON.stringify({
    t: 1797563187000,
    dir: "out",
    verb: "f",
    body: {
      sf: "s:1",
      s: 11,
      ops: [
        [
          "add",
          "e2e.rich",
          "main",
          null,
          {
            id: "e2e.rich",
            k: "col",
            p: { role: "omp.assistant" },
            c: [{ id: "e2e.rich/body", k: "md", p: { text, marks } }],
          },
        ],
      ],
    },
  });
}

async function recordedActions(log: string): Promise<Record<string, unknown>[]> {
  const raw = await readFile(log, "utf8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind: string; body?: Record<string, unknown> })
    .filter((record) => record.kind === "tsp" && record.body?.["ev"] === "action")
    .map((record) => record.body!);
}

const markOf = (scope: Locator, text: string): Locator => scope.locator(".md-mark", { hasText: text });

test("真实 19.8 fixture 的重复引用只标第一处，悬停出卡片；合成 mark 覆盖 fg/安全 href/状态/展开和 agent/job 动作路由", async () => {
  test.setTimeout(90_000);
  const work = await mkdtemp(path.join(os.tmpdir(), "omp rich-text e2e-"));
  const project = path.join(work, "项目");
  await mkdir(project);
  const log = path.join(work, "omp-received.jsonl");
  const lines = (await readFile(recorded, "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { dir: string });
  const text = "agent a1 job j1 粘贴 #2 危险 bad 图标 #1 图标 #1";
  const at = (needle: string, from = 0): number => text.indexOf(needle, from);
  const marks = [
    { t: "a1", s: "accent strong", href: "agent://a1", status: "running", from: at("a1"), to: at("a1") + 2 },
    { t: "j1", s: "accent strong", href: "job://j1", status: "done", from: at("j1"), to: at("j1") + 2 },
    {
      t: "粘贴 #2",
      s: "accent strong",
      from: at("粘贴 #2"),
      to: at("粘贴 #2") + "粘贴 #2".length,
      expansion: "整段粘贴内容\n第二行",
    },
    { t: "bad", s: "accent", href: "javascript:alert(1)", from: at("bad"), to: at("bad") + 3 },
    {
      t: "#1",
      s: "accent strong",
      fg: "#ffb366",
      href: "https://example.com/probe",
      from: at("#1"),
      to: at("#1") + 2,
    },
  ];
  const fixture = path.join(work, "rich-text-e2e.jsonl");
  await writeFile(
    fixture,
    `${[...lines.filter((line) => line.dir !== "in").map((line) => JSON.stringify(line)), syntheticFrame(text, marks)].join("\n")}\n`,
    "utf8",
  );
  const launched = await launchApp({ STUDIO_TEST_OMP: testOmp(fixture, { log, speed: 1000 }) });
  try {
    const { page } = launched;
    await launched.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, project);
    await page.getByTestId("sidebar-open-folder").click();
    await expect(page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
    await page.getByTestId("composer-input").fill("show rich text");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("tsp-view")).toBeVisible({ timeout: 20_000 });

    // 真实 fixture：重复的 #1 只有第一处是 mark，带 fg 和 file:// 链接；其余两处是普通正文。
    const real = page.locator('[data-testid="tsp-view"] [data-id="main/3/2"]');
    await expect(real).toBeVisible({ timeout: 20_000 });
    await expect(real.locator(".md-mark")).toHaveCount(1);
    const realMark = real.locator(".md-mark");
    await expect(realMark).toHaveText("#1");
    await expect(realMark).toHaveAttribute("href", "file:///tmp/omp-probe-19-8/work/probe.png");
    await expect(realMark).toHaveCSS("color", "rgb(255, 179, 102)");
    const allText = await real.innerText();
    expect(allText.replace(/\s+/g, " ")).toContain("#1 #1 #1");

    // 悬停卡片：TspPropNode 树（图片 + 说明文字）。
    await realMark.hover();
    const hovercard = page.getByTestId("md-mark-hovercard");
    await expect(hovercard).toBeVisible({ timeout: 3_000 });
    await expect(hovercard).toContainText("200×200 · /tmp/omp-probe-19-8/work/probe.png");
    await expect(hovercard.locator("img")).toHaveCount(1);
    await page.mouse.move(5, 5);
    await expect(hovercard).toHaveCount(0, { timeout: 3_000 });

    // 合成 mark：状态字形/颜色、agent/job 链接是动作不是 URL；危险 href 不出链接；external 有 href；fg 内联色。
    const rich = page.locator('[data-testid="tsp-view"] [data-id="e2e.rich/body"]');
    await expect(rich).toBeVisible({ timeout: 20_000 });
    const agentMark = rich.locator('a[data-fleet-ref="a1"]');
    await expect(agentMark).toHaveAttribute("data-status", "running");
    await expect(agentMark).toContainText("●");
    await expect(agentMark).toContainText("a1");
    await expect(agentMark).not.toHaveAttribute("href", /./);
    const jobMark = rich.locator('a[data-fleet-ref="j1"]');
    await expect(jobMark).toHaveAttribute("data-status", "done");
    await expect(jobMark).toContainText("✓");

    const safe = markOf(rich, "bad");
    await expect(safe).toHaveJSProperty("tagName", "SPAN");
    await expect(safe).not.toHaveAttribute("href", /./);
    await expect(safe).not.toHaveAttribute("role", "link");

    const external = markOf(rich, "#1");
    await expect(external).toHaveAttribute("href", "https://example.com/probe");
    await expect(external).toHaveCSS("color", "rgb(255, 179, 102)");

    // expansion：点击展开完整粘贴文字，Esc 收起。
    const paste = rich.locator('a[role="button"]', { hasText: "粘贴 #2" });
    await expect(paste).toHaveAttribute("aria-expanded", "false");
    await paste.click();
    const expanded = page.getByTestId("md-mark-expansion");
    await expect(expanded).toBeVisible();
    await expect(expanded).toContainText("整段粘贴内容");
    await expect(expanded).toContainText("第二行");
    await expect(paste).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(expanded).toHaveCount(0);
    await expect(paste).toHaveAttribute("aria-expanded", "false");

    // agent/job 动作路由：点 mark 发 fleet.thread=<id>，id 是所属 md 节点。
    await agentMark.click();
    await expect
      .poll(async () => (await recordedActions(log)).filter((event) => event["act"] === "fleet.thread=a1"))
      .toEqual([{ ev: "action", sf: "s:1", id: "e2e.rich/body", act: "fleet.thread=a1" }]);
    await jobMark.click();
    await expect
      .poll(async () => (await recordedActions(log)).filter((event) => event["act"] === "fleet.thread=j1"))
      .toEqual([{ ev: "action", sf: "s:1", id: "e2e.rich/body", act: "fleet.thread=j1" }]);
  } finally {
    await launched.close();
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
