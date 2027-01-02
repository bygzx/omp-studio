// OMP-33：TSP 命令回执（/fast、/modelpreset、/todo、/jobs kill、/retry、/model）的新旧通道判定。
// 纯判定函数覆盖各命令的成功/失败句式；TspCommands 用最小文档驱动，覆盖旧 toast 与新 inline notice/warning 两种形状、
// 窗口内混入无关 notice/warning 不误判、modelpreset 在 session 存储模式下不依赖全局 modelPreset 键。
import { describe, expect, it } from "vitest";
import { applyMessage, createDocument, type TspDocument } from "../src/shared/tsp/document.ts";
import { deriveComposerInfo } from "../src/shared/tsp/composer-state.ts";
import type { ModelKey } from "../src/shared/ipc.ts";
import type { TspSession } from "../src/main/tsp/tsp-session.ts";
import {
  TspCommands,
  isFastFailure,
  isJobsKillFailure,
  isJobsKillSuccess,
  isModelPresetFailure,
  isModelPresetSuccess,
  isRetryFailure,
  isTodoFailureText,
  isTodoSuccessText,
  modelIdentityMatches,
  parseModelPresetCommand,
  presetConfigConfirms,
  type TspCommandsHost,
} from "../src/main/tasks/tsp-commands.ts";

let frameSeq = 1;

interface SentEvent {
  ev: string;
  text?: string;
  item?: string;
  sf?: string;
  id?: string;
  act?: string;
}

function frame(doc: TspDocument, ops: unknown[][]): void {
  applyMessage(doc, { verb: "f", body: { sf: "s:1", s: (frameSeq += 1), ops } } as never);
}

/** 最小文档：surface + main/dock/layer + 输入框卡片（模型节点显示 DeepSeek V4 Pro，无闪电图标）。 */
function baseDoc(modelName = "DeepSeek V4 Pro"): TspDocument {
  const doc = createDocument();
  applyMessage(doc, { verb: "o", body: { id: "s:1", mode: "inline" } } as never);
  applyMessage(doc, {
    verb: "f",
    body: {
      sf: "s:1",
      s: (frameSeq += 1),
      ops: [
        ["add", "main", "s:1", null, { id: "main", k: "col" }],
        ["add", "dock", "s:1", null, { id: "dock", k: "col" }],
        ["add", "layer", "s:1", null, { id: "layer", k: "col" }],
        ["add", "ed", "dock", null, { id: "ed", k: "col", p: { role: "omp.editor" } }],
        [
          "add",
          "model",
          "ed",
          null,
          {
            id: "model",
            k: "row",
            p: { role: "omp.composer.model" },
            c: [{ id: "model/name", k: "text", p: { spans: [{ t: modelName }] } }],
          },
        ],
      ],
    },
  } as never);
  return doc;
}

function setModelShown(doc: TspDocument, name: string, fast = false): void {
  const spans = fast ? [{ t: "\uF0E7", s: "icon" }, { t: name }] : [{ t: name }];
  frame(doc, [["set", "model/name", { spans }]]);
}

function addRow(doc: TspDocument, id: string, kind: "info" | "warning" | "error", text: string): void {
  frame(doc, [
    [
      "add",
      id,
      "main",
      null,
      {
        id,
        k: "row",
        p: { role: `omp.notice.${kind}` },
        c: [
          { id: `${id}/icon`, k: "icon", p: { name: kind } },
          { id: `${id}/text`, k: "text", p: { spans: [{ t: text }] } },
        ],
      },
    ],
  ]);
}

function addToast(doc: TspDocument, id: string, text: string): void {
  frame(doc, [["add", id, "main", null, { id, k: "toast", p: { text, ttl: 2400, role: "omp.toast.status" } }]]);
}

function addTodoHud(doc: TspDocument, content: string): void {
  frame(doc, [
    [
      "add",
      "todo",
      "main",
      null,
      {
        id: "todo",
        k: "checklist",
        p: {
          role: "omp.hud.todo",
          phases: [{ title: "Todos", items: [{ text: content, status: "pending" }] }],
        },
      },
    ],
  ]);
}

function addPicker(doc: TspDocument, items: readonly string[], current: readonly string[]): void {
  frame(doc, [
    ["add", "picker", "layer", null, { id: "picker", k: "picker", p: { items: items.map((id) => ({ id })), current } }],
  ]);
}

interface HarnessOptions {
  onEvent?: (event: SentEvent, doc: TspDocument) => void;
  readAgentConfig?: () => Promise<unknown>;
}

function harness(doc: TspDocument, options: HarnessOptions = {}) {
  const sent: string[] = [];
  const session = {
    document: doc,
    sendEvent: (event: SentEvent) => {
      if (typeof event.text === "string") sent.push(event.text);
      options.onEvent?.(event, doc);
    },
    sendKeys: () => {},
  } as unknown as TspSession;
  const fallback = {
    modelName: null,
    effort: null,
    effortLevels: null,
    context: null,
    cost: null,
    subagentCost: null,
    fast: false,
  };
  const host: TspCommandsHost = {
    start: async () => {},
    session: () => session,
    liveSession: () => session,
    awaitComposer: async () => ({ sf: "s:1", id: "ed" }),
    awaitDocument: async (check, _timeoutMs, timeoutMessage) => {
      const value = check(doc);
      if (value === null) throw new Error(timeoutMessage);
      return value;
    },
    exclusive: (job) => job(),
    composerInfo: () => deriveComposerInfo(doc) ?? fallback,
    chosenKey: () => null,
    setChosenKey: () => {},
    syncComposer: () => {},
    setSlowEnabled: () => {},
    setObservedThinkingLevels: () => {},
    commandMode: () => null,
    refreshSessionMode: async () => {},
    goal: {} as TspCommandsHost["goal"],
    ...(options.readAgentConfig ? { readAgentConfig: options.readAgentConfig } : {}),
  };
  return { commands: new TspCommands(host), sent };
}

describe("回执判定纯函数", () => {
  it("isFastFailure 只认 fast/priority/模型能力相关文案", () => {
    expect(isFastFailure("Fast is unavailable for deepseek/deepseek-v4-flash.")).toBe(true);
    expect(isFastFailure("Fast is unavailable for the current model.")).toBe(true);
    expect(isFastFailure("Ultrafast is unavailable for gpt-5.2.")).toBe(true);
    expect(isFastFailure("priority: The current model has no service-tier control for /fast to toggle.")).toBe(true);
    expect(isFastFailure("Fast mode enabled.")).toBe(false);
    expect(isFastFailure("Background advisor warning")).toBe(false);
    expect(isFastFailure("Extended context enabled for this session.")).toBe(false);
  });

  it("isModelPresetFailure / isModelPresetSuccess 覆盖 omp 源码里的失败与成功句式", () => {
    for (const text of [
      "Preset not found: nope",
      'Preset "deep" is malformed: `modelRoles` is missing or not a mapping',
      'Preset "deep" not applied: no model available',
      'Session is on preset "deep", but the model was not switched: boom',
      "Model preset not cleared: no model available",
      "Session left its model preset, but the model was not switched: boom",
      'Preset "deep" is defined by a project or --config file; remove it there',
      'Invalid preset name "1bad": use a letter, then letters, digits, - or _',
      "Usage: /modelpreset clear",
      "Usage: /modelpreset [list | save <name> | switch <name> | clear | delete <name>]",
      'Saved model preset "deep" to the global config, but the project config still defines a preset of the same name, which takes precedence',
    ])
      expect(isModelPresetFailure(text)).toBe(true);
    expect(isModelPresetFailure("Background task completed")).toBe(false);
    expect(isModelPresetFailure("Model presets: deep, cheap")).toBe(false);

    for (const text of [
      'Saved model preset "deep"',
      'Deleted model preset "deep"',
      'Switched to preset "deep" (deepseek/deepseek-v4-flash)',
      "Left model preset; on config roles (deepseek/deepseek-v4-flash)",
    ])
      expect(isModelPresetSuccess(text)).toBe(true);
    expect(isModelPresetSuccess("Preset not found: deep")).toBe(false);
  });

  it("presetConfigConfirms：save 看出现、delete 看消失，配置形状认不出时不确认", () => {
    const before = { modelPresets: {} };
    const after = { modelPresets: { deep: { modelRoles: { default: "deepseek/deepseek-v4-flash" } } } };
    expect(presetConfigConfirms(before, "save", "deep")).toBe(false);
    expect(presetConfigConfirms(after, "save", "deep")).toBe(true);
    expect(presetConfigConfirms(before, "delete", "deep")).toBe(true);
    expect(presetConfigConfirms(after, "delete", "deep")).toBe(false);
    expect(presetConfigConfirms("not a config", "save", "deep")).toBe(false);
  });

  it("parseModelPresetCommand 识别各子命令（含带空格的预设名）", () => {
    expect(parseModelPresetCommand("/modelpreset")).toEqual({ op: "list", name: null });
    expect(parseModelPresetCommand("/modelpreset list")).toEqual({ op: "list", name: null });
    expect(parseModelPresetCommand("/modelpreset save deep")).toEqual({ op: "save", name: "deep" });
    expect(parseModelPresetCommand("/modelpreset switch my preset")).toEqual({ op: "switch", name: "my preset" });
    expect(parseModelPresetCommand("/modelpreset clear")).toEqual({ op: "clear", name: null });
    expect(parseModelPresetCommand("/modelpreset delete deep")).toEqual({ op: "delete", name: "deep" });
    expect(parseModelPresetCommand("/reload keep")).toBeNull();
  });

  it("jobs kill / retry / todo 的成功与失败句式", () => {
    expect(isJobsKillSuccess("Cancelled background job bg_1.")).toBe(true);
    expect(isJobsKillSuccess("Cancelled 2 background jobs.")).toBe(true);
    expect(isJobsKillSuccess("Cancelled background job")).toBe(false);
    for (const text of [
      'No running background job with id "no-such-id-123".',
      "No running background jobs to cancel.",
      "Could not cancel background job bg_1.",
      "Async background jobs are unavailable in this session.",
      "Usage: /jobs kill <id>|all",
    ])
      expect(isJobsKillFailure(text)).toBe(true);
    expect(isJobsKillFailure("Reloaded. Changes apply with the next request.")).toBe(false);

    expect(isRetryFailure("Nothing to retry")).toBe(true);
    expect(isRetryFailure("Nothing to retry.")).toBe(true);
    expect(isRetryFailure("Retrying the last failed turn.")).toBe(false);

    for (const text of [
      "Appended to Todos: HelloTask",
      "Started: HelloTask",
      "Marked all tasks completed.",
      "Marked completed: HelloTask",
      "Removed: HelloTask",
      "Cleared all todos.",
    ])
      expect(isTodoSuccessText(text)).toBe(true);
    expect(isTodoSuccessText('No task matched "zzz". Use /todo to list current tasks.')).toBe(false);
    for (const text of [
      "No todos to copy.",
      'No task matched "zzz". Use /todo to list current tasks.',
      'No task or phase matched "zzz".',
      "Usage: /todo append [<phase>] <task...>",
    ])
      expect(isTodoFailureText(text)).toBe(true);
    expect(isTodoFailureText("Background advisor warning")).toBe(false);
  });

  it("modelIdentityMatches 比 id 而不是仅比显示名（重名不同 provider / 重选当前模型）", () => {
    const flash: ModelKey = { provider: "deepseek", modelId: "deepseek-v4-flash" };
    const otherFlash: ModelKey = { provider: "other", modelId: "deepseek-v4-flash" };
    const opus: ModelKey = { provider: "anthropic", modelId: "claude-opus-5-5" };
    expect(modelIdentityMatches("DeepSeek V4 Flash", flash)).toBe(true);
    expect(modelIdentityMatches("DeepSeek V4 Flash", otherFlash)).toBe(true);
    expect(modelIdentityMatches("Claude Opus 5.5", opus)).toBe(true);
    expect(modelIdentityMatches("DeepSeek V4 Flash", { provider: "deepseek", modelId: "deepseek-v4-pro" })).toBe(false);
    expect(modelIdentityMatches(null, flash)).toBe(false);
  });
});

describe("TspCommands /fast：以输入框 fast 状态为主，兼容旧 toast，只抛 fast 相关失败", () => {
  it("omp 19.9：无 toast，闪电图标亮起即成功", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") setModelShown(doc, "DeepSeek V4 Pro", true);
      },
    });
    await expect(commands.setFastMode(true)).resolves.toBeUndefined();
    expect(deriveComposerInfo(doc)?.fast).toBe(true);
  });

  it("omp 19.9：/fast off 图标熄灭即成功；已经关着时不发命令", async () => {
    const doc = baseDoc();
    setModelShown(doc, "DeepSeek V4 Pro", true);
    const off = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") setModelShown(doc, "DeepSeek V4 Pro", false);
      },
    });
    await expect(off.commands.setFastMode(false)).resolves.toBeUndefined();
    expect(off.sent).toEqual(["/fast off"]);

    const already = harness(doc);
    await expect(already.commands.setFastMode(false)).resolves.toBeUndefined();
    expect(already.sent).toEqual([]);
  });

  it("旧版 toast Fast mode enabled 即时成功（不改图标）", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") addToast(doc, "t1", "Fast mode enabled.");
      },
    });
    await expect(commands.setFastMode(true)).resolves.toBeUndefined();
  });

  it("模型不支持：warning 原文抛出；旧版 priority toast 也按原文抛出", async () => {
    const warningDoc = baseDoc();
    const warning = harness(warningDoc, {
      onEvent: (event) => {
        if (event.ev === "send")
          addRow(warningDoc, "w1", "warning", "Fast is unavailable for deepseek/deepseek-v4-flash.");
      },
    });
    await expect(warning.commands.setFastMode(true)).rejects.toThrow(
      "Fast is unavailable for deepseek/deepseek-v4-flash.",
    );

    const legacyDoc = baseDoc();
    const legacy = harness(legacyDoc, {
      onEvent: (event) => {
        if (event.ev === "send")
          addToast(legacyDoc, "t1", "priority: The current model has no service-tier control for /fast to toggle.");
      },
    });
    await expect(legacy.commands.setFastMode(true)).rejects.toThrow(
      "priority: The current model has no service-tier control for /fast to toggle.",
    );
  });

  it("窗口内混入无关 notice/warning 不误判成功也不误判失败", async () => {
    const okDoc = baseDoc();
    const ok = harness(okDoc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(okDoc, "w-unrelated", "warning", "Background advisor warning");
        addRow(okDoc, "i-unrelated", "info", "Reloaded. Changes apply with the next request.");
        setModelShown(okDoc, "DeepSeek V4 Pro", true);
      },
    });
    await expect(ok.commands.setFastMode(true)).resolves.toBeUndefined();

    const badDoc = baseDoc();
    const bad = harness(badDoc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(badDoc, "w-unrelated", "warning", "Background advisor warning");
        addRow(badDoc, "i-unrelated", "info", "Reloaded. Changes apply with the next request.");
      },
    });
    await expect(bad.commands.setFastMode(true)).rejects.toThrow("omp did not confirm /fast on");
  });
});

describe("TspCommands /modelpreset：save/delete 配置核对，switch/clear settle，不依赖全局 modelPreset 键", () => {
  it("save 成功：配置里出现预设名（一次延迟核对）即通过，返回空串", async () => {
    const doc = baseDoc();
    let reads = 0;
    const before = { modelPresets: {} };
    const after = { modelPresets: { deep: { modelRoles: { default: "deepseek/deepseek-v4-flash" } } } };
    const { commands } = harness(doc, { readAgentConfig: async () => (reads++ === 0 ? before : after) });
    await expect(commands.runSessionCommand("/modelpreset save deep")).resolves.toBe("");
    expect(reads).toBe(2);
  });

  it("save 已有同名预设：配置前后都有，没有 warning 时短 settle 通过", async () => {
    const doc = baseDoc();
    let reads = 0;
    const config = { modelPresets: { deep: { modelRoles: { default: "deepseek/deepseek-v4-flash" } } } };
    const { commands } = harness(doc, { readAgentConfig: async () => ((reads += 1), config) });
    await expect(commands.runSessionCommand("/modelpreset save deep")).resolves.toBe("");
    expect(reads).toBe(1);
  });

  it("save 配置一直没出现且无 warning：3s 上限后报未确认（不假成功）", async () => {
    const doc = baseDoc();
    const config = { modelPresets: {} };
    const { commands } = harness(doc, { readAgentConfig: async () => config });
    await expect(commands.runSessionCommand("/modelpreset save deep")).rejects.toThrow(
      "omp did not confirm /modelpreset save deep",
    );
  });

  it("save 配置读不了（null）：没有 warning 时 settle 通过，不假超时", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, { readAgentConfig: async () => null });
    await expect(commands.runSessionCommand("/modelpreset save deep")).resolves.toBe("");
  });

  it("save 失败 warning（非法名 / shadowed）立即按原文报错", async () => {
    const invalidDoc = baseDoc();
    const invalid = harness(invalidDoc, {
      onEvent: (event) => {
        if (event.ev === "send")
          addRow(invalidDoc, "w1", "warning", 'Invalid preset name "1bad": use a letter, then letters, digits, - or _');
      },
      readAgentConfig: async () => ({ modelPresets: {} }),
    });
    await expect(invalid.commands.runSessionCommand("/modelpreset save 1bad")).rejects.toThrow(
      'Invalid preset name "1bad": use a letter, then letters, digits, - or _',
    );

    const shadowedDoc = baseDoc();
    const shadowedText =
      'Saved model preset "deep" to the global config, but the project config still defines a preset of the same name, which takes precedence';
    const shadowed = harness(shadowedDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(shadowedDoc, "w1", "warning", shadowedText);
      },
      readAgentConfig: async () => ({ modelPresets: { deep: {} } }),
    });
    await expect(shadowed.commands.runSessionCommand("/modelpreset save deep")).rejects.toThrow(shadowedText);
  });

  it("delete 成功：配置里名字消失即通过；project 保护 warning 原文报错", async () => {
    const doc = baseDoc();
    let reads = 0;
    const before = { modelPresets: { deep: {} } };
    const after = { modelPresets: {} };
    const { commands } = harness(doc, { readAgentConfig: async () => (reads++ === 0 ? before : after) });
    await expect(commands.runSessionCommand("/modelpreset delete deep")).resolves.toBe("");
    expect(reads).toBe(2);

    const protectedDoc = baseDoc();
    const protectedText = 'Preset "deep" is defined by a project or --config file; remove it there';
    const protectedRun = harness(protectedDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(protectedDoc, "w1", "warning", protectedText);
      },
      readAgentConfig: async () => ({ modelPresets: { deep: {} } }),
    });
    await expect(protectedRun.commands.runSessionCommand("/modelpreset delete deep")).rejects.toThrow(protectedText);
  });

  it("switch 成功（modelRoleStorage=session，全局 modelPreset 键不变）：不读全局配置，短 settle 内无预设 warning 即通过", async () => {
    const doc = baseDoc();
    let reads = 0;
    const { commands } = harness(doc, {
      readAgentConfig: async () => {
        reads += 1;
        return { modelRoles: {}, modelPreset: "old" };
      },
    });
    await expect(commands.runSessionCommand("/modelpreset switch deep")).resolves.toBe("");
    expect(reads).toBe(0);
  });

  it("switch / clear 的旧版成功 toast 即时通过；失败 warning / error 行按原文报错", async () => {
    const toastDoc = baseDoc();
    const toastRun = harness(toastDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addToast(toastDoc, "t1", 'Switched to preset "deep" (deepseek/deepseek-v4-flash)');
      },
    });
    await expect(toastRun.commands.runSessionCommand("/modelpreset switch deep")).resolves.toBe(
      'Switched to preset "deep" (deepseek/deepseek-v4-flash)',
    );

    const clearDoc = baseDoc();
    const clearRun = harness(clearDoc, {
      onEvent: (event) => {
        if (event.ev === "send")
          addToast(clearDoc, "t1", "Left model preset; on config roles (deepseek/deepseek-v4-flash)");
      },
    });
    await expect(clearRun.commands.runSessionCommand("/modelpreset clear")).resolves.toBe(
      "Left model preset; on config roles (deepseek/deepseek-v4-flash)",
    );

    const failDoc = baseDoc();
    const failRun = harness(failDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(failDoc, "w1", "warning", "Preset not found: nope");
      },
    });
    await expect(failRun.commands.runSessionCommand("/modelpreset switch nope")).rejects.toThrow(
      "Preset not found: nope",
    );

    const errorDoc = baseDoc();
    const errorRun = harness(errorDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(errorDoc, "e1", "error", 'Preset "deep" is malformed: bad roles');
      },
    });
    await expect(errorRun.commands.runSessionCommand("/modelpreset switch deep")).rejects.toThrow(
      'Preset "deep" is malformed: bad roles',
    );
  });

  it("clear / switch 窗口内混入无关 warning/info 不误判失败", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(doc, "w-unrelated", "warning", "Background advisor warning");
        addRow(doc, "i-unrelated", "info", "Reloaded. Changes apply with the next request.");
      },
    });
    await expect(commands.runSessionCommand("/modelpreset clear")).resolves.toBe("");
  });

  it("list 读取 inline info；无关 warning 不误判；未知子命令的用法 warning 原文报错", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(doc, "w-unrelated", "warning", "Background advisor warning");
        addRow(doc, "i-list", "info", "Model presets: deep, cheap");
      },
    });
    await expect(commands.runSessionCommand("/modelpreset list")).resolves.toBe("Model presets: deep, cheap");

    const bogusDoc = baseDoc();
    const bogusText = "Usage: /modelpreset [list | save <name> | switch <name> | clear | delete <name>]";
    const bogus = harness(bogusDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(bogusDoc, "w1", "warning", bogusText);
      },
    });
    await expect(bogus.commands.runSessionCommand("/modelpreset bogus")).rejects.toThrow(bogusText);
  });
});

describe("TspCommands runQuietCommand：/jobs kill 与 /retry 按句式判定，不吞失败", () => {
  it("/jobs kill 成功句式返回原文（旧 toast 与 omp 19.9 info 都认）", async () => {
    const infoDoc = baseDoc();
    const infoRun = harness(infoDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(infoDoc, "i1", "info", "Cancelled background job bg_1.");
      },
    });
    await expect(infoRun.commands.runQuietCommand("/jobs kill bg_1")).resolves.toBe("Cancelled background job bg_1.");

    const allDoc = baseDoc();
    const allRun = harness(allDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(allDoc, "i1", "info", "Cancelled 2 background jobs.");
      },
    });
    await expect(allRun.commands.runQuietCommand("/jobs kill all")).resolves.toBe("Cancelled 2 background jobs.");

    const toastDoc = baseDoc();
    const toastRun = harness(toastDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addToast(toastDoc, "t1", "Cancelled background job bg_1.");
      },
    });
    await expect(toastRun.commands.runQuietCommand("/jobs kill bg_1")).resolves.toBe("Cancelled background job bg_1.");
  });

  it.each([
    'No running background job with id "no-such-id-123".',
    "No running background jobs to cancel.",
    "Could not cancel background job bg_1.",
    "Async background jobs are unavailable in this session.",
    "Usage: /jobs kill <id>|all",
  ])("/jobs kill 失败/未执行句式按原文 reject：%s", async (text) => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(doc, "i1", "info", text);
      },
    });
    await expect(commands.runQuietCommand("/jobs kill bg_1")).rejects.toThrow(text);
  });

  it("/jobs kill 窗口内只有无关 notice 时保持 quiet 成功（返回空串）", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(doc, "i-unrelated", "info", "Reloaded. Changes apply with the next request.");
        addRow(doc, "w-unrelated", "warning", "Background advisor warning");
      },
    });
    await expect(commands.runQuietCommand("/jobs kill bg_1")).resolves.toBe("");
  });

  it("/retry 遇到 Nothing to retry 按原文 reject；无关 notice 保持 quiet 成功", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(doc, "i1", "info", "Nothing to retry");
      },
    });
    await expect(commands.runQuietCommand("/retry")).rejects.toThrow("Nothing to retry");

    const okDoc = baseDoc();
    const ok = harness(okDoc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(okDoc, "i-unrelated", "info", "Extended context enabled for this session.");
        addRow(okDoc, "w-unrelated", "warning", "Background advisor warning");
      },
    });
    await expect(ok.commands.runQuietCommand("/retry")).resolves.toBe("");
  });
});

describe("TspCommands runTodoCommand：HUD 待办变化 + 旧 toast，失败看 error 行与待办 warning", () => {
  it("omp 19.9：无 toast，HUD 待办出现即成功", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") addTodoHud(doc, "HelloTask");
      },
    });
    await expect(commands.runTodoCommand("/todo append HelloTask")).resolves.toBe("");
  });

  it("旧版 toast 成功回执返回原文；空待办 no-op 短 settle 返回空串", async () => {
    const doc = baseDoc();
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "send") addToast(doc, "t1", "Appended to Todos: HelloTask");
      },
    });
    await expect(commands.runTodoCommand("/todo append HelloTask")).resolves.toBe("Appended to Todos: HelloTask");

    const noopDoc = baseDoc();
    const noop = harness(noopDoc);
    await expect(noop.commands.runTodoCommand("/todo done")).resolves.toBe("");
  });

  it("失败 error 行与待办 warning 按原文 reject；窗口内无关 warning 不误判", async () => {
    const errorDoc = baseDoc();
    const errorRun = harness(errorDoc, {
      onEvent: (event) => {
        if (event.ev === "send")
          addRow(errorDoc, "e1", "error", 'No task matched "zzz". Use /todo to list current tasks.');
      },
    });
    await expect(errorRun.commands.runTodoCommand("/todo start zzz")).rejects.toThrow(
      'No task matched "zzz". Use /todo to list current tasks.',
    );

    const warnDoc = baseDoc();
    const warnRun = harness(warnDoc, {
      onEvent: (event) => {
        if (event.ev === "send") addRow(warnDoc, "w1", "warning", "No todos to copy.");
      },
    });
    await expect(warnRun.commands.runTodoCommand("/todo done")).rejects.toThrow("No todos to copy.");

    const mixedDoc = baseDoc();
    const mixed = harness(mixedDoc, {
      onEvent: (event) => {
        if (event.ev !== "send") return;
        addRow(mixedDoc, "w-unrelated", "warning", "Background advisor warning");
        addRow(mixedDoc, "i-unrelated", "info", "Reloaded. Changes apply with the next request.");
        addTodoHud(mixedDoc, "HelloTask");
      },
    });
    await expect(mixed.commands.runTodoCommand("/todo append HelloTask")).resolves.toBe("");
  });
});

describe("TspCommands setModel：picker 关闭 + 当前模型身份匹配目标，兼容旧 toast 与 error 行", () => {
  const target: ModelKey = { provider: "deepseek", modelId: "deepseek-v4-flash" };

  it("omp 19.9：picker 关闭且显示名归一化匹配目标 modelId（重选当前模型 / 同显示名不同 provider 都不误超时）", async () => {
    const doc = baseDoc("DeepSeek V4 Flash");
    addPicker(doc, ["deepseek/deepseek-v4-flash", "other/deepseek-v4-flash"], ["deepseek/deepseek-v4-flash"]);
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev === "activate") frame(doc, [["del", "picker"]]);
      },
    });
    await expect(commands.setModel(target)).resolves.toBeUndefined();

    const otherDoc = baseDoc("DeepSeek V4 Flash");
    addPicker(otherDoc, ["deepseek/deepseek-v4-flash", "other/deepseek-v4-flash"], ["deepseek/deepseek-v4-flash"]);
    const other = harness(otherDoc, {
      onEvent: (event) => {
        if (event.ev === "activate") frame(otherDoc, [["del", "picker"]]);
      },
    });
    await expect(other.commands.setModel({ provider: "other", modelId: "deepseek-v4-flash" })).resolves.toBeUndefined();
  });

  it("旧版 Session-only model toast 即时通过；新模型显示名变化也通过", async () => {
    const toastDoc = baseDoc("DeepSeek V4 Pro");
    addPicker(toastDoc, ["deepseek/deepseek-v4-flash"], ["deepseek/deepseek-v4-pro"]);
    const toastRun = harness(toastDoc, {
      onEvent: (event) => {
        if (event.ev !== "activate") return;
        frame(toastDoc, [["del", "picker"]]);
        addToast(toastDoc, "t1", "Session-only model: deepseek/deepseek-v4-flash. Use Alt+M or /model for roles.");
      },
    });
    await expect(toastRun.commands.setModel(target)).resolves.toBeUndefined();

    const renamedDoc = baseDoc("DeepSeek V4 Pro");
    addPicker(renamedDoc, ["deepseek/deepseek-v4-flash"], ["deepseek/deepseek-v4-pro"]);
    const renamedRun = harness(renamedDoc, {
      onEvent: (event) => {
        if (event.ev !== "activate") return;
        frame(renamedDoc, [["del", "picker"]]);
        setModelShown(renamedDoc, "DeepSeek V4 Flash");
      },
    });
    await expect(renamedRun.commands.setModel(target)).resolves.toBeUndefined();
  });

  it("errorLines 分支按原文 reject", async () => {
    const doc = baseDoc("DeepSeek V4 Pro");
    addPicker(doc, ["deepseek/deepseek-v4-flash"], ["deepseek/deepseek-v4-pro"]);
    const text = "Model deepseek/deepseek-v4-flash is not available";
    const { commands } = harness(doc, {
      onEvent: (event) => {
        if (event.ev !== "activate") return;
        frame(doc, [["del", "picker"]]);
        addRow(doc, "e1", "error", text);
      },
    });
    await expect(commands.setModel(target)).rejects.toThrow(text);
  });
});
