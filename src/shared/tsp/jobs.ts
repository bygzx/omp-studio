// 后台作业（输入框上方"后台任务 / 子代理"按钮的数据）：从 omp 的节点读，数据形状见 shared/ui/jobs.ts。
//
// 数据来源（role 是 omp 自己的命名，不在 TSP 规范里，判断集中在这里，omp 改名就失效，升级时跑一遍录制）：
// - 旧版 hud 的作业胶囊 `omp.hud.seg`（`actions.click === "jobs.open"`）：只在有作业**运行中**时存在（全结束就整条消失）。
//   `title` = `"2 jobs running  /jobs\n<id>  <标题>\n<id>  <标题>"`，第一行之后每行一个作业，id 和标题之间是两个空格。
//   bash 作业的 id 是 `bg_N`，子代理作业的 id 就是子代理名（同一个名字有 `agent` 节点）。
//   19.8 起第一行只剩 `"2 jobs running  /jobs"`（没有逐作业行；有作业小部件时行里是 id + 摘要），逐作业的运行状态改在 dock 的
//   `omp.hud.jobs`（`omp.hud.job` 行：`p.ref` = 作业 id、`omp.hud.job.name` 的 `title` = 命令、`omp.hud.job.time` 的 `age` = 已运行毫秒；
//   `console.*` 行是缩略终端，不是作业）。hello 声明终端特性 `jobs` 后 omp 才下发它，studio 用它更新药丸 / `jobs.open`，
//   原生行在 tsp.css 里隐藏，避免和 studio 药丸重复。
// - `/jobs` 弹窗（`omp.overlay.jobs`）旧版：`omp.jobs.master` 下的 `list`，每个 `item` 的 `title` **最后一行**是
//   `<状态> · <类型> · <id>`（`Running|Done|Failed|Cancelled · bash · bg_1`），倒数第二行是命令（18.15 起前面可能多 intent、caption 两行，
//   见 overlayItem），`value` 是时长（`43.9s`、`305ms`）。
//   19.8 起：`omp.jobs.tabs`（`k: "tabs"`）的 `items[]`，每项 `{ id, icon, label, badge, tone, aria, title, close }`：`title` 最后一行同样是
//   `<状态> · <类型> · <id>`（id 是可读的 bash 作业 id，如 `sleep-3`），`badge` 是时长（`3.1s`），`tone` 是状态色调，`close` 只在运行中作业上有。
//   弹窗里有全部状态，但只有它开着的时候在文档里。
// 终端里弹窗关了作业就只剩 hud / dock；所以渲染进程在相关节点（JOBS_NODES）变了的批次后把快照并进已知作业（mergeTspJobs）：运行中消失的作业记为结束。
// 纯函数，不碰 DOM；解析不了的行跳过，界面只是少一行，不会报错。
import type { Job } from "../ui/jobs.ts";
import { isRecord } from "../type-guards.ts";
import { findNode, liveSurfaces, nodeRole, spansText, treeNodes, type DocNode, type TspDocument } from "./document.ts";
import type { NodeDeps } from "./node-watch.ts";

type JobStatus = Job["status"];
/** 子代理名 → 状态（agentStatuses）。 */
type JobAgents = ReadonlyMap<string, JobStatus | null>;

const HUD_JOBS_ROLE = "omp.hud.seg";
const HUD_JOBS_ACTION = "jobs.open";
const OVERLAY_MASTER_ROLE = "omp.jobs.master";
const OVERLAY_TABS_ROLE = "omp.jobs.tabs";
const DOCK_JOBS_ROLE = "omp.hud.jobs";
const DOCK_JOB_ROLE = "omp.hud.job";
const DOCK_JOB_NAME_ROLE = "omp.hud.job.name";
const DOCK_JOB_TIME_ROLE = "omp.hud.job.time";
const DOCK_JOB_ICON_ROLE = "omp.hud.job.icon";
const DOCK_JOB_MORE_ROLE = "omp.hud.job.more";
const BASH_ID = /^bg_\d+$/;
/** 19.8 hud 胶囊只有总数、没有 id 时的占位 id（打开弹窗后选第一个运行中的作业，真实作业出现时被替换）。 */
const PLACEHOLDER_PREFIX = "hud:";
/** 弹窗（旧 master/item 或新 tabs）给出的作业类型是权威的，hud / dock 的猜测不能覆盖它。 */
const explicitType = new WeakSet<Job>();
/** hud 总数 / `+N more` 造出来的占位作业（真实作业出现时丢掉，不算结束）。 */
const placeholder = new WeakSet<Job>();

/** hud 作业胶囊：点它 = omp 打开 `/jobs` 弹窗（动作 `jobs.open`）。 */
function isJobsClick(node: DocNode): boolean {
  const actions = node.p["actions"];
  return isRecord(actions) && actions["click"] === HUD_JOBS_ACTION;
}

/** `43.9s` / `305ms` / `1m 12s` / `2h 3m` → 毫秒；认不出为 null。 */
export function parseJobDuration(text: string): number | null {
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;
  let total = 0;
  let found = false;
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|m|h)\b/g)) {
    total += Number(match[1]) * unit[match[2] as keyof typeof unit];
    found = true;
  }
  return found ? Math.round(total) : null;
}

function statusFromWord(word: string, tone: unknown): JobStatus {
  switch (word.toLowerCase()) {
    case "running":
      return "running";
    case "done":
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
  }
  // 没见过的状态词：看色调（pending 运行中 / success 完成 / error 失败 / muted 取消）。
  if (tone === "success") return "completed";
  if (tone === "error") return "failed";
  if (tone === "muted") return "cancelled";
  return "running";
}

function agentStatus(status: unknown): JobStatus | null {
  switch (status) {
    case "pending":
    case "running":
      return "running";
    case "done":
      return "completed";
    case "failed":
      return "failed";
    case "aborted":
      return "cancelled";
    default:
      return null;
  }
}

/** 文档里所有 `agent` 节点：名字 → 状态（子代理作业的类型和最终状态靠它）。一批算一次，deriveTspJobs 和 mergeTspJobs 共用。 */
export function agentStatuses(doc: TspDocument): Map<string, JobStatus | null> {
  const out = new Map<string, JobStatus | null>();
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      if (node.k === "agent" && typeof node.p["name"] === "string")
        out.set(node.p["name"], agentStatus(node.p["status"]));
    }
  }
  return out;
}

/** 一个可点作业（旧 master/item 或新 tabs 项）在弹窗里的定位和推导结果。 */
interface OverlayEntry {
  sf: string;
  list: string;
  item: string;
  job: Job;
}

function tabItems(node: DocNode): Record<string, unknown>[] {
  const items = node.p["items"];
  return Array.isArray(items) ? items.filter(isRecord) : [];
}

/** 19.8 `omp.jobs.tabs` 的一项：`title` 最后一行 `<状态> · <类型> · <id>`，`badge` 是时长。 */
function overlayTab(item: Record<string, unknown>, now: number, agents: JobAgents): { id: string; job: Job } | null {
  const title = typeof item["title"] === "string" ? item["title"] : "";
  const lines = title.split("\n");
  const meta = /^(\S+) · (\S+) · (.+)$/.exec(lines.at(-1) ?? "");
  const id = (meta?.[3] ?? (typeof item["id"] === "string" ? item["id"] : "")).trim();
  if (id === "") return null;
  const word = meta?.[1] ?? "";
  const kind = meta?.[2] ?? "";
  const icon = typeof item["icon"] === "string" ? item["icon"] : "";
  const status = statusFromWord(word, item["tone"]);
  const durationMs = parseJobDuration(spansText(item["badge"]));
  const label =
    spansText(item["label"]).trim() || (lines.length > 1 ? lines.slice(0, -1).join("\n") : (lines[0] ?? "")) || id;
  const job: Job = {
    id,
    type: jobType(kind, id, agents, icon),
    label,
    status,
    startedAt: status === "running" && durationMs !== null ? now - durationMs : now,
    durationMs: status === "running" ? null : durationMs,
    output: null,
  };
  explicitType.add(job);
  return { id, job };
}

/** 弹窗里所有作业：旧版 master/list/item 和 19.8 tabs 都收。 */
function overlayEntries(doc: TspDocument, now: number, agents: JobAgents): OverlayEntry[] {
  const entries: OverlayEntry[] = [];
  for (const surface of liveSurfaces(doc)) {
    const master = findNode(surface, (node) => nodeRole(node) === OVERLAY_MASTER_ROLE);
    if (master) {
      for (const listId of master.c) {
        const list = surface.nodes.get(listId);
        if (list?.k !== "list") continue;
        for (const itemId of list.c) {
          const item = surface.nodes.get(itemId);
          const job = item ? overlayItem(item, now, agents) : null;
          if (job) entries.push({ sf: surface.id, list: list.id, item: item!.id, job });
        }
      }
    }
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) !== OVERLAY_TABS_ROLE) continue;
      for (const item of tabItems(node)) {
        const parsed = overlayTab(item, now, agents);
        if (!parsed) continue;
        const tabId = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : parsed.id;
        entries.push({ sf: surface.id, list: node.id, item: tabId, job: parsed.job });
      }
    }
  }
  return entries;
}

/**
 * omp 的作业类型（`/jobs` 弹窗里的 `<状态> · <类型> · <id>`，job-manager 的 `register(type, …)`）：`bash`、`eval`（eval 工具的异步单元）、
 * `task`（后台子任务：子代理、vibe、安全扫描等）。id 有对应 `agent` 节点的 task = 子代理（`agent`）：药丸另有一段数子代理，不算作业。
 * 没见过的类型归 `task`（omp 的 hud 作业胶囊按 `type !== "task" || agentId` 数，这里同样把非子代理的都算作业）。
 * 19.8 的 tabs 项还带 icon（`bash` / `agent` / `jobs`），没有 meta 行时按它归类。
 */
function jobType(kind: string, id: string, agents: JobAgents, icon = ""): Job["type"] {
  const k = kind.toLowerCase();
  if (k === "bash" || k === "eval") return k;
  if (k === "task") return agents.has(id) ? "agent" : "task";
  if (icon === "bash") return agents.has(id) ? "agent" : "bash";
  if (icon === "agent") return agents.has(id) ? "agent" : "task";
  if (agents.has(id)) return "agent";
  return BASH_ID.test(id) ? "bash" : "task";
}

/**
 * `/jobs` 弹窗旧列表项的 `title`：最后一行是 `<状态> · <类型> · <id>`，倒数第二行是命令（job-manager 的 `label`）。
 * omp 18.12–18.14 是两行 `<命令>\n<状态> · <类型> · <id>`；18.15 起前面可能多出模型的 intent 和 caption：
 * `[<intent>\n][<caption>\n]<命令>\n<状态> · <类型> · <id>`（18.18.5 `packages/tui/src/overlays/jobs-panel.ts` 的 describeJobItem）。
 * 所以按行尾数，不能按行首数。多行命令（job-manager 的 label 只截 120 字、不去换行）这时只拿到它的最后一行：
 * intent / caption 各一行但可有可无，标题里分不出命令从哪行开始。
 */
function overlayItem(item: DocNode, now: number, agents: JobAgents): Job | null {
  const title = typeof item.p["title"] === "string" ? item.p["title"] : "";
  const lines = title.split("\n");
  const meta = lines.length >= 2 ? /^(\S+) · (\S+) · (.+)$/.exec(lines.at(-1) ?? "") : null;
  if (!meta) return null;
  const word = meta[1] ?? "";
  const kind = meta[2] ?? "";
  const id = meta[3] ?? "";
  const status = statusFromWord(word, item.p["tone"]);
  // label 仍取命令（和 hud 胶囊、bash 卡片一致），不取 intent：18.15 起 `label` 的 span 有 intent 时显示 intent，
  // 所以只在标题拿不到命令时退回 span；子代理自己起的作业 span 前面带树形前缀（`└─ sleep 75`，hub-steer 录制）。
  const label = (lines.at(-2) ?? "") || spansText(item.p["label"]).replace(/^[│├└─ ]+/, "") || id;
  const durationMs = parseJobDuration(spansText(item.p["value"]));
  const job: Job = {
    id,
    type: jobType(kind, id, agents),
    label,
    status,
    startedAt: status === "running" && durationMs !== null ? now - durationMs : now,
    durationMs: status === "running" ? null : durationMs,
    output: null,
  };
  explicitType.add(job);
  return job;
}

/** 旧版 hud 作业胶囊里的运行中作业（`title` 第一行之后每行 `<id>  <标题>`）。 */
function hudJobs(doc: TspDocument, now: number, agents: JobAgents): Job[] {
  const jobs: Job[] = [];
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) !== HUD_JOBS_ROLE) continue;
      if (!isJobsClick(node)) continue;
      if (typeof node.p["title"] !== "string") continue;
      for (const row of node.p["title"].split("\n").slice(1)) {
        const parsed = /^(\S+) {2}(.*)$/.exec(row);
        if (!parsed) continue;
        const id = parsed[1] as string;
        const label = parsed[2] || id;
        const type: Job["type"] = agents.has(id) ? "agent" : BASH_ID.test(id) ? "bash" : "task";
        jobs.push({ id, type, label, status: "running", startedAt: now, durationMs: null, output: null });
      }
    }
  }
  return jobs;
}

/** 19.8 hud 胶囊的 `title` 第一行（或 `aria`）里的运行中作业总数；没有为 null。 */
function hudRunningCount(doc: TspDocument): number | null {
  let count: number | null = null;
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) !== HUD_JOBS_ROLE || !isJobsClick(node)) continue;
      for (const text of [node.p["title"], node.p["aria"]]) {
        if (typeof text !== "string") continue;
        const first = text.split("\n")[0] ?? "";
        const match = /^(\d+)\s+jobs?\s+running\b/i.exec(first);
        if (match) {
          count = Math.max(count ?? 0, Number(match[1]));
          break;
        }
      }
    }
  }
  return count;
}

/** 19.8 dock 的一行作业（`omp.hud.job`）：id 在 `p.ref`，命令在 name 的 `title`，已运行时间在 time 的 `age`。 */
function dockJob(
  row: DocNode,
  surface: { nodes: Map<string, DocNode> },
  now: number,
  agents: JobAgents,
): { id: string; job: Job } | null {
  const actions = row.p["actions"];
  const click = isRecord(actions) && typeof actions["click"] === "string" ? actions["click"] : "";
  // 缩略终端（`console.show=<id>` / `console.kill=<id>`）不是后台作业，不进药丸。
  if (click.startsWith("console.")) return null;
  const ref = typeof row.p["ref"] === "string" ? row.p["ref"].trim() : "";
  const id = ref !== "" ? ref : click.startsWith(`${HUD_JOBS_ACTION}=`) ? click.slice(HUD_JOBS_ACTION.length + 1) : "";
  if (id === "") return null;
  let name = "";
  let label = "";
  let age: number | null = null;
  for (const childId of row.c) {
    const child = surface.nodes.get(childId);
    if (!child) continue;
    const role = nodeRole(child);
    if (role === DOCK_JOB_ICON_ROLE) return null;
    if (role === DOCK_JOB_NAME_ROLE) {
      name = spansText(child.p["text"]).trim() || spansText(child.p["spans"]).trim();
      if (typeof child.p["title"] === "string" && child.p["title"].trim() !== "") label = child.p["title"].trim();
    } else if (role === DOCK_JOB_TIME_ROLE) {
      const value = child.p["age"];
      if (typeof value === "number" && Number.isFinite(value)) age = Math.max(0, value);
    }
  }
  const job: Job = {
    id,
    type: jobType("", id, agents),
    label: label || name || id,
    status: "running",
    startedAt: age !== null ? now - age : now,
    durationMs: null,
    output: null,
  };
  return { id, job };
}

/** 19.8 dock 的 `omp.hud.jobs`：逐作业的运行状态，加上 `+N more` 的未展开个数。 */
function dockJobs(doc: TspDocument, now: number, agents: JobAgents): { jobs: Job[]; more: number } {
  const jobs: Job[] = [];
  let more = 0;
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) !== DOCK_JOBS_ROLE) continue;
      for (const childId of node.c) {
        const row = surface.nodes.get(childId);
        if (!row) continue;
        const role = nodeRole(row);
        if (role === DOCK_JOB_MORE_ROLE) {
          const text = spansText(row.p["text"]).trim() || spansText(row.p["spans"]).trim();
          for (const grandId of row.c) {
            const grand = surface.nodes.get(grandId);
            const parsed = /^\+(\d+)\s+more$/.exec(
              (grand ? spansText(grand.p["text"]) || spansText(grand.p["spans"]) : "").trim(),
            );
            if (parsed) more += Number(parsed[1]);
          }
          if (more === 0) {
            const parsed = /^\+(\d+)\s+more$/.exec(text);
            if (parsed) more += Number(parsed[1]);
          }
          continue;
        }
        if (role !== DOCK_JOB_ROLE) continue;
        const parsed = dockJob(row, surface, now, agents);
        if (parsed) jobs.push(parsed.job);
      }
    }
  }
  return { jobs, more };
}

/** 19.8 hud 胶囊没有逐作业行时的占位作业（只为了总数 / 药丸 / `/jobs` 打开弹窗）。 */
function placeholders(count: number, now: number): Job[] {
  const jobs: Job[] = [];
  for (let index = 0; index < count; index += 1) {
    const job: Job = {
      id: `${PLACEHOLDER_PREFIX}${index + 1}`,
      type: "task",
      label: "background job",
      status: "running",
      startedAt: now,
      durationMs: null,
      output: null,
    };
    placeholder.add(job);
    jobs.push(job);
  }
  return jobs;
}

/** 是否是 hud 总数造出来的占位作业 id（打开弹窗时选第一个运行中的真实作业）。 */
export function isHudPlaceholderJob(id: string): boolean {
  return id.startsWith(PLACEHOLDER_PREFIX);
}

/**
 * 文档里现在看得到的作业：`/jobs` 弹窗（有就以它为准，状态最全）、hud 胶囊的旧行和 19.8 dock 的逐作业行。
 * `now` 只用来给"第一次看到"的作业定开始时间。
 */
export function deriveTspJobs(doc: TspDocument, agents: JobAgents, now: number): Job[] {
  const overlay = overlayEntries(doc, now, agents);
  const dock = dockJobs(doc, now, agents);
  const hud = hudJobs(doc, now, agents);
  const byId = new Map<string, Job>();
  for (const job of hud) byId.set(job.id, job);
  for (const job of dock.jobs) byId.set(job.id, job);
  for (const entry of overlay) byId.set(entry.job.id, entry.job);
  // 没有弹窗时，hud 胶囊的总数补上 dock 没展开（`+N more`）或 19.8 没有逐作业行的作业；
  // 旧版 hud 胶囊的逐作业行已经齐全，不再按第一行的总数补（旧总数把子代理也算进去）。
  if (overlay.length === 0 && dock.jobs.length === 0 && hud.length === 0) {
    const count = hudRunningCount(doc) ?? 0;
    for (const job of placeholders(count, now)) byId.set(job.id, job);
  } else if (overlay.length === 0 && dock.more > 0) {
    for (const job of placeholders(dock.more, now)) byId.set(job.id, job);
  }
  return [...byId.values()];
}

/**
 * 把这一刻的快照并进已知作业（按首次出现的顺序）：
 * - 开始时间沿用已知的；
 * - 已知运行中、快照里没了：子代理看它的 `agent` 节点（done/failed/aborted），否则记为完成，时长 = 现在 − 开始；
 * - 快照里有的，状态和时长以快照为准；弹窗给出的类型（bash/eval/task/agent）不被 hud/dock 的猜测覆盖；
 * - 占位作业（hud 总数 / `+N more`）在真实作业出现时丢掉，不算结束。
 */
export function mergeTspJobs(
  previous: readonly Job[],
  snapshot: readonly Job[],
  agents: JobAgents,
  now: number,
): Job[] {
  const seen = new Map(snapshot.map((job) => [job.id, job]));
  const snapshotReal = snapshot.some((job) => !placeholder.has(job));
  const out: Job[] = [];
  for (const old of previous) {
    if (placeholder.has(old)) {
      if (snapshotReal) continue;
      const fresh = seen.get(old.id);
      if (fresh) {
        seen.delete(old.id);
        const merged: Job = { ...fresh, startedAt: old.startedAt };
        placeholder.add(merged);
        out.push(merged);
      }
      continue;
    }
    const fresh = seen.get(old.id);
    if (fresh) {
      // hud / dock 只有 id（旧版 bg_N 和 19.8 可读 id 都可能是 bash），弹窗开过就知道真实类型，之后 hud/dock 的猜测不覆盖它。
      const oldTyped = explicitType.has(old);
      const freshTyped = explicitType.has(fresh);
      // 旧版 hud 把 bg_N 一律猜成 bash，弹窗已经给出 eval / 子代理时保留旧类型（调用方手搓的旧对象没进 explicitType 也认）。
      const type =
        !freshTyped && oldTyped
          ? old.type
          : !freshTyped && fresh.type === "bash" && (old.type === "eval" || old.type === "agent")
            ? old.type
            : fresh.type;
      const merged: Job = { ...fresh, type, startedAt: old.startedAt };
      if (oldTyped || freshTyped) explicitType.add(merged);
      out.push(merged);
      seen.delete(old.id);
    } else if (old.status === "running") {
      const status = agents.get(old.id) ?? "completed";
      out.push({
        ...old,
        status: status === "running" ? "completed" : status,
        durationMs: Math.max(0, now - old.startedAt),
      });
    } else {
      out.push(old);
    }
  }
  for (const job of seen.values()) out.push(job);
  return out;
}

/**
 * 药丸右半段的作业：运行中、且不是子代理的（omp hud 作业胶囊的数法：`runningBackgroundJobCount` 排除有 agentId 的 task；
 * 子代理另有药丸左半段，bash 和 eval 作业、非子代理的后台 task 都算）。
 */
export function runningJobs(jobs: readonly Job[]): Job[] {
  return jobs.filter((job) => job.status === "running" && job.type !== "agent");
}

/** 用户结束了作业（`id` 或 `all`）：已知运行中的记为取消，时长 = 现在 − 开始。 */
export function markJobsCancelled(jobs: readonly Job[], id: string, now: number): Job[] {
  return jobs.map((job) =>
    job.status === "running" && (id === "all" || job.id === id)
      ? { ...job, status: "cancelled", durationMs: Math.max(0, now - job.startedAt) }
      : job,
  );
}

/** 两份作业列表内容相同（store 用它决定要不要换引用）。 */
export function sameJobs(a: readonly Job[], b: readonly Job[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((job, index) => {
    const other = b[index] as Job;
    return (
      job.id === other.id &&
      job.type === other.type &&
      job.label === other.label &&
      job.status === other.status &&
      job.startedAt === other.startedAt &&
      job.durationMs === other.durationMs
    );
  });
}

/**
 * `/jobs` 弹窗里某个作业所在的列表和列表项（omp 自己的选中动作 `select` 的目标：`id` 是列表 / tabs 节点、`item` 是列表项 / tab id，
 * omp 的 native/backend.ts 按 `id` 找组件、把以 `<列表>/` 开头的 item 换回列表里的 key；tabs 的 select 按 key 末尾 `/tabs` 选中）。
 * 弹窗没开或没有这个作业为 null；`fallbackRunning` 时没有这个 id 就选第一个运行中的（hud 总数占位作业用）。
 * 渲染进程打开 omp 的弹窗后发 `select`，把右边的详情（含输出）切到这个作业。
 */
export function findJobsOverlayItem(
  doc: TspDocument,
  jobId: string,
  fallbackRunning = false,
): { sf: string; list: string; item: string } | null {
  let firstRunning: { sf: string; list: string; item: string } | null = null;
  for (const surface of liveSurfaces(doc)) {
    const master = findNode(surface, (node) => nodeRole(node) === OVERLAY_MASTER_ROLE);
    if (master) {
      for (const listId of master.c) {
        const list = surface.nodes.get(listId);
        if (list?.k !== "list") continue;
        for (const itemId of list.c) {
          const item = surface.nodes.get(itemId);
          const title = typeof item?.p["title"] === "string" ? item.p["title"] : "";
          const meta = /^(\S+) · (\S+) · (.+)$/.exec(title.split("\n").at(-1) ?? "");
          if (!item || !meta) continue;
          if (meta[3] === jobId) return { sf: surface.id, list: list.id, item: item.id };
          if (fallbackRunning && firstRunning === null && statusFromWord(meta[1] ?? "", item.p["tone"]) === "running")
            firstRunning = { sf: surface.id, list: list.id, item: item.id };
        }
      }
    }
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) !== OVERLAY_TABS_ROLE) continue;
      for (const item of tabItems(node)) {
        const parsed = overlayTab(item, 100_000, new Map());
        if (!parsed) continue;
        const tabId = typeof item["id"] === "string" && item["id"] !== "" ? item["id"] : parsed.id;
        const ref = { sf: surface.id, list: node.id, item: tabId };
        if (parsed.id === jobId || tabId === jobId) return ref;
        if (fallbackRunning && firstRunning === null && parsed.job.status === "running") firstRunning = ref;
      }
    }
  }
  return fallbackRunning ? firstRunning : null;
}

/**
 * deriveTspJobs / agentStatuses 读的节点（NodeWatch）：`agent`、hud 胶囊、dock 的作业行、弹窗的 master / tabs 和列表项 `item`
 * （master → list → item 是孙子，`children` 够不着；`item` 没有 role，按 kind 记，别处的列表项变了只是多算一次）。
 */
export const JOBS_NODES: NodeDeps = {
  kinds: ["agent", "item"],
  roles: [HUD_JOBS_ROLE, OVERLAY_MASTER_ROLE, OVERLAY_TABS_ROLE, DOCK_JOBS_ROLE, DOCK_JOB_ROLE, DOCK_JOB_MORE_ROLE],
};

/** findJobsHudSeg / deriveJobTiles 读的节点（NodeWatch）：hud 胶囊（悬停卡片是它的属性）。 */
export const JOB_HUD_NODES: NodeDeps = { roles: [HUD_JOBS_ROLE] };

/** hud 上的作业胶囊（点它 = omp 打开 `/jobs` 弹窗，动作 `jobs.open`）；没有运行中作业时为 null。 */
export function findJobsHudSeg(doc: TspDocument): { sf: string; id: string } | null {
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) === HUD_JOBS_ROLE && isJobsClick(node)) return { sf: surface.id, id: node.id };
    }
  }
  return null;
}

/** 19.8 dock 里由 studio 药丸取代的逐作业行（非缩略终端：`console.*` 行保留，动作仍可点）。 */
export function isHiddenDockJob(node: DocNode): boolean {
  if (nodeRole(node) !== DOCK_JOB_ROLE) return false;
  const actions = node.p["actions"];
  const click = isRecord(actions) && typeof actions["click"] === "string" ? actions["click"] : "";
  return !click.startsWith("console.");
}

/** 19.8 dock 里某个作业的行（`jobs.open=<id>` / `jobs.cancel=<id>` 动作的目标）；没有为 null。 */
export function findJobsDockRow(doc: TspDocument, jobId: string): { sf: string; id: string } | null {
  for (const surface of liveSurfaces(doc)) {
    for (const node of treeNodes(surface)) {
      if (nodeRole(node) !== DOCK_JOBS_ROLE) continue;
      for (const childId of node.c) {
        const row = surface.nodes.get(childId);
        if (!row || nodeRole(row) !== DOCK_JOB_ROLE) continue;
        const parsed = dockJob(row, surface, 0, new Map());
        if (parsed?.id === jobId) return { sf: surface.id, id: row.id };
      }
    }
  }
  return null;
}

/**
 * hud 作业胶囊悬停卡片里的一个作业（omp 的 `omp.job.tile`）。卡片是胶囊的 `hovercard` 属性（一棵不带 id 的节点树），
 * omp 18.12.5 录制（fixtures/tsp/jobs-chart.jsonl）、18.12.6 实测，每个作业是：头一行 `omp.job.tile.dot` / `.title` / `.id`；
 * omp 的作业小部件有进度时再有 `.figure`（`done 21`）、`meter`（`.meter`，0-1）、`.stats`、`.stage`，没有时是一行 `.lead`（最近的输出）。
 */
export interface JobTile {
  id: string;
  title: string;
  /** 进度 0-1；omp 的作业小部件没给进度条时为 null。 */
  meter: number | null;
  /** 进度条旁边的数字（`done 21`），没有为空串。 */
  figure: string;
  /** 头和数字之外的文字行，按 omp 的顺序（`passed 21 · failed 0`、当前阶段、最近的输出）。 */
  notes: string[];
}

const TILE_ROLE = "omp.job.tile";

function propChildren(node: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(node["c"]) ? node["c"].filter(isRecord) : [];
}

function propTile(node: Record<string, unknown>): JobTile | null {
  const tile: JobTile = { id: "", title: "", meter: null, figure: "", notes: [] };
  const visit = (child: Record<string, unknown>): void => {
    const props = isRecord(child["p"]) ? child["p"] : {};
    if (child["k"] === "meter") {
      const value = props["value"];
      if (typeof value === "number" && Number.isFinite(value)) tile.meter = Math.min(1, Math.max(0, value));
      return;
    }
    if (child["k"] === "text") {
      const text = (typeof props["text"] === "string" ? props["text"] : spansText(props["spans"])).trim();
      if (props["role"] === `${TILE_ROLE}.title`) tile.title = text;
      else if (props["role"] === `${TILE_ROLE}.id`) tile.id = text;
      else if (props["role"] === `${TILE_ROLE}.figure`) tile.figure = text;
      else if (props["role"] !== `${TILE_ROLE}.dot` && text !== "") tile.notes.push(text);
      return;
    }
    for (const next of propChildren(child)) visit(next);
  };
  visit(node);
  return tile.id === "" ? null : tile;
}

/** hud 作业胶囊悬停卡片里的作业（只在有作业运行中时有）。 */
export function deriveJobTiles(doc: TspDocument): JobTile[] {
  const seg = findJobsHudSeg(doc);
  const card = seg ? doc.surfaces.get(seg.sf)?.nodes.get(seg.id)?.p["hovercard"] : undefined;
  const tiles: JobTile[] = [];
  const visit = (node: Record<string, unknown>): void => {
    if (isRecord(node["p"]) && node["p"]["role"] === TILE_ROLE) {
      const tile = propTile(node);
      if (tile) tiles.push(tile);
      return;
    }
    for (const child of propChildren(node)) visit(child);
  };
  if (isRecord(card)) visit(card);
  return tiles;
}

/** 两份卡片内容相同（store 用它决定要不要换引用）。 */
export function sameJobTiles(a: readonly JobTile[], b: readonly JobTile[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((tile, index) => {
    const other = b[index] as JobTile;
    return (
      tile.id === other.id &&
      tile.title === other.title &&
      tile.meter === other.meter &&
      tile.figure === other.figure &&
      tile.notes.join("\n") === other.notes.join("\n")
    );
  });
}
