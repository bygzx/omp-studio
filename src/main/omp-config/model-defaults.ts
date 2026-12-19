// 新任务的默认模型 = omp 按配置解析出的 modelRoles.default，按项目解析（omp 的设置就是 omp-studio 的设置，不另存）：
//   读：在项目目录里跑 `omp config list --json`，项目 .omp/config.yml 会盖过全局（实测 18.12.1）。
//       omp 19.6 起 `/modelpreset switch` 只写 modelPreset，不再重写 modelRoles：新会话按 modelPreset 指向的预设覆盖
//       modelRoles（未指定的角色回退到配置，预设里的 null 去掉该角色），预设带 defaultThinkingLevel 时也覆盖它。
//       modelPreset 指向已不存在的预设或没有 modelPreset 时，直接用配置的 modelRoles / defaultThinkingLevel。
//   写：一律经 `omp config set modelRoles` 写全局（仓库所有者 2026-10-22 定：给角色指定模型就是全局的事；
//       只换一个任务的模型走"用于此任务"，不写配置）。项目文件里自带的 modelRoles 不碰，那个项目照旧用项目的值。
// modelRoles 只能整体写（`omp config set modelRoles.default` 报 Unknown setting），所以总是读出角色表只换目标角色。
import { joinRoleValue } from "../../shared/ui/role-value.ts";
import type { ModelDefaults, ModelKey } from "../../shared/ipc.ts";

export interface ModelDefaultsDeps {
  /** `omp config list --json` 的结果；cwd 为 null 时在中性目录里跑（只有全局配置）。 */
  list(cwd: string | null): Promise<unknown>;
  /** 写全局 modelRoles；null = `omp config reset modelRoles`。 */
  setGlobalRoles(roles: Record<string, unknown> | null): Promise<void>;
}

/** `omp config list --json` 结果里某个键的 value；键不存在或形状不对是 undefined。 */
export function valueOf(listed: unknown, key: string): unknown {
  if (typeof listed !== "object" || listed === null || !(key in listed)) return undefined;
  const entry: unknown = (listed as Record<string, unknown>)[key];
  return typeof entry === "object" && entry !== null && "value" in entry ? entry.value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

/** omp 的 modelRoles 值：字符串，或字符串数组（omp 用逗号拼回）；其它形状不算。 */
function roleValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(",");
  return undefined;
}

/** 配置里的 modelRoles（只留有效值）；null/非法值不算。 */
function configRoles(value: unknown): Record<string, string> {
  const roles: Record<string, string> = {};
  for (const [role, raw] of Object.entries(asRecord(value))) {
    const selector = roleValue(raw);
    if (selector !== undefined) roles[role] = selector;
  }
  return roles;
}

/** omp 的思考档位选择器（parseThinkingLevel / parseConfiguredThinkingLevel 接受的原文）。 */
const thinkingSelectors = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"] as const;
/** cfgDefaultThinkingLevel 接受的值：auto + 各 effort（不含 inherit/off）。 */
const defaultThinkingLevels: Readonly<Record<string, true>> = {
  auto: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
  persistent: true,
};

/** 和 omp 的 parseConfiguredThinkingLevel 一样：auto，或思考档位（允许无歧义前缀，如 med → medium）。 */
function parseConfiguredThinkingLevel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "auto") return "auto";
  if (thinkingSelectors.some((level) => level === value)) return value;
  if (value.length < 2) return undefined;
  const matches = thinkingSelectors.filter((level) => level.startsWith(value));
  return matches.length === 1 ? matches[0] : undefined;
}

interface PresetOverride {
  roles: Record<string, string | null>;
  /** 预设里有效的 defaultThinkingLevel（已换算成规范档位）；没设或无效时为 null（用配置的）。 */
  thinkingLevel: string | null;
}

/**
 * modelPreset 指向的预设在新会话里提供的覆盖（omp 的 defaultSessionModelPreset + #sessionPresetValues）：
 * 预设不存在（已删除/写错名）、没有 modelPreset（`/modelpreset clear`）或形状不对时返回 null。
 * 预设里的角色值 null 表示去掉该角色；未列出的角色由配置的 modelRoles 回退。
 */
function activePreset(listed: unknown): PresetOverride | null {
  const name = valueOf(listed, "modelPreset");
  if (typeof name !== "string") return null;
  const presets = asRecord(valueOf(listed, "modelPresets"));
  if (!Object.hasOwn(presets, name)) return null;
  const entry = presets[name];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
  const rawRoles = (entry as Record<string, unknown>)["modelRoles"];
  if (typeof rawRoles !== "object" || rawRoles === null || Array.isArray(rawRoles)) return null;
  const roles: Record<string, string | null> = {};
  for (const [role, raw] of Object.entries(rawRoles as Record<string, unknown>)) {
    if (raw === null) {
      roles[role] = null;
      continue;
    }
    const selector = roleValue(raw);
    if (selector !== undefined) roles[role] = selector;
  }
  const level = parseConfiguredThinkingLevel((entry as Record<string, unknown>)["defaultThinkingLevel"]);
  return {
    roles,
    thinkingLevel: level !== undefined && defaultThinkingLevels[level] === true ? level : null,
  };
}

/** 配置的 modelRoles 上按 modelPreset 覆盖后的生效角色表（null 的角色被去掉）。 */
function effectiveRoles(listed: unknown): Record<string, string> {
  const roles = configRoles(valueOf(listed, "modelRoles"));
  const preset = activePreset(listed);
  if (preset === null) return roles;
  for (const [role, value] of Object.entries(preset.roles)) {
    if (value === null) delete roles[role];
    else roles[role] = value;
  }
  return roles;
}

export async function readModelDefaults(deps: ModelDefaultsDeps, cwd: string | null): Promise<ModelDefaults> {
  const listed = await deps.list(cwd);
  const role = effectiveRoles(listed)["default"];
  const preset = activePreset(listed);
  const configuredThinking = valueOf(listed, "defaultThinkingLevel");
  const thinking = preset?.thinkingLevel ?? (typeof configuredThinking === "string" ? configuredThinking : null);
  return {
    model: typeof role === "string" && role.trim() !== "" ? role : null,
    thinkingLevel: thinking,
  };
}

/** 项目目录里生效的 modelRoles（已按 modelPreset 覆盖，去掉预设里 null 的角色）：角色 → `provider/model[:thinking]`。 */
export async function readModelRoles(
  deps: Pick<ModelDefaultsDeps, "list">,
  cwd: string | null,
): Promise<Record<string, string>> {
  return effectiveRoles(await deps.list(cwd));
}

/**
 * 给任意角色（default、smol、task…）指定模型和思考强度（写成 `provider/model:level`，level 为 null 不带后缀）；
 * model 为 null = 去掉这个角色。写全局，见文件头。
 */
export async function writeModelRole(
  deps: ModelDefaultsDeps,
  role: string,
  model: ModelKey | null,
  thinking: string | null,
): Promise<void> {
  // 拷一份再改：list 的结果按目录缓存、所有调用方共用（omp-handlers.ts 的 configLists）。
  const roles = { ...asRecord(valueOf(await deps.list(null), "modelRoles")) };
  if (model === null) delete roles[role];
  else roles[role] = joinRoleValue(`${model.provider}/${model.modelId}`, thinking);
  await deps.setGlobalRoles(Object.keys(roles).length === 0 ? null : roles);
}
