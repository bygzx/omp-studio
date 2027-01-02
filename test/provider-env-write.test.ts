// 内置 provider 的 key 写 agent 目录 `.env` 与删除自定义 provider 时删变量的路径（account-handlers.saveApiKey、
// models-file.deleteCustomProvider / custom-models.unusedEnvName）：
// - moonshot 只认 MOONSHOT_API_KEY：.env 里已有 KIMI_API_KEY 时保存 moonshot key 绝不改写那一行（改走凭据库）；
// - kimi-code 的 key 才改 KIMI_API_KEY 行，不碰 MOONSHOT_API_KEY；
// - 新增的内置 provider 变量（Cloudflare、LM Studio 等）在 .env 里时能改那一行；
// - 自定义 provider 不再引用某个变量时，内置 provider 仍在用的变量不能从 .env 删掉，自定义变量照删。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomProviderInfo } from "../src/shared/custom-models.ts";
import { unusedEnvName } from "../src/shared/custom-models.ts";

const hoisted = vi.hoisted(() => ({
  agentDir: "",
  imported: [] as { ompPath: string; cwd: string; providerId: string; key: string }[],
  reloads: 0,
}));

vi.mock("electron", () => ({ app: { getPath: () => "/tmp" } }));
vi.mock("../src/main/history/session-index.ts", () => ({ resolveAgentDir: () => hoisted.agentDir }));
vi.mock("../src/main/login/api-key.ts", () => ({
  cleanApiKey: (value: string) => value.trim(),
  importApiKey: async (ompPath: string, cwd: string, providerId: string, key: string) => {
    hoisted.imported.push({ ompPath, cwd, providerId, key });
  },
}));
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
  reloadServiceModels: async () => {
    hoisted.reloads++;
  },
}));
vi.mock("../src/main/service/service-omp.ts", () => ({
  serviceCwd: async () => "/tmp",
  serviceOmp: { use: async () => ({}) },
}));
vi.mock("../src/main/service/startup-cache-instance.ts", () => ({
  startupCache: () => ({ forgetCatalog: () => {}, setSubscription: () => {} }),
}));
vi.mock("../src/main/usage/usage-service.ts", () => ({
  isCompleteJsonObject: () => true,
  requireSuccess: () => {},
  runOmpCommand: () => async () => ({ stdout: "{}" }),
}));

// vi.mock 提升到导入之前，account-handlers 必须在 mock 之后才加载；env-file 和 models-file 用真实实现。
const { accountHandlers } = await import("../src/main/ipc/account-handlers.ts");
const { deleteCustomProvider } = await import("../src/main/omp-config/models-file.ts");

const CLEARED_ENV = [
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "KIMI_CODE_GLOBAL_API_KEY",
  "CLOUDFLARE_AI_GATEWAY_API_KEY",
  "LM_STUDIO_API_KEY",
  "MY_PROXY_KEY",
];

let agentDir: string;
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  agentDir = await mkdtemp(path.join(os.tmpdir(), "omp provider key env-"));
  hoisted.agentDir = agentDir;
  hoisted.imported = [];
  hoisted.reloads = 0;
  for (const name of CLEARED_ENV) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(async () => {
  for (const name of CLEARED_ENV) {
    const value = savedEnv.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  await rm(agentDir, { recursive: true, force: true });
});

describe("accountHandlers.saveApiKey：内置 provider 的 .env 行", () => {
  it("moonshot：.env 只有 KIMI_API_KEY 时不改写它，改走凭据库", async () => {
    const envFile = path.join(agentDir, ".env");
    const original = "# kimi code\nexport KIMI_API_KEY=sk-kimi\nOTHER=1\n";
    await writeFile(envFile, original, "utf8");

    await accountHandlers.saveApiKey("moonshot", "sk-moonshot");

    expect(await readFile(envFile, "utf8")).toBe(original);
    expect(hoisted.imported).toEqual([
      { ompPath: "/bin/omp", cwd: "/tmp", providerId: "moonshot", key: "sk-moonshot" },
    ]);
    expect(hoisted.reloads).toBe(1);
  });

  it("moonshot：.env 里有 MOONSHOT_API_KEY 时只改那一行，KIMI_API_KEY 原样", async () => {
    const envFile = path.join(agentDir, ".env");
    await writeFile(envFile, "KIMI_API_KEY=sk-kimi\nMOONSHOT_API_KEY=sk-old\n", "utf8");

    await accountHandlers.saveApiKey("moonshot", "sk-new");

    expect(await readFile(envFile, "utf8")).toBe("KIMI_API_KEY=sk-kimi\nMOONSHOT_API_KEY=sk-new\n");
    expect(hoisted.imported).toEqual([]);
    expect(hoisted.reloads).toBe(1);
  });

  it("kimi-code：改 KIMI_API_KEY 那一行，不碰 MOONSHOT_API_KEY", async () => {
    const envFile = path.join(agentDir, ".env");
    await writeFile(envFile, "KIMI_API_KEY=sk-kimi-old\nMOONSHOT_API_KEY=sk-moonshot\n", "utf8");

    await accountHandlers.saveApiKey("kimi-code", "sk-kimi-new");

    expect(await readFile(envFile, "utf8")).toBe("KIMI_API_KEY=sk-kimi-new\nMOONSHOT_API_KEY=sk-moonshot\n");
    expect(hoisted.imported).toEqual([]);
  });

  it("LM Studio 变量在 .env 里时能改那一行；Cloudflare 裸 key 保存被后端拒绝且不改 .env 或凭据库", async () => {
    const envFile = path.join(agentDir, ".env");
    await writeFile(envFile, "CLOUDFLARE_AI_GATEWAY_API_KEY=cf-old\nLM_STUDIO_API_KEY=lm-old\n", "utf8");

    await expect(accountHandlers.saveApiKey("cloudflare-ai-gateway", "cf-new")).rejects.toThrow(/Cloudflare/);
    await accountHandlers.saveApiKey("lm-studio", "lm-new");

    expect(await readFile(envFile, "utf8")).toBe("CLOUDFLARE_AI_GATEWAY_API_KEY=cf-old\nLM_STUDIO_API_KEY=lm-new\n");
    expect(hoisted.imported).toEqual([]);
  });
});

describe("删除自定义 provider：内置 provider 仍在用的 .env 变量不误删", () => {
  it("unusedEnvName：内置 provider 的变量返回 null，自定义变量返回名字", () => {
    for (const name of [
      "KIMI_API_KEY",
      "KIMI_CODE_GLOBAL_API_KEY",
      "MOONSHOT_API_KEY",
      "CLOUDFLARE_AI_GATEWAY_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "LM_STUDIO_API_KEY",
    ]) {
      const provider: CustomProviderInfo = {
        id: "custom",
        baseUrl: null,
        api: null,
        key: { kind: "env", name, source: "env-file" },
        models: [],
        discovery: false,
        overrides: [],
        oauthShaping: false,
      };
      expect(unusedEnvName(provider, []), name).toBeNull();
    }
    const custom: CustomProviderInfo = {
      id: "custom",
      baseUrl: null,
      api: null,
      key: { kind: "env", name: "MY_PROXY_KEY", source: "env-file" },
      models: [],
      discovery: false,
      overrides: [],
      oauthShaping: false,
    };
    expect(unusedEnvName(custom, [])).toBe("MY_PROXY_KEY");
  });

  it("deleteCustomProvider：删除引用内置变量的自定义 provider 后 .env 行还在，自定义变量照删", async () => {
    const envFile = path.join(agentDir, ".env");
    await writeFile(
      envFile,
      "KIMI_API_KEY=sk-kimi\nLM_STUDIO_API_KEY=lm\nCLOUDFLARE_AI_GATEWAY_API_KEY=cf\nMY_PROXY_KEY=sk-proxy\n",
      "utf8",
    );
    await writeFile(
      path.join(agentDir, "models.yml"),
      `providers:
  kimi-proxy:
    baseUrl: https://api.example.com/v1
    api: openai-completions
    apiKey: KIMI_API_KEY
    models:
      - id: kimi-model
  lm-proxy:
    baseUrl: http://localhost:1234/v1
    api: openai-completions
    apiKey: LM_STUDIO_API_KEY
    models:
      - id: lm-model
  cf-proxy:
    baseUrl: https://gateway.example.com/v1
    api: openai-completions
    apiKey: CLOUDFLARE_AI_GATEWAY_API_KEY
    models:
      - id: cf-model
  my-proxy:
    baseUrl: https://proxy.example.com/v1
    api: openai-completions
    apiKey: MY_PROXY_KEY
    models:
      - id: proxy-model
`,
      "utf8",
    );

    for (const id of ["kimi-proxy", "lm-proxy", "cf-proxy"]) {
      expect(await deleteCustomProvider(agentDir, id), id).toEqual({ ok: true });
      expect(await readFile(envFile, "utf8")).toBe(
        "KIMI_API_KEY=sk-kimi\nLM_STUDIO_API_KEY=lm\nCLOUDFLARE_AI_GATEWAY_API_KEY=cf\nMY_PROXY_KEY=sk-proxy\n",
      );
    }

    expect(await deleteCustomProvider(agentDir, "my-proxy")).toEqual({ ok: true });
    expect(await readFile(envFile, "utf8")).toBe(
      "KIMI_API_KEY=sk-kimi\nLM_STUDIO_API_KEY=lm\nCLOUDFLARE_AI_GATEWAY_API_KEY=cf\n",
    );
  });
});
