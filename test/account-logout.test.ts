// 账号登出的主进程处理：omp 的 logout 返回体（signOutError / remainingSource）必须原样交给界面，
// 不能因为本机凭据删了就丢掉；模型目录缓存照旧作废，RPC 抛错时原样抛给界面。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LogoutResult } from "../src/shared/omp-wire/rpc-wire.generated.ts";

const hoisted = vi.hoisted(() => ({
  result: {} as LogoutResult,
  error: null as Error | null,
  requests: [] as { method: string; params: unknown }[],
  forgotten: 0,
}));

vi.mock("electron", () => ({ app: { getPath: () => "/tmp" } }));
vi.mock("../src/main/history/session-index.ts", () => ({ resolveAgentDir: () => "/tmp/agent" }));
vi.mock("../src/main/login/api-key.ts", () => ({
  cleanApiKey: (value: string) => value,
  importApiKey: async () => {},
}));
vi.mock("../src/main/omp-config/models-file.ts", () => ({ setEnvKey: async () => false }));
vi.mock("../src/main/omp-config/env-file.ts", () => ({ envSourceOf: () => ({}), readEnvText: async () => "" }));
vi.mock("../src/main/omp-manager/index.ts", () => ({ readyOmp: () => ({ path: "/bin/omp" }) }));
vi.mock("../src/main/tavily/backup-keys.ts", () => ({
  listTavilyKeyUsage: async () => [],
  readBackupKeys: async () => [],
  writeBackupKeys: async () => {},
}));
vi.mock("../src/main/service/login.ts", () => ({
  answerLoginInput: () => {},
  cancelLogin: async () => {},
  startLogin: async () => ({ ok: true }),
}));
vi.mock("../src/main/login/terminal-login-instance.ts", () => ({
  terminalLogin: () => ({ start: async () => ({ ok: true }), cancel: () => {} }),
}));
vi.mock("../src/main/service/default-model.ts", () => ({
  listModelOptions: async () => [],
  reloadServiceModels: async () => {},
}));
vi.mock("../src/main/service/service-omp.ts", () => ({
  serviceCwd: async () => "/tmp",
  serviceOmp: {
    use: async (job: (connection: unknown) => Promise<unknown>) =>
      job({
        request: async (method: string, params: unknown) => {
          hoisted.requests.push({ method, params });
          if (hoisted.error !== null) throw hoisted.error;
          return hoisted.result;
        },
      }),
  },
}));
vi.mock("../src/main/service/startup-cache-instance.ts", () => ({
  startupCache: () => ({
    forgetCatalog: () => {
      hoisted.forgotten++;
    },
    setSubscription: () => {},
  }),
}));
vi.mock("../src/main/usage/usage-service.ts", () => ({
  isCompleteJsonObject: () => true,
  requireSuccess: () => {},
  runOmpCommand: () => async () => ({ stdout: "{}" }),
}));

// vi.mock 提升到导入之前，被测模块必须在 mock 之后才加载：这里只能动态导入。
const { accountHandlers } = await import("../src/main/ipc/account-handlers.ts");

beforeEach(() => {
  hoisted.result = {};
  hoisted.error = null;
  hoisted.requests = [];
  hoisted.forgotten = 0;
});

describe("accountHandlers.logout", () => {
  it("带警告的返回原样保留 signOutError 和 remainingSource，并作废模型目录缓存", async () => {
    hoisted.result = {
      signOutError: "The host did not confirm revocation",
      remainingSource: "env: ANTHROPIC_API_KEY",
    };
    const result = await accountHandlers.logout("anthropic", 3);
    expect(result).toEqual({
      signOutError: "The host did not confirm revocation",
      remainingSource: "env: ANTHROPIC_API_KEY",
    });
    expect(hoisted.requests).toEqual([{ method: "logout", params: { providerId: "anthropic", credentialId: 3 } }]);
    expect(hoisted.forgotten).toBe(1);
  });

  it("完整成功返回空结果，同样作废模型目录缓存", async () => {
    const result = await accountHandlers.logout("openai", 1);
    expect(result).toEqual({});
    expect(hoisted.forgotten).toBe(1);
  });

  it("RPC 抛错原样抛给界面，且不作废模型目录缓存", async () => {
    hoisted.error = new Error("rpc logout failed");
    await expect(accountHandlers.logout("anthropic", 2)).rejects.toThrow("rpc logout failed");
    expect(hoisted.forgotten).toBe(0);
  });
});
