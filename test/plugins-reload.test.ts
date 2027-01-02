// 插件重载：单个任务（斜杠命令）和插件页批量入口共用 shared/omp-output 的版本判断与成功判据；失败不报成功，版本未知不发命令。
import { describe, expect, it, vi } from "vitest";
import {
  reloadPluginsInIdleTasks,
  reloadPluginsInTask,
  type PluginReloadHost,
  type PluginReloadStatus,
  type TaskCommand,
} from "../src/shared/omp-output/index.ts";

const LEGACY_OK =
  "Reloaded skills, slash commands, task agents, and MCP servers. Extension hooks and tools are unchanged; restart omp to apply their changes.";
const KEEP_OK = "Reloaded. Changes are held for the warm prompt cache; `/reload` applies them now.";
const QUEUED = "Reload queued; it runs once the agent yields.";

const ready = (version: string): PluginReloadStatus => ({ state: "ready", version });

function host(status: PluginReloadStatus, runResult: { text: string } = { text: "" }) {
  const getOmpStatus = vi.fn(async () => status);
  const runTaskCommand = vi.fn(async (_taskId: string, _cmd: TaskCommand): Promise<{ text: string }> => runResult);
  const reloadHost: PluginReloadHost<string> = { getOmpStatus, runTaskCommand };
  return { getOmpStatus, runTaskCommand, host: reloadHost };
}

describe("插件重载的版本分支与失败处理", () => {
  it("单个任务：19.7.0 用 /reload-plugins，19.7.1 起用 /reload keep", async () => {
    const legacy = host(ready("19.7.0"), { text: LEGACY_OK });
    await reloadPluginsInTask(legacy.host, "task-1");
    expect(legacy.runTaskCommand).toHaveBeenCalledWith("task-1", { kind: "reloadPlugins", mode: "legacy" });

    const keep = host(ready("19.7.1"), { text: KEEP_OK });
    await expect(reloadPluginsInTask(keep.host, "task-1")).resolves.toBe("done");
    expect(keep.runTaskCommand).toHaveBeenCalledWith("task-1", { kind: "reloadPlugins", mode: "keep" });
  });

  it("单个任务：忙时排队回执 resolve queued 而不是失败", async () => {
    const keep = host(ready("19.8.15"), { text: QUEUED });
    await expect(reloadPluginsInTask(keep.host, "task-1")).resolves.toBe("queued");
    expect(keep.runTaskCommand).toHaveBeenCalledWith("task-1", { kind: "reloadPlugins", mode: "keep" });
  });

  it("单个任务：非 Reloaded 的 toast 或 IPC 失败都不算成功", async () => {
    const failed = host(ready("19.8.0"), { text: "Error: could not reload plugins" });
    await expect(reloadPluginsInTask(failed.host, "task-1")).rejects.toThrow(/could not reload plugins/);

    const rejected = host(ready("19.8.0"));
    rejected.runTaskCommand.mockRejectedValueOnce(new Error("omp did not confirm /reload keep"));
    await expect(reloadPluginsInTask(rejected.host, "task-1")).rejects.toThrow(/did not confirm/);

    const empty = host(ready("19.8.0"), { text: "" });
    await expect(reloadPluginsInTask(empty.host, "task-1")).rejects.toThrow(/did not confirm/);
  });

  it("版本未知或 omp 未就绪时不发命令，避免旧命令被当成 prompt", async () => {
    for (const status of [ready("dev"), { state: "discovering" }]) {
      const current = host(status, { text: KEEP_OK });
      await expect(reloadPluginsInTask(current.host, "task-1")).rejects.toThrow();
      expect(current.runTaskCommand).not.toHaveBeenCalled();
    }
  });

  it("批量重载：按同一版本判断，逐个空闲任务用对应命令", async () => {
    const keep = host(ready("19.7.1"), { text: "Reloaded; the model already has the current context." });
    const result = await reloadPluginsInIdleTasks(keep.host, [
      { id: "a", status: "idle" },
      { id: "b", status: "idle" },
      { id: "c", status: "running" },
    ]);
    expect(result).toEqual({ busy: 1, done: 2, queued: 0, failures: [] });
    expect(keep.runTaskCommand).toHaveBeenCalledTimes(2);
    expect(keep.runTaskCommand).toHaveBeenNthCalledWith(1, "a", { kind: "reloadPlugins", mode: "keep" });
    expect(keep.runTaskCommand).toHaveBeenNthCalledWith(2, "b", { kind: "reloadPlugins", mode: "keep" });

    const legacy = host(ready("19.7.0"), { text: LEGACY_OK });
    await reloadPluginsInIdleTasks(legacy.host, [{ id: "a", status: "idle" }]);
    expect(legacy.runTaskCommand).toHaveBeenCalledWith("a", { kind: "reloadPlugins", mode: "legacy" });
  });

  it("批量重载：失败的任务不计入成功，也不影响其他任务", async () => {
    const current = host(ready("19.7.0"));
    current.runTaskCommand
      .mockResolvedValueOnce({ text: LEGACY_OK })
      .mockResolvedValueOnce({ text: "Error: reload failed" });
    const result = await reloadPluginsInIdleTasks(current.host, [
      { id: "a", status: "idle" },
      { id: "b", status: "idle" },
    ]);
    expect(current.runTaskCommand).toHaveBeenCalledTimes(2);
    expect(result.busy).toBe(0);
    expect(result.done).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(String(result.failures[0])).toContain("Error: reload failed");
  });

  it("批量重载：版本判断失败时一个任务都不发", async () => {
    const current = host(ready("dev"), { text: KEEP_OK });
    const result = await reloadPluginsInIdleTasks(current.host, [
      { id: "a", status: "idle" },
      { id: "b", status: "idle" },
    ]);
    expect(current.runTaskCommand).not.toHaveBeenCalled();
    expect(result.done).toBe(0);
    expect(result.queued).toBe(0);
    expect(result.failures).toHaveLength(1);
  });

  it("批量重载：完成与排队分别计数", async () => {
    const current = host(ready("19.8.15"));
    current.runTaskCommand.mockResolvedValueOnce({ text: KEEP_OK }).mockResolvedValueOnce({ text: QUEUED });
    const result = await reloadPluginsInIdleTasks(current.host, [
      { id: "a", status: "idle" },
      { id: "b", status: "idle" },
    ]);
    expect(result).toEqual({ busy: 0, done: 1, queued: 1, failures: [] });
    expect(current.runTaskCommand).toHaveBeenNthCalledWith(1, "a", { kind: "reloadPlugins", mode: "keep" });
    expect(current.runTaskCommand).toHaveBeenNthCalledWith(2, "b", { kind: "reloadPlugins", mode: "keep" });
  });
});
