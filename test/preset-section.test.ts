// PresetSection 的纯逻辑：当前默认预设（modelPreset）状态、下拉选项值，以及选中后是 switch / clear / 不动作。
// 覆盖"无预设"和指向已删除预设的状态，以及 /modelpreset clear 的命令链路。
import { describe, expect, it } from "vitest";
import { parseTaskCommand, taskCommandText } from "../src/shared/omp-output/index.ts";
import {
  listModelPresets,
  modelPresetChoice,
  modelPresetOptionValue,
  modelPresetSelection,
  NO_MODEL_PRESET,
} from "../src/shared/omp-output/toggles.ts";

const presets = listModelPresets({
  deep: { modelRoles: { default: "anthropic/claude-opus:high" }, defaultThinkingLevel: "high" },
  cheap: { modelRoles: { default: "deepseek/deepseek-v4-flash" } },
});

describe("PresetSection：当前预设与无预设", () => {
  it("配置 modelPreset 指向存在的预设：当前预设可见，下拉值是该预设", () => {
    const selection = modelPresetSelection("deep", presets);
    expect(selection).toEqual({ current: "deep", missing: null, value: modelPresetOptionValue("deep") });
    expect(presets.map((preset) => preset.name)).toEqual(["cheap", "deep"]);
  });

  it("没有 modelPreset（/modelpreset clear 之后）：显示无预设，下拉停在无预设项", () => {
    expect(modelPresetSelection(undefined, presets)).toEqual({
      current: null,
      missing: null,
      value: NO_MODEL_PRESET,
    });
    expect(modelPresetSelection(null, presets)).toEqual({
      current: null,
      missing: null,
      value: NO_MODEL_PRESET,
    });
  });

  it("modelPreset 指向已删除/写错的预设：单独标为 missing，下拉保留这个名字", () => {
    expect(modelPresetSelection("gone", presets)).toEqual({
      current: null,
      missing: "gone",
      value: modelPresetOptionValue("gone"),
    });
  });
});

describe("PresetSection：下拉选择映射到命令", () => {
  it("选无预设 → clear；选存在的预设 → switch；缺失项/未知值不动作", () => {
    const current = modelPresetSelection("deep", presets);
    expect(modelPresetChoice(NO_MODEL_PRESET, current, presets)).toEqual({ kind: "clear" });
    expect(modelPresetChoice(modelPresetOptionValue("cheap"), current, presets)).toEqual({
      kind: "switch",
      name: "cheap",
    });
    expect(modelPresetChoice(modelPresetOptionValue("deep"), current, presets)).toEqual({
      kind: "switch",
      name: "deep",
    });

    const missing = modelPresetSelection("gone", presets);
    // 缺失项自身不动作；选无预设可以把它清掉；选存在的预设可以换走。
    expect(modelPresetChoice(modelPresetOptionValue("gone"), missing, presets)).toEqual({ kind: "none" });
    expect(modelPresetChoice(NO_MODEL_PRESET, missing, presets)).toEqual({ kind: "clear" });
    expect(modelPresetChoice(modelPresetOptionValue("deep"), missing, presets)).toEqual({
      kind: "switch",
      name: "deep",
    });
    expect(modelPresetChoice(modelPresetOptionValue("other"), current, presets)).toEqual({ kind: "none" });
    expect(modelPresetChoice("bogus", current, presets)).toEqual({ kind: "none" });
  });

  it("clear 动作对应封闭 TaskCommand → /modelpreset clear", () => {
    const command = parseTaskCommand({ kind: "modelPreset", op: "clear" });
    expect(command).toEqual({ kind: "modelPreset", op: "clear" });
    expect(taskCommandText(command)).toBe("/modelpreset clear");
  });
});
