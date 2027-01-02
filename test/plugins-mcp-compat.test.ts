// 插件与 MCP 输出解析对齐（doc-5 T12）：枚举 values、空市场文案、--json 动作提示、MCP 名称与 enable 无括号句式。
import { describe, expect, it } from "vitest";
import { builtinCommandText, parseBuiltinCommand } from "../src/shared/omp-output/index.ts";
import { isManageableMcpName, mcpOutcome } from "../src/shared/omp-output/mcp.ts";
import { actionMessage, parseDiscover, parsePluginConfig } from "../src/shared/omp-output/plugins.ts";

describe("插件设置枚举（values 优先，回退 enum）", () => {
  it("schema 里的 values 归一到 schema.enum", () => {
    const config = parsePluginConfig(
      JSON.stringify({
        settings: {},
        schema: {
          mode: { type: "enum", values: ["fast", "safe"], default: "fast", description: "Mode" },
          legacy: { type: "enum", enum: ["a", "b"] },
          both: { type: "enum", values: ["new"], enum: ["old"] },
        },
      }),
    );
    expect(config.schema["mode"]).toEqual({
      type: "enum",
      default: "fast",
      description: "Mode",
      enum: ["fast", "safe"],
    });
    expect(config.schema["legacy"]?.enum).toEqual(["a", "b"]);
    expect(config.schema["both"]?.enum).toEqual(["new"]);
  });
});

describe("parseDiscover 空市场文案", () => {
  it("No plugins available 与 No plugins found in <marketplace> 都解析为空列表", () => {
    expect(parseDiscover("No plugins available\n")).toEqual([]);
    expect(parseDiscover("No plugins found in claude-plugins-official\n")).toEqual([]);
  });
});

describe("actionMessage 处理 --json 动作输出", () => {
  it("enable / disable / uninstall 的 JSON 合成简短提示", () => {
    expect(actionMessage('{"enabled":"demo-plugin"}')).toBe("Enabled demo-plugin");
    expect(actionMessage('{"disabled":"demo-plugin"}')).toBe("Disabled demo-plugin");
    expect(actionMessage('{"uninstalled":"demo-plugin"}')).toBe("Uninstalled demo-plugin");
  });

  it("npm upgrade / install 的 JSON 合成提示", () => {
    expect(actionMessage(JSON.stringify({ upgraded: "demo-plugin", from: "1.0.0", to: "2.0.0", changed: true }))).toBe(
      "Upgraded demo-plugin from 1.0.0 to 2.0.0",
    );
    expect(actionMessage(JSON.stringify({ upgraded: "demo-plugin", from: "2.0.0", to: "2.0.0", changed: false }))).toBe(
      "demo-plugin is up to date (2.0.0)",
    );
    expect(
      actionMessage(JSON.stringify({ name: "demo-plugin", version: "1.2.0", manifest: { version: "1.2.0" } })),
    ).toBe("Installed demo-plugin@1.2.0");
  });

  it("认不出的 JSON 仍然返回空串", () => {
    expect(actionMessage('{"unexpected":true}')).toBe("");
    expect(actionMessage("[]")).toBe("");
  });
});

describe("MCP 名称与成功句式", () => {
  it("名称对齐 omp validateServerName：允许 : 与段间单个空格", () => {
    expect(isManageableMcpName("real")).toBe(true);
    expect(isManageableMcpName("cloudflare:cloudflare-api")).toBe(true);
    expect(isManageableMcpName("b c")).toBe(false);
    expect(isManageableMcpName("a  b")).toBe(false);
    expect(isManageableMcpName(" b")).toBe(false);
    expect(isManageableMcpName("../y")).toBe(false);
    expect(isManageableMcpName("")).toBe(false);
    expect(isManageableMcpName("a".repeat(101))).toBe(false);
  });

  it("/mcp add 命令文本接受带 : 的名称", () => {
    const cmd = parseBuiltinCommand({
      kind: "mcp",
      op: "add",
      name: "cloudflare:cloudflare-api",
      scope: "user",
      spec: { type: "remote", transport: "http", url: "http://127.0.0.1:9/mcp" },
    });
    expect(builtinCommandText(cmd)).toBe(
      "/mcp add cloudflare:cloudflare-api --scope user --url http://127.0.0.1:9/mcp --transport http",
    );
  });

  it("enable / disable 成功句式括号可选", () => {
    expect(mcpOutcome('Server "x" enabled.').ok).toBe(true);
    expect(mcpOutcome('Server "x" disabled.').ok).toBe(true);
    expect(mcpOutcome('Server "x" enabled (user config).').ok).toBe(true);
    expect(mcpOutcome('Server "x" disabled (project config).').ok).toBe(true);
  });
});
