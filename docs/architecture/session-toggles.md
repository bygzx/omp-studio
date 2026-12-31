# 会话开关菜单与模型预设（S4）

输入框工具行的"会话开关"菜单，加模型选择器里的"预设"一节。界面规格见 spec §4.14（"会话开关菜单与模型预设"）。实测 omp 18.12.5（2026-10-21，临时 `PI_CODING_AGENT_DIR`，`deepseek/deepseek-v4-flash`）。

## 命令面

| 命令 | 实测（TSP 状态 toast 原文） | studio 发的命令 |
|---|---|---|
| `/skillful` | 不带参数 = **切换**："Skill listing disabled for this session."；`/skillful status` → "Skill listing: on." | `/skillful on\|off` |
| `/extended-context` | omp <19.8.15：切换："Extended context enabled."；`status` → "Extended context is off."；omp >=19.8.15：切换："Extended context enabled for this session." / "Extended context disabled for this session."；`status` → "Extended context is on." / "Extended context is off." | `/extended-context on\|off`（omp settings.md、models.md） |
| `/computer` | 切换："Computer use enabled for this session. Computer use: enabled · prelude: active · …"；`status` → "Computer use: disabled · …" | `/computer on\|off`（computer-use.md） |
| `/advisor` | 切换："Advisor enabled."；`/advisor status` 在 TSP 里开弹窗，所以只用开关命令自己的 toast | `/advisor on\|off`（advisor-watchdog.md） |
| `/browser` | "Browser mode: visible"；`/browser status` → usage 文字（不是状态查询） | `/browser visible\|headless` |
| `/prewalk` | "prewalk: Prewalk: target … already matches …; nothing to switch."；`/prewalk status` → usage 文字 | 模型选择器的 Prewalk 一行：`/prewalk`（arm）、`/prewalk restart`、`/prewalk off`；斜杠 `/prewalk` 不带参数直接 arm，`/prewalk status` 打开模型选择器 |
| `/fast` `/slow` | 不支持的模型：`/fast` → "…no service-tier control…"、`/slow` → "The current model has no slow mode: …" | 只在模型选择器里（`SpeedToggle`，`setTaskFastMode` / `setTaskSlowMode`），不在会话开关菜单 |
| `/modelpreset` | 无预设时 "No model presets saved. …" | `/modelpreset save\|switch\|clear\|delete [名字]` |

**没有实测、按 omp 文档 / 对称措辞推断的**：各开关"关"那一半的措辞、`/browser headless` 的 toast、`/prewalk restart|off` 的 toast、`/modelpreset save|switch|clear|delete` 的结果文字。所以 `parseToggleToast` 的动词表同时接受 `enabled|disabled|on|off`，措辞小改也能认；认不出返回 null，界面把 omp 原文弹成 toast，不吞。`fixtures/tsp/status-toggles.jsonl` 里只有 `Browser mode: headless` 是推断的，其余 toast 原文来自 `tsp-slash-overlays` / `tsp-status-subcommands` 实录；`send` 的文字改成了显式 `on/off`（录制里是不带参数的切换），帧结构照录制。

**`/modelpreset` 19.6 起只写 `modelPreset`**（omp 19.8 源码 `config/model-presets.ts`）：`switch` 把预设名写进配置项 `modelPreset`（新会话的默认预设）并切换当前会话，不再重写 `modelRoles` / `defaultThinkingLevel`；新会话按预设覆盖 `modelRoles`（未列出的角色回退配置，预设里的 `null` 去掉该角色），预设带 `defaultThinkingLevel` 时也覆盖它。`clear` 清掉 `modelPreset` 并让当前会话回到配置角色；`save` 只写全局 `modelPresets.<名字>` 并把当前会话放到它上面，不改 `modelPreset`。所以切换/清除后重读配置快照并关闭选择器，当前预设状态以 `modelPreset` 为准。

## 数据流

```
omp（任务进程）──状态回执──▶ TspRunner.#syncToggles ──parseToggleToast──▶ TaskState.sessionToggles ──▶ SessionTogglesMenu
                                       ▲（每次文档变化，读 statusNotes + toast 节点 + `omp.notice.info` 行）
菜单 / 斜杠命令 ──runTaskCommand(TaskCommand)──▶ 主进程拼 `/命令` 文本 ──▶ TspRunner.runSessionCommand（send 事件）
```

- 状态来源是 omp 的状态回执：toast 形态（`omp.toast.status`）和 inline 形态（`row role=omp.notice.info`，omp `showStatus` 不带 `kind` 时的默认形态，`/extended-context` 的回执就是这种），用户自己敲命令也会同步。读取三路都走：`DocSurface.statusNotes`（只记 `main` 下 toast 变化的那几帧，见 `tsp-migration.md` 状态行一节）、文档里的 `omp.toast.status` 节点（`freshToasts`），以及 `statusNoticeRowTexts` 读出的 `omp.notice.info` 行文字（同样经 `freshToasts` 只取新增/变化项，`resetSession` 时重置基准）。`parseToggleToast` 对非开关文字一律返回 `null`，重复读到同一句合并幂等。
- `TaskState.sessionToggles`：`{skillful, extendedContext, computer, advisor, browser, prewalk}`，`null` = 本会话没动过。新进程（任务重启、重开会话）清零。
- **哪些开关写 omp 配置**（`toggleSavedToConfig`，`shared/omp-output/toggles.ts`，按 omp 核心版本判断）：`/browser headless` 始终写 `browser.headless: true`（omp 18.12.6 实测），界面上不标"本会话"、改完重读配置快照。`/extended-context` 在 omp <19.8.15 往 agent 目录 `config.yml` 写 `extendedContext: true`，同样不标"本会话"、改完重读配置快照；omp >=19.8.15 只写会话级 `cfgExtendedContext.override`，不写全局 `extendedContext`，回执带 `for this session`（`"Extended context enabled for this session."`），界面上标"本会话"、会话值与默认不同时显示圆点、切换后不重读全局配置，全局默认仍在设置项 `extendedContext` 修改。`/skillful`、`/computer`、`/advisor` 不写配置，重开会话后回到配置默认值（对话上下文还在）。`/slow` 的状态顺便在同一处记进 `#slowEnabled`（用户自己敲也同步）；`/fast` 的状态从输入框卡片读（`composer-state`）。
- 初始值 = 配置默认值：渲染进程用设置页同一份快照（`omp config list --json`）的 `skillful`、`extendedContext`、`computer.enabled`、`advisor.enabled`、`browser.headless`、`prewalk.enabled` 补"没动过"的开关（`toggleDefaults` / `toggleView`），和默认不同时画圆点；读不到快照时按关显示、不画圆点。不在主进程再起一个 `omp config list`：快照现成、设置页刷新时跟着更新。
- `/computer on`（菜单或斜杠）必须先确认（仓库所有者定，2026-10-21）：确认页在菜单里就地换出，取消不发命令。
- 回话怎么显示（`runToggleCommand`）：菜单和模型选择器里点的，认得出的状态 toast 只更新控件，认不出的原文弹 toast（Prewalk 一行另把回话写在按钮下面）；斜杠命令直接执行的（`/skillful on`、`/browser headless`、`/prewalk`、`/modelpreset switch|clear …`）回话**总是**弹 toast，因为输入框里看不到任何变化，不弹就像没反应。
- `/prewalk` 不带参数直接启用，和终端一致（所有者定，2026-11-12）。

## 代码

- `src/shared/omp-output/toggles.ts`：`parseToggleToast`、`applyToggleObservation`、`freshToasts`、`toggleSavedToConfig`、`toggleDefaults`、`toggleView`、`listModelPresets`、`modelPresetSelection` / `modelPresetChoice`（当前默认预设状态、无预设 / 缺失预设与下拉动作）、`presetNameUsable`（新名字，save）、`presetRefUsable`（已有名字，switch / delete）。纯函数，`test/session-toggles.test.ts`（全部实录原文 + 状态 toast 回放）和 `test/preset-section.test.ts`（PresetSection 的当前状态、无预设和 clear/switch 映射）。
- **`/modelpreset` 名字（omp 18.12.5 实测）**：命令把参数按空白切开、再用单个空格拼回名字，所以 `switch my preset` 成功，名字里的连续空格找不到；`save` 另外校验 `^[a-zA-Z][\w-]*$`，`delete` 同 `switch` 不校验。所以 switch / delete 接受"单个空格隔开的词"，save 只收规范名字。
- `src/shared/omp-output/index.ts`：`TaskCommand` 的 `toggle` / `browserMode` / `prewalk` / `modelPreset` 成员和文本映射。
- `src/main/tasks/tsp-composer-observer.ts`：`#syncToggles`、`#toggles`；`test/task-tsp.test.ts` "会话开关"用 fake-tsp-omp 回放 `fixtures/tsp/status-toggles.jsonl`。
- `src/renderer/src/features/session-toggles/`：`SessionTogglesMenu`、`ToggleRow`、`PresetSection`（ModelPicker 里）、`toggle-slash.ts`（斜杠参数判定，`test/toggle-slash.test.ts`）、`toggle-actions.ts`、`toggle-bus.ts`（斜杠命令请求打开菜单）、`toggles-slash.ts`（命令表里的行）。
- e2e：`test/e2e/session-toggles.e2e.ts`（fake-tsp-omp 回放；`getOmpConfig` 在主进程里被替换成固定的配置默认值）。
- 界面控件：会话开关浮层用 `ui/Switch` / `ui/Segmented` / `ui/Badge`（"本会话"，testid `toggle-<name>-session`）；"电脑操作"确认是 `Popover kind="confirm"`。模型选择器里 Prewalk 一行是三个按钮（启用 / 重来 / 停用：不写"关闭"，免得和对话框"关闭"同字不同义），预设是 `ui/Select`（`model-preset-select`：第一项"无预设"= `/modelpreset clear`，其余预设 = `/modelpreset switch`；当前 `modelPreset` 显示在下面 `model-preset-current`，没有或指向缺失预设都写明；命名保存时换成 `ui/TextField` + 取消 / 保存）。
