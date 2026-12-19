# omp-studio 改进建议

## 原始诉求

> /Users/huangbinfeng/work/workspace_other/oh-my-pi 这个 omp 的源码，然后/Users/huangbinfeng/work/workspace_other/omp-studio-DawnJson 是桌面端，桌面端的作者很久没更新过了，结合当前 omp 的源码看一下桌面端有什么可以改进的吗

分析日期：2026-12-17。对比对象：

- omp：当前源码（v19.7.0 + 2026-12-16 未发布提交）
- omp-studio：v0.13.1（协议类型停在 omp v19.2.1）

以下按“当前 omp 源码对照 omp-studio 源码”整理，未改任何文件；标“需实测”处未在真实 omp 上复现 UI。

## 优先修的兼容性问题

| 优先级 | 问题 | 证据 |
|---|---|---|
| P0 | `/jobs` 弹窗结构已换，桌面端解析不到作业列表 | omp v19.7.0 `jobs-panel.tsx` 改为 `omp.jobs.sheet / bar / tabs`，不再有 `omp.jobs.master`；桌面 `src/shared/tsp/jobs.ts:25` 仍只认 `omp.jobs.master`，`tsp.css:3255+`、`test/e2e/tsp.e2e.ts:2714+` 也按旧结构 |
| P0 | omp 19.6 新增 `/precise` 模式，桌面端不认识 | omp `ui/status/segments.ts:361` 会发 `Precise`；桌面 `src/shared/tsp/composer-facts.ts:127` 的 `parseModeText` 没有 `Precise`，模式胶囊会消失，`ModeSection` / `TaskCommand` 也没有该模式 |
| P0 | 持久思考档位 `persistent` 被过滤掉 | omp 19.6 起 `Effort` 含 `persistent`（wire 类型、catalog Codex 模型）；桌面 `src/shared/ui/new-task-default.ts:7-10` 的 `effortOrder` / `levelOrder`、`src/shared/i18n/*/thinking.ts`、`thinking-levels.ts` 都没有它，`toTaskThinkingLevel` 也会返回 `null` |
| P0 | 模型预设语义在 19.6.1 变了 | omp 19.6.1 起 `/modelpreset switch` 设置 `modelPreset`，新会话由预设覆盖 `modelRoles`；桌面 `src/main/omp-config/model-defaults.ts:29` 仍只读 `modelRoles.default` / `defaultThinkingLevel`，新任务默认模型可能显示错；`MODEL_PRESET_OPS` / `PresetSection.tsx` 也不支持 `/modelpreset clear` 和“无预设” |
| P0 | omp HEAD 移除 `/reload-plugins` | omp 12-16 提交 b9a42ecc 把 `/refresh` 改为 `/reload`、`/reload-plugins` 改为 `/reload keep`；桌面 `src/shared/omp-output/index.ts:212` 仍发 `/reload-plugins`，`plugins-slash.ts` 仍接管旧命令。19.7.0 及之前还能用，下一版起会失效，需要按可用命令/版本回退 |
| P0 | 协议同步脚本升级到 19.7 会直接失败 | `packages/wire/src/tsp.ts` 19.7 起 `import ... from "./rich-text"` 且 `export * from "./rich-text"`；桌面 `scripts/update-omp-wire.ts` 只拷 tsp/shell-viz/shell-trace，未拷贝 `rich-text.ts`，也未改写 `export ... from`，未解析 import 检查会报错 |

## 协议/渲染能力补齐

1. **升级 wire 到 v19.7.0**
   - `src/shared/tsp/tsp.generated.ts`、`src/shared/omp-wire/rpc-wire.generated.ts` 文件头都写着 v19.2.1。
   - 升级后先处理：
     - 修 `scripts/update-omp-wire.ts`，加入 `packages/wire/src/rich-text.ts`，并改写 `export ... from "./rich-text"`。
     - `src/main/tsp/tsp-session.ts:78` 的 `UNSUPPORTED_KINDS` 要先加入新种类 `attachment`、`el`，否则升级类型后 `TSP_KINDS` 会自动在 hello 里声明它们，omp 会改发新节点，而桌面端只有纯文本兜底（`nodes/fallback.tsx`）。
   - `src/main/tsp/tsp-session.ts:65` 目前也没有声明 `styles` / `live-audio`。

2. **RichText mark 与 `$$IMG1$$` 引用**
   - omp 19.4+ 的 `md.marks` / spans 是带 UTF-16 范围的 `TspSpan`（`from` / `to`、`fg`、`hovercard`、`expansion`、`status`），回复里的附件/粘贴/模型引用在 `richTextToMarkdownView` 中按范围标记。
   - 桌面 `src/renderer/src/features/tsp/span-tokens.ts:125` 的 `mdMarks` 只看字面 `t`，再由 `src/renderer/src/markdown/marks.ts` 做首次/逐次字面匹配：
     - 重复的 `#1`、粘贴标签、同名 mention 会标错位置；
     - `fg` 颜色、`hovercard` 预览、`expansion` 展开全部丢失。
   - 建议：`TextMark` 支持 `from/to`（缺失时回退字面匹配），并给 mark 增加 `fg` / hovercard / expansion 的处理；补一份 19.7 回复 fixture。

3. **`attachment` / `el` / swipe 交互**
   - `attachment` 是 omp 19.7 的文件 chip（图片缩略图、上传状态、操作按钮），声明后才替换旧的内联媒体画法；可以先不声明，但类型升级时别忘了上述排除，之后补 `Attachment` 节点。
   - `actions.swipe` 和 `TspProps.hovercard` 目前 `actions.ts` / `node-dom.ts` 不处理。omp `<booldeck>` 提问卡会发 `omp.swipe.*` 节点和 `actions.swipe`（`ui/forms/html-form/swipe-deck.tsx:100`），桌面端能点圆按钮但拖拽/键位预览体验缺失。

4. **音频/视频附件与 `/live` 语音**
   - omp 19.6/19.7 增加原生音频输入：RPC `AudioContent`、TSP `RichText` 的 `audio`/`video` 原子、`omp.user.audios` / `omp.user.video`（`ui/transcript/messages/user-message.tsx:302-323`）、`omp.composer.chip` 的 `kind`（audio/video/paste）。
   - 桌面端 `docs/architecture/composer-attachments.md:87` 已写明“视频没做”，composer 只处理图片/文件/粘贴；`nodes/text.tsx:591` 的 `Media` 只是一个打开文件的按钮。
   - 可以按现有图片粘贴路径扩展音频/视频（粘贴/拖入 → omp chip），并把 `media` 节点做成音频播放器/视频预览；`attachment` 节点负责文件卡片。
   - `/live` 在 19.7 变为异步语音模式（设备选择、语音转录保存、`live.*` 设置）。omp 的本地 `/live` 在 TSP 下走自己的 native peer，但远端音频需要双方声明 `live-audio`（`packages/coding-agent/src/live/remote-audio.ts:13`），且 TSP 会出 `omp.app.live` / `omp.assistant.spoken` 等角色；桌面端没有对应处理。建议先用真实 omp 探针确认本地 `/live` 在 studio 里的表现，再决定完整支持还是明确提示不支持（需实测）。

5. **新 TSP 页面/交互细节**
   - `composer.bar`（19.7）虽然 studio 隐藏了整个 `omp.editor`，但 `composer-facts` / `composer-state` 从 `omp.composer.model/context/usage` 读状态；用户在终端把 `composer.bar` 配成隐藏这些项时，studio 状态行会拿不到数据。可把 `composer.bar` 纳入 studio 配置隐藏项，或从新 `omp.composer.bar` 结构读。
   - omp 19.7 还新增了 `attachment`、`el`、程序 stylesheet（`styles`）等，`/tree` 的分支图需要 `el` + `styles`，studio 已有自己的会话树，可不追。

## RPC / 服务进程可用的新能力

- **登出账号的断开/管理入口**：`get_logout_accounts` 的 `LogoutAccount` 新增 `connection.disconnectLabel` / `manage`（`rpc-wire.generated.ts:890`，omp 19.6 起）；`logout` 返回 `signOutError`、`remainingSource`。桌面 `src/main/ipc/account-handlers.ts:89` 把 `logout` 返回值整个丢掉，`ProviderFlowDialog` / `ProviderRow` 只显示成功/失败，签名退出失败原因和“到 provider 断开/管理”入口都看不到。升级 wire 后可补 `signOutError` 展示及 `manage` 链接。
- **会话 AI 用量**：`get_session_stats` / 会话文件新增 `aiu`、`aiuMissing`、`tokensMissing`（`SessionAiu`，`rpc-wire.generated.ts:757`）。桌面的 `session-usage` / 用量 UI 只算 token 与美元，不计 AI credits / 未知调用数；对 Codex 等按 credit 计费的账号可在会话信息或用量对话框显示。
- **新 RPC/命令**：`get_state.continueShortcuts`（`.` / `c` 续写快捷键由客户端发 `resume`）、`clear_context`、`live_start` / `live_connect`、`advisor_catchup_start/end`；RPC 任务引擎桌面端已废弃，主要是升级类型后保证 `onFrame` 的未知帧兜底仍成立，以及如果做 `/live` 或清空上下文再接。

## 命令表、配置与文档维护

- **TUI-only 命令表过期**：`src/shared/omp-tui-commands.ts` 源自 omp 18.12.6，当前 omp TUI-only 命令新增了 `precise`、`secrets`、`schedule`、`local`；`live` 描述也已过时。斜杠菜单不会显示它们，发送守卫会先误报一次未知命令。
- **设置项重新核对**：omp 19.2.1 → 19.7 新增 `live.*`、`wait.watchdog`、`task.agentMcp`、`task.pendingJobs`、`task.agentCacheRetentionOverrides`、`composer.predictionTimeoutMs`、`input.confirmInterrupt`、`input.continueShortcuts`、`tools.approvalKeys` 等。桌面已动态显示未知项，但：
  - `task.agentMcp` / `task.agentCacheRetentionOverrides` 目前只能走 JSON 编辑，可做结构化编辑器；
  - 重新审一遍 `hidden` 前缀（`composer.*`、`display.*`、`input.*` 等），确认 `live.*` 保留、终端专用新项不要误显示；
  - `models.yml` 新增的 `providers.openaiExternalWebAccess`、`providers.geminiStreamToolArguments`、模型侧 `fallbackImageCountBudget` 等，面板未暴露的话确认保存时不被丢掉。
- **文档版本漂移**：`docs/architecture/omp-boundaries.md` 还写“协议类型当前对应 omp 18.18.5”，实际文件是 19.2.1；`omp-settings.md` 还基于 18.12.1 的 555 项；`session-toggles.md` 里 `/modelpreset switch` 写配置的说明已被 19.6.1 语义取代。
- **探针/夹具**：现有 TSP 录制多为 omp 18.12–19.2.1。至少补 `precise` 模式段、`persistent` 档位、`/modelpreset clear`、19.7 `/jobs` 新布局、RichText 范围 mark、`/reload keep` 的真实帧，再据此更新 `test/e2e/tsp.e2e.ts` 和单测。

## 建议实施顺序

1. 先做 P0 六项：修 `update-omp-wire.ts` → 升级到 19.7.0 wire 并处理 `UNSUPPORTED_KINDS` → 修 `/jobs`、`precise`、`persistent`、模型预设、`/reload`。
2. 再补 RichText 范围 mark、媒体/附件渲染与音频/视频附件。
3. 最后做 RPC 登出/用量与设置项、命令表、文档整理。
