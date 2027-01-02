// omp 设置在 omp-studio 里的分组：不照搬 omp 自己的 tab（那是按终端界面的菜单分的），按用户要做的事分。
// 在 TSP（studio 渲染 omp 节点）下没有任何作用的项（终端外观、状态栏、终端里的快捷键和提示等）直接隐藏；
// 其余一律显示，包括这个版本的 omp 还不认识的新键（落进"其他"）——只隐藏确认没用的。
// 逐项的依据和实测结果见 docs/architecture/omp-settings.md「TSP 下的逐项核对」。
import type { OmpConfigItem } from "../ipc.ts";

const configGroups = ["models", "tools", "context", "agents", "behavior", "integrations", "voice", "other"] as const;
export type ConfigGroup = (typeof configGroups)[number];

/** 匹配：键完全相等，或以 `<匹配串>.` 开头（`tools` 命中 `tools.format`，不命中 `toolsX`）。 */
type Matcher = string;

/**
 * 只在终端界面里有意义的项。每一条的理由（实测或 omp 文档）在 omp-settings.md。
 * 排在分组规则前面：命中就隐藏。
 */
const terminalOnly: readonly Matcher[] = [
  "theme",
  "symbolPreset",
  "colorBlindMode",
  "statusLine",
  "tui",
  "display",
  "terminal",
  "showHardwareCursor",
  "composer",
  "input",
  "doubleEscapeAction",
  "treeFilterMode",
  "autocompleteMaxVisible",
  "spelling",
  "emojiAutocomplete",
  "paste",
  "startup",
  "update",
  "task.showResolvedModelBadge",
  "goal.statusInFooter",
  "git.enabled",
  "setupVersion",
];

const rules: readonly (readonly [ConfigGroup, readonly Matcher[]])[] = [
  ["integrations", ["mcp", "browser", "exa", "searxng", "secrets", "images.urls", "extensionHandlers", "marketplace"]],
  ["voice", ["stt", "tts", "speech", "live"]],
  [
    "models",
    [
      "modelRoleStorage",
      "modelRoles",
      "modelPreset",
      "modelPresets",
      "modelTags",
      "modelProviderOrder",
      "cycleOrder",
      "enabledModels",
      // 仅旧版 omp 存在（19.9.2 已无命中）；保留给旧配置。
      "enabledProviders",
      "disabledProviders",
      "defaultThinkingLevel",
      "thinkingBudgets",
      "thinkingProgressUpdates",
      "thinkingTitles",
      "omitThinking",
      "proseOnlyThinking",
      "hideThinkingBlock",
      "expandThinkingBlocks",
      "externalThinking",
      "includeModelInPrompt",
      "includeWorkspaceTree",
      "personality",
      "temperature",
      "topP",
      "topK",
      "minP",
      "presencePenalty",
      "repetitionPenalty",
      "textVerbosity",
      "tier",
      "model",
      "models",
      "retry",
      "providers",
      // 仅旧版 omp（< 19.9.0）存在；保留兼容。
      "provider",
      "prewalk",
      "judgment",
      "advisor",
      "features",
      "images",
      "codexResets",
      "claudeResets",
      "auth",
    ],
  ],
  [
    "tools",
    [
      "tools",
      "bash",
      "bashInterceptor",
      "shellMinimizer",
      "shellPath",
      "edit",
      "read",
      "readLineNumbers",
      "todo",
      "tasks",
      "glob",
      "grep",
      "astGrep",
      "astEdit",
      "find",
      "debug",
      "launch",
      // 仅 omp < 19.9.0 存在（旧版生图/语音生成键；19.9 起并入 media.enabled）。
      "speechgen",
      "generate_image",
      "media",
      "extensionRenderers",
      "computer",
      "ratchet",
      "archive",
      "checkpoint",
      "fetch",
      "vault",
      "github",
      "gitlab",
      "web_search",
      "security",
      "async",
      "lsp",
      "eval",
      "python",
      "ida",
      "ghidra",
      "binja",
      "disassembler",
      "toolInterceptor",
      "act",
      "commit",
      "wait",
      "inlineToolDescriptors",
    ],
  ],
  [
    "context",
    [
      "compaction",
      "snapcompact",
      "contextPromotion",
      "extendedContext",
      "contextFiles",
      "workspace",
      "branchSummary",
      "memory",
      "memories",
      "mnemopi",
      "hindsight",
      "sharpshooter",
      "autolearn",
      "ttsr",
      "skillful",
    ],
  ],
  [
    "agents",
    [
      "task",
      "isolation",
      "worktree",
      "plan",
      "goal",
      "title",
      "skills",
      "commands",
      "extensions",
      "disabledExtensions",
      "enabledExtensions",
    ],
  ],
  [
    "behavior",
    [
      "steeringMode",
      "steeringTarget",
      "followUpMode",
      "interruptMode",
      "loop",
      "magicKeywords",
      "ask",
      "power",
      "completion",
      "error",
      "recap",
      "pty",
    ],
  ],
];

/** 前缀命中了"终端专用"，但差分实测在 rpc-ui 里确实改变了 get_state 的项：单独放出来。 */
const measuredEffective: ReadonlySet<Matcher> = new Set(["tui.reactions"]);

/**
 * 前缀在终端专用名单里，但 studio 会消费、或在 TSP 任务里同样生效的设置：必须显示出来让用户能改，归到“对话行为”。
 * - display.usage.enabled / display.usage.items：studio 恢复会话时补的每轮用量行会读它（omp 19.8）。
 * - input.continueShortcuts / input.bareExitOnEmptySession / input.bareSlashCommands / input.confirmInterrupt：
 *   输入拦截（首条 q 退出、./c 继续、裸命令、Esc 确认）在 TSP 任务里同样生效。
 * - composer.predictions / composer.predictionAlternatives / composer.predictionTimeoutMs：
 *   每轮完成后额外发预测请求；默认开启会多出计费请求（omp 19.9.2 实测）。
 * - autoResume：开启后新任务可能自动恢复当前目录最近会话。
 */
const studioConsumed: ReadonlyMap<Matcher, ConfigGroup> = new Map([
  ["display.usage.enabled", "behavior"],
  ["display.usage.items", "behavior"],
  ["input.continueShortcuts", "behavior"],
  ["input.bareExitOnEmptySession", "behavior"],
  ["input.bareSlashCommands", "behavior"],
  ["input.confirmInterrupt", "behavior"],
  ["composer.predictions", "behavior"],
  ["composer.predictionAlternatives", "behavior"],
  ["composer.predictionTimeoutMs", "behavior"],
  ["autoResume", "behavior"],
]);

function matches(key: string, matcher: Matcher): boolean {
  return key === matcher || key.startsWith(`${matcher}.`);
}

/** 这一项放进哪一组；终端专用的返回 null（不显示）。认不出来的落进 "other"。 */
export function groupOf(key: string): ConfigGroup | null {
  if (measuredEffective.has(key)) return "behavior";
  const consumed = studioConsumed.get(key);
  if (consumed !== undefined) return consumed;
  if (terminalOnly.some((matcher) => matches(key, matcher))) return null;
  for (const [group, matchers] of rules) if (matchers.some((matcher) => matches(key, matcher))) return group;
  return "other";
}

/** 按 omp-studio 的分组归类可见的项；每组内保持 omp 给出的顺序。没有项的组不出现。 */
export function groupConfigItems(items: readonly OmpConfigItem[]): Map<ConfigGroup, OmpConfigItem[]> {
  const byGroup = new Map<ConfigGroup, OmpConfigItem[]>();
  for (const item of items) {
    const group = groupOf(item.key);
    if (group === null) continue;
    const bucket = byGroup.get(group);
    if (bucket) bucket.push(item);
    else byGroup.set(group, [item]);
  }
  return new Map(configGroups.flatMap((group) => (byGroup.has(group) ? [[group, byGroup.get(group)!] as const] : [])));
}
