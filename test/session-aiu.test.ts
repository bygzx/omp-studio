// 会话 AI credits 与缺失计量（src/main/history/session-usage.ts + usage-format.ts）：
// - omp 19.8 的会话文件里，assistant 消息和 model_usage 的 usage 带 aiu.nano（1 AIU = 1e9 nano-AIU）、aiuMissing、tokensMissing；
// - task 工具结果 details.usage 只是子代理自己转录的重复汇总，不算进主会话（否则和子代理自己的转录重复计数）；
// - 没有 aiu / aiuMissing 的旧转录或不上报 billing frame 的账号没有 aiu 字段（不出现虚假 0）；有 aiuMissing 时 unknownCalls 让数值成为下限；
// - tokensMissing 只提示 token 和美元可能少算，不改变已有 token / 美元累计。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { summarizeSessionUsage, totalUsage } from "../src/main/history/session-usage.ts";
import { readSessionUsage } from "../src/main/tsp/session-files.ts";
import type { SessionStats } from "../src/shared/omp-wire/rpc-wire.generated.ts";
import { formatAiuCredits } from "../src/renderer/src/features/composer/usage-format.ts";

const user = (id: string, parentId: string | null) =>
  JSON.stringify({ type: "message", id, parentId, message: { role: "user", content: [] } });

function usage(extra: Record<string, unknown> = {}, total = 10, cost = 0.01) {
  return {
    input: total,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: total,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
    ...extra,
  };
}

const reply = (
  id: string,
  parentId: string | null,
  model: string,
  usageFields: Record<string, unknown> = {},
  total = 10,
  cost = 0.01,
  provider = "github-copilot",
) =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    message: {
      role: "assistant",
      provider,
      model,
      usage: usage(usageFields, total, cost),
    },
  });

const modelUsage = (
  id: string,
  parentId: string | null,
  model: string,
  usageFields: Record<string, unknown> = {},
  total = 10,
  cost = 0.01,
  provider = "github-copilot",
  entryExtra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    type: "model_usage",
    id,
    parentId,
    purpose: "recap",
    api: "openai-responses",
    provider,
    model,
    usage: usage(usageFields, total, cost),
    stopReason: "stop",
    ...entryExtra,
  });

describe("AIU（nano-AIU）与缺失计量", () => {
  it("完整计量：assistant 和 model_usage 的 aiu.nano 按模型相加，会话合计等于各模型之和", () => {
    const text = [
      user("u1", null),
      reply("a1", "u1", "claude-sonnet-4.5", { aiu: { nano: 1_000_000_000 } }),
      modelUsage("m1", "a1", "gpt-5.5", { aiu: { nano: 500_000_000 } }),
      reply("a2", "m1", "claude-sonnet-4.5", { aiu: { nano: 285_520_000 } }),
    ].join("\n");
    const summary = summarizeSessionUsage(text);
    expect(summary.aiu).toEqual({ nano: 1_785_520_000, unknownCalls: 0 });
    expect(summary.tokensMissingCalls).toBeUndefined();
    const byModel = new Map(summary.models.map((row) => [row.modelId, row]));
    expect(byModel.get("claude-sonnet-4.5")?.aiu).toEqual({ nano: 1_285_520_000, unknownCalls: 0 });
    expect(byModel.get("gpt-5.5")?.aiu).toEqual({ nano: 500_000_000, unknownCalls: 0 });
    const summed = summary.models.reduce(
      (acc, row) => ({
        nano: acc.nano + (row.aiu?.nano ?? 0),
        unknownCalls: acc.unknownCalls + (row.aiu?.unknownCalls ?? 0),
      }),
      { nano: 0, unknownCalls: 0 },
    );
    expect(summed).toEqual(summary.aiu);
    expect(formatAiuCredits(summary.aiu!)).toBe("1.7855");
    expect(totalUsage(summary).aiu).toEqual(summary.aiu);
    expect(totalUsage(summary).tokensMissingCalls).toBeUndefined();
  });

  it("缺失字段：没有 aiu/aiuMissing 的旧转录或账号不出现虚假 0；只上报 0 也不显示 AIU", () => {
    const legacy = summarizeSessionUsage([user("u1", null), reply("a1", "u1", "opus")].join("\n"));
    expect(legacy.aiu).toBeUndefined();
    expect("aiu" in legacy).toBe(false);
    expect("aiu" in legacy.models[0]!).toBe(false);
    expect("tokensMissingCalls" in legacy).toBe(false);
    expect("tokensMissingCalls" in legacy.models[0]!).toBe(false);
    expect(totalUsage(legacy).aiu).toBeUndefined();

    const zero = summarizeSessionUsage([user("u1", null), reply("a1", "u1", "opus", { aiu: { nano: 0 } })].join("\n"));
    expect(zero.aiu).toBeUndefined();
    expect("aiu" in zero).toBe(false);
    expect("aiu" in zero.models[0]!).toBe(false);
  });

  it("部分计量：aiuMissing 计入 unknownCalls 并把总量标为下限；没有 billing frame 的普通调用不计未知", () => {
    const text = [
      user("u1", null),
      reply("a1", "u1", "claude-sonnet-4.5", { aiu: { nano: 500_000_000 } }),
      reply("a2", "a1", "claude-sonnet-4.5", { aiuMissing: true }),
      modelUsage("m1", "a2", "gpt-5.5", { aiuMissing: true }),
      // 失败在任何 token 之前、或不上报 billing frame 的 provider：既不算已上报也不算 unknown。
      reply("a3", "m1", "opus", {}, 0, 0, "anthropic"),
    ].join("\n");
    const summary = summarizeSessionUsage(text);
    expect(summary.aiu).toEqual({ nano: 500_000_000, unknownCalls: 2 });
    expect(formatAiuCredits(summary.aiu!)).toBe("0.5000+");
    const byModel = new Map(summary.models.map((row) => [row.modelId, row]));
    expect(byModel.get("claude-sonnet-4.5")?.aiu).toEqual({ nano: 500_000_000, unknownCalls: 1 });
    expect(byModel.get("gpt-5.5")?.aiu).toEqual({ nano: 0, unknownCalls: 1 });
    expect(byModel.get("opus")?.aiu).toBeUndefined();
    // 只有缺失、没有已上报金额时也是下限（0.0000+），不是 0。
    const onlyMissing = summarizeSessionUsage(
      [user("u1", null), reply("a1", "u1", "opus", { aiuMissing: true })].join("\n"),
    );
    expect(onlyMissing.aiu).toEqual({ nano: 0, unknownCalls: 1 });
    expect(formatAiuCredits(onlyMissing.aiu!)).toBe("0.0000+");
  });

  it("tokensMissing：统计缺失 token 的调用数，已有 token 和美元累计不变", () => {
    const text = [
      user("u1", null),
      // Kiro 路径只报 tokensMissing，不带 aiu（19.8 实测和 Copilot billing frame 路径互斥）。
      reply("a1", "u1", "kiro-fake-1", { tokensMissing: true }, 0, 0, "kiro-fake"),
      modelUsage("m1", "a1", "kiro-fake-1", { tokensMissing: true }, 0, 0, "kiro-fake"),
      reply("a2", "m1", "claude-sonnet-4.5", { aiu: { nano: 1_000_000_000 } }, 10, 0.01),
      reply("a3", "a2", "claude-sonnet-4.5", { aiu: { nano: 1_500_000_000 } }, 5, 0.02),
    ].join("\n");
    const summary = summarizeSessionUsage(text);
    expect(summary.tokensMissingCalls).toBe(2);
    expect(summary.models.find((row) => row.modelId === "kiro-fake-1")?.tokensMissingCalls).toBe(2);
    expect(summary.models.find((row) => row.modelId === "kiro-fake-1")?.total).toBe(0);
    expect(summary.models.find((row) => row.modelId === "kiro-fake-1")?.aiu).toBeUndefined();
    expect(summary.models.find((row) => row.modelId === "claude-sonnet-4.5")?.total).toBe(15);
    expect(summary.models.find((row) => row.modelId === "claude-sonnet-4.5")?.cost).toBeCloseTo(0.03);
    expect(totalUsage(summary).tokens.total).toBe(15);
    expect(totalUsage(summary).tokensMissingCalls).toBe(2);
    expect(formatAiuCredits(summary.aiu!)).toBe("2.5000");
  });

  it("主会话/子代理/按模型不重复计数：task 工具结果里重复汇总的子代理用量不算，也不产生空模型行", () => {
    const taskResult = JSON.stringify({
      type: "message",
      id: "t1",
      parentId: "a1",
      message: {
        role: "toolResult",
        toolCallId: "task_1",
        toolName: "task",
        content: [{ type: "text", text: "done" }],
        details: {
          usage: usage({}, 12, 0.00006),
        },
        isError: false,
      },
    });
    const text = [
      user("u1", null),
      reply("a1", "u1", "claude-sonnet-4.5", { aiu: { nano: 1_000_000_000 } }, 10, 0.01),
      taskResult,
      reply("a2", "t1", "gpt-5.5", { aiu: { nano: 500_000_000 } }, 20, 0.02),
    ].join("\n");
    const summary = summarizeSessionUsage(text);
    expect(summary.models).toHaveLength(2);
    expect(summary.models.some((row) => row.provider === "" || row.modelId === "")).toBe(false);
    expect(summary.aiu).toEqual({ nano: 1_500_000_000, unknownCalls: 0 });
    expect(totalUsage(summary).tokens.total).toBe(30);
    const totalCost = summary.models.reduce((sum, row) => sum + row.cost, 0);
    expect(totalCost).toBeCloseTo(0.03);
    expect(summary.models.reduce((sum, row) => sum + (row.aiu?.nano ?? 0), 0)).toBe(1_500_000_000);
  });

  it("压缩窗口：当前窗口和 whole 各自带 AIU 与缺失计数；off-branch 的迟到用量不算", () => {
    const text = [
      user("u1", null),
      reply("a1", "u1", "opus", { aiu: { nano: 1_000_000_000 }, tokensMissing: true }, 1000, 1),
      reply("a2", "a1", "opus", { aiu: { nano: 500_000_000 } }, 200, 0.2),
      JSON.stringify({ type: "compaction", id: "c1", parentId: "a2", firstKeptEntryId: "a2" }),
      reply("a3", "c1", "opus", { aiu: { nano: 250_000_000 } }, 30, 0.03),
      modelUsage("late", "a1", "haiku", { aiu: { nano: 7_000_000_000 } }, 500, 5, "github-copilot", {
        activeLeafId: "a3",
      }),
    ].join("\n");
    const summary = summarizeSessionUsage(text);
    expect(summary.aiu).toEqual({ nano: 750_000_000, unknownCalls: 0 });
    expect(summary.tokensMissingCalls).toBeUndefined();
    expect(summary.whole?.aiu).toEqual({ nano: 1_750_000_000, unknownCalls: 0 });
    expect(summary.whole?.tokensMissingCalls).toBe(1);
    expect(summary.models.map((row) => row.modelId)).toEqual(["opus"]);
    expect(summary.models[0]?.aiu).toEqual({ nano: 750_000_000, unknownCalls: 0 });
  });
});

describe("omp 19.8 样本 fixture 解析", () => {
  const fixture = path.resolve(import.meta.dirname, "..", "fixtures", "omp-session", "aiu-19-8.jsonl");

  it("会话文件样本：assistant + model_usage 的 AIU/缺失字段、task 工具结果不重复计数", async () => {
    const text = await readFile(fixture, "utf8");
    const summary = summarizeSessionUsage(text);
    const byModel = new Map(summary.models.map((row) => [`${row.provider}/${row.modelId}`, row]));
    expect(summary.models).toHaveLength(4);
    expect(summary.models.some((row) => row.provider === "" || row.modelId === "")).toBe(false);

    const sonnet = byModel.get("github-copilot/claude-sonnet-4.5");
    expect(sonnet).toMatchObject({
      input: 30,
      output: 6,
      total: 36,
      requests: 3,
      aiu: { nano: 1_285_520_000, unknownCalls: 1 },
    });
    expect(sonnet?.cost).toBeCloseTo(0.00018);
    expect(sonnet?.tokensMissingCalls).toBeUndefined();
    const gpt = byModel.get("github-copilot/gpt-5.5");
    expect(gpt).toMatchObject({
      input: 10,
      output: 2,
      total: 12,
      requests: 1,
      aiu: { nano: 500_000_000, unknownCalls: 0 },
    });
    expect(gpt?.cost).toBeCloseTo(0.000014);
    const anthropic = byModel.get("anthropic/claude-sonnet-4.5");
    expect(anthropic).toMatchObject({ input: 30, output: 0, total: 30, requests: 1 });
    expect(anthropic?.cost).toBeCloseTo(0.03);
    expect(anthropic?.aiu).toBeUndefined();
    expect(anthropic && "aiu" in anthropic).toBe(false);
    const kiro = byModel.get("kiro-fake/kiro-fake-1");
    expect(kiro).toMatchObject({ input: 0, output: 0, total: 0, requests: 1, tokensMissingCalls: 1 });
    expect(kiro?.aiu).toBeUndefined();
    expect(kiro && "aiu" in kiro).toBe(false);

    expect(summary.compactions).toBe(0);
    expect(summary.whole).toBeNull();
    expect(summary.aiu).toEqual({ nano: 1_785_520_000, unknownCalls: 1 });
    expect(summary.tokensMissingCalls).toBe(1);
    expect(formatAiuCredits(summary.aiu!)).toBe("1.7855+");
    expect(totalUsage(summary)).toMatchObject({
      tokens: { input: 70, output: 8, cacheRead: 0, cacheWrite: 0, total: 78 },
      requests: 6,
      wholeTokens: 78,
      aiu: { nano: 1_785_520_000, unknownCalls: 1 },
      tokensMissingCalls: 1,
    });
    expect(await readSessionUsage(fixture)).toEqual(summary);
  });

  it("RPC get_session_stats 样本：SessionAiu 单位是 nano-AIU，unknownCalls / tokensMissingCalls 可直接展示", async () => {
    const file = path.resolve(import.meta.dirname, "..", "fixtures", "rpc", "session-stats-aiu-19-8.ndjson");
    const lines = (await readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { kind: string; frame?: { command?: string; success?: boolean; data?: unknown } },
      );
    const meta = lines.find((line) => line.kind === "meta") as { note?: string } | undefined;
    expect(meta?.note).toContain("synthetic");
    expect(meta?.note).toContain("NOT a real capture");
    const response = lines.find((line) => line.kind === "out" && line.frame?.command === "get_session_stats");
    expect(response?.frame?.success).toBe(true);
    const stats = response?.frame?.data as SessionStats;
    expect(stats.sessionFile).toBe("/work/sessions/01a20000-0000-7000-8000-000000000021.jsonl");
    expect(stats.aiu).toEqual({ nano: 1_785_520_000, unknownCalls: 1 });
    expect(formatAiuCredits(stats.aiu!)).toBe("1.7855+");
    expect(stats.tokensMissingCalls).toBe(1);
    expect(stats.cost).toBeCloseTo(0.030194);
    expect(stats.tokens.total).toBe(78);
  });
});
