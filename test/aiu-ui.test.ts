// 用量 UI 的 AI credits / 缺失计量展示（静态渲染）：有字段才显示（不出现虚假 0）、unknownCalls 标下限、tokensMissing 提示 token 和美元可能少算；
// 美元和订阅相关展示不变。ModelBreakdown 用 getSessionModelUsage 的 SessionModelUsage；UsageDialog 的会话块用 TaskState.sessionUsage。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ModelUsage, SessionModelUsage, TaskState } from "../src/shared/ipc.ts";

vi.mock("../src/renderer/src/i18n/use-t.ts", async () => {
  const { createT } = await import("../src/shared/i18n/index.ts");
  return { useT: () => createT("zh-CN"), useLocale: () => "zh-CN" };
});

const noop = (): void => undefined;
const doc = {
  addEventListener: noop,
  removeEventListener: noop,
  visibilityState: "visible",
  body: null,
  documentElement: null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop }),
};
Object.assign(globalThis, {
  document: doc,
  localStorage: new Proxy({}, { get: () => noop }),
  window: {
    studio: new Proxy({}, { get: () => () => Promise.resolve({}) }),
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    innerWidth: 1024,
    innerHeight: 768,
    localStorage: new Proxy({}, { get: () => noop }),
    setInterval: () => 0,
    clearInterval: noop,
  },
});

// @ts-expect-error -- tsconfig.node 没开 jsx；这个单测由 vitest 转换 .tsx
const { ModelBreakdown } = await import("../src/renderer/src/features/composer/ModelBreakdown.tsx");
// @ts-expect-error -- 同上
const { SessionUsagePanel } = await import("../src/renderer/src/features/composer/UsageDialog.tsx");

const modelRow = (overrides: Partial<ModelUsage> = {}): ModelUsage => ({
  provider: "github-copilot",
  modelId: "claude-sonnet-4.5",
  input: 25,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  total: 30,
  cost: 0.03,
  requests: 4,
  ...overrides,
});

const usage = (overrides: Partial<SessionModelUsage> = {}): SessionModelUsage => ({
  models: [modelRow()],
  compactions: 0,
  whole: null,
  ...overrides,
});

const task = (sessionUsage: TaskState["sessionUsage"]): TaskState =>
  ({
    id: "task-1",
    model: null,
    sessionUsage,
  }) as unknown as TaskState;

const renderBreakdown = (data: SessionModelUsage) =>
  renderToStaticMarkup(createElement(ModelBreakdown, { task: task(null), load: { kind: "ready", data } }));

const renderSessionPanel = (sessionUsage: TaskState["sessionUsage"]) =>
  renderToStaticMarkup(createElement(SessionUsagePanel, { usage: sessionUsage }));

describe("ModelBreakdown 的 AI credits 与缺失计量", () => {
  it("完整计量：显示会话和按模型的 AI credits（nano-AIU 换算成 4 位小数），不显示下限或缺失提示", () => {
    const html = renderBreakdown(
      usage({
        aiu: { nano: 3_785_520_000, unknownCalls: 0 },
        models: [modelRow({ aiu: { nano: 3_285_520_000, unknownCalls: 0 } })],
      }),
    );
    expect(html).toContain('data-testid="model-usage-aiu"');
    expect(html).toContain("3.7855");
    expect(html).toContain('data-testid="model-usage-aiu-row"');
    expect(html).toContain("3.2855");
    expect(html).not.toContain("model-usage-aiu-lower");
    expect(html).not.toContain("model-usage-tokens-missing");
    expect(html).toContain("$0.03");
  });

  it("部分计量：unknownCalls 让 AI credits 带 + 并说明下限；tokensMissing 提示 token 和美元可能少算", () => {
    const html = renderBreakdown(
      usage({
        aiu: { nano: 3_785_520_000, unknownCalls: 2 },
        tokensMissingCalls: 3,
        models: [modelRow({ aiu: { nano: 3_285_520_000, unknownCalls: 1 }, tokensMissingCalls: 1 })],
      }),
    );
    expect(html).toContain('data-testid="model-usage-aiu"');
    expect(html).toContain("3.7855+");
    expect(html).toContain('data-lower-bound="true"');
    expect(html).toContain('data-testid="model-usage-aiu-lower"');
    expect(html).toContain("2 次调用没有计费帧");
    expect(html).toContain("3.2855+");
    expect(html).toContain('data-testid="model-usage-tokens-missing"');
    expect(html).toContain("3 次调用没有上报 token，token 和美元可能少算");
    // 美元仍照常显示。
    expect(html).toContain("$0.03");
  });

  it("没有 aiu 字段：不显示 AI credits 或虚假 0，token 和费用照旧", () => {
    const html = renderBreakdown(usage());
    expect(html).not.toContain("model-usage-aiu");
    expect(html).not.toContain("AI Credits");
    expect(html).not.toContain("0.0000");
    expect(html).toContain('data-testid="model-usage"');
    expect(html).toContain("$0.03");
  });

  it("压缩过的 whole 行也显示含压缩前的 AI credits 和缺失提示", () => {
    const html = renderBreakdown(
      usage({
        compactions: 1,
        whole: {
          total: 130,
          cost: 0.13,
          aiu: { nano: 1_000_000_000, unknownCalls: 0 },
          tokensMissingCalls: 1,
        },
      }),
    );
    expect(html).toContain('data-testid="model-usage-whole"');
    expect(html).toContain('data-testid="model-usage-whole-aiu"');
    expect(html).toContain("1.0000");
    expect(html).toContain('data-testid="model-usage-whole-tokens-missing"');
    expect(html).toContain("1 次调用没有上报 token，token 和美元可能少算");
  });
});

describe("UsageDialog 的会话 AI credits 块", () => {
  const sessionUsage = (overrides: Partial<NonNullable<TaskState["sessionUsage"]>> = {}) => ({
    tokens: { input: 25, output: 5, cacheRead: 0, cacheWrite: 0, total: 30 },
    cost: 0.03,
    premiumRequests: 0,
    ...overrides,
  });

  it("完整计量显示 AI credits；部分计量带 +、下限说明和 tokensMissing 提示", () => {
    const complete = renderSessionPanel(sessionUsage({ aiu: { nano: 4_285_520_000, unknownCalls: 0 } }));
    expect(complete).toContain('data-testid="usage-session"');
    expect(complete).toContain('data-testid="usage-session-aiu"');
    expect(complete).toContain("4.2855");
    expect(complete).not.toContain("usage-session-aiu-lower");
    expect(complete).not.toContain("usage-session-tokens-missing");

    const partial = renderSessionPanel(
      sessionUsage({ aiu: { nano: 4_285_520_000, unknownCalls: 2 }, tokensMissingCalls: 3 }),
    );
    expect(partial).toContain("4.2855+");
    expect(partial).toContain('data-testid="usage-session-aiu-lower"');
    expect(partial).toContain("2 次调用没有计费帧");
    expect(partial).toContain('data-testid="usage-session-tokens-missing"');
    expect(partial).toContain("3 次调用没有上报 token，token 和美元可能少算");
  });

  it("没有 aiu/tokensMissing 或草稿（null）时不渲染这块，不出现虚假 0", () => {
    expect(renderSessionPanel(sessionUsage())).toBe("");
    expect(renderSessionPanel(null)).toBe("");
    const onlyMissing = renderSessionPanel(sessionUsage({ tokensMissingCalls: 1 }));
    expect(onlyMissing).not.toContain("usage-session-aiu");
    expect(onlyMissing).toContain('data-testid="usage-session-tokens-missing"');
  });
});
