// 防：给角色指定模型时弄丢别的角色、写出空映射，或读默认值时没读到项目目录里生效的值。
import { describe, expect, it } from "vitest";
import {
  readModelDefaults,
  readModelRoles,
  writeModelRole,
  type ModelDefaultsDeps,
} from "../src/main/omp-config/model-defaults.ts";

const model = { provider: "deepseek", modelId: "deepseek-v4-flash" };

/** 假的 omp config：项目目录里看到 projectValues 盖在 globalValues 上，别处只看到 globalValues；记录全局写入。 */
function fakeOmp(globalValues: Record<string, unknown>, projectValues: Record<string, unknown>) {
  const writes: (Record<string, unknown> | null)[] = [];
  const wrap = (values: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
  const deps: ModelDefaultsDeps = {
    list: async (cwd) => wrap(cwd === null ? globalValues : { ...globalValues, ...projectValues }),
    setGlobalRoles: async (roles) => {
      writes.push(roles);
    },
  };
  return { deps, writes };
}

describe("给角色指定模型", () => {
  it("写全局，只换目标角色，其它角色原样保留", async () => {
    const omp = fakeOmp({ modelRoles: { smol: "openai/gpt-4.1-mini", task: "c/d:high" } }, {});
    await writeModelRole(omp.deps, "default", model, null);
    expect(omp.writes).toEqual([
      { smol: "openai/gpt-4.1-mini", task: "c/d:high", default: "deepseek/deepseek-v4-flash" },
    ]);
  });

  it("以全局角色表为底：项目里自带的角色不会被抄进全局", async () => {
    const omp = fakeOmp(
      { modelRoles: { default: "a/b" } },
      { modelRoleStorage: "project", modelRoles: { default: "x/y", plan: "p/q" } },
    );
    await writeModelRole(omp.deps, "smol", model, null);
    expect(omp.writes).toEqual([{ default: "a/b", smol: "deepseek/deepseek-v4-flash" }]);
  });

  it("去掉唯一的角色时 reset，而不是写一个空对象", async () => {
    const omp = fakeOmp({ modelRoles: { default: "deepseek/deepseek-v4-pro" } }, {});
    await writeModelRole(omp.deps, "default", null, null);
    expect(omp.writes).toEqual([null]);
  });

  it("带思考强度写成 provider/model:level；换成不带强度的就去掉后缀", async () => {
    const omp = fakeOmp({ modelRoles: { default: "deepseek/deepseek-v4-flash:high" } }, {});
    await writeModelRole(omp.deps, "default", model, "xhigh");
    await writeModelRole(omp.deps, "default", model, null);
    expect(omp.writes).toEqual([
      { default: "deepseek/deepseek-v4-flash:xhigh" },
      { default: "deepseek/deepseek-v4-flash" },
    ]);
  });

  it("模型 id 自己带冒号时，强度接在最后", async () => {
    const omp = fakeOmp({}, {});
    await writeModelRole(omp.deps, "smol", { provider: "openrouter", modelId: "meta/llama:free" }, "low");
    expect(omp.writes).toEqual([{ smol: "openrouter/meta/llama:free:low" }]);
  });
});

describe("读默认值和角色表", () => {
  it("读角色表只留字符串值", async () => {
    const omp = fakeOmp({ modelRoles: { default: "a/b", odd: 3 } }, {});
    expect(await readModelRoles(omp.deps, null)).toEqual({ default: "a/b" });
  });

  it("读到的是项目目录里生效的值", async () => {
    const omp = fakeOmp(
      { modelRoles: { default: "g/m" }, defaultThinkingLevel: "high" },
      { modelRoles: { default: "p/m:low" } },
    );
    expect(await readModelDefaults(omp.deps, "C:\\proj")).toEqual({ model: "p/m:low", thinkingLevel: "high" });
    expect(await readModelDefaults(omp.deps, null)).toEqual({ model: "g/m", thinkingLevel: "high" });
  });
});

describe("modelPreset / modelPresets 覆盖规则（omp 19.8）", () => {
  it("项目预设覆盖 default 模型和思考档位；预设没写的角色回退配置，null 去掉角色", async () => {
    const omp = fakeOmp(
      {
        modelRoles: { default: "g/default", smol: "g/smol", plan: "g/plan" },
        defaultThinkingLevel: "high",
      },
      {
        modelPreset: "team",
        modelPresets: {
          team: {
            modelRoles: { default: "p/opus:high", smol: null, review: "p/review" },
            defaultThinkingLevel: "low",
          },
        },
      },
    );
    expect(await readModelDefaults(omp.deps, "C:\\proj")).toEqual({ model: "p/opus:high", thinkingLevel: "low" });
    expect(await readModelRoles(omp.deps, "C:\\proj")).toEqual({
      default: "p/opus:high",
      plan: "g/plan",
      review: "p/review",
    });
    // 全局（中性目录）没有项目预设：照旧读全局配置。
    expect(await readModelDefaults(omp.deps, null)).toEqual({ model: "g/default", thinkingLevel: "high" });
  });

  it("预设的 defaultThinkingLevel 缺省或无效时沿用配置的；简写换成规范档位", async () => {
    const config = {
      modelRoles: { default: "g/m" },
      defaultThinkingLevel: "high",
      modelPreset: "p",
      modelPresets: {
        p: { modelRoles: { default: "p/m" } },
        aliased: { modelRoles: { default: "p/a" }, defaultThinkingLevel: "med" },
        invalid: { modelRoles: { default: "p/b" }, defaultThinkingLevel: "inherit" },
      },
    };
    expect(await readModelDefaults(fakeOmp(config, {}).deps, null)).toEqual({ model: "p/m", thinkingLevel: "high" });
    expect(await readModelDefaults(fakeOmp({ ...config, modelPreset: "aliased" }, {}).deps, null)).toEqual({
      model: "p/a",
      thinkingLevel: "medium",
    });
    expect(await readModelDefaults(fakeOmp({ ...config, modelPreset: "invalid" }, {}).deps, null)).toEqual({
      model: "p/b",
      thinkingLevel: "high",
    });
  });

  it("预设里 default 角色为 null 时清掉 default，模型回退为 null（由 omp 自选）", async () => {
    const omp = fakeOmp(
      { modelRoles: { default: "g/m" }, defaultThinkingLevel: "high" },
      { modelPreset: "bare", modelPresets: { bare: { modelRoles: { default: null }, defaultThinkingLevel: "low" } } },
    );
    expect(await readModelDefaults(omp.deps, "C:\\proj")).toEqual({ model: null, thinkingLevel: "low" });
    expect(await readModelRoles(omp.deps, "C:\\proj")).toEqual({});
  });

  it("modelPreset 指向已删除/写错的预设，或已 clear（没有 modelPreset），都回退到配置", async () => {
    const global = { modelRoles: { default: "g/m" }, defaultThinkingLevel: "high" };
    const presets = { other: { modelRoles: { default: "p/other" }, defaultThinkingLevel: "low" } };
    expect(
      await readModelDefaults(fakeOmp({ ...global, modelPreset: "gone", modelPresets: presets }, {}).deps, null),
    ).toEqual({ model: "g/m", thinkingLevel: "high" });
    expect(await readModelDefaults(fakeOmp({ ...global, modelPresets: presets }, {}).deps, null)).toEqual({
      model: "g/m",
      thinkingLevel: "high",
    });
    expect(
      await readModelDefaults(
        fakeOmp({ ...global, modelPreset: "nulled", modelPresets: { nulled: null } }, {}).deps,
        null,
      ),
    ).toEqual({ model: "g/m", thinkingLevel: "high" });
  });
});
