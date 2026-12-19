# 输入框：斜杠菜单、参数接管、发送方式、输入历史、omp 输入框回填

> 实测 omp **18.12.6**，2026-10-23（`PI_TUI_TSP_RECORD`，临时 `PI_CODING_AGENT_DIR`，`deepseek/deepseek-v4-flash`）。录制：`fixtures/tsp/history-select.jsonl`、`queue-follow-up-esc.jsonl`、`queue-command.jsonl`。`queue-follow-up-esc.jsonl` 里没录下 Esc 键，第 307 行的 `k` 条目是事后补的，放在 omp 中断这一轮、把排队文字写回输入框的那一帧（第 308 行）之前，这样回放时假 omp 收到 Esc 才放这一帧。

## 1. 斜杠菜单的命令表

- 来源：任务目录（`TspRunner.cwd`，含 `/move`、worktree）里的项目 rpc-ui（`main/service/project-omp-instance.ts` 的 `ProjectOmpPool`）的 `get_available_commands`；项目 skill、自定义命令、扩展命令都在里面。草稿页（没有目录）用服务进程。
- **按目录缓存**（`main/service/slash-commands.ts`，单例在 `slash-commands-instance.ts`，第一次用到时才建：启动缓存要等 userData 定下来；存在启动缓存文件里，目录数有上限）：取一次就要起一个完整的 omp（约 600 MB、几秒 CPU，omp 18.13.3），而打开任务、每次敲 `/` 都会来要。目录的输入指纹（studio 版本 + omp 版本 + omp 找命令、skill、扩展、MCP 服务器的那些位置的修改时间与内容摘要，位置清单见 `slashCommandInputs`，取自 `omp://slash-command-internals.md`、`skills.md`、`extension-loading.md`、`marketplace.md`、`mcp-config.md`，omp 18.13.3，没有逐个实测；`input-stamp.ts` 对目录递归列子项并带文件内容摘要，有深度、项数和单文件大小上限）和记下时一样就直接给上次的列表，不起 omp；没记过或指纹变了才现取。空列表不记。测试：`test/slash-command-cache.test.ts`。
- 失效与刷新：已有 skill / 命令文件的内容修改、`.claude/commands` 等目录里嵌套新增或删除都会改变指纹，下一次主动取列表时重取。扩展运行时注册的命令和 MCP 服务器上 prompt 的增减不改任何文件，`~/.claude.json`（Claude Code 一直在写）也不进指纹：这些走显式刷新 `SlashCommandCache.refresh(dir, fetch)`（绕过缓存现取，成功后更新缓存；失败或空列表不覆盖已有的可用缓存）。同一目录同时来的 list / refresh 共用一个在途请求，只起一次 omp。
- 推送：池里的进程在 `spawn` 之后同步挂 `onFrame`（`IdleOmp.onSpawn`，不漏握手期间的帧），收到 `available_commands_update` 就记进缓存，按目录找任务，发 `slashCommands` 事件；渲染进程整份替换。用户敲 `/` 时再主动取一次（`refreshSlashCommands`）：输入没变就给缓存，新建了命令、skill 时指纹变了才现取，不用重启。
- TUI 才有的命令：TSP 任务跑的是 TUI，`/plan` `/vibe` `/loop` `/queue` 等能用，但 rpc-ui 列表只含有 `handle` 的内置命令。`src/shared/omp-tui-commands.ts` 是从 omp 18.12.6 `slash-commands/builtin-*.ts`（只有 `handleTui`、没有 `handle`）整理的表，渲染进程 `slash-commands.ts` 发布列表时合并（`mergeTuiCommands`）。**omp 升级后要重新对一遍。**
- 守卫（`slash-guard.ts`）：只有这张合并表和 studio 接管的命令里都没有的才提示"没有这个命令"。
- 菜单里隐藏会结束或重启 omp 进程的命令（`MENU_HIDDEN_COMMANDS`；依据 omp 18.12.6 `builtin-control.ts`、`builtin-lifecycle.ts`）。只过滤菜单（`slash-match.ts` 的 `matchSlashToken`）；守卫仍认得它们，手敲照常发给 omp。`/new` `/delete` 由 studio 接管，`/clear` 只清上下文，不在此列。
- 正文里的 skill：omp 认空白分隔的 `/skill:<名字>`，不止行首；草稿以别的 `/` 命令或 `!` `$` 开头时不认（据 `omp://skills.md`，omp 19.4.1，未实测）。所以光标前的词以 `/` 开头且前面是空白时菜单也打开，只列 `source: "skill"` 的命令（去掉 `skill:` 的名字也参与前缀匹配，敲 `/rev` 先出 `skill:review…`），补全只换这个词；没有匹配的 skill（比如敲的是路径 `/usr/bin`）时不开。判定在 `slash-match.ts` 的 `slashToken`，菜单状态在 `use-slash-menu.ts`（任务输入框和草稿页共用）。

## 2. 按参数接管（`composer/slash-args.ts`）

| 命令 | 规则 |
|---|---|
| `/model` | 无参数开选择器；`@角色` 开选择器的角色范围；词用选择器同一个 `groupModels` 匹配：唯一（或 id / `provider/id` 全等的唯一一个）直接切换，多个开选择器并填好搜索词，没有交给 omp；`:档位` 后缀同时设思考强度 |
| `/effort` | 档位在 `TaskState.thinkingLevels` 里直接设置，否则交给 omp |
| `/todo` | `start/done/drop/rm/append` 走 `TaskCommand { kind: "todo" }`（返回 omp 的 toast 文字）；无参数开待办板；其余子命令交给 omp |
| `/settings 词` | 打开设置并搜索；`/usage` `/hotkeys` 打开界面（设置页搜索只覆盖 omp 配置项，快捷键页不支持搜索词，参数忽略） |
| `/mcp` `/ssh` `/tools` `/memory` `/changelog` `/plugins` `/marketplace` | 无参数打开设置里对应的页；任务里带参数（`/mcp reauth github`、`/plugins enable x`）交给 omp；草稿页没有 omp，带参数报错、草稿放回输入框 |

`run` 返回 `"omp"` = 原文照常发给 omp（`sendDraft` 里 studio 分支落空后走普通发送）。斜杠菜单里 studio 接管的命令行尾带 ↗（`External` 图标，悬停"由 studio 处理"），和 omp 原生命令区分开。

## 3. 运行中的发送方式

运行中只有停止键（`SendStop.tsx`），发送方式只看键：Enter = 插话（`send`，运行中 omp 把它放进队列，条目标题 `Steering`），Ctrl+Enter = 等这一轮结束再发 = `/queue <文字>`（设置里可对调；`shared/tsp/queue-command.ts`，只在运行中且文字不是 `/` `!` `$` 开头时由 `TspRunner.sendPrompt` 套上）。实测：

- omp 弹 toast `Queued message for when the agent yields`，队列条目标题 `After yield`；这一轮结束后作为一条用户消息发出，多行文字保留。
- 文字像编号清单（`1. a` / `2. b`）时 omp 拆成多条；空 `/queue` 报 usage 错误。
- 图片 / 文件的 `@"路径"` 提及放在 `/queue` 的文字里：是否被 omp 展开**没有实测**。

### 立即处理现有队列

运行中有队列、studio 和 omp 的输入框都是空的时候，Enter 经 `submitQueuedMessages` 向 omp 主输入框发 `action submit`，等同终端版空输入框再按一次 Enter：omp 中断当前轮，把队列交给下一次请求。空 `send` 会被 omp 忽略，所以用 `submit`；队列文字始终由 omp 持有，studio 不取回、不重发。主进程按任务合并连按，提交期间的 `sendPrompt` 等它结束；队列显示撤掉算确认，超时只报错、不重试。提问、审批、全屏面板、聚焦子代理、omp 输入框有字或图片时不提交（`shared/tsp/queue-submit.ts`）。omp 文档没写这个行为，依据是 omp 源码和实测：**18.22.0**（2026-11-16）+ 本地持有 SSE 的假模型，原请求被断开，排队消息在下一次主请求里只出现一次（`test/e2e/queue-submit.e2e.ts`）。

## 4. 输入历史

studio 自己持久化（`userData/input-history.json`，按项目，只存文字，条数和单条长度上限见 `shared/input-history.ts`；`main/tasks/input-history-store.ts`，IPC `getInputHistory` / `recordInputHistory`）。↑ 翻看和 Ctrl+R 浮层（`HistorySearch.tsx`）共用 `mergeEntries(会话里的用户消息, 项目历史)`。Ctrl+R 在 studio 输入框里归 studio（React 的 keydown 先 `preventDefault`，`use-forward-omp-keys` 看 `defaultPrevented` 不转发）；焦点在过程区时仍转发给 omp，omp 自己的 `History` 选择器照常。

### secret 粘贴保护（OMP-7，omp 19.8.0）

- `send` / `edit` 直接提交会绕过 omp 的 secret 检测。文本命中凭据候选（`shared/tsp/secret-paste.ts` 的保守超集，只用于选路，不代替检测）时，`TspRunner.#sendWithSecretProtection` 改走 omp 原生粘贴路径：把文字段按顺序括号粘贴进 omp 输入框（带图片时文字段与图片路径交替），等 omp 自己弹出 `omp.overlay.hook-select` 的 secret 确认框。名字 / 仅本会话 / `Not a secret` 都由 omp 确认框处理（TSP `edit` / `action confirm` / `activate plain` 或键盘）；保护后 editor 的 `decor.richAtom` 有 secret 原子，再用 `action submit` 提交；没有候选的普通文本仍走原 `send` / `edit`。
- `whenBusy=followUp` 的保护路径不走 `/queue <文字>`（omp 19.8.0 的文字队列会丢掉 ephemeral secret），改用 omp 的 follow-up 键（默认 Ctrl+Q）在输入框草稿上排队；实测 secret 占位保留、不复制不丢失。
- omp 确认框没有原生取消键（Esc = 按普通文字）。studio 在 `SecretPasteBar` 提供 `取消发送`（IPC `cancelSecretPaste`）：主进程把确认框按普通文字收起，清空 omp 输入框不提交，抛出 `secret_cancelled`；渲染进程把整份草稿（文字 / 图片 / 文件 / 大段粘贴）放回输入框，不报错误 toast。失败同理恢复草稿。
- `drafts.json` 落盘时（`draft-handlers.ts` / `composer-tokens.ts` 的 `persistedText`）把候选片段换成 `[protected secret]`；`input-history.json` 在发送前同步记占位符，omp 确认保护就保持占位，选 `Not a secret` 时经 `replaceInputHistory` 换回原文（普通文字不显示保护标记）；主进程日志脱敏也走同一候选打码。omp 自己的密钥库（`agent.db` / keychain）不在 studio 管理范围。
- 校验：真实 omp 19.8.0 隔离实测与 Electron e2e 用假凭据、临时 HOME / `PI_CODING_AGENT_DIR` 和本地假 provider 覆盖命名保护、仅本会话、按普通文字、取消恢复、带图片消息与运行中排队；边界见 [tsp-real-omp-probes.md](tsp-real-omp-probes.md) §21.8。

## 5. omp 输入框回填（通用规则）

普通 `send` 从不往 omp 的输入框填字（录制 `queue-command` 里输入框始终为空；唯一例外是上面 secret 保护路径有计划地括号粘贴 / 清空），所以那里出现的任何文字都是 omp 自己放的：Ctrl+R 选中的历史（`history-select`：选择器关闭时整张 `omp.editor` 卡重新 `add`，带着文字）、Esc 中断时退回的排队消息（`queue-follow-up-esc`，`/queue` 条目也一样）、⌥↑ 取回、回溯预填、`/annotate`、`/plan`。`TspRunner.#syncEditorText` 看到非空文字就 `#takeEditorText`（读出来、发 `edit` 清空、等确认）并发 `composerPrefill` 事件，渲染进程 `appendToDraft`。Esc 取回排队消息和 `#exclusive` 里的界面操作（回溯）自己读自己清，期间 `#editorClaims > 0`，通用规则让开，结束后再检查一次。
