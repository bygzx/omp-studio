import { describe, expect, it } from "vitest";
import type { DefaultModelInfo, ModelDefaults, ModelOption } from "../src/shared/ipc.ts";
import { resolveNewTaskDefault } from "../src/shared/ui/new-task-default.ts";
import { toModelOption } from "../src/main/tasks/convert.ts";

const model = (patch: Partial<ModelOption> = {}): ModelOption => ({
  key: { provider: "deepseek", modelId: "deepseek-v4-flash" },
  name: "DeepSeek V4 Flash",
  contextWindow: 1_000_000,
  reasoning: true,
  acceptsImages: false,
  maxTokens: null,
  thinkingEfforts: ["low", "high", "max"],
  cost: { input: 0.3, output: 1.2, cacheRead: 0, cacheWrite: 0 },
  intelligence: null,
  catalogTps: null,
  ...patch,
});

const defaults = (patch: Partial<ModelDefaults> = {}): ModelDefaults => ({
  model: "deepseek/deepseek-v4-flash",
  thinkingLevel: "high",
  ...patch,
});

describe("resolveNewTaskDefault", () => {
  it("认出模型：按模型档位钳制（medium → low）", () => {
    const result = resolveNewTaskDefault(defaults({ thinkingLevel: "medium" }), null, [model()]);
    expect(result.thinkingLevel).toBe("low");
    expect(result.levels).toEqual(["auto", "low", "high", "max"]);
  });

  it("配置的 defaultThinkingLevel 是 auto：草稿显示 auto（不退回服务进程的具体档位）", () => {
    const global: DefaultModelInfo = { key: model().key, name: model().name, thinkingLevel: "high" };
    const result = resolveNewTaskDefault(defaults({ thinkingLevel: "auto" }), global, [model()]);
    expect(result.thinkingLevel).toBe("auto");
  });

  it("不支持思考的模型：没有档位、强度为 null", () => {
    const result = resolveNewTaskDefault(defaults(), null, [model({ reasoning: false })]);
    expect(result.levels).toEqual([]);
    expect(result.thinkingLevel).toBeNull();
  });

  it("模型目录还没到：占位，不显示任何模型或强度", () => {
    const result = resolveNewTaskDefault(defaults(), null, null);
    expect(result).toMatchObject({ pending: true, model: null, thinkingLevel: null });
  });

  it("这个项目的默认值还没读到：占位，不拿 omp 的全局默认值（模型、强度）顶替", () => {
    const global: DefaultModelInfo = {
      key: { provider: "deepseek", modelId: "deepseek-v4-flash" },
      name: "DeepSeek V4 Flash",
      thinkingLevel: "max",
    };
    const result = resolveNewTaskDefault(null, global, [model()]);
    expect(result).toMatchObject({ pending: true, model: null, thinkingLevel: null });
  });

  it("项目里没配模型：用 omp 自选的模型，档位用项目配的；认出来后不再占位", () => {
    const global: DefaultModelInfo = {
      key: { provider: "deepseek", modelId: "deepseek-v4-flash" },
      name: "DeepSeek V4 Flash",
      thinkingLevel: "max",
    };
    const result = resolveNewTaskDefault(defaults({ model: null, thinkingLevel: "low" }), global, [model()]);
    expect(result).toMatchObject({ pending: false, thinkingLevel: "low" });
    expect(result.model?.name).toBe("DeepSeek V4 Flash");
  });

  it("配置指向目录里没有的模型：给出它的名字（去掉档位后缀），仍显示配置的档位", () => {
    const result = resolveNewTaskDefault(defaults({ model: "foo/bar:high" }), null, [model()]);
    expect(result).toMatchObject({ pending: false, model: null, unknownModel: "foo/bar", thinkingLevel: "high" });
  });

  it("什么都没配、omp 也没读到：没有强度", () => {
    expect(resolveNewTaskDefault(null, undefined, null).thinkingLevel).toBeNull();
  });

  it("配置写不带提供商的 id（deepseek-flash）：只有一家有这个 id 时认出来（照 omp 的精确 id 匹配），不当成未知模型", () => {
    const flash = model({ key: { provider: "deepseek", modelId: "deepseek-flash" } });
    const result = resolveNewTaskDefault(defaults({ model: "Deepseek-Flash:high" }), null, [model(), flash]);
    expect(result.model?.key).toEqual(flash.key);
    expect(result.unknownModel).toBeNull();
  });

  it("配置的档位是 persistent 且模型支持：保留 persistent，可选档位里有它", () => {
    const persistent = model({ thinkingEfforts: ["low", "high", "persistent"], thinkingDefaultLevel: "high" });
    const result = resolveNewTaskDefault(defaults({ thinkingLevel: "persistent" }), null, [persistent]);
    expect(result.thinkingLevel).toBe("persistent");
    expect(result.levels).toEqual(["auto", "low", "high", "persistent"]);
  });

  it("配置的档位是 persistent 但模型不支持：只用模型声明且受支持的默认档位", () => {
    const withDefault = model({ thinkingEfforts: ["low", "high", "max"], thinkingDefaultLevel: "high" });
    expect(resolveNewTaskDefault(defaults({ thinkingLevel: "persistent" }), null, [withDefault]).thinkingLevel).toBe(
      "high",
    );
    const lowDefault = model({ thinkingEfforts: ["low", "high", "max"], thinkingDefaultLevel: "low" });
    const defaultNotInEfforts = model({ thinkingEfforts: ["high", "max"], thinkingDefaultLevel: "low" });
    expect(
      resolveNewTaskDefault(defaults({ thinkingLevel: "persistent" }), null, [defaultNotInEfforts]).thinkingLevel,
    ).toBeNull();
    expect(resolveNewTaskDefault(defaults({ thinkingLevel: "persistent" }), null, [lowDefault]).thinkingLevel).toBe(
      "low",
    );
  });

  it("persistent 不支持且模型没有声明默认档位：无档位，不会钳成 max", () => {
    const result = resolveNewTaskDefault(defaults({ thinkingLevel: "persistent" }), null, [model()]);
    expect(result.thinkingLevel).toBeNull();
  });

  it("角色值带 :persistent 后缀也能认出模型并保留档位", () => {
    const persistent = model({ thinkingEfforts: ["low", "high", "persistent"] });
    const result = resolveNewTaskDefault(
      defaults({ model: "deepseek/deepseek-v4-flash:persistent", thinkingLevel: null }),
      null,
      [persistent],
    );
    expect(result.model?.key).toEqual(persistent.key);
    expect(result.thinkingLevel).toBe("persistent");
  });

  it("toModelOption 保留模型声明的 thinking.defaultLevel", () => {
    const option = toModelOption({
      id: "gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      api: "openai-codex-responses",
      provider: "openai-codex",
      baseUrl: "https://example.invalid",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      thinking: { mode: "effort", efforts: ["low", "high", "persistent"], defaultLevel: "high" },
    });
    expect(option.thinkingEfforts).toEqual(["low", "high", "persistent"]);
    expect(option.thinkingDefaultLevel).toBe("high");
  });

  it("不带提供商的 id 几家都有：omp 按偏好挑，studio 推不出来，仍当未知模型显示原名", () => {
    const a = model({ key: { provider: "deepseek", modelId: "shared" } });
    const b = model({ key: { provider: "openrouter", modelId: "shared" } });
    const result = resolveNewTaskDefault(defaults({ model: "shared" }), null, [a, b]);
    expect(result).toMatchObject({ model: null, unknownModel: "shared" });
  });
});
