// TSP 任务的旁路提问（`/btw`，docs/architecture/tsp-btw.md）：路线 B（2027-01-02 所有者拍板）——
// omp 19.8.15 起的旁路卡（`omp.btw.aside`）和旧便签/弹窗都由过程区通用渲染器原生显示、原生操作，studio 不再把文档里的
// 旁路节点镜像成面板内容。这里只保留最小逻辑：
//  - `ask`：新话题经主输入框发 `/btw <问题>`，随后短轮询磁盘 `btw-history/` 拿真话题 id（拿不到给临时 id，不再等 note/view 8 秒假超时）；
//    带 recordId 的追问走原生 aside 卡的 `btw-reply` 图标 + `omp.editor.btw` 输入框的 `send`（不打开 btwHistory 驱动弹窗）。
//  - `cancel`：对回答中的原生 aside 卡根节点发 `btw-stop`（旧便签/旧弹窗保留 stop 兼容）。
//  - `history` / `records`：读会话旁边的 `btw-history/` 磁盘话题（`sync` 在旁路卡变化时节流刷新，供 `records` getter 和面板历史用）。
//  - `yieldToMain`：studio 不再驱动 btwHistory 弹窗，无弹窗可让，直接 resolve。
import { setTimeout as timer } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { btwLimits, interruptBtw, isBtwRunning, type BtwHistoryRecord, type BtwUiEvent } from "../../shared/btw.ts";
import {
  BTW_ASIDE_ROLE,
  btwButtonEvent,
  btwNoteStopEvent,
  btwViewRunning,
  findBtwNotes,
  findBtwView,
  normalizeBtwQuestion,
  PROVISIONAL_BTW_PREFIX,
  resolveViewRecordId,
  type BtwNote,
  type BtwView,
} from "../../shared/tsp/btw.ts";
import { findComposerCard } from "../../shared/tsp/composer-state.ts";
import {
  findNode,
  liveSurfaces,
  nodeRole,
  plainText,
  treeNodes,
  type DocNode,
  type DocSurface,
  type TspDocument,
} from "../../shared/tsp/document.ts";
import type { TspEvent } from "../../shared/tsp/tsp.generated.ts";
import { isRecord } from "../../shared/type-guards.ts";
import { log } from "../log/log.ts";
import { readBtwHistory } from "../tsp/btw-history.ts";

/** 追问时等 omp 把输入框切到 omp.editor.btw 的上限。 */
const BTW_STEP_TIMEOUT_MS = 6_000;
/** 发起后短核对磁盘记录（换真 id）：次数 × 间隔；等不到就用临时 id，不报假超时。 */
const ID_POLLS = 6;
const ID_POLL_MS = 150;
/** 文档有旁路卡变化时，刷新磁盘历史的最小间隔（避免流式输出逐帧读盘）。 */
const SYNC_RELOAD_MS = 250;

/** omp 的拒绝文案（面板据此提示）。 */
export const BTW_STILL_RUNNING = "A /btw question is still running; cancel it first";

export interface BtwHost {
  /** 当前文档（原地更新）；没有进程为 null。 */
  document(): TspDocument | null;
  sendEvent(event: TspEvent): void;
  awaitDocument<T>(check: (document: TspDocument) => T | null, timeoutMs: number, timeoutMessage: string): Promise<T>;
  /** 起进程并等主输入框就绪（有提问 / 审批 / 全屏面板时 reject，同 sendPrompt 之外的命令）。 */
  composer(): Promise<{ sf: string; id: string }>;
  /** 任务的界面操作队列（一次只做一个）。 */
  exclusive<T>(job: () => Promise<T>): Promise<T>;
  /** omp 报告的会话文件；还没有为 null。 */
  sessionFile(): string | null;
  emit(event: BtwUiEvent): void;
  /** 驱动期间为 true：宿主不往主会话发别的消息；变回 false 时唤醒它们。 */
  setDriving(on: boolean): void;
}

function asideRoots(surface: DocSurface): DocNode[] {
  const roots: DocNode[] = [];
  for (const node of treeNodes(surface)) if (nodeRole(node) === BTW_ASIDE_ROLE) roots.push(node);
  return roots;
}

export class TspBtw {
  readonly #host: BtwHost;
  #records: readonly BtwHistoryRecord[] = [];
  #file: string | null = null;
  #provisionalSeq = 0;
  #reloading: Promise<void> = Promise.resolve();
  #reloadTimer: NodeJS.Timeout | undefined;
  #lastAsideRunning = false;
  #processAlive = true;

  constructor(host: BtwHost) {
    this.#host = host;
  }

  get records(): readonly BtwHistoryRecord[] {
    return this.#records;
  }

  // ───── 镜像（磁盘历史） ─────

  #setRecords(records: readonly BtwHistoryRecord[]): void {
    this.#records = records.length > btwLimits.records ? records.slice(0, btwLimits.records) : records;
    this.#host.emit({ type: "records", records: [...this.#records] });
  }

  #scheduleReload(): void {
    if (this.#reloadTimer !== undefined) return;
    const handle = timer(() => {
      this.#reloadTimer = undefined;
      void this.reload().catch((error: unknown) => log.warn("reading btw history failed", { message: String(error) }));
    }, SYNC_RELOAD_MS);
    handle.unref();
    this.#reloadTimer = handle;
  }

  #hasRunningAside(): boolean {
    const document = this.#host.document();
    if (document === null) return false;
    for (const surface of liveSurfaces(document)) {
      for (const root of asideRoots(surface)) {
        if (findNode(surface, (node) => node.k === "spinner", root.id) !== null) return true;
      }
    }
    return false;
  }

  /**
   * 文档每次变化时调用（传入 findBtwView、findBtwNotes 的结果）。路线 B 下旁路卡原生显示、不进镜像；
   * 只在旁路卡（旧弹窗/旧便签/原生 aside 回答中或刚收尾）变化时节流读一次磁盘，让 `records` getter 与历史跟上。
   */
  sync(view: BtwView | null, notes: readonly BtwNote[]): void {
    this.#processAlive = true;
    const runningAside = this.#hasRunningAside();
    if (runningAside || this.#lastAsideRunning || view !== null || notes.length > 0) this.#scheduleReload();
    this.#lastAsideRunning = runningAside;
  }

  /** 进程退出：还在回答的一问标成 interrupted（omp 重读历史时也这么标）。 */
  reset(): void {
    if (this.#reloadTimer !== undefined) {
      clearTimeout(this.#reloadTimer);
      this.#reloadTimer = undefined;
    }
    this.#processAlive = false;
    this.#lastAsideRunning = false;
    if (!isBtwRunning(this.#records)) return;
    this.#setRecords(interruptBtw(this.#records, Date.now()));
  }

  // ───── 历史 ─────

  /** 读磁盘上的话题并进镜像（串行；会话文件换了就丢掉旧会话的镜像）。没有会话文件时什么也不做。 */
  reload(): Promise<void> {
    const run = this.#reloading.then(() => this.#reload());
    this.#reloading = run.catch(() => undefined);
    return run;
  }

  async #reload(): Promise<void> {
    const file = this.#host.sessionFile();
    if (file === null) return;
    if (this.#file !== null && this.#file !== file) this.#records = [];
    this.#file = file;
    const disk = await readBtwHistory(file);
    // 路线 B：磁盘历史就是权威（omp 自己写 running → 收尾落盘更新）。进程存活时直接以当次磁盘为准，不走为实时弹窗镜像设计的
    // 镜像优先合并（否则旧 running 镜像会盖住收尾 complete 把话题卡死在 running）；进程退出后读磁盘把残留 running 标 interrupted。
    const sorted = [...disk].sort((a, b) => b.createdAt - a.createdAt);
    const next = this.#processAlive ? sorted : interruptBtw(sorted, Date.now());
    if (JSON.stringify(next) === JSON.stringify(this.#records)) return;
    this.#setRecords(next);
  }

  /** getBtw：先对齐磁盘，再给镜像。读不了磁盘时给镜像现状并记日志（不为它起进程）。 */
  async history(): Promise<BtwHistoryRecord[]> {
    await this.reload().catch((error: unknown) => log.warn("reading btw history failed", { message: String(error) }));
    return [...this.#records];
  }

  // ───── 动作 ─────

  /** 提问（recordId 为 undefined 开新话题，否则追问）；返回话题 id。 */
  async ask(question: string, recordId: string | undefined): Promise<string> {
    const text = question.trim();
    if (text === "") throw new Error("btw requires a non-empty question");
    await this.reload().catch((error: unknown) => log.warn("reading btw history failed", { message: String(error) }));
    if (recordId !== undefined && !this.#records.some((record) => record.id === recordId))
      throw new Error(`Unknown /btw topic: ${recordId}`);
    if (isBtwRunning(this.#records) || this.#hasRunningAside()) throw new Error(BTW_STILL_RUNNING);
    return this.#host.exclusive(async () => {
      await this.reload().catch(() => undefined);
      if (recordId !== undefined && !this.#records.some((record) => record.id === recordId))
        throw new Error(`Unknown /btw topic: ${recordId}`);
      if (isBtwRunning(this.#records) || this.#hasRunningAside()) throw new Error(BTW_STILL_RUNNING);
      if (recordId !== undefined) return this.#askFollowUp(text, recordId);
      const target = await this.#host.composer();
      this.#host.setDriving(true);
      try {
        const prior = new Set(this.#records.map((record) => record.id));
        this.#host.sendEvent({ ev: "send", sf: target.sf, id: target.id, text: `/btw ${text}` });
        return await this.#afterAsk(text, prior);
      } finally {
        this.#host.setDriving(false);
      }
    });
  }

  /** 发起后短轮询磁盘，拿到新话题的真 id；拿不到（没会话文件 / 落盘慢）给临时 id，不抛假超时。 */
  async #afterAsk(question: string, prior: ReadonlySet<string>): Promise<string> {
    const wanted = normalizeBtwQuestion(question);
    for (let attempt = 0; ; attempt += 1) {
      const hit = this.#records.find(
        (record) => normalizeBtwQuestion(record.question) === wanted && !prior.has(record.id),
      );
      if (hit) return hit.id;
      if (attempt >= ID_POLLS || this.#host.sessionFile() === null)
        return `${PROVISIONAL_BTW_PREFIX}${++this.#provisionalSeq}`;
      await sleep(ID_POLL_MS);
      await this.reload().catch(() => undefined);
    }
  }

  /** 路线 B 追问：在过程区原生 aside 卡上点 Follow up（`btw-reply` 图标），再把追问发进切好的 `omp.editor.btw` 输入框。 */
  async #askFollowUp(question: string, recordId: string): Promise<string> {
    const document = this.#host.document();
    const record = this.#records.find((candidate) => candidate.id === recordId);
    const reply = document !== null && record !== undefined ? this.#followUpTarget(document, record.question) : null;
    if (reply === null) throw new Error("/btw follow-up is only available on the side-question card (Follow up)");
    this.#host.sendEvent({ ev: "action", sf: reply.sf, id: reply.id, act: "btw-reply" });
    const editor = await this.#host.awaitDocument(
      (current) => {
        const found = findComposerCard(current);
        if (!found) return null;
        const role = nodeRole(found.card);
        if (role !== "omp.editor.btw" && role !== "omp.editor.btw-ask") return null;
        const input = findNode(found.surface, (node) => node.k === "editor" && node.p.sendable === true, found.card.id);
        return input ? { sf: found.surface.id, id: input.id } : null;
      },
      BTW_STEP_TIMEOUT_MS,
      "omp did not open the side-question follow-up editor",
    );
    this.#host.sendEvent({ ev: "send", sf: editor.sf, id: editor.id, text: question });
    return recordId;
  }

  /** 和 record.question 对得上的原生 aside 卡里的 `btw-reply` 图标（最新的那张优先）。 */
  #followUpTarget(doc: TspDocument, question: string): { sf: string; id: string } | null {
    const wanted = normalizeBtwQuestion(question);
    for (const surface of liveSurfaces(doc)) {
      const roots = asideRoots(surface);
      for (let index = roots.length - 1; index >= 0; index -= 1) {
        const root = roots[index]!;
        const text = findNode(surface, (node) => nodeRole(node) === "omp.btw.aside.question", root.id);
        if (text === null || !normalizeBtwQuestion(plainText(text)).includes(wanted)) continue;
        const reply = findNode(
          surface,
          (node) => {
            const actions = node.p.actions;
            return isRecord(actions) && actions.click === "btw-reply";
          },
          root.id,
        );
        if (reply) return { sf: surface.id, id: reply.id };
      }
    }
    return null;
  }

  #asideMatches(surface: DocSurface, root: DocNode, recordId: string): boolean {
    const record = this.#records.find((candidate) => candidate.id === recordId);
    if (!record) return false;
    const question = findNode(surface, (node) => nodeRole(node) === "omp.btw.aside.question", root.id);
    return (
      question !== null && normalizeBtwQuestion(plainText(question)).includes(normalizeBtwQuestion(record.question))
    );
  }

  #noteMatches(note: BtwNote, recordId: string): boolean {
    const record = this.#records.find((candidate) => candidate.id === recordId);
    const first = note.turns[0];
    return (
      record !== undefined &&
      first !== undefined &&
      normalizeBtwQuestion(first.question) === normalizeBtwQuestion(record.question)
    );
  }

  /**
   * 停止主轮之前调用（TspRunner.stop）。路线 B：studio 不再驱动 btwHistory 弹窗（旁路卡原生显示、Esc 由 omp 处理），
   * 没有 studio 弹窗可让，直接 resolve。
   */
  yieldToMain(): Promise<void> {
    return Promise.resolve();
  }

  /** 取消在跑的一问（没有在跑的、或 recordId 不是它：false）。 */
  cancel(recordId: string | undefined): boolean {
    const document = this.#host.document();
    if (document === null) return false;
    // 19.9 的原生 aside 卡：回答中（有 spinner 子节点）的卡，向根节点发 btw-stop（根 col 的 onAction 处理 btw-* 动作）。
    for (const surface of liveSurfaces(document)) {
      for (const root of asideRoots(surface)) {
        if (findNode(surface, (node) => node.k === "spinner", root.id) === null) continue;
        if (recordId !== undefined && !this.#asideMatches(surface, root, recordId)) continue;
        this.#host.sendEvent({ ev: "action", sf: surface.id, id: root.id, act: "btw-stop" });
        return true;
      }
    }
    // 旧 omp 18 的 btwHistory 弹窗（如果还开着）：点 stop。
    const view = findBtwView(document);
    if (view !== null && btwViewRunning(view)) {
      if (recordId !== undefined && resolveViewRecordId(view, this.#records) !== recordId) return false;
      const stop = btwButtonEvent(view, "stop");
      if (!stop) return false;
      this.#host.sendEvent(stop);
      return true;
    }
    // 旧 omp 19 的便签：发 btw-stop。
    const note = findBtwNotes(document).find((candidate) => candidate.turns.at(-1)?.status === "running");
    if (note === undefined) return false;
    if (recordId !== undefined && !this.#noteMatches(note, recordId)) return false;
    this.#host.sendEvent(btwNoteStopEvent(note));
    return true;
  }
}
