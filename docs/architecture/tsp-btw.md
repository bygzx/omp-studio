# TSP 任务的旁路提问（`/btw`）

TSP 任务里旁路提问采用**路线 B**（D2，所有者定 2027-01-02）：omp 原生旁路卡 `omp.btw.aside`（以及旧版 `omp.btw.note*` 便签）不隐藏，直接在对话过程区渲染；studio 的 `BtwPanel`（`features/btw/BtwPanel`）只做**历史列表与发起入口**，主进程 `TspBtw` 以会话旁的磁盘历史为权威数据源，不再镜像驱动 omp 的 `btwHistory` 历史弹窗。

范围：只做 `/btw`。`/tree`、`/fork`、`/goal` 见各自的文档（`session-tree.md`、`conversation.md`「目标模式」）。

## 1. 过程区原生卡与面板入口

- **原生卡不隐藏**：`omp.btw.aside` 及其折叠形态（`omp.btw.aside.folded`）、旧版本 omp 的 `omp.btw.note` / `omp.btw.note.active` / `omp.btw.note.folded` 都不在 `node-blank` 的隐藏名单里，由过程区通用节点渲染器直接画；卡上的折叠/展开、停止等动作经通用 action 分发（`features/tsp/actions.ts`）发给对应节点。原生 aside 卡上的“Follow up in this thread”图标节点的动作是 `btw-reply`（目标为 reply 图标节点 id，如 `main/<x>/head/tools/reply`）。
- **不画 `omp.overlay.btwHistory` 旧弹窗**：studio 接管裸 `/btw` 入口（`studio-slash-table.ts`，`tsp: "studio"`；命令面板“旁路提问（/btw）”或草稿外的任务输入框 `/btw` 斜杠命令打开 `BtwPanel`），`TspBtw` 不再主动发裸 `/btw` 去开 omp 的历史弹窗。
- **直接输入带问题的 `/btw <问题>`**：在任务输入框直接输入 `/btw <问题>` 回车会把文本经 `ev:"send"` 发给 omp，omp 在过程区画出原生 aside 卡，studio 直接渲染（D2 不隐藏原生卡，omp 自有的用户命令回显也按原生节点显示）。
- **`BtwPanel` 内容**：历史话题列表（`data-testid="btw-turn"`，显示问题、答案摘要与状态 `data-status`）、底部发起输入框与发送按钮（`btw-input`、`btw-send`）以及关闭按钮（`btw-close`）；没有新建话题分栏按钮、面板内取消按钮或复制答案按钮。面板数据来自 `useBtwRecords`（主进程推送的 `btw` 事件 + `getBtw` IPC 返回的磁盘记录），`askBtw` / `cancelBtw` / `getBtw` IPC 保留在 `main/ipc/btw-handlers.ts`。
- **高度分配**：主对话 `TspView` 从零基准分配剩余高度，历史内容在内部滚动，不以全部内容高度参与和旁路面板的空间竞争。旁路面板保留高度上限和矮窗口下的收缩，长答案在正文内滚动。

## 2. 共享编辑器目标谓词（B2）

点原生 aside 卡的 Follow up 后，omp 把 dock 里的 composer 卡片切成 `role: "omp.editor.btw"`（卡片内的 `k="editor"` 输入子节点自身没有 `role`，`sendable: true`）；Esc 后恢复 `omp.editor`。

为避免 studio 找不到输入框目标而失联，四处编辑器查找统一使用 `shared/tsp/composer-state.ts` 的 `isComposerEditorRole`：

| 文件 | 函数 |
|---|---|
| `shared/tsp/composer-state.ts` | `findComposerCard`（dock 卡片本身） |
| `shared/tsp/session-tree.ts` | `findComposerEditor`（编辑器节点） |
| `shared/tsp/gate.ts` | `findMessageTarget`（发消息目标） |
| `shared/tsp/secret-paste.ts` | `composerEditorState` |

- `isComposerEditorRole` 接受 `omp.editor`、`omp.editor.btw`、`omp.editor.btw-ask`，明确排除提问/审批门 `omp.editor.ask`（含 `.ask.approval`、`.ask.hidden`）和 `omp.editor.bash`。
- 因此在 `omp.editor.btw` 态下，在 studio 输入框打字回车即可向当前话题追问（`ev:"send"` 到对应输入子节点），主轮消息不会发错目标。本轮默认**不加**“正在回复旁路话题”提示横幅或额外退出按钮（D2 收窄决定，所有者定 2027-01-02）。

## 3. 主进程数据与动作（`main/tasks/tsp-btw.ts` `TspBtw`）

**数据来源**

| 来源 | 用途 | 位置 |
|---|---|---|
| 会话文件旁的 `btw-history/entry-<话题 id>.json` | 权威话题历史（`question/answer/status/createdAt/updatedAt/id/leafId/followUps[]`），含没有进程的任务与恢复的会话 | `main/tsp/btw-history.ts`（只读）+ `parseBtwEntry` |
| 当前 TSP 文档 | 定位原生 aside 卡（`asideRoots`）、`btw-reply` 目标与运行中 spinner，判断本地运行锁与取消目标 | `shared/tsp/btw.ts` 纯函数 |

**镜像与磁盘同步（`reload` / `history`）**

`TspBtw.#records`（`BtwHistoryRecord[]`，推给渲染进程用 `BtwUiEvent`：`record` / `delta` / `records`）每次对齐时直接读 `readBtwHistory(file)` 并按 `createdAt` 降序排列：

- 进程存活（`#processAlive`）时**直接以当次磁盘快照为准**：omp 在磁盘上把 `running` 收尾为 `complete` 后，下一次 `reload` 立即反映为 `complete` 并解除运行锁，不会被旧的 `running` 内存镜像永久盖住。
- 进程退出（`!#processAlive`）或 `reset` 时用 `interruptBtw(sorted, Date.now())` 把磁盘残留的 `running` 标成 `interrupted`（omp 重读历史也是这个口径）。
- 新数组与旧 `#records` 深比较相同则不发事件；读盘失败 `history()` 记 WARN 并返回当前镜像副本，**不为读历史起 omp 进程**。面板打开和每次 `history()` 前都会先 `reload` 对齐磁盘。

**发起与追问 `ask(question, recordId?)`**（在 `#exclusive` 队列执行，发送期间 `#host.setDriving(true)`）

1. 本地校验（进入队列前查一次、队列里 `reload` 后再复查一次，防竞态）：
   - 问题去空白后为空 → reject `btw requires a non-empty question`；
   - 指定了 `recordId` 但磁盘镜像里不存在 → reject `Unknown /btw topic: <id>`（参数错误先于状态锁判断）；
   - `isBtwRunning(this.#records)` 或当前文档里有带 spinner 的未收起 aside（`#hasRunningAside()`）→ reject `BTW_STILL_RUNNING`（`"A /btw question is still running; cancel it first"`）。
2. **新话题**（`recordId === undefined`）：向主 composer 目标发 `ev:"send"`，文本 `/btw <问题>`；随后短轮询磁盘（`ID_POLLS` 次、间隔 `ID_POLL_MS`）找第一问归一化相同且 id 不在发问前集合里的新记录，拿到真 id 立即返回。等不到落盘（如无会话文件或落盘慢）就返回 `live:` 前缀临时 id（`PROVISIONAL_BTW_PREFIX`），**不抛超时错误**——回答在过程区原生 aside 卡上实时显示，面板稍后靠磁盘对齐换到真话题。
3. **追问**（给定 `recordId`）：在当前文档各 live surface 的 `asideRoots` 里，按问题文本匹配（后出现的卡优先）找带 `actions.click === "btw-reply"` 的图标节点；找不到抛 `/btw follow-up is only available on the side-question card (Follow up)`。找到后向该图标节点发 `{ ev: "action", act: "btw-reply" }`，等 composer 卡片 role 变为 `omp.editor.btw` 或 `omp.editor.btw-ask` 且内部出现 `k === "editor"`、`p.sendable === true` 的子节点（超时 `BTW_STEP_TIMEOUT_MS`），对该子节点发 `ev:"send"` 追问文本并返回原 `recordId`。不走旧弹窗的 `select` / `follow-up` / `edit` 按钮链，也没有 8 秒等新弹窗/便签出现的超时。

**取消 `cancel(recordId?)`**（`cancelBtw` IPC；面板当前不画取消按钮，接口供任务层调用）

- 在 live surface 的 aside 根节点里找带 `spinner` 子节点（回答中）的卡，指定 `recordId` 时按问题匹配，向根节点发 `{ ev: "action", act: "btw-stop" }` 并返回 `true`。
- 没有命中的原生 aside 时，若文档里仍有旧版 omp 18 的 `omp.overlay.btwHistory` 弹窗则退回点弹窗 `stop`；都没有则返回 `false`。

**停止主轮**：路线 B 下 studio 不驱动 `btwHistory` 弹窗，`TspRunner.stop()` 直接给主轮发 Esc（`test/task-tsp-btw.test.ts` 锁定顺序：两次提问 `send` 后直接 `ESC`），不再先 `btw-stop` 或 `action close` 弹窗。便签和原生 aside 卡本身不占主轮 Esc。

## 4. 依赖的 omp 约定与兼容解析（omp 升级时先看这里）

- 原生卡 role 与节点：`omp.btw.aside`、折叠行 `omp.btw.aside.folded`、`omp.btw.aside.question`、`omp.btw.aside.answer`、子节点 `spinner`；动作名 `btw-reply`（在 reply 图标节点上）、`btw-stop`、`btw-fold` / `btw-expand`。这些 role 和动作名是 omp 的、不在公开 TSP 规范里，集中放在 `src/shared/tsp/btw.ts`（`isBtwNode`、`asideRoots`、`findBtwNotes`、`findBtwView` 等），omp 改名时这里和测试先红。
- 磁盘 `btw-history/entry-*.json` 的目录与 JSON 形状由 `main/tsp/btw-history.ts` 只读解析（解析不了的文件跳过并记日志，不写回、不删除 omp 文件）。
- `shared/tsp/btw.ts` 仍保留旧 `omp.btw.note*` 便签与 `omp.btwHistory` 弹窗的解析纯函数（`findBtwNotes`、`findBtwView` 等）供历史录制测试和 `cancel` 的 omp 18 弹窗回退使用；主路径不再从弹窗镜像生成实时答案流。

## 5. 没做 / 已知限制

- **不删话题**：omp 没有删除旁路话题的命令或按钮；studio 也不直接删 `btw-history/` 文件。
- 其它进程（如另一个终端里的 omp）在 studio 之外追问同一话题时，面板历史靠下次 `getBtw` / `reload` 读磁盘看到；实时流式增量由过程区的原生 aside 卡直接展示。
- `BtwPanel` 用临时 id（`live:N`）时对应的是磁盘尚未落盘的新话题；磁盘落盘后下一次 `reload` 以磁盘记录替换临时记录展示。
- 卡片若比 `BTW_STEP_TIMEOUT_MS` 更慢才切换到 `omp.editor.btw`，面板发起的追问会 reject `omp did not open the side-question follow-up editor`；用户直接点卡上 Follow up 后自己输入不受这个超时约束。

## 6. 测试

- `test/tsp-btw.test.ts`：`parseBtwEntry`、状态/节点谓词与旧弹窗/便签兼容解析纯函数（`fixtures/tsp/btw.jsonl`、`btw-19.jsonl` 等录制）。
- `test/tsp-btw-driver.test.ts`：`TspBtw` 对回放宿主的提问、本地运行锁与参数校验、临时 id 与磁盘真 id 对齐、磁盘 `running` 更新为 `complete` 后 `reload` 变 `complete` 并解锁、进程退出 `reset` 把磁盘残留 `running` 标 `interrupted`。
- `test/tsp-btw-history.test.ts`：磁盘 `btw-history` 读取。
- `test/tsp-editor-role.test.ts`：共享编辑器谓词四处一致（含 `omp.editor.btw` / `omp.editor.btw-ask` 与排除 `ask*`/`bash`），以及 `fixtures/tsp/btw-19-9.jsonl` 中 `btw-reply` 后 composer 变为 `omp.editor.btw` 仍非 pending、可被找到、aside 不被当成旧便签隐藏。
- `test/task-tsp-btw.test.ts`：任务池 + `TspRunner` + 假 omp 严格回放 `btw-19-9.jsonl` 的路线 B 集成（过程区原生卡显示、面板记录、停止主轮只发 `ESC` 的精确事件顺序）。
- `test/e2e/tsp.e2e.ts`（真实 Electron）：
  - 「旁路提问路线 B(TSP,19.9.2 aside):输入框发起后过程区原生显示 aside 卡,点 Follow up 后用 studio 输入框追问并显示原生结果」：过程区出现原生卡并显示 `pong` → 点卡上 Follow up → 在 studio 输入框发 `Say gamma` → 原生卡显示第二条 `gamma` 答案，假 omp 收到的事件逐字为 `send(/btw …)`、`action(btw-reply)`、`send(Say gamma)`。
  - 「长对话里打开旁路提问和终端：两者都是自己的高度，不被对话区挤扁」：面板高度与溢出约束。
