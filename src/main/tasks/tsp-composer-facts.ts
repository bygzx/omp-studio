// TaskState.composerMode / extStatuses：模式和扩展状态在 omp 输入框卡片里，卡片被选择器 / 弹窗 / 提问换掉时（文档里没有
// `omp.editor`）不知道，沿用上一次的值；卡片回来再更新（和目标一样，shared/tsp/composer-facts.ts 头部）。
// `composer.bar` 默认含 `mode` 时模式来自卡片上的事实片段；用户把 `mode` 从 `composer.bar` 移除后 omp 不再发那个片段，
// 这时用会话文件最后一条 `mode_change`（SessionModeTracker）补齐 plan / vibe / precise。文档里的事实片段优先。
import type { TaskState, TaskMode } from "../../shared/ipc.ts";
import type { ComposerFacts, ComposerMode } from "../../shared/tsp/composer-facts.ts";

export class TspComposerFactsTracker {
  #composer = false;
  /** 输入框卡片上最近读到的模式片段原文（含 goal / loop / prewalk / plan paused）；没有为 null。 */
  #factMode: ComposerMode | null = null;
  /** 会话文件里最后一条 mode_change 的持久模式（只在卡片没有模式片段时用）。 */
  #sessionMode: TaskMode | null = null;
  #mode: TaskState["composerMode"] = null;
  #extStatuses: readonly string[] = [];

  get mode(): TaskState["composerMode"] {
    return this.#mode;
  }

  /** 模式命令的发前检查/完成判据用的原始模式（含 goal：`/precise` 等要知道目标开着）。 */
  get commandMode(): ComposerMode | null {
    return this.#factMode ?? this.#sessionMode;
  }

  get extStatuses(): readonly string[] {
    return this.#extStatuses;
  }

  /** 新进程 / 进程退出：模式和扩展状态是进程里的东西，从头读。 */
  reset(): void {
    this.#composer = false;
    this.#factMode = null;
    this.#sessionMode = null;
    this.#mode = null;
    this.#extStatuses = [];
  }

  /** 读一帧文档推出的事实；模式或扩展状态变了返回 true（调用方发布状态）。 */
  observe(facts: ComposerFacts): boolean {
    if (!facts.composer) return false;
    this.#composer = true;
    this.#factMode = facts.mode;
    // 文档里的事实片段是准的；它出现时清掉会话文件可能留下的旧值（例如刚退出模式、文件还没读）。
    if (facts.mode !== null && this.#sessionMode !== null) this.#sessionMode = null;
    const modeChanged = this.#recompute();
    const extChanged = facts.extStatuses.join("\u0000") !== this.#extStatuses.join("\u0000");
    if (extChanged) this.#extStatuses = facts.extStatuses;
    return modeChanged || extChanged;
  }

  /** 会话文件读到新的最后一条 mode_change（composer.bar 没 mode 时由 tsp-runner 调用）. */
  observeSessionMode(mode: TaskMode | null): boolean {
    // 有模式片段时以片段为准；等片段消失（composer.bar 去掉 mode 或刚退出）再读会话文件。
    if (this.#factMode !== null) return false;
    if (JSON.stringify(mode) === JSON.stringify(this.#sessionMode)) return false;
    this.#sessionMode = mode;
    return this.#composer && this.#recompute();
  }

  #recompute(): boolean {
    const fact = this.#factMode;
    const next = fact === null ? this.#sessionMode : fact.kind === "goal" ? null : fact;
    const changed = JSON.stringify(next) !== JSON.stringify(this.#mode);
    if (changed) this.#mode = next;
    return changed;
  }
}
