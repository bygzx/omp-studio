// 真实 omp 冒烟：隔离 agent 目录 + 隔离会话，验证 `/handoff --local` 不经模型、生成可审阅的本地 brief，原会话不新增消息/压缩/交接记录。
// 默认跳过（不调真实模型也不需要 key，但需要 PATH 上有 omp 19.5+）：
//   STUDIO_REAL_OMP=1 npx vitest run test/handoff-local-real-omp.test.ts
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskState } from "../src/shared/ipc.ts";
import { parseLocalHandoffNotice } from "../src/shared/tsp/local-handoff.ts";
import { findOmpOnPath } from "../src/main/omp/discover.ts";
import { buildTspArgs } from "../src/main/omp/launch-args.ts";
import { TaskPool } from "../src/main/tasks/task-pool.ts";
import { TaskRegistry } from "../src/main/tasks/task-registry.ts";

const enabled = process.env["STUDIO_REAL_OMP"] === "1";
let scratch: string;
let pool: TaskPool | undefined;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), "omp-studio-handoff-local-"));
});
afterAll(async () => {
  await pool?.shutdown();
  await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const settings = () => ({
  locale: "zh-CN" as const,
  theme: "system" as const,
  reduceMotion: false,
  enterWhileRunning: "steer" as const,
  soundOnDone: false,
  copyOnSelect: true,
  toolHeadsOnly: false,
  groupToolCalls: true,
  terminalShell: null,
  fontSize: 15,
  yoloConfirmed: false,
  petEnabled: false,
  petTalk: false,
  promptEnhance: {
    style: "polish" as const,
    customInstruction: "",
    includeHistory: true,
    includeGit: false,
  },
  backdrop: "theme" as const,
  backdropStrength: "medium" as const,
  customBackdrop: null,
  glass: false,
});

/** 一份最小可恢复的 omp 会话：一条用户请求，没有助手回复（不需要模型）。 */
function seededSession(id: string, cwd: string, request: string): string {
  return (
    [
      {
        type: "session",
        version: 3,
        id,
        timestamp: "2026-12-18T00:00:00.000Z",
        cwd,
      },
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-18T00:00:01.000Z",
        message: {
          role: "user",
          content: [{ type: "text", text: request }],
          timestamp: 1_766_000_000_000,
        },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n"
  );
}

describe.skipIf(!enabled)("真实 omp：/handoff --local（隔离会话）", () => {
  it("生成 brief（位置、内容、继续入口），不调模型、不改原会话；没有任务时以原文失败", async () => {
    const omp = await findOmpOnPath();
    if (!omp) throw new Error("omp is not on PATH");
    const work = await mkdtemp(path.join(scratch, "case-"));
    const agentDir = path.join(work, "agent");
    const projectDir = path.join(work, "project");
    await mkdir(agentDir);
    await mkdir(projectDir);
    await writeFile(
      path.join(agentDir, "config.yml"),
      ["startup:", "  setupWizard: false", "modelRoles:", "  default: anthropic/claude-sonnet-4-5", ""].join("\n"),
      "utf8",
    );
    const sessionFile = path.join(agentDir, "sessions", "--handoff-smoke--", "session.jsonl");
    await mkdir(path.dirname(sessionFile), { recursive: true });
    const request = "Fix the path resolver without changing permissions.";
    const original = seededSession("handoff-smoke", projectDir, request);
    await writeFile(sessionFile, original, "utf8");

    const states: TaskState[] = [];
    const registry = new TaskRegistry(path.join(work, "tasks.json"));
    pool = new TaskPool({
      registry,
      getSettings: async () => settings(),
      tsp: {
        buildLaunch: async (record, project) => ({
          command: omp,
          args: buildTspArgs({
            cwd: project.path,
            model: record.model,
            thinkingLevel: record.thinkingLevel,
            resumeSessionFile: record.sessionFile,
          }),
          cwd: project.path,
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
        }),
        session: {
          appVersion: "0.0.0-test",
          appearance: () => ({ dark: true, reduceMotion: false }),
        },
      },
      events: {
        state: (state) => states.push(state),
        notice: () => {},
        taskRemoved: () => {},
      },
    });
    await pool.init();
    const project = await pool.ensureProject(projectDir);
    const resumed = await pool.resume({
      sessionFile,
      cwd: projectDir,
      projectId: project.id,
      title: "local handoff smoke",
      modifiedAt: Date.now(),
    });

    const result = await pool.runTaskCommand(resumed.id, { kind: "handoff", local: true });
    const brief = parseLocalHandoffNotice(result.text);
    expect(brief).not.toBeNull();
    expect(brief!.path).toBeTruthy();
    expect(brief!.continuation).toContain("/new");
    expect(brief!.continuation).toContain("No model was called");
    const saved = JSON.parse(await readFile(brief!.path, "utf8")) as {
      cwd: string;
      requests: string[];
      toolActivity: Record<string, unknown>;
    };
    expect(saved.cwd).toBe(projectDir);
    expect(saved.requests).toEqual([request]);
    expect(saved.toolActivity).toEqual({});
    // 原会话没有新增 user/assistant 消息、压缩或交接记录（omp 会追加 session_activation 等运行时元数据），任务也没出错。
    const entries = (await readFile(sessionFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries[0]?.["type"]).toBe("session");
    expect(entries[0]?.["id"]).toBe("handoff-smoke");
    const messages = entries.filter((entry) => entry["type"] === "message") as {
      message: { role: string; content: { type: string; text?: string }[] };
    }[];
    expect(messages.map((entry) => entry.message.role)).toEqual(["user"]);
    expect(messages[0]?.message.content.map((part) => part.text).join("")).toContain(request);
    const forbidden = entries.filter((entry) => {
      const type = entry["type"];
      const customType = entry["customType"];
      return (
        type === "compaction" ||
        type === "branch_summary" ||
        type === "handoff" ||
        (typeof type === "string" && /handoff/i.test(type)) ||
        (typeof customType === "string" && /handoff/i.test(customType))
      );
    });
    expect(forbidden).toEqual([]);
    expect(pool.listTasks().find((task) => task.id === resumed.id)?.error).toBeNull();
    expect(states.some((state) => state.id === resumed.id && state.lastTurn !== null)).toBe(false);

    // 空会话没有可交接的任务：omp 返回失败通知，主进程以原文 reject，任务仍在。
    const fresh = await pool.createTask({ projectId: project.id });
    await expect(pool.runTaskCommand(fresh.id, { kind: "handoff", local: true })).rejects.toThrow(
      "No recorded task to hand off.",
    );
    expect(pool.listTasks().find((task) => task.id === fresh.id)?.error).toBeNull();
  }, 120_000);
});
