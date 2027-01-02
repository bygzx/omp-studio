import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { groupOf } from "../src/shared/ui/config-groups.ts";

// 18.x 旧快照（保留测旧版兼容）与 19.9.2 当前快照。
const oldKeys = Object.keys(
  JSON.parse(readFileSync(new URL("../fixtures/omp-config/list.json", import.meta.url), "utf8")) as Record<
    string,
    unknown
  >,
);
const newKeys = Object.keys(
  JSON.parse(readFileSync(new URL("../fixtures/omp-config/list-19.9.2.json", import.meta.url), "utf8")) as Record<
    string,
    unknown
  >,
);
const isTerminalOnly = (key: string) => groupOf(key) === null;

describe("omp-studio 设置分组", () => {
  it("rpc-ui 下起作用的常用项一个都不能被藏起来", () => {
    // 这些项在 omp-settings.md 里实测或有文档依据（改了会影响 rpc-ui 会话的工具、模型、压缩、审批）。
    for (const key of [
      "modelRoles",
      "defaultThinkingLevel",
      "tools.approvalMode",
      "bash.enabled",
      "todo.enabled",
      "compaction.enabled",
      "steeringMode",
      "retry.fallbackChains",
      "task.maxConcurrency",
      "memory.backend",
      "mcp.startupTimeoutMs",
    ])
      expect(groupOf(key), key).not.toBeNull();
  });

  it("终端外观、状态栏、终端快捷键等没用的项被隐藏", () => {
    for (const key of [
      "theme.dark",
      "symbolPreset",
      "statusLine.preset",
      "statusLine.leftSegments",
      "tui.vimMode",
      "display.toolActivity",
      "terminal.showImages",
      "showHardwareCursor",
      "startup.quiet",
      "doubleEscapeAction",
    ])
      expect(isTerminalOnly(key), key).toBe(true);
  });

  it("18.x 旧版的 display.showTokenUsage / display.hideToolActivity 仍按终端外观隐藏（旧版兼容）", () => {
    for (const key of ["display.showTokenUsage", "display.hideToolActivity"])
      expect(isTerminalOnly(key), key).toBe(true);
  });

  it("studio 恢复会话用量行消费的 display.usage.enabled / display.usage.items 放出来，归到对话行为", () => {
    expect(groupOf("display.usage.enabled")).toBe("behavior");
    expect(groupOf("display.usage.items")).toBe("behavior");
    // 其他 display.* 仍按终端外观隐藏；精确匹配不误伤同前缀。
    expect(isTerminalOnly("display.toolActivity")).toBe(true);
    expect(isTerminalOnly("display.usage")).toBe(true);
    expect(isTerminalOnly("display.usage.enabled.extra")).toBe(true);
  });

  it("前缀是终端专用、但实测在 rpc-ui 里起作用的 tui.reactions 要显示", () => {
    expect(groupOf("tui.reactions")).toBe("behavior");
    expect(groupOf("tui.mouse")).toBeNull();
  });

  it("TSP 下实测起作用的项放出来：思考块、通知、回顾；studio 要用的 terminal.programStatus 仍隐藏", () => {
    // 2026-10-23 omp 18.12.6 实测：hideThinkingBlock 让完成后的 omp.thinking 节点被删，expandThinkingBlocks 让它保持展开；
    // 通知和回顾是 omp 自己发的节点 / 决定 studio 通知的取值（docs/architecture/omp-settings.md）。
    expect(groupOf("hideThinkingBlock")).toBe("models");
    expect(groupOf("expandThinkingBlocks")).toBe("models");
    for (const key of ["ask.notify", "completion.notify", "error.notify", "recap.enabled", "recap.idleSeconds"])
      expect(groupOf(key), key).toBe("behavior");
    expect(isTerminalOnly("terminal.programStatus")).toBe(true);
    expect(isTerminalOnly("display.toolActivity")).toBe(true);
  });

  it("18.x 旧快照的每一项都有去处，隐藏的只占少数，认不出的新键显示在“其他”", () => {
    const hidden = oldKeys.filter(isTerminalOnly);
    expect(hidden.length).toBeGreaterThan(30);
    expect(hidden.length).toBeLessThan(oldKeys.length / 3);
    expect(groupOf("someFutureSetting.enabled")).toBe("other");
    // 不靠前缀误伤：`tools` 开头的规则不能吞掉 `toolsX`。
    expect(groupOf("toolsX")).toBe("other");
  });

  it("输入拦截、输入预测与 autoResume 放出来归到对话行为，其余 input/composer 仍隐藏", () => {
    for (const key of [
      "input.continueShortcuts",
      "input.bareExitOnEmptySession",
      "input.bareSlashCommands",
      "input.confirmInterrupt",
      "composer.predictions",
      "composer.predictionAlternatives",
      "composer.predictionTimeoutMs",
      "autoResume",
    ])
      expect(groupOf(key), key).toBe("behavior");
    // 同前缀的终端输入框/外观设置仍按终端专用隐藏，不被放开。
    for (const key of ["input.confirmExit", "input.confirmClear", "composer.shape", "composer.tokenRate"])
      expect(isTerminalOnly(key), key).toBe(true);
  });

  it("media.enabled 与旧版 generate_image/speechgen 都归 tools 组，tts 仍归 voice 组", () => {
    expect(groupOf("media.enabled")).toBe("tools");
    expect(groupOf("media.other")).toBe("tools");
    // 旧版 omp（>= 18.14.1）仍会返回旧键，保留 tools 分组。
    expect(groupOf("generate_image.enabled")).toBe("tools");
    expect(groupOf("speechgen.enabled")).toBe("tools");
    expect(groupOf("tts.localSpeed")).toBe("voice");
  });

  it("S4 放出的 steeringTarget、marketplace.autoUpdate、title.icons 归到对应分组", () => {
    expect(groupOf("steeringTarget")).toBe("behavior");
    expect(groupOf("marketplace.autoUpdate")).toBe("integrations");
    expect(groupOf("title.icons")).toBe("agents");
    // 未拍板的 display.collapseCompacted / display.toolActivity 仍隐藏。
    expect(isTerminalOnly("display.collapseCompacted")).toBe(true);
    expect(isTerminalOnly("display.toolActivity")).toBe(true);
  });

  it("S5 遗漏的键都归到明确分组，不再落进“其他”", () => {
    const expected: Record<string, string> = {
      modelPreset: "models",
      "models.offline": "models",
      "models.noJudge": "models",
      "models.noSpotlight": "models",
      thinkingProgressUpdates: "models",
      thinkingTitles: "models",
      "judgment.attemptTimeoutMs": "models",
      "gitlab.enabled": "tools",
      "toolInterceptor.enabled": "tools",
      "toolInterceptor.rules": "tools",
      "act.enabled": "tools",
      "commit.enabled": "tools",
      "wait.idleTimeout": "tools",
      "ghidra.installDir": "tools",
      "binja.installDir": "tools",
      "disassembler.backend": "tools",
      "extensionRenderers.assistantText": "tools",
      "pty.notify": "behavior",
      enabledExtensions: "agents",
    };
    for (const [key, group] of Object.entries(expected)) expect(groupOf(key), key).toBe(group);
  });

  it("19.9.2 快照（731 键）的每一项都有去处，隐藏的只占少数，S4/S5 关键键分组正确", () => {
    expect(newKeys.length).toBeGreaterThan(700);
    const hidden = newKeys.filter(isTerminalOnly);
    expect(hidden.length).toBeGreaterThan(30);
    expect(hidden.length).toBeLessThan(newKeys.length / 3);
    expect(groupOf("someFutureSetting.enabled")).toBe("other");
    expect(groupOf("toolsX")).toBe("other");
    // 19.9.2 当前键：S4 放出项与 S5 补齐项都在预期分组。
    expect(newKeys).toContain("steeringTarget");
    expect(newKeys).toContain("title.icons");
    expect(newKeys).toContain("media.enabled");
    expect(newKeys).not.toContain("generate_image.enabled");
    expect(groupOf("steeringTarget")).toBe("behavior");
    expect(groupOf("marketplace.autoUpdate")).toBe("integrations");
    expect(groupOf("title.icons")).toBe("agents");
    for (const key of [
      "modelPreset",
      "models.offline",
      "models.noJudge",
      "models.noSpotlight",
      "thinkingProgressUpdates",
      "thinkingTitles",
      "judgment.attemptTimeoutMs",
    ])
      expect(groupOf(key), key).toBe("models");
    for (const key of [
      "gitlab.enabled",
      "toolInterceptor.enabled",
      "toolInterceptor.rules",
      "act.enabled",
      "commit.enabled",
      "wait.idleTimeout",
      "ghidra.installDir",
      "binja.installDir",
      "disassembler.backend",
      "extensionRenderers.assistantText",
      "media.enabled",
    ])
      expect(groupOf(key), key).toBe("tools");
    expect(groupOf("pty.notify")).toBe("behavior");
    expect(groupOf("enabledExtensions")).toBe("agents");
  });
});
