// OMP-12：真实 omp 19.8.0 录制的 picker 字段（fixtures/tsp/mention-19-8.jsonl、model-picker-19-8.jsonl）在 Electron 里的布局与事件：
// - mention-19-8：modal=false（无遮罩、不抢输入框焦点、不挡草稿）、search bar 药丸 + 范围圆钮、flow up（第一项在最下面贴着 bar）、
//   anchor caret 从 studio 输入框上方升起并夹在输入框范围内；
// - model-picker-19-8：anchor composer + preview aside（锚定面板旁的玻璃卡和面板同高；窄窗口隐藏但子节点仍挂着），modal 时搜索框拿焦点、Esc 关闭。
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectNoOverflow, launchApp, testOmp } from "./launch.ts";

async function startTask(fixture: string) {
  const work = await mkdtemp(path.join(os.tmpdir(), "omp tsp picker e2e-"));
  const project = path.join(work, "项目");
  await mkdir(project);
  const log = path.join(work, "omp-received.jsonl");
  const launched = await launchApp({ STUDIO_TEST_OMP: testOmp(fixture, { log, speed: 20 }) });
  const cleanup = async () => {
    await launched.close();
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    const { page } = launched;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await launched.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, project);
    await page.getByTestId("sidebar-open-folder").click();
    await expect(page.getByTestId("empty-state")).toHaveAttribute("data-kind", "project");
    await page.getByTestId("composer-input").fill("!echo hi");
    await page.keyboard.press("Enter");
    const view = page.locator('[data-testid="tsp-view"]').first();
    await expect(view.locator('[data-testid="tsp-surface-inline"][data-sf]:not([data-sf=""])')).toBeVisible({
      timeout: 30_000,
    });
    const taskId = await view.getAttribute("data-task-id");
    if (!taskId) throw new Error("task did not start");
    return { launched, log, taskId, cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

async function sendKeys(page: Page, taskId: string, data: string): Promise<void> {
  await page.evaluate(
    ([id, keys]) => globalThis.studio.sendTspKeys(id as Parameters<typeof globalThis.studio.sendTspKeys>[0], keys),
    [taskId, data] as const,
  );
}

async function logRecords(log: string): Promise<{ kind: string; verb?: string; body?: unknown; data?: string }[]> {
  return (await readFile(log, "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { kind: string; verb?: string; body?: unknown; data?: string });
}

const box = async (page: Page, selector: string) => {
  const rect = await page.locator(selector).first().boundingBox();
  if (rect === null) throw new Error(`${selector} is not laid out`);
  return { left: rect.x, right: rect.x + rect.width, top: rect.y, bottom: rect.y + rect.height, width: rect.width };
};

test("mention-19-8：modeless picker 不挡草稿；bar + 范围圆钮、flow up、caret anchor 布局正确", async () => {
  test.setTimeout(120_000);
  const { launched, log, taskId, cleanup } = await startTask("mention-19-8");
  try {
    const { page } = launched;
    await page.setViewportSize({ width: 1280, height: 820 });
    const composerInput = page.getByTestId("composer-input");
    await composerInput.focus();
    await sendKeys(page, taskId, "@");
    const picker = page.locator('[data-testid="tsp-view"] .tspi-picker');
    await expect(picker).toBeVisible({ timeout: 30_000 });
    await expect(picker).toHaveClass(/modeless/);
    await expect(picker.locator(".tspi-pk-dim")).toHaveCount(0);
    await expect(picker.locator(".tspi-pk-sheet")).not.toHaveAttribute("aria-modal", /.+/);
    await expect(picker.locator(".tspi-pk-head")).toHaveCount(0);
    // modeless：键盘还在 studio 输入框，草稿照常能写。
    await expect(composerInput).toBeFocused();
    await composerInput.fill("draft while picker open");
    await expect(composerInput).toHaveValue("draft while picker open");

    // search bar：药丸 + scopes 圆钮；点击发 action scope value。
    const pill = picker.locator(".tspi-pk-barsearch .tspi-pk-pill");
    await expect(pill).toBeVisible();
    await expect(picker.locator(".tspi-pk-scopes")).toHaveCount(0);
    await expect(picker.locator(".tspi-pk-scopebtn")).toHaveCount(7);
    await picker.locator('.tspi-pk-scopebtn[data-v="models"]').click();
    await expect
      .poll(async () =>
        (await logRecords(log)).some(
          (record) =>
            record.kind === "tsp" &&
            (record.body as Record<string, unknown> | undefined)?.["ev"] === "action" &&
            (record.body as Record<string, unknown> | undefined)?.["act"] === "scope" &&
            (record.body as Record<string, unknown> | undefined)?.["value"] === "models",
        ),
      )
      .toBe(true);
    // 点 picker 里的圆钮不会把焦点从草稿抢走。
    await expect(composerInput).toBeFocused();

    // flow up：第一项（crates/）在最下面贴着 bar，README.md 在它上面；bar 在列表下面。
    const crates = picker.locator('.tspi-pk-row[data-v="file:crates/"]');
    const readme = picker.locator('.tspi-pk-row[data-v="file:README.md"]');
    await expect(crates).toBeVisible();
    await expect(readme).toBeVisible();
    const cratesBox = await box(page, '.tspi-pk-row[data-v="file:crates/"]');
    const readmeBox = await box(page, '.tspi-pk-row[data-v="file:README.md"]');
    const barBox = await box(page, ".tspi-pk-barsearch");
    expect(cratesBox.top).toBeGreaterThan(readmeBox.top);
    expect(barBox.top).toBeGreaterThan(cratesBox.bottom - 1);

    // caret anchor：面板从输入框上方升起，左右夹在输入框范围内。
    const sheetBox = await box(page, ".tspi-pk-sheet");
    const composerBox = await box(page, '[data-testid="composer-stack"]');
    expect(sheetBox.bottom).toBeLessThanOrEqual(composerBox.top + 1);
    expect(composerBox.top - sheetBox.bottom).toBeLessThan(40);
    expect(sheetBox.left).toBeGreaterThanOrEqual(composerBox.left - 1.5);
    expect(sheetBox.right).toBeLessThanOrEqual(composerBox.right + 1.5);

    // 输入 query：药丸里 query + completion（来自 omp 的 completion 字段）。
    await sendKeys(page, taskId, "cr");
    await expect(pill.locator(".q")).toHaveText(/cr/);
    await expect(pill.locator(".tspi-pk-pill-completion")).toHaveText("ates/");
    await expect(picker.locator('.tspi-pk-row[data-v="file:crates/"]')).toHaveClass(/sel/);
    await expectNoOverflow(picker.locator(".tspi-pk-sheet"));

    await sendKeys(page, taskId, "\x1b[A");
    await sendKeys(page, taskId, "\x1b");
    await expect(picker).toHaveCount(0, { timeout: 15_000 });
    const keys = (await logRecords(log)).filter((record) => record.kind === "keys").map((record) => record.data ?? "");
    expect(keys.join("")).toContain("@");
    expect(keys.join("")).toContain("cr");
    expect(keys.join("")).toContain("\x1b[A");
  } finally {
    await cleanup();
  }
});

test("model-picker-19-8：preview aside 在锚定面板旁、同高；窄窗口隐藏但子节点还挂着；modal 搜索框拿焦点、Esc 关闭", async () => {
  test.setTimeout(120_000);
  const { launched, taskId, cleanup } = await startTask("model-picker-19-8");
  try {
    const { page } = launched;
    await page.setViewportSize({ width: 1800, height: 900 });
    await sendKeys(page, taskId, "\x1bp");
    const picker = page.locator('[data-testid="tsp-view"] .tspi-picker');
    await expect(picker).toBeVisible({ timeout: 30_000 });
    await expect(picker).not.toHaveClass(/modeless/);
    await expect(picker.locator(".tspi-pk-dim")).toBeVisible();
    await expect(picker.locator(".tspi-pk-sheet")).toHaveAttribute("aria-modal", "true");
    // modal：搜索框拿键盘焦点（list 搜索在列表表头行）。
    await expect(picker.locator(".tspi-pk-lhead .tspi-pk-search input")).toBeFocused();

    // preview aside：和面板同高、在面板左边或右边，不重叠；子节点画在卡片里。
    const aside = picker.locator(".tspi-pk-aside");
    await expect(aside).toBeVisible();
    await expect(aside).not.toHaveAttribute("data-hidden", "");
    const sheetBox = await box(page, ".tspi-pk-sheet");
    const asideBox = await box(page, ".tspi-pk-aside");
    expect(Math.abs(asideBox.top - sheetBox.top)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(asideBox.bottom - sheetBox.bottom)).toBeLessThanOrEqual(1.5);
    expect(asideBox.right <= sheetBox.left + 1 || asideBox.left >= sheetBox.right - 1).toBe(true);
    await expect(aside.locator('[data-role="omp.picker.title"]')).toHaveText("Frontier");
    await expectNoOverflow(picker.locator(".tspi-pk-sheet"));

    // 窄窗口：aside 隐藏，但子节点仍在 DOM 里（仍挂着）。
    await page.setViewportSize({ width: 900, height: 700 });
    await expect(aside).toHaveAttribute("data-hidden", "");
    await expect(aside).not.toBeVisible();
    await expect(picker.locator('.tspi-pk-aside-slot [data-role="omp.picker.title"]')).toHaveCount(1);

    // 模态弹层：Esc 经搜索框写给 omp，picker 关掉。
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0, { timeout: 15_000 });
  } finally {
    await cleanup();
  }
});
