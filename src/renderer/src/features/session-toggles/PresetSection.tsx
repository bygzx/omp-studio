// 模型选择器里的"预设"一行（/modelpreset）：配置 modelPreset 是新会话的默认预设（omp 19.6 起 /modelpreset switch 只写它，
// 预设按角色覆盖 modelRoles，未写的角色回退配置，null 去掉角色；不再重写整张角色表）。下拉列出 modelPresets 里的预设，
// 选一个 = /modelpreset switch <名字>；选"无预设" = /modelpreset clear（清掉 modelPreset，会话回到配置角色）。
// 当前默认预设显示在下面（没有 / 指向已删除的预设也写明）；"把当前设置存为预设…"输入名字后保存（/modelpreset save）。
// switch 的名字可以含单个空格（omp 18.12.5 实测：参数按空白切开再用单个空格拼回）；
// 只有连续空格、首尾空白、控制字符的名字 omp 找不到，这种预设仍在下拉里，选了不执行，第二行写原因。
import { useEffect, useState } from "react";
import type { TaskId } from "../../../../shared/ipc.ts";
import {
  listModelPresets,
  modelPresetChoice,
  modelPresetOptionValue,
  modelPresetSelection,
  NO_MODEL_PRESET,
  presetNameUsable,
  presetRefUsable,
} from "../../../../shared/omp-output/toggles.ts";
import { useT } from "../../i18n/use-t.ts";
import { Button, TextField } from "../../ui/controls.tsx";
import { reportOmpError } from "../../ui/errors.ts";
import { Select } from "../../ui/Select.tsx";
import { ensureOmpConfigLoaded, loadOmpConfig, useOmpConfigValue } from "../settings/config-store.ts";
import { runToggleCommand } from "./toggle-actions.ts";
import "./toggles.css";

export function PresetSection({ taskId, onApplied }: { taskId: TaskId; onApplied?: () => void }) {
  const t = useT();
  const presets = listModelPresets(useOmpConfigValue("modelPresets"));
  const selection = modelPresetSelection(useOmpConfigValue("modelPreset"), presets);
  const currentText =
    selection.missing !== null
      ? t("toggles.presets.missing", { name: selection.missing })
      : selection.current !== null
        ? t("toggles.presets.current", { name: selection.current })
        : t("toggles.presets.none");
  const [busy, setBusy] = useState(false);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [invalid, setInvalid] = useState(false);
  useEffect(ensureOmpConfigLoaded, []);

  const run = (job: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    job()
      .catch((error: unknown) => reportOmpError(t, error))
      .finally(() => setBusy(false));
  };

  const apply = (preset: string) =>
    run(async () => {
      await runToggleCommand(taskId, { kind: "modelPreset", op: "switch", name: preset });
      // omp 只写了 modelPreset（新会话默认预设）并切换当前会话：重读快照，当前预设和设置页跟着更新。
      await loadOmpConfig(true);
      onApplied?.();
    });

  const clear = () =>
    run(async () => {
      await runToggleCommand(taskId, { kind: "modelPreset", op: "clear" });
      // omp 清掉 modelPreset 并让当前会话回到配置角色：重读快照，当前预设显示为无预设。
      await loadOmpConfig(true);
      onApplied?.();
    });

  const save = () => {
    const trimmed = name.trim();
    if (!presetNameUsable(trimmed)) {
      setInvalid(true);
      return;
    }
    run(async () => {
      await runToggleCommand(taskId, { kind: "modelPreset", op: "save", name: trimmed });
      // omp 写了全局预设（并把当前会话切到它，不改 modelPreset）：重读快照，列表里就有新预设。
      await loadOmpConfig(true);
      setNaming(false);
      setName("");
    });
  };

  return (
    <div className="mp-ctl" data-testid="model-presets">
      <span className="mp-ctl-label">{t("toggles.presets")}</span>
      <div className="tg-presets">
        <div className="tg-preset-row">
          {naming ? (
            <>
              <TextField
                size="sm"
                width="100%"
                className="tg-preset-name"
                testId="model-preset-name"
                aria-label={t("toggles.presets.name")}
                placeholder={t("toggles.presets.name")}
                value={name}
                maxLength={100}
                invalid={invalid}
                autoFocus
                onChange={(next) => {
                  setName(next);
                  setInvalid(false);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !(event.nativeEvent.isComposing || event.keyCode === 229)) {
                    event.preventDefault();
                    save();
                  }
                }}
              />
              <Button size="sm" onClick={() => setNaming(false)}>
                {t("toggles.presets.cancel")}
              </Button>
              <Button
                size="sm"
                variant="primary"
                testId="model-preset-save"
                disabled={busy || name.trim() === ""}
                onClick={save}
              >
                {t("toggles.presets.saveConfirm")}
              </Button>
            </>
          ) : (
            <>
              <Select<string>
                size="sm"
                value={selection.value}
                label={t("toggles.presets")}
                placeholder={t("toggles.presets.choose")}
                testId="model-preset-select"
                disabled={busy}
                options={[
                  { value: NO_MODEL_PRESET, label: t("toggles.presets.noPreset") },
                  ...(selection.missing !== null
                    ? [
                        {
                          value: modelPresetOptionValue(selection.missing),
                          label: selection.missing,
                          note: t("toggles.presets.missingNote"),
                        },
                      ]
                    : []),
                  ...presets.map((preset) => {
                    const summary = [preset.model, preset.thinkingLevel].filter((part) => part !== null).join(" · ");
                    return {
                      value: modelPresetOptionValue(preset.name),
                      label: preset.name,
                      note: presetRefUsable(preset.name) ? summary || undefined : t("toggles.presets.nameUnusable"),
                    };
                  }),
                ]}
                onChange={(value) => {
                  const choice = modelPresetChoice(value, selection, presets);
                  if (choice.kind === "clear") clear();
                  else if (choice.kind === "switch") apply(choice.name);
                }}
              />
              <Button
                variant="quiet"
                size="sm"
                testId="model-preset-new"
                disabled={busy}
                onClick={() => setNaming(true)}
              >
                {t("toggles.presets.save")}
              </Button>
            </>
          )}
        </div>
        {!naming && (
          <p className="mp-hint" data-testid="model-preset-current">
            {currentText}
          </p>
        )}
        {invalid && (
          <p className="ui-help" data-tone="error">
            {t("toggles.presets.nameInvalid")}
          </p>
        )}
      </div>
    </div>
  );
}
