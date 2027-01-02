// 审批模式（tools.approvalMode）按项目解析：
//   先在项目目录里跑 `omp config list --scope project --json`（omp 自己合并 `.omp/config.yml` 与 `.omp/settings.json`
//   的项目层），返回里含 tools.approvalMode 就说明项目层显式设了它，用该值且来源 project；
//   否则跑 `omp config list --json` 取生效的全局值，来源 global。--scope 自 omp 18.13.3 起支持，最低支持版本已覆盖。
// 只读：写入只经 `omp config set`（全局）。omp 没有写项目层的命令（`omp config set` 在项目目录里照样写全局，
// 并提示 "Project settings override this value here"，实测 18.12.5），studio 不自己改项目文件；项目覆盖时界面不让改。
import { toApprovalMode } from "../../shared/approval-mode.ts";
import type { ApprovalModeInfo } from "../../shared/ipc.ts";
import { valueOf } from "./model-defaults.ts";

export interface ApprovalModeDeps {
  /** `omp config list --json` 的结果；cwd 为 null 时在中性目录里跑（只有全局配置）。scope 为 "project" 时只读项目层。 */
  list(cwd: string | null, scope?: "project"): Promise<unknown>;
}

const configKey = "tools.approvalMode";

/** 项目层显式设置的值；没有该键或形状不对是 null。 */
function projectValue(listed: unknown): string | null {
  if (listed === null || typeof listed !== "object" || Array.isArray(listed)) return null;
  if (!Object.hasOwn(listed, configKey)) return null;
  const entry = (listed as Record<string, unknown>)[configKey];
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
  const value = (entry as Record<string, unknown>)["value"];
  return typeof value === "string" ? value : null;
}

export async function readApprovalMode(deps: ApprovalModeDeps, cwd: string | null): Promise<ApprovalModeInfo> {
  if (cwd !== null) {
    const project = projectValue(await deps.list(cwd, "project"));
    if (project !== null) return { mode: toApprovalMode(project), source: "project" };
  }
  const value = valueOf(await deps.list(cwd), configKey);
  return { mode: toApprovalMode(value), source: "global" };
}
