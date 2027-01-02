// 防：胶囊只看全局配置（项目设了 always-ask 却显示"全自动"）、项目覆盖来源判错（.omp/config.yml 与 .omp/settings.json
// 两种项目层来源都应由 omp 的项目层查询统一覆盖）、第 4 档 always-ask-cached 没被认出来，以及项目层查询失败被当成"没设"。
import { describe, expect, it } from "vitest";
import { approvalModes, toApprovalMode } from "../src/shared/approval-mode.ts";
import { dictionaries } from "../src/shared/i18n/index.ts";
import { enumLabel } from "../src/shared/ui/config-labels.ts";
import { readApprovalMode, type ApprovalModeDeps } from "../src/main/omp-config/approval-mode.ts";

/** 假的 omp config：scope="project" 只返回项目层显式设置的键，否则返回合并后的生效值。 */
function fakeOmp(globalMode: unknown, projectMode: unknown = undefined) {
  const calls: Array<{ cwd: string | null; scope: "project" | undefined }> = [];
  const deps: ApprovalModeDeps = {
    list: async (cwd, scope) => {
      calls.push({ cwd, scope });
      if (scope === "project") {
        return projectMode === undefined ? {} : { "tools.approvalMode": { value: projectMode } };
      }
      return { "tools.approvalMode": { value: globalMode } };
    },
  };
  return { deps, calls };
}

describe("审批模式的取值", () => {
  it("四档都认识，omp 没见过的值是 null", () => {
    expect(approvalModes).toEqual(["always-ask", "always-ask-cached", "write", "yolo"]);
    for (const mode of approvalModes) expect(toApprovalMode(mode)).toBe(mode);
    expect(toApprovalMode("always-ask-cached")).toBe("always-ask-cached");
    expect(toApprovalMode("paranoid")).toBeNull();
    expect(toApprovalMode(undefined)).toBeNull();
  });

  it("第 4 档在设置页取值和胶囊里用同一套文案，两种语言都有", () => {
    for (const locale of ["zh-CN", "en"] as const) {
      const approval = dictionaries[locale]["approval"] as Record<string, string>;
      expect(approval["alwaysAskCached"]).toBeTruthy();
      expect(approval["desc.alwaysAskCached"]).toBeTruthy();
      expect(enumLabel(locale, "tools.approvalMode", "always-ask-cached")).toBe(approval["alwaysAskCached"]);
    }
  });
});

describe("读生效的审批模式", () => {
  it("没有项目（null）：全局值，来源 global", async () => {
    const { deps, calls } = fakeOmp("write");
    expect(await readApprovalMode(deps, null)).toEqual({ mode: "write", source: "global" });
    expect(calls).toEqual([{ cwd: null, scope: undefined }]);
  });

  it("项目 .omp/config.yml 设了 always-ask：显示项目值，来源 project（不是全局的 yolo）", async () => {
    const { deps, calls } = fakeOmp("yolo", "always-ask");
    expect(await readApprovalMode(deps, "/repo")).toEqual({ mode: "always-ask", source: "project" });
    expect(calls).toEqual([{ cwd: "/repo", scope: "project" }]);
  });

  it("项目 .omp/settings.json 设了 always-ask：同样经 omp 项目层查询，来源 project", async () => {
    const { deps } = fakeOmp("yolo", "always-ask");
    expect(await readApprovalMode(deps, "/repo")).toEqual({ mode: "always-ask", source: "project" });
  });

  it("项目层设了第 4 档", async () => {
    const { deps } = fakeOmp("yolo", "always-ask-cached");
    expect(await readApprovalMode(deps, "/repo")).toEqual({ mode: "always-ask-cached", source: "project" });
  });

  it("项目层没设 tools.approvalMode：全局值，来源 global", async () => {
    const { deps, calls } = fakeOmp("write");
    expect(await readApprovalMode(deps, "/repo")).toEqual({ mode: "write", source: "global" });
    expect(calls).toEqual([
      { cwd: "/repo", scope: "project" },
      { cwd: "/repo", scope: undefined },
    ]);
  });

  it("omp 给了不认识的值：mode 为 null，不当成别的档位", async () => {
    expect(await readApprovalMode(fakeOmp("paranoid").deps, null)).toEqual({ mode: null, source: "global" });
  });

  it("项目层查询失败就报错上抛，不当成没设也不回退全局", async () => {
    const calls: Array<{ cwd: string | null; scope: "project" | undefined }> = [];
    const deps: ApprovalModeDeps = {
      list: async (cwd, scope) => {
        calls.push({ cwd, scope });
        if (scope === "project") throw new Error("omp config list --scope project failed");
        return { "tools.approvalMode": { value: "yolo" } };
      },
    };
    await expect(readApprovalMode(deps, "/repo")).rejects.toThrow("--scope project");
    expect(calls).toEqual([{ cwd: "/repo", scope: "project" }]);
  });
});
