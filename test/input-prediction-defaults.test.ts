// 启动时的输入/预测默认例外（D1 选项 A）：只对 config.yml 没显式设置的键写一次 false / [] / false。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyInputPredictionDefaults,
  bareExitOnEmptySessionKey,
  composerPredictionsKey,
  continueShortcutsKey,
  inputPredictionDefaults,
  isInputPredictionExplicit,
} from "../src/main/omp-config/input-prediction-defaults.ts";

/** 模拟 `omp config set <key> <valueJson>` 把值写进 config.yml（嵌套 section.name）。 */
async function writeConfigValue(agentDir: string, key: string, valueJson: string): Promise<void> {
  const file = path.join(agentDir, "config.yml");
  let root: Record<string, unknown> = {};
  try {
    const parsed: unknown = parse(await readFile(file, "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      root = parsed as Record<string, unknown>;
  } catch {
    root = {};
  }
  const dot = key.indexOf(".");
  const section = key.slice(0, dot);
  const name = key.slice(dot + 1);
  const parent = root[section];
  const nested =
    typeof parent === "object" && parent !== null && !Array.isArray(parent) ? (parent as Record<string, unknown>) : {};
  root[section] = { ...nested, [name]: JSON.parse(valueJson) };
  await writeFile(file, stringify(root), "utf8");
}

describe("isInputPredictionExplicit：只读 agent 目录的 config.yml", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "input-prediction-defaults-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const config = (text: string) => writeFile(path.join(dir, "config.yml"), text, "utf8");

  it("没有 config.yml、空文件、没有这些键 → 没设过", async () => {
    expect(await isInputPredictionExplicit(dir, bareExitOnEmptySessionKey)).toBe(false);
    expect(await isInputPredictionExplicit(dir, continueShortcutsKey)).toBe(false);
    expect(await isInputPredictionExplicit(dir, composerPredictionsKey)).toBe(false);
    await config("");
    expect(await isInputPredictionExplicit(dir, continueShortcutsKey)).toBe(false);
    await config("input:\n  bareSlashCommands: true\n  confirmInterrupt: false\ncomposer:\n  shape: band\n");
    expect(await isInputPredictionExplicit(dir, bareExitOnEmptySessionKey)).toBe(false);
    expect(await isInputPredictionExplicit(dir, continueShortcutsKey)).toBe(false);
    expect(await isInputPredictionExplicit(dir, composerPredictionsKey)).toBe(false);
  });

  it("omp config set 写出的形状（包括值等于 omp 默认、空数组）→ 设过", async () => {
    await config("input:\n  bareExitOnEmptySession: true\n  continueShortcuts: []\ncomposer:\n  predictions: true\n");
    expect(await isInputPredictionExplicit(dir, bareExitOnEmptySessionKey)).toBe(true);
    expect(await isInputPredictionExplicit(dir, continueShortcutsKey)).toBe(true);
    expect(await isInputPredictionExplicit(dir, composerPredictionsKey)).toBe(true);
  });
});

describe("applyInputPredictionDefaults", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "input-prediction-defaults-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("未显式设置 → 按固定顺序串行写三键，YAML 里解析为 false / [] / false", async () => {
    const writes: [string, string][] = [];
    let active = 0;
    let maxActive = 0;
    const results = await applyInputPredictionDefaults({
      isExplicit: (key) => isInputPredictionExplicit(dir, key),
      write: async (key, valueJson) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          writes.push([key, valueJson]);
          await writeConfigValue(dir, key, valueJson);
        } finally {
          active -= 1;
        }
      },
    });
    expect(writes).toEqual([
      [bareExitOnEmptySessionKey, "false"],
      [continueShortcutsKey, "[]"],
      [composerPredictionsKey, "false"],
    ]);
    // 空数组传字面量 []，JSON 解析就是空数组。
    expect(JSON.parse(writes[1]![1])).toEqual([]);
    expect(maxActive).toBe(1);
    expect(results).toEqual(inputPredictionDefaults.map(({ key }) => ({ key, outcome: "written" })));

    const root = parse(await readFile(path.join(dir, "config.yml"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(root.input?.["bareExitOnEmptySession"]).toBe(false);
    expect(root.input?.["continueShortcuts"]).toEqual([]);
    expect(root.composer?.["predictions"]).toBe(false);
  });

  it("用户已显式设置（即使值等于 omp 默认）→ 对应键不覆盖，只写其余未设置的键", async () => {
    await writeFile(
      path.join(dir, "config.yml"),
      'input:\n  bareExitOnEmptySession: true\n  continueShortcuts: ["."]\n',
      "utf8",
    );
    const writes: [string, string][] = [];
    const results = await applyInputPredictionDefaults({
      isExplicit: (key) => isInputPredictionExplicit(dir, key),
      write: async (key, valueJson) => {
        writes.push([key, valueJson]);
        await writeConfigValue(dir, key, valueJson);
      },
    });
    expect(writes).toEqual([[composerPredictionsKey, "false"]]);
    expect(results).toEqual([
      { key: bareExitOnEmptySessionKey, outcome: "explicit" },
      { key: continueShortcutsKey, outcome: "explicit" },
      { key: composerPredictionsKey, outcome: "written" },
    ]);
    const root = parse(await readFile(path.join(dir, "config.yml"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(root.input?.["bareExitOnEmptySession"]).toBe(true);
    expect(root.input?.["continueShortcuts"]).toEqual(["."]);
    expect(root.composer?.["predictions"]).toBe(false);
  });

  it("三个键都显式设置过 → 一个也不写", async () => {
    const results = await applyInputPredictionDefaults({
      isExplicit: () => Promise.resolve(true),
      write: () => Promise.reject(new Error("should not write")),
    });
    expect(results).toEqual(inputPredictionDefaults.map(({ key }) => ({ key, outcome: "explicit" as const })));
  });

  it("低版本 omp 没有中间键（write 抛 Unknown setting）→ 该键记 failed，后面的 composer.predictions 仍照常写入", async () => {
    const results = await applyInputPredictionDefaults({
      isExplicit: () => Promise.resolve(false),
      write: (key, valueJson) =>
        key === continueShortcutsKey
          ? Promise.reject(new Error("Unknown setting: input.continueShortcuts"))
          : writeConfigValue(dir, key, valueJson),
    });
    expect(results).toEqual([
      { key: bareExitOnEmptySessionKey, outcome: "written" },
      {
        key: continueShortcutsKey,
        outcome: "failed",
        error: "Unknown setting: input.continueShortcuts",
      },
      { key: composerPredictionsKey, outcome: "written" },
    ]);
    const root = parse(await readFile(path.join(dir, "config.yml"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(root.composer?.["predictions"]).toBe(false);
  });
});
