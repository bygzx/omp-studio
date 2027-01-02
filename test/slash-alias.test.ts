// 斜杠命令别名：studio 接管命令保留 omp 的别名（/models、/plugin、/subagents），菜单按别名能找到、
// 合并不产生重复条目、手敲别名不被当成未知命令且仍由 studio 接管。
import { describe, expect, it } from "vitest";
import type { AvailableSlashCommand } from "../src/shared/omp-wire/rpc-wire.generated.ts";
import { mergeTuiCommands } from "../src/shared/omp-tui-commands.ts";
import {
  findStudioSlash,
  handledCommands,
  STUDIO_COMMAND_ALIASES,
  withStudioSlash,
  type StudioSlashCommand,
} from "../src/renderer/src/features/composer/studio-slash.ts";
import { decideSlashSend } from "../src/renderer/src/features/composer/slash-guard.ts";
import { matchSlashToken, slashToken } from "../src/renderer/src/features/composer/slash-match.ts";

const t = (key: string) => `t:${key}`;

const studio: StudioSlashCommand[] = [
  {
    name: "model",
    aliases: STUDIO_COMMAND_ALIASES.model,
    descKey: "slash.modelDesc",
    run: () => {},
  },
  {
    name: "plugins",
    aliases: STUDIO_COMMAND_ALIASES.plugins,
    descKey: "slash.pluginsDesc",
    run: () => {},
  },
  {
    name: "hub",
    aliases: STUDIO_COMMAND_ALIASES.hub,
    descKey: "agents.slashDesc",
    run: () => {},
  },
];

const omp: AvailableSlashCommand[] = [
  { name: "model", source: "builtin", aliases: ["models"], description: "omp model" },
  { name: "plugins", source: "builtin", aliases: ["plugin"], description: "omp plugins" },
  { name: "hub", source: "builtin", aliases: ["subagents"], description: "omp hub" },
  { name: "compact", source: "builtin", description: "omp compact" },
];
const merged = withStudioSlash(mergeTuiCommands(omp), studio, t);

describe("studio 接管命令的别名", () => {
  it("保留 omp 的别名 models / plugin / subagents", () => {
    expect(STUDIO_COMMAND_ALIASES.model).toContain("models");
    expect(STUDIO_COMMAND_ALIASES.plugins).toContain("plugin");
    expect(STUDIO_COMMAND_ALIASES.hub).toContain("subagents");
  });

  it("与 omp 列表按名称或别名撞名的条目被去掉，合并后每个命令只出现一次", () => {
    const names = merged.map((command) => command.name);
    for (const name of ["model", "plugins", "hub", "compact"]) {
      expect(
        names.filter((candidate) => candidate === name),
        name,
      ).toHaveLength(1);
    }
    expect(new Set(names).size).toBe(names.length);
    // 留下的是 studio 接管项（描述来自 studio 的命令表），omp 自己的同名项被过滤掉。
    expect(merged.find((command) => command.name === "model")?.description).toBe(t("slash.modelDesc"));
    expect(merged.find((command) => command.name === "plugins")?.description).toBe(t("slash.pluginsDesc"));
    expect(merged.find((command) => command.name === "hub")?.description).toBe(t("agents.slashDesc"));
    expect(merged.find((command) => command.name === "compact")?.description).toBe("omp compact");
  });

  it("菜单搜索按别名能找到命令，且没有重复条目", () => {
    const search = (query: string) => {
      const token = slashToken(`/${query}`, query.length + 1);
      expect(token, query).not.toBeNull();
      return matchSlashToken(merged, token!).map((command) => command.name);
    };
    for (const [query, expected] of [
      ["models", "model"],
      ["plugin", "plugins"],
      ["subagents", "hub"],
    ] as const) {
      const names = search(query);
      expect(names, query).toContain(expected);
      expect(names[0], query).toBe(expected);
      expect(new Set(names).size, query).toBe(names.length);
    }
  });

  it("手敲别名不被当成未知命令，并命中 studio 接管命令", () => {
    const handled = handledCommands(studio);
    for (const text of ["/models", "/models opus", "/plugin", "/plugin list", "/subagents"]) {
      expect(decideSlashSend(text, merged), text).toEqual({ kind: "send" });
    }
    expect(findStudioSlash("/models opus", handled)).toMatchObject({
      command: { name: "model" },
      args: "opus",
    });
    expect(findStudioSlash("/plugin", handled)?.command.name).toBe("plugins");
    expect(findStudioSlash("/subagents", handled)?.command.name).toBe("hub");
  });
});
