import { describe, expect, it } from "vitest";
import { acceptsApiKey, providerKeyEnv } from "../src/shared/provider-keys.ts";
import { loginKind, providerCardDisplayName } from "../src/shared/provider-login.ts";

describe("loginKind：对照 omp auth/*.kdl 的登录方式", () => {
  it("Cloudflare 走多步 RPC login（token + accountId + gatewayId），不再当裸 api-key", () => {
    expect(loginKind("cloudflare-ai-gateway")).toBe("oauth");
    expect(loginKind("cloudflare-workers-ai")).toBe("oauth");
    // 不能露出裸 key 按钮让用户走必失败的 api_key 路径；env 保护（isProviderKeyEnv）在 provider-keys.test.ts 单独覆盖。
    expect(acceptsApiKey("cloudflare-ai-gateway")).toBe(false);
    expect(acceptsApiKey("cloudflare-workers-ai")).toBe(false);
  });

  it("lm-studio 是粘贴 API key：loginKind 为 api-key，且 T1 的 LM_STUDIO_API_KEY 可用", () => {
    expect(loginKind("lm-studio")).toBe("api-key");
    expect(acceptsApiKey("lm-studio")).toBe(true);
    expect(providerKeyEnv("lm-studio", () => "missing")).toEqual({
      name: "LM_STUDIO_API_KEY",
      source: "missing",
    });
  });

  it("otari 有前置 region 选择，归终端登录避免 RPC 先失败一次", () => {
    expect(loginKind("otari")).toBe("terminal");
  });

  it('KDL 声明 login "api-key" 的 provider 归 api-key', () => {
    for (const id of [
      "google",
      "arkanecloud",
      "bifrost",
      "chutes",
      "coralbricks-subscription",
      "inception",
      "liquid",
      "modal",
      "modular",
      "nace",
      "neuralwatt",
      "refuseless",
      "sarvam",
      "scaleway",
      "stepfun-cn",
      "stepfun-plan",
      "stepfun-plan-cn",
      "subq",
      "verda",
    ])
      expect(loginKind(id), id).toBe("api-key");
  });

  it("没见过的 provider 与原型属性名按 oauth 处理", () => {
    expect(loginKind("brand-new-provider")).toBe("oauth");
    expect(loginKind("constructor")).toBe("oauth");
    expect(loginKind("__proto__")).toBe("oauth");
  });
});

describe("providerCardDisplayName：设置页卡片显示名", () => {
  it("kiro 与插件 kiro-account 显示为两个可区分的名称，插件卡后缀不用括号", () => {
    const native = providerCardDisplayName("kiro", "Kiro");
    const account = providerCardDisplayName("kiro-account", "Kiro");
    expect(native).toBe("Kiro");
    expect(account).toBe("Kiro · Studio 账号插件");
    expect(account).not.toBe(native);
    expect(account).not.toMatch(/[()（）]/);
  });

  it("卡片名去掉括号里的补充；剥离后为空回退原名", () => {
    expect(providerCardDisplayName("anthropic", "Anthropic (Claude Pro/Max)")).toBe("Anthropic");
    expect(providerCardDisplayName("kiro-account", "Kiro (插件)")).toBe("Kiro · Studio 账号插件");
    expect(providerCardDisplayName("custom", "(补充)")).toBe("(补充)");
  });
});
