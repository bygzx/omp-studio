// 会话开关（/skillful /extended-context /computer /advisor /browser /prewalk，以及 /fast /slow）的 omp 状态 toast 解析。
// omp 18.12.5 在 TSP 里用 `omp.toast.status` 报告这些命令的结果；rpc-ui 用 `command_output` 给出同样的文字。文字格式不是 omp 的契约：
// 认不出的文字返回 null（调用方原样显示 omp 的原文，不吞）。
//
// 实测原文（omp 18.12.5，fixtures/tsp/status-toggles.jsonl 与 native-ui-plan §2.1/§2.2）：
//   /skillful            → "Skill listing disabled for this session."（不带参数是切换）
//   /skillful status     → "Skill listing: on."；rpc-ui："Skill listing: on (session override; default from the skillful setting)."
//   /extended-context    → omp <19.8.15："Extended context enabled."；status → "Extended context is off."
//                           omp >=19.8.15："Extended context enabled for this session."；status → "Extended context is on."
//   /computer            → "Computer use enabled for this session. Computer use: enabled · prelude: active · configured: …"
//   /computer status     → "Computer use: disabled · prelude: inactive · configured: display=active, …"
//   /advisor             → "Advisor enabled."；rpc-ui /advisor status → "Advisor is disabled."
//                          未配 advisor 角色模型时 omp 19.9："Advisor setting enabled, but no model is assigned to the 'advisor' role."（配置开启，仍算 on）
//   /browser             → "Browser mode: visible"；/browser status → "Usage: /browser [headless|visible]"（不是状态）
//   /prewalk             → 旧版："prewalk: Prewalk: target … already matches …"；omp 19.9："Prewalk on: …" / "Prewalk off: …" /
//                          "Prewalk restarted: …" / "Prewalk reset: …" / "Prewalk already off for this session; …"；/prewalk status → "Usage: /prewalk [restart|off]"
//   /fast status → "Fast mode is off."；/slow status → "Slow mode is off."；/fast on|off → "Fast mode enabled" / "Fast mode disabled"；
//   /slow on|off → "Slow mode on: …" / "Slow mode off: …"（task-speed-modes 沿用的原文）
//   不支持的模型：/fast → "priority: The current model has no service-tier control for /fast to toggle."（不是状态，返回 null）
// 没有实测、按对称文字推断的写法（disabled / off 的另一半）在下面的正则里用同一个动词表，omp 改措辞时只会退回"认不出"。
import { compareVersions } from "../omp-version.ts";
import type { TOGGLE_NAMES } from "./index.ts";

export type ToggleName = (typeof TOGGLE_NAMES)[number];
export type BrowserMode = "visible" | "headless";

/**
 * 一条 toast 读出来的开关状态。prewalk 保留 omp 的最后一句话作为 `message`（界面显示原文）；
 * `on` 只在文案明确表示已布防（on / restarted）或已取消/未布防（off / reset / already off）时给出，认不出不猜。
 */
export type ToggleObservation =
  | { name: ToggleName; on: boolean }
  | { name: "browser"; mode: BrowserMode }
  | { name: "prewalk"; message: string; on?: boolean };

/**
 * 本会话里被 `/命令` 改过（或查询过）的值。null = 本会话没动过，生效的是配置默认值（界面用 `omp config list` 的值补）。
 * fast / slow 不在这里：它们已有 `TaskState.fastMode` / `slowMode`。
 */
export interface SessionToggles {
  skillful: boolean | null;
  extendedContext: boolean | null;
  computer: boolean | null;
  advisor: boolean | null;
  browser: BrowserMode | null;
  /** omp 对最近一次 `/prewalk` 的回话原文（"prewalk: " 前缀已去掉）；没发过为 null。 */
  prewalk: string | null;
}

export function emptySessionToggles(): SessionToggles {
  return { skillful: null, extendedContext: null, computer: null, advisor: null, browser: null, prewalk: null };
}

/**
 * 该开关是否写进全局配置（改完需重读配置快照、不标"本会话"）：
 * browser 始终写配置；extendedContext 在 omp <19.8.15 写全局配置，>=19.8.15 只改会话 override。
 */
export function toggleSavedToConfig(name: ToggleName | "browser", version: string | null | undefined): boolean {
  if (name === "browser") return true;
  if (name !== "extendedContext") return false;
  if (typeof version !== "string") return false;
  const core = version.trim().split(/[-+]/, 1)[0] ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(core)) return false;
  return compareVersions(core, "19.8.15") < 0;
}

/** 每个开关的状态句式：`word` 捕获开/关词。 */
const ENABLE_WORDS = "enabled|disabled|on|off";
const patterns: readonly { name: ToggleName; pattern: RegExp }[] = [
  // "Skill listing disabled for this session." / "Skill listing: on." / "Skill listing: on (session override; …)."
  { name: "skillful", pattern: new RegExp(`^Skill listing:? (${ENABLE_WORDS})\\b`, "i") },
  // "Extended context enabled." / "Extended context is off."（<19.8.15）
  // "Extended context enabled for this session." / "Extended context is on."（>=19.8.15）
  { name: "extendedContext", pattern: new RegExp(`^Extended context (?:is )?(${ENABLE_WORDS})\\b`, "i") },
  // "Computer use enabled for this session. …" / "Computer use: disabled · prelude: …"
  { name: "computer", pattern: new RegExp(`^Computer use:? (${ENABLE_WORDS})\\b`, "i") },
  // "Advisor enabled." / "Advisor is disabled." / "Advisor setting enabled, but no model is assigned to the 'advisor' role."
  { name: "advisor", pattern: new RegExp(`^Advisor (?:setting )?(?:is )?(${ENABLE_WORDS})\\b`, "i") },
  // "Fast mode enabled" / "Fast mode is off."
  { name: "fast", pattern: new RegExp(`^Fast mode (?:is )?(${ENABLE_WORDS})\\b`, "i") },
  // "Slow mode on: …" / "Slow mode is off."
  { name: "slow", pattern: new RegExp(`^Slow mode (?:is )?(${ENABLE_WORDS})\\b`, "i") },
];

const browserPattern = /^Browser mode: (visible|headless)\b/i;
/** 旧版包装（`prewalk: Prewalk: target …`）：只留 omp 的原话，没有明确开关状态。 */
const legacyPrewalkPattern = /^prewalk:\s*(.+)$/is;
/** omp 19.9 的 prewalk 回执：Prewalk on:/off:/restarted:/reset:/already off。 */
const prewalkPattern = /^(Prewalk (?:on|off|restarted|reset|already off)\b.*)$/is;
const prewalkOn = /^Prewalk (?:on|restarted)\b/i;
const prewalkOff = /^Prewalk (?:off|reset|already off)\b/i;

const isOn = (word: string): boolean => {
  const lower = word.toLowerCase();
  return lower === "enabled" || lower === "on";
};

/** 解析一条 omp 状态文字；不是开关的状态（用法提示、不支持的模型、别的命令）返回 null。 */
export function parseToggleToast(text: string): ToggleObservation | null {
  const trimmed = text.trim();
  for (const entry of patterns) {
    const hit = entry.pattern.exec(trimmed);
    if (hit?.[1] !== undefined) return { name: entry.name, on: isOn(hit[1]) };
  }
  const browser = browserPattern.exec(trimmed);
  if (browser?.[1] !== undefined) return { name: "browser", mode: browser[1].toLowerCase() as BrowserMode };
  const legacyPrewalk = legacyPrewalkPattern.exec(trimmed);
  if (legacyPrewalk?.[1] !== undefined) return { name: "prewalk", message: legacyPrewalk[1].trim() };
  const prewalk = prewalkPattern.exec(trimmed);
  if (prewalk?.[1] !== undefined) {
    const message = prewalk[1].trim();
    const on = prewalkOn.test(message) ? true : prewalkOff.test(message) ? false : undefined;
    return { name: "prewalk", message, ...(on === undefined ? {} : { on }) };
  }
  return null;
}

/**
 * 文档里的状态 toast 文字列表（statusToastTexts，节点按到达顺序、不会自己消失）相对上一次新出现的那些：
 * 多出来的尾部，加上同一个位置上文字变了的（omp 复用节点改文字）。删除节点造成的错位只会把旧句子再读一遍，
 * 按文档顺序依次合并，结果仍是每个开关最后一次的值。
 */
export function freshToasts(previous: readonly string[], current: readonly string[]): string[] {
  return current.filter((text, index) => index >= previous.length || previous[index] !== text);
}

/** 把一条观察合进开关状态（fast / slow 不在这里，原样返回）；值没变时返回同一个对象。 */
export function applyToggleObservation(state: SessionToggles, observation: ToggleObservation): SessionToggles {
  switch (observation.name) {
    case "skillful":
    case "extendedContext":
    case "computer":
    case "advisor":
      return state[observation.name] === observation.on ? state : { ...state, [observation.name]: observation.on };
    case "browser":
      return state.browser === observation.mode ? state : { ...state, browser: observation.mode };
    case "prewalk":
      return state.prewalk === observation.message ? state : { ...state, prewalk: observation.message };
    case "fast":
    case "slow":
      return state;
  }
}

/**
 * 配置项（`omp config list --json`）→ 每个开关的默认值，用来给"本会话没动过"的开关补值，以及判断"和默认不同"的小圆点。
 * `values` 取 key → 生效值；读不到的项为 null（界面不画点）。
 */
export interface ToggleDefaults {
  skillful: boolean | null;
  extendedContext: boolean | null;
  computer: boolean | null;
  advisor: boolean | null;
  /** `browser.headless`：true = 后台。 */
  browser: BrowserMode | null;
  /** `prewalk.enabled`。 */
  prewalk: boolean | null;
}

export const TOGGLE_CONFIG_KEYS = {
  skillful: "skillful",
  extendedContext: "extendedContext",
  computer: "computer.enabled",
  advisor: "advisor.enabled",
  browserHeadless: "browser.headless",
  prewalk: "prewalk.enabled",
} as const;

export function toggleDefaults(read: (key: string) => unknown): ToggleDefaults {
  const flag = (key: string): boolean | null => {
    const value = read(key);
    return typeof value === "boolean" ? value : null;
  };
  const headless = flag(TOGGLE_CONFIG_KEYS.browserHeadless);
  return {
    skillful: flag(TOGGLE_CONFIG_KEYS.skillful),
    extendedContext: flag(TOGGLE_CONFIG_KEYS.extendedContext),
    computer: flag(TOGGLE_CONFIG_KEYS.computer),
    advisor: flag(TOGGLE_CONFIG_KEYS.advisor),
    browser: headless === null ? null : headless ? "headless" : "visible",
    prewalk: flag(TOGGLE_CONFIG_KEYS.prewalk),
  };
}

/** 一行开关在菜单里的显示：生效值（会话值优先，其次默认值）、是不是本会话改过、是否和默认不同。 */
export interface ToggleView<T> {
  value: T | null;
  /** 本会话里改过或查询过（值来自 omp 的 toast，不是配置默认值）。 */
  session: boolean;
  /** 会话值和配置默认值都有且不同：菜单画一个小圆点。 */
  differs: boolean;
}

export function toggleView<T>(session: T | null, fallback: T | null): ToggleView<T> {
  return {
    value: session ?? fallback,
    session: session !== null,
    differs: session !== null && fallback !== null && session !== fallback,
  };
}

// ───────── 模型预设（配置项 modelPresets：名字 → { modelRoles, defaultThinkingLevel }）─────────

export interface ModelPresetSummary {
  name: string;
  /** `modelRoles.default` 原文（可能带 `:high` 之类后缀）；没有时为 null。 */
  model: string | null;
  thinkingLevel: string | null;
}

/** 读配置里的 `modelPresets`（record）；形状不对的项跳过，整体不是 record 时为空数组。 */
export function listModelPresets(value: unknown): ModelPresetSummary[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const presets: ModelPresetSummary[] = [];
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const roles = record["modelRoles"];
    const model =
      typeof roles === "object" && roles !== null && typeof (roles as Record<string, unknown>)["default"] === "string"
        ? ((roles as Record<string, string>)["default"] ?? null)
        : null;
    const thinking = record["defaultThinkingLevel"];
    presets.push({ name, model, thinkingLevel: typeof thinking === "string" ? thinking : null });
  }
  return presets.sort((a, b) => a.name.localeCompare(b.name));
}

/** 预设下拉里"无预设"选项的值（预设名可以是任意字符串，所以给预设项加前缀区分）。 */
export const NO_MODEL_PRESET = "none";
export function modelPresetOptionValue(name: string): string {
  return `preset:${name}`;
}
export function modelPresetOptionName(value: string): string | null {
  return value.startsWith("preset:") ? value.slice("preset:".length) : null;
}

export interface ModelPresetSelection {
  /** 配置 modelPreset 指向、且仍存在的预设名；没有或缺失时为 null。 */
  current: string | null;
  /** modelPreset 指向但 modelPresets 里没有的名字（已删除/写错）；否则 null。 */
  missing: string | null;
  /** 下拉当前值：存在的当前预设或缺失名字 = preset:<名字>；无预设 = NO_MODEL_PRESET。 */
  value: string;
}

/**
 * 当前默认预设状态（配置 modelPreset）：没有/已 clear 是"无预设"；指向已不存在的预设时单独标出（新会话按配置角色），
 * 下拉当前值保留那个名字（下拉里作为缺失项显示），选"无预设"即可清掉它。
 */
export function modelPresetSelection(
  modelPreset: unknown,
  presets: readonly ModelPresetSummary[],
): ModelPresetSelection {
  const name = typeof modelPreset === "string" && modelPreset !== "" ? modelPreset : null;
  if (name === null) return { current: null, missing: null, value: NO_MODEL_PRESET };
  if (presets.some((preset) => preset.name === name)) {
    return { current: name, missing: null, value: modelPresetOptionValue(name) };
  }
  return { current: null, missing: name, value: modelPresetOptionValue(name) };
}

/** 预设下拉选中某一项之后要做的事：无预设 → clear，存在的预设 → switch，缺失项/未知值不动作。 */
export type ModelPresetChoice = { kind: "clear" } | { kind: "switch"; name: string } | { kind: "none" };

export function modelPresetChoice(
  value: string,
  selection: ModelPresetSelection,
  presets: readonly ModelPresetSummary[],
): ModelPresetChoice {
  if (value === NO_MODEL_PRESET) return { kind: "clear" };
  const name = modelPresetOptionName(value);
  if (name === null || name === selection.missing || !presetRefUsable(name)) return { kind: "none" };
  return presets.some((preset) => preset.name === name) ? { kind: "switch", name } : { kind: "none" };
}

/** 新预设名能不能交给 `/modelpreset save`（和 omp-output/index.ts 的 PRESET_NEW 同一规则：字母开头，之后字母数字 _ -）。 */
export function presetNameUsable(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(name);
}

/** 已有预设能不能经 `/modelpreset switch|delete` 引用（和 omp-output/index.ts 的 PRESET_REF 同一规则）。omp 18.12.5 实测：参数按空白切开再用单个空格拼回，`my preset` 能切换；连续空格、首尾空白、控制字符的名字找不到。 */
export function presetRefUsable(name: string): boolean {
  // eslint-disable-next-line no-control-regex
  return name.length <= 200 && /^[^\s\u0000-\u001f\u007f]+(?: [^\s\u0000-\u001f\u007f]+)*$/.test(name);
}
