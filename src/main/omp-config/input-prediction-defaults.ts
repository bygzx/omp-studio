// 启动时的“输入/预测”默认例外（D1 选项 A）：用户没在 config.yml 明确设置过的三个键，
// 启动时经 `omp config set` 依次写一次，避免首条 q 退出、./c 被当成继续快捷词，以及每轮多发一次计费预测请求。
// 不 import electron，单元测试可以直接用。
//
// 为什么：`omp config set` 一定会把键写进 agent 目录的 config.yml（即使值等于默认值），所以判断“明确设过”
// 只看 config.yml（startup-defaults.ts 的 isConfigKeyExplicit），有就不碰。
import { isConfigKeyExplicit } from "./startup-defaults.ts";

export const bareExitOnEmptySessionKey = "input.bareExitOnEmptySession";
export const continueShortcutsKey = "input.continueShortcuts";
export const composerPredictionsKey = "composer.predictions";

export interface InputPredictionDefault {
  key: string;
  /** 传给 `omp config set` 的 JSON 文本（空数组传字面量 []）。 */
  valueJson: string;
}

/** 启动时想写的三个默认值；顺序固定，必须串行写（并发的 `omp config set` 会互相覆盖 config.yml）。 */
export const inputPredictionDefaults: readonly InputPredictionDefault[] = [
  { key: bareExitOnEmptySessionKey, valueJson: "false" },
  { key: continueShortcutsKey, valueJson: "[]" },
  { key: composerPredictionsKey, valueJson: "false" },
];

/** config.yml 里是否有 `key`（判断规则见 isConfigKeyExplicit）。 */
export function isInputPredictionExplicit(agentDir: string, key: string): Promise<boolean> {
  return isConfigKeyExplicit(agentDir, key);
}

export interface InputPredictionDefaultDeps {
  isExplicit(key: string): Promise<boolean>;
  /** `omp config set <key> <valueJson>`，和设置页同一条路径。 */
  write(key: string, valueJson: string): Promise<void>;
}

export type InputPredictionDefaultOutcome = "written" | "explicit" | "failed";

export interface InputPredictionDefaultResult {
  key: string;
  outcome: InputPredictionDefaultOutcome;
  error?: string;
}

export async function applyInputPredictionDefaults(
  deps: InputPredictionDefaultDeps,
): Promise<InputPredictionDefaultResult[]> {
  const results: InputPredictionDefaultResult[] = [];
  for (const { key, valueJson } of inputPredictionDefaults) {
    // 逐键容错但仍串行：低版本 omp（如 <19.4.8 无 input.continueShortcuts）或单键写失败不能中断后面的 composer.predictions。
    try {
      if (await deps.isExplicit(key)) {
        results.push({ key, outcome: "explicit" });
        continue;
      }
      await deps.write(key, valueJson);
      results.push({ key, outcome: "written" });
    } catch (error) {
      results.push({ key, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}
