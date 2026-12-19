// 通用 tabs（Tabs.tsx）：19.8 /jobs 的 tabs 项带 icon / badge / tone / close；close 只取消对应运行中作业（action close-tab, value=tab id），
// 不切换当前 tab。渲染用 SSR 核对结构与无障碍属性，事件形状用导出的纯函数核对。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DocNode } from "../src/shared/tsp/document.ts";
import type { TspTabsProps } from "../src/shared/tsp/tsp.generated.ts";

// Tabs 的渲染依赖链（TspSpans → actions → 文件预览 / 终端 store）在模块加载时注册 window.studio 回调；
// 静态 import 会在 stub 之前执行，所以这里先补最小的 window 再按需加载。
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
  },
});
const { Tabs, tabCloseEvent, tabSelectEvent } = await import(
  // @ts-expect-error -- tsconfig.node 没开 jsx；这个单测由 vitest 转换 .tsx
  "../src/renderer/src/features/tsp/interactive/Tabs.tsx"
);

const ctx = {
  taskId: "task-1" as never,
  sf: "s:1",
  send: () => undefined,
  keys: () => undefined,
};

function tabsNode(p: TspTabsProps): DocNode {
  return { id: "bar/tabs", k: "tabs", p: p as unknown as Record<string, unknown>, c: [], parent: "bar" };
}

describe("Tabs：icon / badge / tone / close", () => {
  const items: TspTabsProps["items"] = [
    {
      id: "sleep-3",
      icon: "bash",
      label: "sleep 30",
      badge: "3.1s",
      tone: "pending",
      aria: "sleep 30, Running, 3.1s",
      title: "sleep 30\nRunning · bash · sleep-3",
      close: "Cancel job: sleep 30",
    },
    {
      id: "sleep-1",
      icon: "bash",
      label: "sleep 2",
      badge: "2.0s",
      tone: "success",
      aria: "sleep 2, Done, 2.0s",
      title: "sleep 2\nDone · bash · sleep-1",
    },
  ];

  const html = renderToStaticMarkup(createElement(Tabs, { node: tabsNode({ items, active: "sleep-3" }), ctx }));

  it("画 icon、badge、tone、title/aria 和选中态", () => {
    expect(html).toContain('data-tone="pending"');
    expect(html).toContain('data-tone="success"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-label="sleep 30, Running, 3.1s"');
    expect(html).toContain('title="sleep 30\nRunning · bash · sleep-3"');
    expect(html).toContain('class="ui-tab-badge">3.1s<');
    expect(html).toContain('class="ui-tab-badge">2.0s<');
    expect(html).toContain('class="tsp-ico"');
    expect(html).toContain("sleep 30");
    expect(html).toContain("sleep 2");
  });

  it("只有带 close 的运行中 tab 画 × 按钮（已完成作业没有）", () => {
    expect(html.match(/class="ui-tab-close"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Cancel job: sleep 30"');
    expect(html).toContain('title="Cancel job: sleep 30"');
    expect(html).not.toContain('aria-label="Cancel job: sleep 2"');
  });

  it("选中发 select / activate，× 发 close-tab 且 value 是对应 tab id", () => {
    expect(tabSelectEvent("s:1", "bar/tabs", "sleep-1")).toEqual({
      ev: "select",
      sf: "s:1",
      id: "bar/tabs",
      item: "sleep-1",
    });
    expect(tabSelectEvent("s:1", "bar/tabs", "sleep-1", true)).toEqual({
      ev: "activate",
      sf: "s:1",
      id: "bar/tabs",
      item: "sleep-1",
    });
    expect(tabCloseEvent("s:1", "bar/tabs", "sleep-3")).toEqual({
      ev: "action",
      sf: "s:1",
      id: "bar/tabs",
      act: "close-tab",
      value: "sleep-3",
    });
  });

  it("variant=segmented 仍是 ui-seg，标签是直接子按钮", () => {
    const segmented = renderToStaticMarkup(
      createElement(Tabs, {
        node: tabsNode({
          items: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          active: "b",
          variant: "segmented",
        }),
        ctx,
      }),
    );
    expect(segmented).toContain('class="ui-seg"');
    expect(segmented).not.toContain('class="ui-tabs"');
    expect(segmented).not.toContain("ui-tab-close");
  });
});
