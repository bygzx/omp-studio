# TSP 任务:真实 omp 盲区实测

> 除各节另注的,实测日期 2026-10-21;omp **18.12.5**(PATH 上的 omp.exe),omp-studio v0.3.24 的 `out/` 构建,模型 `deepseek/deepseek-v4-flash`。
> 方法:临时 `PI_CODING_AGENT_DIR`(`omp config set modelRoles '{"default":"…"}'`、`startup.setupWizard false`)、临时 git 仓库、`STUDIO_USER_DATA` 隔离;key 从 `.env` 以环境变量传入;`PI_TUI_TSP_RECORD=<文件>` 录 omp 的双向 TSP 消息核对(omp 19.2.1 已删掉这个变量,见 [tsp-migration.md](tsp-migration.md) §1;19.x 下 `.env` 的 key 要经临时 agent 目录里指向 `DEEPSEEK_URL` 的 provider 才认,直接用 401)。
> 这里记 omp 的行为,studio 怎么接见各节给出的代码 / 文档。

## 1. 首次运行:omp 的 5 步引导会出现在第一个任务里

新的(空的)agent 目录里,`startup.setupWizard` 默认 `true`、`setupVersion` 为 0,omp 交互模式启动后在 `main` 里画 `omp.app.setup` 全屏式引导:Sign in(`omp.setup.sign-in`,provider 列表)→ 模型浏览器(`omp.setup.model`)→ 字形(`omp.setup.glyph`)→ 输入框(`omp.setup.composer`)→ 主题(`omp.setup.theme`),每步一个 `omp.select`;**Esc 前进一步**,实测连按 5 次才回到普通输入框。引导期间 studio 的输入框按"omp 面板开着"处理(`screen_open`,tsp-migration.md §10.7),新手第一句话发不出去;没有 key 时第一次发送直接报 `Request failed`。

关掉引导只需 `omp config set startup.setupWizard false`。studio 启动时没设过就设一次(仓库所有者批准,2026-10-21,[omp-boundaries.md](omp-boundaries.md)「`~/.omp`」;做法和"设过"的判断见 [omp-settings.md](omp-settings.md) `startup.setupWizard` 一条)。任务启动(`buildTspLaunch`)先等这个启动默认(有上限,失败/超时照常启动),所以第一个任务就没有引导。两个启动默认依次执行(并发的 `omp config set` 会互相覆盖)。服务进程和项目 rpc-ui 池(`--mode rpc-ui`)不画 TUI 引导,不受影响。

## 2. 键盘

- studio 的输入框是自己的 `<textarea>`,omp 自己的输入框节点(`omp.editor`)不画,所以 omp 的全局快捷键(⌃T、⇧Tab、⌃P、⌥P、⌥⇧P、⌃R、F5、⌥R…)默认到不了 omp。studio 没占用的这些键由 `src/shared/tsp/forward-keys.ts` 转发,见 §17。
- studio 自己有的等价键:`Alt+T` 循环思考强度、`Alt+M` 切模型、`Ctrl+O` 展开过程、`Esc` 停止、`Ctrl+R` 输入历史搜索(`HistorySearch.tsx`)。
- omp 的节点上自带键帽提示:`Retry F5`、`Switch model ⌥P`、`Edit ⌥↑`、`esc Stop` 等;点按钮有效(见 §5、§6)。
- **对话内查找**:没有(⌃F 是侧栏搜索)。

## 3. 输入框前缀

| 输入 | 实测(omp 18.12.5,TSP) |
|---|---|
| `@` | studio 自己的文件补全(`FileMenu`,`features/composer/file-complete.ts`):`@REA` 弹出 `README.md`,Tab 补成 `@README.md `;发给 omp 后由 omp 展开。 |
| `$ print(1)` | 原样发给 omp,omp 当成 eval 执行:节点 `omp.eval` / `omp.tool.eval.input` / `omp.tool.eval.output`。 |
| `!echo x` / `!!echo x` | 原样发给 omp,执行 bash:`omp.bash` / `omp.tool.bash.*`。`!!` 也执行(是否进上下文由 omp 决定,没有逐项核对)。 |
| `#123` | 没有补全;文字原样发给模型。 |

## 4. 计划模式

omp 的计划模式由 ⌥⇧P 切换(§17,studio 转发)。设置 → "Subagents & planning" 页是 omp 配置项,不是模式开关。

## 5. Esc 中断与排队

- 运行中在 studio 输入框 Enter = steer(`send` 事件):实测 omp 对正在跑的 bash 发 "Backgrounded early to handle an incoming message; the command keeps running",steer 的消息立刻作为 `omp.user` 上屏,**不排队**。
- `Ctrl+Enter`("稍后")也是 `send`:omp 把它放进 dock 的 `omp.queue`(`omp.queue.item` title `Steering` + `omp.queue.edit` "Alt+↑ Edit")。studio 没有自己的队列条。
- **排队中按 Esc**:omp 中断本轮("Stopped"),把排队文字还给**它自己的输入框**(录制 `fixtures/tsp/queue-esc.jsonl`:Esc 那一帧同时 `del` 排队区和 `text … append` 输入框)。studio 不画 `omp.editor`,不处理的话这条消息就从界面上消失(B15)。所以 `TspRunner.stop()` 在 Esc 时若 `omp.queue.item` 还在,就等 omp 输入框里出现那段文字(`shared/tsp/queue-restore.ts`),作为 `RestoredQueue.steering` 返回给渲染进程放回 studio 输入框,并用 `edit` 事件清空 omp 的输入框。

## 6. ask 超时倒计时

`ask.timeout`(默认 0 = 关)设为 25 秒实测:ask 对话框底栏左侧有圆环 + 秒数读数(omp 的 `omp.actions` 行里的 `elapsed` 倒计时节点,`age<0`),studio 的 `nodes/motion.tsx` 画出来了。到期 omp **自动选第一项**:工具卡显示 `auto-selected after timeout — not a user choice`,模型继续。到期后 `omp.editor.ask` 被撤掉,任务回到 idle。

## 7. API 错误与自动重试

用 `HTTPS_PROXY=http://127.0.0.1:1` 造连接被拒(`retry.maxRetries=2` / `retry.enabled=false` 缩短时间):

- 每次尝试在 Windows 上约 33 秒才失败。这期间界面只有 `Working…` 和计时,**没有任何"正在重试"提示**。
- 失败后出现 `omp.error` 卡片:"Request failed / Couldn't connect to api.deepseek.com (connection refused)…",三个按钮 `Retry F5` / `Copy error` / `Switch model ⌥P`(节点 id `s.0/actions/retry` 等)。之后 omp 继续下一次尝试,工作行短暂显示 `Retrying · attempt 2 of 2 · esc Cancel`,任务状态全程 `running`。
- 重试预算用完:一条 `Retry budget exhausted after 2 retries: …` 文字,任务回到 idle。
- 点 `Retry` 按钮 → `action retry` 事件:空闲时重新发起请求(实测又失败一轮,出现第二张错误卡,旧卡的按钮仍在);omp 正在自动重试期间点它返回 toast `Nothing to retry`。
- `retry.maxRetries` 默认 10、`retry.maxDelayMs` 300 s,真实使用时一次 5xx 可能转很久且没有任何提示。

## 8. 斜杠命令:/trace /export /handoff /move /wt(/share 没跑)

| 命令 | 实测 |
|---|---|
| `/export` | studio 接管(TSP 走 `omp --export`),弹保存对话框后生成 HTML,toast "Exported …html · Show in folder"。 |
| `/trace` | omp 在对话末尾打一行纯文字 `Trace: http://127.0.0.1:3847/#/traces?s=<会话文件路径,URL 编码>`;`127.0.0.1:3847` 实测返回 200(omp 起了本地 trace 查看器)。studio 画成普通文字,**不是链接**,只能手动复制。 |
| `/handoff` | 执行了,但 omp 返回红字 `Error: Handoff failed: Nothing to hand off (already compacted)`:1 轮和 4 轮会话都是这样,没有拿到成功的交接;是 omp 对这类短会话的判断还是别的原因没有查清。 |
| `/move <目录>` | omp 把会话 cwd 换了("Moved to <目录>"),并发 OSC 7,studio 解析成任务 cwd(tsp-migration.md §7「当前目录」)。 |
| `/wt` | 在 git 仓库里:omp 在 `OMP_WORKTREE_DIR` 下建 `wt-<时间>-<id>` 目录和 `wt/<时间>` 分支,并把会话搬进去;之后模型写的文件落在新 worktree。cwd 由 OSC 7 跟上,但 studio 的 worktree 记录不变,任务行的工作树标记不会出现。先 `/move` 到非仓库目录再 `/wt` 返回 `Worktree creation failed: Not inside a git repository`。 |
| `/share` | 会上传,按要求没跑。 |

## 9. 工作树任务(studio 的开关)

草稿里点工作树胶囊再发第一句话(真实 omp,TSP):omp 的 `worktree add` 在 `OMP_WORKTREE_DIR` 下建 `<id>-<id>` 目录,分支 `studio/<id>`;任务行有工作树标记、分支胶囊显示 `studio/<id>`;模型用 write 工具建的文件在 worktree 里、主仓库 `git status` 干净。

## 10. 重启后恢复

发一句"记住 PINEAPPLE" → `app.quit()`(走 `window/shutdown.ts`)→ 用同一个 `STUDIO_USER_DATA` / agent 目录重启:启动落在新任务草稿页,任务行在侧栏项目分组里;点开 → `--resume` 重放整段对话(带补回的每轮用量行),继续问"秘密词是什么"得到 `PINEAPPLE`。

## 12. 系统通知

`GateNotifier` 的 `Notification.show` 在主进程里打桩后观察(没有看系统通知中心):窗口聚焦时 ask 到来 = 不发;`BrowserWindow.hide()` 后任务跑完 = `{title:"proj dir · <任务标题>", body:"Finished"}`;隐藏时 ask 到来 = `body:"Needs your confirmation: <问题>"`。系统层面的 toast 是否真的出现没有验证。

## 13. Agent Hub 的 Kill

2 个后台子代理(`task` 工具,各 `sleep 120`):进入 Hub(`picker` + tabs `agents`),底栏按钮 Revive / Kill / By parent / Filter / Close / Open transcript 都是真 `<button>`;点 `Kill` 发 `{"ev":"action","id":"w","act":"kill"}`,omp 把子代理的状态改成 `aborted`(tone `error`)。Hub 开着时输入框发送被拦(tsp-migration.md §10.7)。v0.3.24 实测 Hub 详情栏的 "Recent activity" 一行一字(B11)。

## 14. 审批:输入框里写的理由

`tools.approvalMode=always-ask`,模型要跑 `echo gate-test`:审批卡出现,输入框占位符 "Deny and tell omp what to do instead…";输入"Do not run it. Reply with exactly the word: REFUSED-OK"回车 → 工具卡 `Tool call denied by user: bash`,模型回复 `REFUSED-OK`。**拒绝理由送达模型**(B4 在真实 omp 上确认)。

## 15. 图标覆盖率(26 份录制 × `features/tsp/icons.tsx`)

录制里共 108 个不同的图标名(`k:"icon"` 的 `p.name`,加任意节点的 `icon` 属性):35 个有直接画法,54 个靠 `SUBSTITUTE` 换成近似图标,**19 个画不出来**:

- 14 个 `provider:<id>`(模型选择器里的供应商 logo,差距清单 I1)。
- `handoff`、`extension`、`voice`:在 `SUBSTITUTE` 里,但指向的 `forward` / `puzzle` / `wave` 自己也是 `SUBSTITUTE` 的键,而 `resolveIconName` 只查一层(`PATHS[alias]`),所以这三个(外加 `mic`→`wave`)实际不画。
- `ghost`、`omp`:没有映射。
- Nerd Font 私有区字符(录制里 16 种,如状态点和模型选择器的字形)按 tsp-migration.md §8 不画。

## 16. 探针的隔离注意

- 设置 → Usage 读的是**真实** `~/.omp/stats.db`(`PI_CODING_AGENT_DIR` 对它无效,见 `omp-usage.md`),隔离启动要把 `USERPROFILE` / `HOME` 也指到临时目录,否则这一页显示的是真实用量。
- PATH 上第一个 omp 是 Tern 管理的 `…\Tern\omp\bin\omp.exe`(只读使用,没有改它的目录)。

## 17. omp 快捷键转发(B18,实测 omp 18.12.5)

默认键表(`omp.exe` 里 `app.*` 的 `defaultKeys`):`app.thinking.cycle` ⇧Tab、`app.thinking.toggle` ⌃T、`app.model.cycleForward` ⌃P / `cycleBackward` ⌃⇧P、`app.model.selectTemporary` ⌥P、`app.model.select` ⌥M、`app.plan.toggle` ⌥⇧P、`app.history.search` ⌃R、`app.retry` F5 / ⌥R、`app.message.dequeue` ⌥↑ / ⇧↑、`app.tools.expand` ⌃O、`app.tools.toggleVisibility` ⌃⇧O、`app.agents.hub` ⌥A、`app.editor.external` ⌃G、`app.live.toggle` ⌃L。

方法:真实 omp(PATH)+ 临时 `PI_CODING_AGENT_DIR`(`config.yml` 写 `modelRoles.default` = `.env` 的 `STUDIO_TEST_MODEL`、`startup.setupWizard: false`)+ `PI_TUI_TSP_RECORD`,任务发 `Reply with exactly: ok` 跑完后,用 `studio.sendTspKeys` 把 `encodeKey` 编出的字节写给 omp(同一条路径),看 omp 回的帧:

| 键 → 字节 | omp 的反应 |
|---|---|
| ⇧Tab `ESC [ Z` | `set 3.bar/model/effort`,标题 `Thinking effort: max  ⇧⇥`(循环思考强度) |
| ⌃T `0x14` | 对话里的思考块被删,toast `Thinking blocks: hidden` |
| ⌃P `0x10` / ⌃⇧P `ESC [112;6u` | toast `Only one role model available`(只配了一个角色模型) |
| ⌥⇧P `ESC P` | `omp.composer.fact` "Plan" 徽标 + toast;再按一次 `Plan (paused)` |
| ⌃R `0x12` | `History` 选择器(`picker`,条目 = 本任务发过的提示) |
| ⌥P `ESC p` | `Switch model` 选择器("Session-only switch — role models stay unchanged") |
| F5 `ESC [15~` / ⌥R `ESC r` | toast `Nothing to retry`(没有失败的回合;有错误卡时才真的重试) |

结论:这些键的编码 omp 都认。转发规则见 `src/shared/tsp/forward-keys.ts`(白名单 = omp 的全局键里 studio 没占用的 + 文档里 `kbd` 节点的键,studio 自己的键优先)。

## 18. 审批卡的选项列表：点一下就提交（实测 omp 18.12.6，2026-10-22，`deepseek/deepseek-v4-flash`，临时 agent 目录，`tools.approvalMode=always-ask`）

studio 不画审批卡底栏的 Deny / Approve 按钮（和选项列表重复，spec §4.17），鼠标批准 / 拒绝只剩点选项，所以实测选项列表的事件。门的结构固定：list `<G>.choices`，item `<G>.choices/once|session|deny`（`<G>` 每次不同）。

- `{ev:"activate", sf, id:"<G>.choices", item:"<G>.choices/once"}`：门消失，工具卡 `done`，命令执行。
- 同上 item `deny`：门消失，工具卡 `error`，输出 `Tool call denied by user: bash`，命令没跑。
- 同上 item `session`：命令执行，同一进程里第二次 bash 不再出门。
- **`select` 本身就提交**：只发 `select` 不跟 `activate`，结果和 activate 那一项一样（deny 两次、once、session 各验证过）；没观察到"只高亮不提交"的中间状态。`select` 和 `activate` 背靠背发，结果只算一次。
- 所以 `List.tsx` 点未选中项发 `select`、点已选中项发 `activate`，在审批卡里都是单击即提交该项，和 omp 自己的按钮一样没有二次确认。

## 19. 工具结果哪些是流式的（实测 omp 18.12.6，2026-10-23，`deepseek/deepseek-v4-flash`，Tern 0.9.5 和 studio v0.4.2 各跑一遍，`PI_TUI_TSP_RECORD` 录制）

omp 给 Tern 和 studio 发的帧一样；studio 的 DOM 在每帧后几十毫秒内跟上，没有找到延后或攒批的地方（批次规则见 `tsp-migration.md` §7"批次"）。

- 流式：模型调用的 bash（`omp.tool.bash.output` 逐行 `text append`）、eval（每次输出一条 append）、write（`code` 节点分块 append，头上 `meta` 的行数跟着变）、edit（`hunks` 整块 `set`）、思考和回答正文（md `text append`，结束时 `stream:null`）、task 的参数。
- 一次给全：web_search（pending 之后一帧带上回答和来源）、read 的结果、用户在输入框打的 `!命令`（`omp.bash`，结束时一帧带全部输出）、子代理运行期间（task / wait 卡片只有计时在走）。这些在 Tern 里也是一下子出来。
- 一轮结束时 omp 会把 bash 卡片 `del` 后重新 `add`，新卡片带完整输出。

## 20. Tern 隔离实例

调研 Tern 里 omp 的表现时，另起一套隔离的 Tern（独立配置目录、daemon、pipe、网页服务），不连仓库所有者正在用的那个：用 `tern web serve` 连默认 daemon 点界面，会在他正在用的 Tern 里开出文件块和报错框。

做法：`TERN_CONFIG_DIR`、`TERN_DAEMON_SOCKET`（自定 pipe）、`PI_CODING_AGENT_DIR` 都指到临时目录（写成命令前缀，不 `export`），`tern serve --control <端口> --out <目录>` 无窗口起一份，`tern ctl --control <端口> shot <名>` 出 PNG + 布局 JSON（JSON 里有元素的类名、尺寸、颜色，比看图准）。`ctl run` 只收一个词：多词的提示写进场景文件、整句加双引号（`run "…"`），用 `tern ctl --file` 发；提示里别再有引号。连拍放进后台脚本，别在一个 eval 单元里循环 sleep（单元超时会把内核整个杀掉）。用完 `tern close` 关掉。

## 21. omp 19.8.0 真实探针与 fixture 基线（2026-12-18）

> 实测版本：`omp --version` = `omp/19.8.0`（PATH 上官方二进制，只读使用，未改 PATH 或已安装 omp）。全部在隔离的 `HOME` / `USERPROFILE` / `PI_CODING_AGENT_DIR` 下运行；模型请求走本地假 OpenAI 兼容服务，不调用真实模型、真实账号或真实 `~/.omp`。
> 录制器：`node scripts/record-omp-tsp.ts`（`--out=<目录>`、`--only=<场景>`、`--keep-temp`）。它复用 `TspSession` 扮演 Tern 终端，拦截 pty 双向流：`out` 只留可回放的 `o/f/x/b`、`q blobs` 和 `7501;state=` OSC，`in` 只留用户事件（`send`/`action`/`select`/`edit` 等）和按键 `k`，过滤 ack、hello 回复和 error；临时目录规范成 `/tmp/omp-probe-19-8`，假凭据规范成固定 `sk-fake-probe-19-8-…`，blob 的 base64 与 sha256 id 原样保留。所有退出路径都 `TspSession.close()` 关进程树，再从隔离 home 的 omp 日志找到这次起的 `__omp_worker_daemon`，等它空闲退出（5 秒仍未退就结束它），最后删临时目录。
> 生成的 6 份基线（均由 19.8.0 录制，回放测试 `test/tsp-probe-fixtures.test.ts`）：`fixtures/tsp/approval-19-8.jsonl`、`jobs-19-8.jsonl`、`modes-19-8.jsonl`、`secret-19-8.jsonl`、`rich-text-19-8.jsonl`、`markdown-blocks-19-8.jsonl`。

### 21.1 交互式 `$ eval` 不能替代审批/后台作业探针

在 `tools.approvalMode: always-ask` 下用 TSP `send` 发 `$ print(1)`：omp 直接以 `omp.eval` 工具卡执行（`omp.tool.eval.input` / `omp.tool.eval.output`），**不出现 `omp.approval`，也不产生后台作业**。因此审批与作业场景改用本地假 provider 返回脚本化的 `bash` tool call（仍不连真实模型/账号）；其余场景（模式、secret 粘贴、RichText 输入）不需要模型响应。

### 21.2 审批（`fixtures/tsp/approval-19-8.jsonl`）

- 审批在 **dock 的 `omp.dock.dialog`** 里，卡片 `omp.approval`（`gap:md`）；不再是旧版 `omp.editor.ask.approval`。
- 卡内：`omp.approval.term` → `omp.approval.bar`（`omp.approval.icon` `tool.bash`、`omp.approval.title` 文字是工具名 `bash`）、`omp.approval.code` → `omp.approval.details` → `omp.approval.cmd`（`$` + `omp.approval.shell`，本次是 bash 命令的 shell 可视化）与 `omp.approval.choices`（`omp.approval.choice`，这里是 `session` 作用域）；底栏 `omp.actions` 里是 `omp.btn` **button**：`Deny`（`actions.click:"deny"`，keys `["escape"]`）和 `Approve`（`actions.click:"approve"`，keys `["ctrl","enter"]`，`variant:"primary"`）。
- 本次 bash 调用没有 `Details/Show all` 展开按钮（原生审批卡直接展示详情），也没有旧版 `omp.approval.option`；`omp.approval.hint` 在底栏提示输入框草稿可写拒绝理由。
- 审批打开后约 500ms 内的批准会被忽略（`APPROVE_ARM_MS`）；发送 `action approve`（指向 approve 按钮节点）后卡消失，工具执行，下一轮 assistant 文本为 `APPROVED-OK`。

### 21.3 后台作业与 `/jobs`（`fixtures/tsp/jobs-19-8.jsonl`）

- 19.8.0 原生 TSP 的 `/jobs` 弹窗根是 **`omp.overlay.jobs`**（`modal:true`、`aria:"Background jobs"`），里面 `omp.jobs.bar` → `omp.jobs.tabs`（**tabs**），下面是 `omp.jobs.detail`。**`omp.jobs.sheet` 只是终端渲染的 `term.role`**，native TSP 在发送前把 `term` 属性剥掉，所以 wire 帧里没有 `omp.jobs.sheet`（旧文档把它当成 TSP role 是误记）；fixture 里按实际帧断言 `omp.overlay.jobs` + `omp.jobs.tabs`。
- `omp.jobs.tabs` 的 `items`：每个作业一个 tab，`id` 是可读的 bash 作业 id（从命令生成，如 `sleep-2` / `sleep-3`，不是 `bg_N`），带 `icon:"bash"`、`label`（命令）、`badge`（时长）、`tone`（`pending` / `success` / `error` / `muted`）、`aria`/`title`（`Running` / `Done` 等）和 `close` 提示。`omp.jobs.detail` 里有 `omp.jobs.facts`（Directory、Exit code 等）、`omp.jobs.run` → `omp.jobs.command`、`omp.jobs.out` → `omp.jobs.source`/`omp.jobs.label`/`omp.jobs.stream`/`omp.jobs.follow` 或 `omp.jobs.nooutput`/`omp.jobs.output`。
- 创建持续运行的后台 bash：命令以 `&` 留下存活的 shell job（本录制用 `sleep 30 & echo started`，立即返回并登记作业）；`timeout:0` 只是不设截止时间，前台等待窗口仍是 60s，不会立刻后台化；`timeout` 为正数时会在超时前 1s 自动转后台，随后约 1s 内被该 deadline 结束。作业完成后交互式会话会被唤醒一轮，对话里出现 `omp.fleet.receipt` 并请求一次模型（录制里第二次 assistant 文本为 `PROBE-OK`）。
- 录制结果：打开弹窗时同时列出运行中的 `sleep 30`（`tone:pending`，`Running`）和已完成的 `sleep 2`（`tone:success`，`Done`，`Exit code 0`）；`select` 已完成 tab（`id:"sleep-3"`）后 `active` 切换，详情变为已完成作业。HUD 在运行中有 `omp.hud.jobs` / `omp.hud.job`，全部结束后消失。
- studio 侧（`test/e2e/jobs.e2e.ts`）：hello 声明终端 feature `jobs` 后，真实 omp 19.8 在运行中下发 dock 的 `omp.hud.jobs` → `omp.hud.job`（`p.ref` = 可读 id，如 `sleep-1`；name 的 `title` = 命令；time 的 `age` = 已运行毫秒）；studio 用这些行驱动自己的作业药丸（悬停卡片显示命令）并隐藏原生重复行（缩略终端的 `console.*` 行保留）。点药丸发 `jobs.open=<id>` 打开 `omp.overlay.jobs` 的 tabs；点运行中 tab 的 × 发 `close-tab`、`/jobs kill <id>` 发 `jobs.cancel=<id>`，都只取消对应作业；全部取消后药丸消失。未声明 `jobs`（旧版 omp 或未协商）时回退 `omp.hud.seg` 的逐作业行 / 第一行总数。

### 21.4 模式与 persistent（`fixtures/tsp/modes-19-8.jsonl`）

- `/precise` 通过 `send` 发出后，`omp.composer.extras` 下出现 `omp.composer.fact`（`seg`，`spans:[{t:"Precise",s:"accent"}]`、`icon:"precise"`），再发一次 `/precise` 后该节点被 `del`；没有 toast。
- 隔离真实 omp 19.8 另测（`composer.bar: [path, git, cost]`，去掉 `mode`）：`/precise` 成功时文档没有新的 `f` 帧、也没有 toast；`/precise` 在 plan 模式下、`/plan` 在 precise 模式下各写一条 `row role=omp.notice.warning`（文字 `Exit plan mode first.` / `Exit precise mode first.`），`/goal` 在 precise 模式下写 `Exit precise mode first.`。会话文件仍追加 `mode_change`（`plan` / `vibe` / `precise` / `none`；goal 为 `goal` / `goal_paused` / `none`；loop / prewalk 不落盘），新会话在第一条助手消息前不写文件。
- `persistent` 思考档位：通用自定义 `openai-completions` 模型即使 `thinking.efforts` 写了 `persistent`，也会被模型构建过滤成普通档位（本次默认值被夹到 `off`）。要得到真实 `persistent`，需用 `openai-codex-responses` 模型并走 openai-codex 的 persistent 映射（本录制用 `openai-codex/gpt-6.3-astra`，配置里覆盖 `baseUrl` 到本地假服务，不发模型请求）。
- `statusLine.compactThinkingLevel: false` 时，输入框模型条不再把档位画在 `omp.composer.model` 里，而是单独一行 `omp.composer.effort`（`title:"Thinking effort: persistent  ⇧⇥"`，`actions.click:"thinking.cycle"`），其唯一子节点是 `effort`（`p.level:"persistent"`，`p.levels:["off","auto","low","medium","high","xhigh","max","persistent"]`）；`persistent` 时没有文字子节点（不渲染 `level` 文本），只有 glyph。compact 默认 `true` 时档位是 `omp.composer.model` 里的 `omp.composer.model.effort`。

### 21.5 secret 粘贴确认（`fixtures/tsp/secret-19-8.jsonl`）

- 往输入框发括号粘贴（`\x1b[200~…\x1b[201~`）一段凭证形状文本，omp 不直接插入，而是弹出 dock 对话框 `omp.dock.dialog` → `omp.overlay.hook-select`：`omp.secret-paste.line`（`omp.hook-select.title` = `Secret detected`；`omp.secret-paste.value` 只显示首尾字符 + 噪声 censored 段；`omp.secret-paste.facts` = `Credential · 51 chars`）、`omp.hook-select.field`（input 占位 `ephemeral`）、`omp.hook-select.options`（`Not a secret`）和 `omp.actions` 的 `confirm` 按钮。
- 直接按 `\r`（名称为空）选择仅本次会话保护：对话框关闭，出现 `omp.notice.info` 文本 `Protected as ephemeral #1 (this session only)`，输入框 editor 的 `p.decor` 留下原子 `{from:0,to:4,s:"warning strong",atom:true,richAtom:{type:"secret",id,n:1,ephemeral:true}}`，文本是锁图标 + `#1`。出站帧里没有明文凭据（只有首部片段 `sk-fake-`）。
- 这条保护只在 omp 自己的编辑器粘贴路径触发；studio 纯文字 `send` 和带图 `edit` 路径绕过检测的问题仍需在后续任务修复并验证。

### 21.6 RichText 范围 mark 与重复引用（`fixtures/tsp/rich-text-19-8.jsonl`）

- 括号粘贴图片路径后，omp 先发 `b` blob（真实 sha256 id = 图片字节 sha256，`mime:image/webp`）并查询 `q blobs`；输入框出现 `omp.composer.chip`（`kind:image`、`head` 图标 + `#1`）与 `image` 子节点（`p.blob` 同一 id）。
- 在图片 atom 后面用 `edit` 追加字面量 ` #1  #1` 再 `action submit`，用户消息 `omp.user` 的 md 节点 `text` 为 ` #1   #1  #1`；`p.marks` 只有一条 `{t:" #1",from:0,to:4,s:"accent strong",fg:"#ffb366",href:"file:///tmp/omp-probe-19-8/work/probe.png",hovercard:{…image blob…}}`。重复的字面量只出现在正文，不会生成第二条 mark；范围是原始 Markdown 的 UTF-16 `from/to`，不是按字面量找第一次出现。studio 必须消费 `from/to`（以及 `fg`/`href`/`hovercard`/`expansion`），否则重复引用会标错。
- 图片粘贴的括号按键路径在 fixture 的 `in k` 里（路径规范成 `/tmp/omp-probe-19-8/work/probe.png`）；`edit` 的 `len` 是**编辑前**长度（5），`from/to` 是追加点，和 studio `appendEditorEvent` 一致。

### 21.7 边界与未验证

- 这 6 份 fixture 全部来自 omp 19.8.0，**不含 `/reload`**；19.7.0 的 `/reload-plugins` 与 19.8.0 的 `/reload keep` 的差异只作版本说明，没有混进同一份基线。
- 未用真实模型验证：审批的 Ctrl+Enter / Ctrl+O 展开 / 带草稿拒绝、真实模型流式工具调用与多轮重试、真实 secret 落盘/草稿/历史路径、`/jobs` 取消和关闭 tab 后的真实状态、`compactThinkingLevel:true`（默认）下 persistent 的模型胶囊、`modelpreset` 合并语义、非 Codex 模型的 persistent 回退。
- 未在 Windows ConPTY 上复测；本次录制环境为 macOS。回放单测只跑 `fake-tsp-omp`，真实 omp 探针仍需在改动相关行为时重跑 `node scripts/record-omp-tsp.ts` 并核对差异。

### 21.8 secret 粘贴保护接入探针（omp 19.8.0，2026-12-18，OMP-7）

在隔离 `HOME` / `USERPROFILE` / `PI_CODING_AGENT_DIR` + 本地假 OpenAI 兼容服务下，用真实 omp 19.8.0 的 TSP 会话验证（脚本只用作临时探针，不进仓库；可复现的单测见 `test/tsp-secret-paste.test.ts`）：

- **触发路径**：`send`（`ev:"send"`）和 `edit`（`ev:"edit"`）都不经过 omp 的 secret 检测；只有写入伪终端的**括号粘贴按键**（`\x1b[200~…\x1b[201~`）触发 `input-controller.ts` 的 `#handleComposerTextPaste` / `#namePastedSecrets`。纯文字 send 和带图片的文字段只要命中凭据形状，都必须改走“粘贴进 omp 输入框 → 等确认 → `action submit`（或 follow-up 键）提交”。
- **确认框响应**（全部发 TSP 事件，不依赖键盘布局 / 焦点）：`omp.overlay.hook-select` 里的 `action confirm`（`omp.btn`，`actions.click:"confirm"`）空名称 = 仅本会话保护（`omp.notice.info` `Protected as ephemeral #n (this session only)`）；先对 `omp.hook-select.field` 的 `input` 发 `edit` 填名字再 `action confirm` = 保存并激活命名 secret；对 `omp.hook-select.options` 的列表节点发 `activate`（item = `/plain`，显示 `Not a secret`）或写 Esc 键 = 按普通文字。
- **没有原生“取消”**：omp 确认框的 Esc / Ctrl+C 是“按普通文字”，不是取消。studio 的取消由主进程把仍开着的确认框用 Esc 收起，等文字插入后发 `edit` 清空输入框、不提交；渲染进程按 `secret_cancelled` 恢复草稿和附件。这与用户选 `Not a secret`（会提交普通文字）是两条不同路径。
- **RichText / 提交**：选择保护后输入框 editor 的 `p.decor` 留下 `richAtom:{type:"secret",id,n,ephemeral}`，提交后模型看到 `$$SECn$$` 占位（命名 secret 还带 `<SEC id="1" name="…"/>`），ephemeral / named 的会话文件与出站帧都不含明文；选 `Not a secret` 时 `decor` 无 secret atom、模型收到原文。带图片时先粘贴图片路径挂上 `omp.composer.chip`，再粘贴文字段触发 secret 确认，确认后编辑器同时有图片 chip 和 secret atom，`action submit` 两者一起提交；`omp.user` 保留图片和占位。
- **运行中排队**：`whenBusy=followUp` 的 `/queue <文字>` 文字路径会把 ephemeral secret 原子变成空字符串（模型收到 `Use  queued`，secret 丢失），命名 secret 则可保留 `$$SECn$$`。保护路径改用 omp 自己的 follow-up 键（默认 `app.message.followUp` = Ctrl+Q，`\x11`）提交，实测在流式一轮中把带 secret atom 的消息排进 `omp.queue.item`，本轮结束后模型收到 `$$SEC1$$` 占位，不丢也不复制。
- **studio 路由**：`src/shared/tsp/secret-paste.ts` 的 `secretCandidateSpans` / `mayContainSecret` 是 omp 19.8.0 `secrets/detect.ts` + `secrets/patterns.ts` + `pi-ai` `SENSITIVE_TOKEN_RE` 的保守超集（只用于选路和落盘打码，不代替 omp 的确认）；没有候选的普通文本继续走原来的 `send` / `edit`，既有录制的协议不变。命中候选后 `TspRunner.#sendWithSecretProtection` 负责粘贴、等待 / 取消、提交，返回 `{protected}`；`drafts.json` / `input-history.json` / 日志在保护时把候选片段落成 `[protected secret]`，按普通文字时历史记录仍为原文且不显示保护标记。
- **验证边界**：真实 omp 6 个场景（命名 / ephemeral / 普通文字 / 取消 / 图片 + secret / 运行中 followUp）与 Electron e2e（命名 / ephemeral / 普通文字 / 取消）都用假凭据和隔离目录通过；未用真实模型/真实账号，未在 Windows ConPTY 复测。运行中排队时如果用户把 `app.message.followUp` 改绑到非 Ctrl+Q 键，保护路径的 Ctrl+Q 不会命中该自定义键（普通路径仍走 `/queue`）。超大粘贴折叠成 paste chip 时 secret atom 嵌在 paste content 里，studio 只检查 decor 判定“已保护”，落盘打码按候选规则处理。

### 21.9 Goal 预算 / 暂停继续 / 放弃回归探针（omp 19.8.0，2026-12-18，OMP-17）

在隔离 `HOME` / `USERPROFILE` / `PI_CODING_AGENT_DIR` + 本地假 OpenAI 兼容服务（临时脚本，用完删除）下，用真实 omp 19.8.0 的 TSP 会话驱动生产 `TspCommands` + `TspGoalTracker`（假 provider 返回固定 usage 5 tokens；临时配置 `goal.continuationModes: []` 关掉自动继续）：

- **预算成功**：`/goal budget 5000` / `off` 在 19.8 native TSP 是 `row role=omp.notice.info`（`Goal budget set to 5000.` / `Goal budget cleared.`），不是 toast；等这个回执后从事实行回读成功（预算 5000 / 无预算，`tokensUsed` 5，~21ms）。`/goal budget 1` 在已用 5 token 时把事实行变成 `icon:"warning"`、`status:"budget-limited"`；再设 5000 恢复 `active`，事实行回到 `Goal 5/5K`（~21ms）。
- **暂停 / 继续**：`/goal pause` / `resume` 在 native TSP **没有 toast/notice**（`feedback.state` 回执被隐藏），只有事实行图标 / tone 变化（`pause` + warning ↔ `goal`）；以 `TspGoalTracker` 实际状态变化确认，~21ms，不再等 toast 5 秒超时。
- **放弃确认**：`/goal drop` 在 19.8 弹 dock 的 `omp.dock.dialog` → `omp.overlay.hook-confirm`：标题 `omp.hook-select.title` = `Drop goal?`，按钮是 `button role=omp.btn`，`Yes` 的 `actions.click` = `pick:0`、`No` = `pick:1`（children 顺序是 No 在前）。对按钮发 `{ev:"action", id:<按钮节点>, act:"pick:0"}` 后确认框撤掉、事实行消失、无 `Goal dropped.` toast；发 `pick:1`（No）只关确认框，目标保留。生产 `TspCommands.goal("drop")` 走 Yes 分支 43ms 完成，结束后 `omp.overlay.hook-confirm` 和 `omp.dock.dialog` 均为 0。
- **拒绝 / 错误路径原文**：暂停时改预算 `Resume the goal before adjusting the budget.`；无目标时 `No active goal to pause.` / `No paused goal to resume.` / `No goal to drop.` / `No active goal.`；已有目标再创建是 `omp.notice.info` `Goal mode is already active. Use /goal to manage it, or /goal drop to start over.`；直接对 omp 发 `/goal budget 0` 得到 `omp.notice.error` `Goal budget must be a positive integer or \`off\`.`。另实测 omp 的 `parseInt` 把 `/goal budget 12abc` 接受为 12，studio 本地严格校验必须保留（扩展不合法预算在本机先拒绝）。
- **验证边界**：以上 33 项断言在真实 omp 19.8.0 上全部通过（无超时、无确认框残留）；使用假 provider 不调用真实模型 / 账号，未在 Windows ConPTY / Electron e2e 复测（本轮按所有者要求未 build / Playwright）。旧 18.12.5 结构（toast + layer picker）由 `fixtures/tsp/goal-*.jsonl` 回放单测继续覆盖。

### 21.10 Markdown 富文本块与位置引用（`fixtures/tsp/markdown-blocks-19-8.jsonl`，OMP-11）

- **来源与版本**：`node scripts/record-omp-tsp.ts --only=markdown-blocks-19-8` 在隔离 `HOME` / `USERPROFILE` / `PI_CODING_AGENT_DIR` 下用 `omp/19.8.0` 录制；模型回复由本地假 OpenAI 兼容 provider 按固定队列返回（不调用真实模型 / 账号 / 真实 `~/.omp`），脚本在临时工作目录放 `src/demo.ts` 与 `README.md`，发送 `Review src/demo.ts and summarize with rich markdown blocks.`，记录真实 `omp.assistant` 节点的 md 原文。
- **fixture 内容**：助手 md 原文包含 `:::warning`、`:::details`、`:::tabs`/`:::tab`、`:::columns`/`:::column`、`:::cards`/`:::card`、`:::steps`、`:::stats`、`:::tree`、`[INFERENCE]`，以及 `src/demo.ts:3:2` 和 `src/demo.ts:4-5` 位置引用；临时路径规范为 `/tmp/omp-probe-19-8`，无私人路径或凭据。
- **测试**：`test/markdown-real-fixture.test.ts` 从该 fixture 取 `omp.assistant` 的 md 原文，经 `parseBlocks`/`blockTokens` 与 `renderMarkdown` 验证全部富文本块类型、步骤状态、统计差值、树目录、标签和位置 chip；`test/tsp-probe-fixtures.test.ts` 把它纳入通用路径/凭据检查与 `fake-tsp-omp` 回放。`test/markdown-blocks.test.ts` 与 `test/e2e/markdown-blocks.e2e.ts` 仍用于块内交互；e2e 基座为真实 `rich-text-19-8` 回放帧，末尾追加的 md 帧仍是明确合成的协议 fixture，不冒充真实 omp 回答。
- **边界**：真实 fixture 覆盖真实 19.8 助手 md 帧经过现有解析/渲染管线；未用真实模型验证回答风格差异，未在 Windows ConPTY 复测。
