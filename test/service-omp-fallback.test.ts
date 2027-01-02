// 服务进程的无模型兜底（service-omp.ts）：omp 在 rpc-ui 握手前因没有任何可用模型退出时，
// 换占位模型再起一次，登录/设置页的请求照常完成。两种 stderr 文案（老文案与 enabledModels 白名单文案）都要触发。
import { describe, expect, it, vi } from "vitest";
import type * as OmpConnectionModule from "../src/main/omp/omp-connection.ts";

const hoisted = vi.hoisted(() => ({
  specs: [] as { cwd: string; noSession?: boolean; model?: string }[],
  stderrTail: "",
  spawns: 0,
}));

vi.mock("electron", () => ({ app: { getPath: () => "/tmp" } }));
vi.mock("../src/main/omp/launch.ts", () => ({
  buildOmpLaunch: async (spec: { cwd: string; noSession?: boolean; model?: string }) => {
    hoisted.specs.push(spec);
    return {
      command: "omp",
      args: [
        "--mode",
        "rpc-ui",
        ...(spec.noSession ? ["--no-session"] : []),
        ...(spec.model ? ["--model", spec.model] : []),
      ],
      cwd: spec.cwd,
      env: {},
    };
  },
}));
vi.mock("../src/main/platform/win32/job-object.ts", () => ({ assignToAppJob: () => {} }));
vi.mock("../src/main/omp/omp-connection.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof OmpConnectionModule>();
  class FakeConnection {
    readonly pid = 4242;
    readonly exited = new Promise<never>(() => {});
    readonly ready: Promise<void>;
    constructor() {
      hoisted.spawns++;
      if (hoisted.spawns === 1) {
        const exit = { code: 1, signal: null, killed: false, error: null, stderrTail: hoisted.stderrTail };
        this.ready = Promise.reject(new actual.OmpExitedError(exit));
      } else {
        this.ready = Promise.resolve();
      }
    }
    async close(): Promise<void> {}
  }
  return { ...actual, OmpConnection: { spawn: () => new FakeConnection() } };
});

// vi.mock 提升到导入之前，被测模块必须在 mock 之后才加载。
const { isNoModelExitOutput, serviceHasNoModel, serviceOmp } = await import("../src/main/service/service-omp.ts");

describe("service-omp 无模型兜底", () => {
  it("NO_MODEL_EXIT 同时匹配老文案和 enabledModels 白名单文案，不匹配无关报错", () => {
    expect(isNoModelExitOutput("No default model selected. Use /login")).toBe(true);
    expect(isNoModelExitOutput("No model available matching enabledModels (anthropic/claude-sonnet-4-5)")).toBe(true);
    expect(isNoModelExitOutput("No models available")).toBe(true);
    expect(isNoModelExitOutput("Error: invalid API key")).toBe(false);
    expect(isNoModelExitOutput("")).toBe(false);
  });

  it.each([
    ["老文案", "No default model selected. Use /login"],
    ["enabledModels 白名单文案", "No model available matching enabledModels (anthropic/claude-sonnet-4-5)"],
  ])("握手前因无模型退出（%s）：用占位模型再起一次，操作照常完成", async (_name, stderrTail) => {
    hoisted.stderrTail = stderrTail;
    hoisted.spawns = 0;
    hoisted.specs = [];
    await expect(serviceOmp.use(async () => "ok")).resolves.toBe("ok");
    expect(hoisted.spawns).toBe(2);
    expect(hoisted.specs.map((spec) => spec.model)).toEqual([undefined, "anthropic/claude-sonnet-4-5"]);
    expect(serviceHasNoModel()).toBe(true);
    await serviceOmp.close();
  });

  it("无关退出不换占位模型，照原样报错", async () => {
    hoisted.stderrTail = "Error: invalid API key";
    hoisted.spawns = 0;
    hoisted.specs = [];
    await expect(serviceOmp.use(async () => "ok")).rejects.toThrow("omp exited with code 1");
    expect(hoisted.spawns).toBe(1);
    expect(hoisted.specs).toHaveLength(1);
    expect(hoisted.specs[0]?.model).toBeUndefined();
    await serviceOmp.close();
  });
});
