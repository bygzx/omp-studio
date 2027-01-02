import { describe, expect, it } from "vitest";
import type { EnvSource } from "../src/shared/custom-models.ts";
import { acceptsApiKey, apiKeyEnvName, isProviderKeyEnv, providerKeyEnv } from "../src/shared/provider-keys.ts";

const sources =
  (set: Record<string, EnvSource>) =>
  (name: string): EnvSource =>
    set[name] ?? "missing";

describe("providerKeyEnv：omp 实际取 key 的变量", () => {
  it("主名没设、fallback 写在 .env：用 fallback（omp 18.12.6 实测 HF_TOKEN 在 .env 时 omp token huggingface 回它）", () => {
    expect(providerKeyEnv("huggingface", sources({ HF_TOKEN: "env-file" }))).toEqual({
      name: "HF_TOKEN",
      source: "env-file",
    });
  });

  it("主名和 fallback 都设了：主名优先，不管它设在系统还是 .env", () => {
    expect(providerKeyEnv("huggingface", sources({ HUGGINGFACE_HUB_TOKEN: "env-file", HF_TOKEN: "system" }))).toEqual({
      name: "HUGGINGFACE_HUB_TOKEN",
      source: "env-file",
    });
  });

  it("都没设：回主名 missing；没有 key 变量的 provider 回 null", () => {
    expect(providerKeyEnv("huggingface", sources({}))).toEqual({ name: "HUGGINGFACE_HUB_TOKEN", source: "missing" });
    expect(providerKeyEnv("github-copilot", sources({}))).toBeNull();
  });

  it("moonshot 只认 MOONSHOT_API_KEY：.env 里的 KIMI_API_KEY 不算它的 key（KIMI_API_KEY 归 kimi-code）", () => {
    expect(providerKeyEnv("moonshot", sources({ KIMI_API_KEY: "env-file" }))).toEqual({
      name: "MOONSHOT_API_KEY",
      source: "missing",
    });
    expect(providerKeyEnv("moonshot", sources({ MOONSHOT_API_KEY: "env-file", KIMI_API_KEY: "system" }))).toEqual({
      name: "MOONSHOT_API_KEY",
      source: "env-file",
    });
    expect(providerKeyEnv("kimi-code", sources({ KIMI_API_KEY: "env-file" }))).toEqual({
      name: "KIMI_API_KEY",
      source: "env-file",
    });
    expect(providerKeyEnv("kimi-code-global", sources({ KIMI_CODE_GLOBAL_API_KEY: "system" }))).toEqual({
      name: "KIMI_CODE_GLOBAL_API_KEY",
      source: "system",
    });
    expect(apiKeyEnvName("moonshot")).toBe("MOONSHOT_API_KEY");
    expect(apiKeyEnvName("kimi-code")).toBe("KIMI_API_KEY");
    expect(apiKeyEnvName("kimi-code-global")).toBe("KIMI_CODE_GLOBAL_API_KEY");
  });
});

describe("keyEnvTable 补齐的内置 provider 映射（omp 19.9.2 kdl）", () => {
  it("Cloudflare / LM Studio：变量名和首选 / fallback 顺序与 omp env 声明一致", () => {
    expect(apiKeyEnvName("cloudflare-ai-gateway")).toBe("CLOUDFLARE_AI_GATEWAY_API_KEY");
    expect(providerKeyEnv("cloudflare-ai-gateway", sources({ CLOUDFLARE_AI_GATEWAY_API_KEY: "env-file" }))).toEqual({
      name: "CLOUDFLARE_AI_GATEWAY_API_KEY",
      source: "env-file",
    });
    expect(apiKeyEnvName("cloudflare-workers-ai")).toBe("CLOUDFLARE_API_TOKEN");
    expect(providerKeyEnv("cloudflare-workers-ai", sources({ CLOUDFLARE_AUTH_TOKEN: "env-file" }))).toEqual({
      name: "CLOUDFLARE_AUTH_TOKEN",
      source: "env-file",
    });
    expect(
      providerKeyEnv(
        "cloudflare-workers-ai",
        sources({ CLOUDFLARE_API_TOKEN: "system", CLOUDFLARE_AUTH_TOKEN: "env-file" }),
      ),
    ).toEqual({ name: "CLOUDFLARE_API_TOKEN", source: "system" });
    expect(apiKeyEnvName("lm-studio")).toBe("LM_STUDIO_API_KEY");
    expect(providerKeyEnv("lm-studio", sources({}))).toEqual({ name: "LM_STUDIO_API_KEY", source: "missing" });
  });

  it("别名补在已有 provider 后面，首选 env 顺序不变", () => {
    expect(apiKeyEnvName("qwen-portal")).toBe("QWEN_PORTAL_API_KEY");
    expect(providerKeyEnv("qwen-portal", sources({ QWEN_OAUTH_TOKEN: "env-file" }))).toEqual({
      name: "QWEN_OAUTH_TOKEN",
      source: "env-file",
    });
    expect(
      providerKeyEnv("qwen-portal", sources({ QWEN_PORTAL_API_KEY: "system", QWEN_OAUTH_TOKEN: "env-file" })),
    ).toEqual({ name: "QWEN_PORTAL_API_KEY", source: "system" });
    expect(apiKeyEnvName("alibaba-token-plan")).toBe("ALIBABA_TOKEN_PLAN_API_KEY");
    expect(providerKeyEnv("alibaba-token-plan", sources({ BAILIAN_TOKEN_PLAN_API_KEY: "env-file" }))).toEqual({
      name: "BAILIAN_TOKEN_PLAN_API_KEY",
      source: "env-file",
    });
    for (const [id, name] of [
      ["anthropic", "ANTHROPIC_API_KEY"],
      ["openai", "OPENAI_API_KEY"],
      ["huggingface", "HUGGINGFACE_HUB_TOKEN"],
      ["vercel-ai-gateway", "AI_GATEWAY_API_KEY"],
      ["opencode-go", "OPENCODE_API_KEY"],
      ["opencode-zen", "OPENCODE_API_KEY"],
      ["deepseek", "DEEPSEEK_API_KEY"],
      ["tavily", "TAVILY_API_KEY"],
    ] as const) {
      expect(apiKeyEnvName(id), id).toBe(name);
    }
  });

  it("新增的多变量映射首选在前、fallback 在后", () => {
    for (const [id, primary, fallback] of [
      ["abliteration", "ABLITERATION_API_KEY", "ABLIT_KEY"],
      ["charm-hyper", "CHARM_HYPER_API_KEY", "HYPER_API_KEY"],
      ["commandcode", "COMMAND_CODE_API_KEY", "COMMANDCODE_API_KEY"],
      ["coralbricks", "CORAL_API_KEY", "CORALBRICKS_API_KEY"],
      ["coralbricks-subscription", "CORAL_SUBSCRIPTION_KEY", "CORALBRICKS_SUBSCRIPTION_KEY"],
      ["coreweave", "COREWEAVE_API_KEY", "WANDB_API_KEY"],
      ["meta", "MODEL_API_KEY", "META_API_KEY"],
      ["neuralwatt", "NEURALWATT_API_KEY", "NW_API_KEY"],
      ["sakana", "SAKANA_API_KEY", "FUGU_API_KEY"],
      ["scaleway", "SCW_SECRET_KEY", "SCW_API_KEY"],
    ] as const) {
      expect(apiKeyEnvName(id), id).toBe(primary);
      expect(providerKeyEnv(id, sources({ [fallback]: "env-file" })), id).toEqual({
        name: fallback,
        source: "env-file",
      });
      expect(providerKeyEnv(id, sources({ [primary]: "env-file", [fallback]: "system" })), id).toEqual({
        name: primary,
        source: "env-file",
      });
    }
  });

  it("其余新增内置 provider 用 kdl 声明的变量名", () => {
    for (const [id, name] of [
      ["aiand", "AIAND_API_KEY"],
      ["aimlapi", "AIMLAPI_API_KEY"],
      ["arkanecloud", "ARKANECLOUD_API_KEY"],
      ["azure", "AZURE_OPENAI_API_KEY"],
      ["bedrock-mantle", "AWS_BEARER_TOKEN_BEDROCK"],
      ["bifrost", "BIFROST_API_KEY"],
      ["chutes", "CHUTES_API_KEY"],
      ["devin", "DEVIN_API_KEY"],
      ["firepass", "FIREPASS_API_KEY"],
      ["fireworks-nexus", "FIREWORKS_NEXUS_API_KEY"],
      ["gitlab-duo", "GITLAB_TOKEN"],
      ["gitlab-duo-agent", "GITLAB_TOKEN"],
      ["gmi-cloud", "GMI_API_KEY"],
      ["helmcode", "HELMCODE_API_KEY"],
      ["inception", "INCEPTION_API_KEY"],
      ["kiro", "KIRO_API_KEY"],
      ["liquid", "LIQUID_API_KEY"],
      ["llama.cpp", "LLAMA_CPP_API_KEY"],
      ["minimax-cn", "MINIMAX_CN_API_KEY"],
      ["modal", "MODAL_PROXY_TOKEN"],
      ["modular", "MODULAR_API_KEY"],
      ["nace", "NACE_API_KEY"],
      ["ollama", "OLLAMA_API_KEY"],
      ["otari", "OTARI_API_KEY"],
      ["perplexity", "PERPLEXITY_API_KEY"],
      ["refuseless", "REFUSELESS_API_KEY"],
      ["sarvam", "SARVAM_API_KEY"],
      ["singularityapi-dev", "SINGULARITYAPI_DEV_API_KEY"],
      ["singularityapi-tech", "SINGULARITYAPI_TECH_API_KEY"],
      ["snowflake", "SNOWFLAKE_PAT"],
      ["stencil", "STENCIL_API_KEY"],
      ["stepfun-cn", "STEPFUN_CN_API_KEY"],
      ["stepfun-plan", "STEPFUN_PLAN_API_KEY"],
      ["stepfun-plan-cn", "STEPFUN_PLAN_CN_API_KEY"],
      ["subq", "SUBQ_API_KEY"],
      ["typesafe", "TYPESAFE_API_KEY"],
      ["umans", "UMANS_AI_CODING_PLAN_API_KEY"],
      ["verda", "VERDA_INFERENCE_API_KEY"],
      ["vllm", "VLLM_API_KEY"],
      ["wafer-serverless", "WAFER_SERVERLESS_API_KEY"],
      ["xiaomi-token-plan-ams", "XIAOMI_TOKEN_PLAN_AMS_API_KEY"],
      ["xiaomi-token-plan-cn", "XIAOMI_TOKEN_PLAN_CN_API_KEY"],
      ["xiaomi-token-plan-sgp", "XIAOMI_TOKEN_PLAN_SGP_API_KEY"],
      ["yolo-auto", "YOLO_AUTO_API_KEY"],
    ] as const) {
      expect(apiKeyEnvName(id), id).toBe(name);
      expect(providerKeyEnv(id, sources({})), id).toEqual({ name, source: "missing" });
    }
  });
});

describe("isProviderKeyEnv：内置 provider 的变量保护", () => {
  it("主名、fallback、别名都算内置 provider 的 key 变量（自定义 provider 不再引用时 .env 里不能删）", () => {
    for (const name of [
      "HF_TOKEN",
      "KIMI_API_KEY",
      "KIMI_CODE_GLOBAL_API_KEY",
      "MOONSHOT_API_KEY",
      "QWEN_OAUTH_TOKEN",
      "BAILIAN_TOKEN_PLAN_API_KEY",
      "CLOUDFLARE_AI_GATEWAY_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_AUTH_TOKEN",
      "LM_STUDIO_API_KEY",
      "COMMANDCODE_API_KEY",
      "CORALBRICKS_API_KEY",
      "CORALBRICKS_SUBSCRIPTION_KEY",
      "WANDB_API_KEY",
      "ABLIT_KEY",
      "HYPER_API_KEY",
      "FUGU_API_KEY",
      "META_API_KEY",
      "NW_API_KEY",
      "SCW_API_KEY",
      "GITLAB_TOKEN",
      "PERPLEXITY_API_KEY",
      "LLAMA_CPP_API_KEY",
      "OTARI_API_KEY",
      "TYPESAFE_API_KEY",
    ]) {
      expect(isProviderKeyEnv(name), name).toBe(true);
    }
    expect(isProviderKeyEnv("MY_PROXY_API_KEY")).toBe(false);
    expect(isProviderKeyEnv("")).toBe(false);
  });

  it("OAuth / 会话令牌专用 provider 不列入；新映射的 provider 能填 key", () => {
    for (const id of [
      "github-copilot",
      "xai-oauth",
      "openai-codex",
      "cursor",
      // Cloudflare 只走多步登录入口，env 变量本身仍在上面 isProviderKeyEnv 保护内。
      "cloudflare-ai-gateway",
      "cloudflare-workers-ai",
    ]) {
      expect(acceptsApiKey(id), id).toBe(false);
    }
    for (const id of ["lm-studio", "kimi-code", "kimi-code-global", "commandcode", "otari", "vllm"]) {
      expect(acceptsApiKey(id), id).toBe(true);
    }
  });
});
