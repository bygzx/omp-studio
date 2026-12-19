// OMP-11 富文本块与 path:line 的 Electron e2e。
// 基座帧来自真实 omp 19.8 录制的 fixtures/tsp/rich-text-19-8.jsonl（去掉等待用户输入的 in 行）；
// 末尾追加一帧明确合成的 TSP f 帧（md 节点带 OMP-11 的全部块和 path:line），不调真实模型。
// 运行：npx playwright test test/e2e/markdown-blocks.e2e.ts（先 npm run build）。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, testOmp } from "./launch.ts";

const root = path.resolve(import.meta.dirname, "..", "..");
const recorded = path.join(root, "fixtures", "tsp", "rich-text-19-8.jsonl");

const RICH_BLOCKS = [
  ":::warning Careful",
  "A **callout** paragraph.",
  ":::",
  "",
  "> [!tip] Alert",
  "> From a quote.",
  "",
  "<details><summary>More info</summary>",
  "",
  "Hidden **text**.",
  "",
  "</details>",
  "",
  ":::tabs",
  ":::tab One",
  "alpha",
  ":::",
  ":::tab Two",
  "beta",
  ":::",
  ":::",
  "",
  ":::columns",
  ":::column Left",
  "left side",
  ":::",
  ":::column Right",
  "right side",
  ":::",
  ":::",
  "",
  ":::cards",
  ":::card Option A",
  "fast",
  ":::",
  ":::card Option B",
  "compact",
  ":::",
  ":::",
  "",
  ":::steps",
  "- ✓ done item",
  "- ✗ failed item",
  ":::",
  "",
  ":::stats",
  "- 40 ms → 2 ms · latency",
  ":::",
  "",
  ":::tree",
  "- src/",
  "  - demo.ts",
  ":::",
  "",
  "Claim [INFERENCE]; see `src/demo.ts:3:2` and src/demo.ts:4-5; not ../outside/a.ts:1 or //server/share/a.ts:1.",
].join("\n");

function syntheticFrame(text: string): string {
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
          "e2e.blocks",
          "main",
          null,
          {
            id: "e2e.blocks",
            k: "col",
            p: { role: "omp.assistant" },
            c: [{ id: "e2e.blocks/body", k: "md", p: { text } }],
          },
        ],
      ],
    },
  });
}

test("富文本块渲染、折叠/标签切换，path:line 打开正确文件并高亮行列，越界/网络路径不是链接", async () => {
  test.setTimeout(90_000);
  const work = await mkdtemp(path.join(os.tmpdir(), "omp markdown blocks e2e-"));
  const project = path.join(work, "项目");
  await mkdir(path.join(project, "src"), { recursive: true });
  await writeFile(
    path.join(project, "src", "demo.ts"),
    ["export const alpha = 1;", "export const beta = 2;", "const gamma = 3;", "line four;", "line five;"].join("\n"),
  );
  const lines = (await readFile(recorded, "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { dir: string })
    .filter((line) => line.dir !== "in");
  const fixture = path.join(work, "markdown-blocks.jsonl");
  await writeFile(
    fixture,
    `${[...lines.map((line) => JSON.stringify(line)), syntheticFrame(RICH_BLOCKS)].join("\n")}\n`,
    "utf8",
  );
  const launched = await launchApp({ STUDIO_TEST_OMP: testOmp(fixture, { speed: 1000 }) });
  try {
    const { page } = launched;
    await launched.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, project);
    await page.getByTestId("sidebar-open-folder").click();
    await expect(page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
    await page.getByTestId("composer-input").fill("show markdown blocks");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("tsp-view")).toBeVisible({ timeout: 20_000 });

    const body = page.locator('[data-testid="tsp-view"] [data-id="e2e.blocks/body"]');
    await expect(body).toBeVisible({ timeout: 20_000 });

    // callout 和引用 alert
    const callout = body.locator(".md-callout").first();
    await expect(callout).toContainText("Careful");
    await expect(callout).toContainText("A callout paragraph.");
    await expect(body.locator(".md-callout").nth(1)).toContainText("From a quote.");

    // details 默认折叠，点开后显示正文
    const fold = body.locator(".md-fold");
    await expect(fold).toHaveAttribute("data-open", "false");
    await expect(fold.locator(".md-fold-body")).toBeHidden();
    await fold.locator(".md-fold-head").click();
    await expect(fold).toHaveAttribute("data-open", "true");
    await expect(fold).toContainText("Hidden text.");

    // tabs 两个标签，只挂当前可见面板，点第二个标签切换
    const tabs = body.locator(".md-tabs");
    const tabButtons = tabs.getByRole("tab");
    await expect(tabButtons).toHaveCount(2);
    await expect(tabButtons.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(tabButtons.nth(1)).toHaveAttribute("aria-selected", "false");
    const tabPanels = tabs.getByRole("tabpanel");
    await expect(tabPanels).toHaveCount(1);
    await expect(tabPanels).toContainText("alpha");
    await tabButtons.nth(1).click();
    await expect(tabButtons.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(tabButtons.nth(0)).toHaveAttribute("aria-selected", "false");
    await expect(tabPanels).toHaveCount(1);
    await expect(tabPanels).toContainText("beta");
    await expect(tabPanels).not.toContainText("alpha");

    await expect(body.locator(".md-columns .md-column")).toHaveCount(2);
    await expect(body.locator(".md-cards .md-card")).toHaveCount(2);
    await expect(body.locator(".md-step")).toHaveCount(2);
    await expect(body.locator(".md-step").nth(0)).toHaveAttribute("data-status", "done");
    await expect(body.locator(".md-step").nth(1)).toHaveAttribute("data-status", "failed");
    await expect(body.locator(".md-stat")).toContainText("(−95%)");
    await expect(body.locator(".md-tree-dir")).toContainText("src/");
    await expect(body.locator(".md-tag")).toHaveText("inference");

    // 位置 chip：安全路径可点；越界/网络路径不是链接
    const columnChip = body.locator('a.md-location[data-location="src/demo.ts:3:2"]');
    const rangeChip = body.locator('a.md-location[data-location="src/demo.ts:4-5"]');
    await expect(columnChip).toBeVisible();
    await expect(rangeChip).toBeVisible();
    await expect(body.locator("a.md-location")).toHaveCount(2);

    await columnChip.click();
    await expect(page.getByTestId("file-preview-name")).toHaveText("demo.ts");
    const preview = page.getByTestId("file-preview-body");
    await expect(preview.locator(".md-line-focus")).toHaveCount(1);
    await expect(preview.locator(".md-line-focus")).toContainText("const gamma = 3;");
    await expect(preview.locator(".md-col-focus")).toHaveText("o");

    await rangeChip.click();
    await expect(preview.locator(".md-line-focus")).toHaveCount(2);
    await expect(preview.locator(".md-line-focus").nth(0)).toContainText("line four;");
    await expect(preview.locator(".md-line-focus").nth(1)).toContainText("line five;");
  } finally {
    await launched.close();
    await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
