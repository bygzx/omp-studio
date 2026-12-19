// 任务池 + 真实 worktree：createTask({worktree: true}) 让 omp 以 worktree 为 cwd；丢弃 worktree 会关进程、移除目录和分支并归档任务。
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { StudioSettings, TaskId, TaskState } from "../src/shared/ipc.ts";
import { createWorktree, mergeWorktree, removeWorktree, verifyTaskWorktree } from "../src/main/git/worktree.ts";
import { TaskPool } from "../src/main/tasks/task-pool.ts";
import { TaskRegistry } from "../src/main/tasks/task-registry.ts";
import { findOmp, isolateOmp, makeRepo, makeScratch, put, sh } from "./git-helpers.ts";
import { loadTspFixture, type TspRecordLine } from "./tsp-fixtures.ts";

const root = path.resolve(import.meta.dirname, "..");
const fakeOmp = path.join(root, "test", "fake-omp", "fake-tsp-omp.ts");
const settings: StudioSettings = {
  locale: "zh-CN",
  theme: "system",
  reduceMotion: false,
  enterWhileRunning: "steer",
  soundOnDone: false,
  copyOnSelect: true,
  toolHeadsOnly: false,
  groupToolCalls: true,
  terminalShell: null,
  fontSize: 15,
  yoloConfirmed: false,
  petEnabled: false,
  petTalk: false,
  promptEnhance: { style: "polish", customInstruction: "", includeHistory: true, includeGit: false },
  backdrop: "theme",
  backdropStrength: "medium",
  customBackdrop: null,
  glass: false,
};

let scratch: string;
let restoreEnv = () => {};
const omp = findOmp();
const pools: TaskPool[] = [];
beforeAll(async () => {
  scratch = await makeScratch("task-worktree");
  ({ restore: restoreEnv } = await isolateOmp(scratch));
});
afterAll(async () => {
  restoreEnv();
  await rm(scratch, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.shutdown()));
});

async function setup(name: string, existingRepo?: string, options: { fixture?: string } = {}) {
  const repo = existingRepo ?? (await makeRepo(scratch, name));
  const launches: string[] = [];
  const removed: TaskId[] = [];
  const states: TaskState[] = [];
  const waiters: { predicate: (state: TaskState) => boolean; resolve: (state: TaskState) => void }[] = [];
  const registry = new TaskRegistry(path.join(scratch, `${name}-tasks.json`));
  const pool = new TaskPool({
    registry,
    getSettings: async () => settings,
    tsp: {
      buildLaunch: async (record, project) => {
        const cwd = record.worktreePath ?? project.path;
        launches.push(cwd);
        return {
          command: process.execPath,
          args: [fakeOmp, options.fixture ?? "slash-status", "--speed=100"],
          cwd,
          env: process.env,
        };
      },
      session: {
        appVersion: "9.9.9",
        appearance: () => ({ dark: true, reduceMotion: false }),
        assignJob: () => () => undefined,
      },
    },
    worktrees: {
      create: async (project) => {
        const wt = await createWorktree(project.path, { ompPath: omp ?? "omp" });
        return { path: wt.path, branch: wt.branch, base: wt.baseBranch };
      },
      verify: (project, worktreePath, branch, cwd) => verifyTaskWorktree(project.path, worktreePath, branch, cwd),
      remove: (project, worktreePath, branch, cwd) => removeWorktree(project.path, worktreePath, branch, { cwd }),
    },
    events: {
      state: (state) => {
        states.push(state);
        const ready = waiters.filter((waiter) => waiter.predicate(state));
        for (const waiter of ready) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(state);
        }
      },
      notice: () => {},
      taskRemoved: (id) => removed.push(id),
    },
  });
  pools.push(pool);
  await pool.init();
  const project = await pool.ensureProject(repo);
  const until = (predicate: (state: TaskState) => boolean): Promise<TaskState> => {
    const latest = states.findLast(predicate);
    if (latest) return Promise.resolve(latest);
    const { promise, resolve } = Promise.withResolvers<TaskState>();
    waiters.push({ predicate, resolve });
    return promise;
  };
  return { repo, pool, registry, project, launches, removed, until };
}

/** 假 omp 启动时回放一条 OSC 7，把任务 cwd 切到 target（模拟 omp 的 `/wt`）。 */
async function fixtureWithOsc7(target: string): Promise<string> {
  const lines = loadTspFixture("slash-status");
  const osc = `7;file://${os.hostname()}${pathToFileURL(target).pathname}`;
  const inserted: TspRecordLine = { t: lines[0]?.t ?? 0, dir: "out", verb: "osc", body: osc };
  const file = path.join(scratch, `wt-osc-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`);
  await writeFile(file, [inserted, ...lines].map((line) => JSON.stringify(line)).join("\n"));
  return file;
}

async function errorOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected promise to reject");
}

// 真实 omp 在 PATH 上才测（worktree 由 omp worktree add 创建）；没有就 skip。
describe.skipIf(omp === null)("worktree 任务", () => {
  it("worktree: true：记录里有 worktree，omp 在 worktree 里启动，任务目录指向它；不带标志的任务不受影响", async () => {
    const { repo, pool, registry, project, launches } = await setup("仓库 任务");
    const plain = await pool.createTask({ projectId: project.id });
    const task = await pool.createTask({ projectId: project.id, worktree: true });
    await pool.openTask(task.id);
    await pool.openTask(plain.id);

    const record = registry.findTask(task.id);
    expect(record?.worktreePath).not.toBeNull();
    expect(record).toMatchObject({ worktreeBase: "main", worktreeBranch: expect.stringMatching(/^studio\//) });
    expect(registry.findTask(plain.id)).toMatchObject({ worktreePath: null, worktreeBranch: null });
    expect(launches).toContain(record?.worktreePath);
    expect(launches).toContain(repo);
    expect(pool.taskCwd(task.id)).toBe(record?.worktreePath);
    expect(pool.taskCwd(plain.id)).toBe(repo);
    expect(pool.taskGitContext(task.id).worktree).toMatchObject({ base: "main" });
    expect(pool.taskGitContext(plain.id).worktree).toBeNull();
  });

  it("项目不是 git 仓库：创建被拒绝，不留下任务记录", async () => {
    const { pool, registry } = await setup("仓库 非git");
    const plainDir = path.join(scratch, "普通 目录");
    await mkdir(plainDir, { recursive: true });
    const plain = await pool.ensureProject(plainDir);
    await expect(pool.createTask({ projectId: plain.id, worktree: true })).rejects.toThrow(/git repository/);
    expect(registry.listTasks()).toHaveLength(0);
  });

  it("丢弃 worktree：目录和分支都没了，任务被归档并推送 taskRemoved，记录里的 worktree 字段清空", async () => {
    const { repo, pool, registry, project, removed } = await setup("仓库 丢弃");
    const task = await pool.createTask({ projectId: project.id, worktree: true });
    await pool.openTask(task.id);
    const wtPath = registry.findTask(task.id)?.worktreePath ?? "";

    await pool.discardWorktree(task.id);
    await expect(access(wtPath)).rejects.toThrow();
    expect(sh(repo, "branch", "--format=%(refname:short)")).toBe("main");
    expect(removed).toEqual([task.id]);
    expect(registry.findTask(task.id)).toMatchObject({ archived: true, worktreePath: null, worktreeBranch: null });
    expect(pool.referencedWorktreePaths(project.id)).toEqual([]);
  });

  it("worktree 目录被删后重启：任务只能查看，启动被拒绝（worktree_missing），不会拉起 omp，也不会退回项目目录", async () => {
    const first = await setup("仓库 已删除");
    const task = await first.pool.createTask({ projectId: first.project.id, worktree: true });
    await first.pool.openTask(task.id);
    const wtPath = first.registry.findTask(task.id)?.worktreePath ?? "";
    await first.pool.shutdown();
    await rm(wtPath, { recursive: true, force: true });

    const second = await setup("仓库 已删除", first.repo);
    const before = second.launches.length;
    await second.pool.openTask(task.id);
    const state = second.pool.listTasks().find((candidate) => candidate.id === task.id);
    expect(state).toMatchObject({ status: "error", error: { kind: "worktree_missing" } });
    expect(second.launches).toHaveLength(before);
  });

  it("/wt 漂移到另一个 worktree：合并和丢弃被拒绝，指出实际与记录目录，不改绑记录也不写任何 worktree", async () => {
    const repo = await makeRepo(scratch, "仓库 wt 漂移");
    const otherWt = path.join(scratch, "另一个 worktree 目录");
    sh(repo, "worktree", "add", "-b", "studio/other", otherWt);
    const fixture = await fixtureWithOsc7(otherWt);
    const { pool, registry, project, until } = await setup("仓库 wt 漂移", repo, { fixture });
    const task = await pool.createTask({ projectId: project.id, worktree: true });
    const record = registry.findTask(task.id);
    const oldWt = record?.worktreePath ?? "";
    const oldBranch = record?.worktreeBranch ?? "";
    await put(oldWt, "drift.txt", "drift\n");
    sh(oldWt, "add", "-A");
    sh(oldWt, "commit", "-m", "待合并");
    const mainHead = sh(repo, "rev-parse", "HEAD");

    await pool.openTask(task.id);
    await until((state) => state.id === task.id && state.cwd === otherWt);
    expect(registry.findTask(task.id)).toMatchObject({
      cwd: otherWt,
      worktreePath: oldWt,
      worktreeBranch: oldBranch,
    });
    const context = pool.taskGitContext(task.id);
    expect(context).toMatchObject({
      cwd: otherWt,
      worktree: { path: oldWt, branch: oldBranch, base: "main" },
    });

    const mergeError = await errorOf(mergeWorktree(repo, oldWt, oldBranch, "main", context.cwd));
    expect(mergeError.message).toMatch(/refusing/i);
    expect(mergeError.message).toContain(oldWt);
    expect(mergeError.message).toContain(otherWt);

    const discardError = await errorOf(pool.discardWorktree(task.id));
    expect(discardError.message).toMatch(/refusing/i);
    expect(discardError.message).toContain(oldWt);
    expect(discardError.message).toContain(otherWt);

    expect(sh(repo, "rev-parse", "HEAD")).toBe(mainHead);
    expect(
      await access(oldWt).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
    expect(sh(repo, "branch", "--format=%(refname:short)")).toContain(oldBranch);
    expect(registry.findTask(task.id)).toMatchObject({
      archived: false,
      cwd: otherWt,
      worktreePath: oldWt,
      worktreeBranch: oldBranch,
    });
  }, 60_000);

  it("共享 worktree：另一个任务（含已归档）引用同一 worktree 时丢弃被拒绝，目录和分支保留", async () => {
    const { repo, pool, registry, project } = await setup("仓库 共享");
    const task = await pool.createTask({ projectId: project.id, worktree: true });
    const record = registry.findTask(task.id);
    const wtPath = record?.worktreePath ?? "";
    const branch = record?.worktreeBranch ?? "";
    const shared = await registry.addTask({
      projectId: project.id,
      sessionFile: null,
      title: "分叉",
      model: null,
      thinkingLevel: null,
      worktree: { path: wtPath, branch, base: "main" },
    });
    await registry.updateTask(shared.id, { archived: true });

    const error = await errorOf(pool.discardWorktree(task.id));
    expect(error.message).toMatch(/shared with another task/i);
    expect(
      await access(wtPath).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
    expect(sh(repo, "branch", "--format=%(refname:short)")).toContain(branch);
    expect(registry.findTask(task.id)).toMatchObject({
      archived: false,
      worktreePath: wtPath,
      worktreeBranch: branch,
    });
  });

  it("worktree 目录已被删除：丢弃被拒绝，不删分支也不归档", async () => {
    const { repo, pool, registry, project } = await setup("仓库 目录没了");
    const task = await pool.createTask({ projectId: project.id, worktree: true });
    const record = registry.findTask(task.id);
    const wtPath = record?.worktreePath ?? "";
    const branch = record?.worktreeBranch ?? "";
    await rm(wtPath, { recursive: true, force: true });

    const error = await errorOf(pool.discardWorktree(task.id));
    expect(error.message).toMatch(/refusing/i);
    expect(error.message).toContain(wtPath);
    expect(sh(repo, "branch", "--format=%(refname:short)")).toContain(branch);
    expect(registry.findTask(task.id)).toMatchObject({
      archived: false,
      worktreePath: wtPath,
      worktreeBranch: branch,
    });
  });

  it("worktree 分支被更换：丢弃被拒绝，指出实际分支和记录分支，不删分支也不归档", async () => {
    const { repo, pool, registry, project } = await setup("仓库 分支变化");
    const task = await pool.createTask({ projectId: project.id, worktree: true });
    const record = registry.findTask(task.id);
    const wtPath = record?.worktreePath ?? "";
    const branch = record?.worktreeBranch ?? "";
    sh(wtPath, "checkout", "-b", "feature/other");

    const error = await errorOf(pool.discardWorktree(task.id));
    expect(error.message).toMatch(/refusing/i);
    expect(error.message).toContain(wtPath);
    expect(error.message).toContain("feature/other");
    expect(error.message).toContain(branch);
    expect(
      await access(wtPath).then(
        () => true,
        () => false,
      ),
    ).toBe(true);
    expect(sh(repo, "branch", "--format=%(refname:short)").split(/\r?\n/)).toEqual(
      expect.arrayContaining([branch, "feature/other"]),
    );
    expect(registry.findTask(task.id)).toMatchObject({
      archived: false,
      worktreePath: wtPath,
      worktreeBranch: branch,
    });
  });
});
