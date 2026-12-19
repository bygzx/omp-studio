// 斜杠菜单的命令列表按目录缓存（存在启动缓存里，startup-cache.ts）：取一次就要起一个完整的项目 rpc-ui（project-omp.ts），
// 而打开任务、每次敲 "/" 都会来要。目录的输入指纹（omp、studio 版本 + omp 找命令、skill、扩展、MCP 服务器的那些位置的内容/修改时间，
// 见 slashCommandInputs、input-stamp.ts）和记下时一样就直接给上次的列表，不起 omp；没记过或指纹变了才现取。空列表不记（omp 没就绪）。
// 项目进程主动推来的新列表（available_commands_update）也记下（remember），和推给界面的是同一份。
// 扩展运行时注册的命令、MCP 服务器远端 prompt 的增减不落文件，指纹看不出来：显式调用 refresh 绕过缓存现取；
// 失败或空列表不覆盖已有的可用缓存。同一个目录同时来的取列表请求共用一次 omp。`~/.claude.json`（Claude Code 自己一直在写）不列，
// 它的变化也要靠 refresh 或项目进程再推一次。
import path from "node:path";
import type { AvailableSlashCommand } from "../../shared/omp-wire/rpc-wire.generated.ts";
import type { StartupCache } from "./startup-cache.ts";

export interface SlashCommandCacheDeps {
  /** 目录的输入指纹（见 slashCommandInputs、input-stamp.ts）。 */
  stamp(dir: string): Promise<string>;
  key(dir: string): string;
  cache: Pick<StartupCache, "slashCommands" | "setSlashCommands">;
}

/**
 * omp 为 `dir` 收集命令（文件命令、skill 命令、扩展命令、MCP prompt 命令）时读的位置（omp://slash-command-internals.md、skills.md、
 * extension-loading.md、marketplace.md、mcp-config.md；omp 18.13.3）。目录列目录本身（增删子项时修改时间变），设置、插件登记、MCP 配置列文件。
 * `configRoot` 是 `<home>/<PI_CONFIG_DIR 或 .omp>`（用户级插件登记在它下面，不在 agent 目录里）。
 * `.claude/commands` 等目录是递归扫的：input-stamp.ts 对目录递归列子项并带内容摘要，嵌套目录里的新增、删除和已有文件内容修改都能使指纹变。
 */
export async function slashCommandInputs(
  dir: string,
  agentDir: string,
  configRoot: string,
  home: string,
): Promise<string[]> {
  const project = [
    ".omp",
    ".omp/config.yml",
    ".omp/settings.json",
    ".omp/commands",
    ".omp/skills",
    ".omp/extensions",
    ".omp/plugins/installed_plugins.json",
    ".omp/plugins/omp-plugins.lock.json",
    ".claude/commands",
    ".claude/skills",
    ".codex/commands",
    ".codex/skills",
    ".opencode/commands",
    ".agent/commands",
    ".agent/skills",
    ".agents/commands",
    ".agents/skills",
    ".github/skills",
    ".omp/mcp.json",
    ".omp/.mcp.json",
    "mcp.json",
    ".mcp.json",
    ".claude/mcp.json",
    ".claude/.mcp.json",
    ".cursor/mcp.json",
    ".vscode/mcp.json",
    ".gemini/settings.json",
  ].map((entry) => path.join(dir, entry));
  const agent = [
    "config.yml",
    "config.yaml",
    "settings.json",
    "commands",
    "skills",
    "managed-skills",
    "extensions",
    "mcp.json",
    ".mcp.json",
  ].map((entry) => path.join(agentDir, entry));
  const plugins = ["installed_plugins.json", "omp-plugins.lock.json"].map((entry) =>
    path.join(configRoot, "plugins", entry),
  );
  const user = [
    ".claude/commands",
    ".claude/skills",
    ".agent/commands",
    ".agent/skills",
    ".agents/commands",
    ".agents/skills",
    ".claude/mcp.json",
    ".cursor/mcp.json",
    ".gemini/settings.json",
  ].map((entry) => path.join(home, entry));
  return [...project, ...agent, ...plugins, ...user];
}

interface PendingFetch {
  stamp: string;
  promise: Promise<AvailableSlashCommand[]>;
}

export class SlashCommandCache {
  readonly #deps: SlashCommandCacheDeps;
  /** 同一目录正在进行的取列表（普通或刷新）共用一个 promise，避免同时起多个 omp。 */
  readonly #pending = new Map<string, PendingFetch>();

  constructor(deps: SlashCommandCacheDeps) {
    this.#deps = deps;
  }

  /** `dir` 的命令列表：指纹没变就是上次的，否则 `fetch`（起 omp 去取）并记下。 */
  async list(dir: string, fetch: () => Promise<AvailableSlashCommand[]>): Promise<AvailableSlashCommand[]> {
    const key = this.#deps.key(dir);
    // 先取指纹再取列表：取的期间输入变了，记下的是旧指纹，下次对不上会重取。
    const stamp = await this.#deps.stamp(dir);
    const cached = this.#deps.cache.slashCommands(key, stamp);
    if (cached) return cached;
    return this.#fetch(key, stamp, fetch);
  }

  /**
   * 显式刷新 `dir` 的命令列表：不看缓存直接 `fetch`（扩展、MCP 远端 prompt 变化不落文件，靠指纹发现不了）。
   * 失败或空列表不覆盖已有的可用缓存；同一个目录同时来的请求共用一个 promise。
   */
  async refresh(dir: string, fetch: () => Promise<AvailableSlashCommand[]>): Promise<AvailableSlashCommand[]> {
    const key = this.#deps.key(dir);
    const stamp = await this.#deps.stamp(dir);
    return this.#fetch(key, stamp, fetch);
  }

  /** omp 主动推来的 `dir` 的新列表。 */
  async remember(dir: string, commands: AvailableSlashCommand[]): Promise<void> {
    if (commands.length === 0) return;
    this.#deps.cache.setSlashCommands(this.#deps.key(dir), await this.#deps.stamp(dir), commands);
  }

  async #fetch(
    key: string,
    stamp: string,
    fetch: () => Promise<AvailableSlashCommand[]>,
  ): Promise<AvailableSlashCommand[]> {
    const pending = this.#pending.get(key);
    if (pending !== undefined) {
      if (pending.stamp === stamp) return pending.promise;
      // 指纹不同（输入在前一次取列表期间变了）：等前一次结束，再按当前指纹起一次。
      await pending.promise.catch(() => {});
      return this.#fetch(key, stamp, fetch);
    }
    const promise = Promise.resolve()
      .then(fetch)
      .then((commands) => {
        if (commands.length > 0) this.#deps.cache.setSlashCommands(key, stamp, commands);
        return commands;
      })
      .finally(() => {
        if (this.#pending.get(key)?.promise === promise) this.#pending.delete(key);
      });
    this.#pending.set(key, { stamp, promise });
    return promise;
  }
}
