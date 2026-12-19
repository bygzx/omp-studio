// omp 富文本块的 React 呈现：callout、可折叠 details、可切换 tabs、columns、cards、steps、stats、tree 和 [INFERENCE] 标签。
// 只用 createElement（同 render.ts，Node 单测和渲染进程共用）；文本都由 React 转义，不碰 dangerouslySetInnerHTML。
// 注意仓库约定：不用原生 `<details>`（Windows 原生提示走样，check.ts 会拦），折叠用自绘按钮 + hidden。
import { createElement as h, useState, type ReactNode } from "react";
import type { RichTone } from "./directives.ts";

export function Callout({
  tone,
  label,
  title,
  children,
}: {
  tone: RichTone;
  label: string;
  title: ReactNode;
  children: ReactNode;
}): ReactNode {
  return h(
    "div",
    { className: "md-callout", "data-tone": tone },
    h("div", { className: "md-callout-head" }, title ?? label),
    h("div", { className: "md-callout-body" }, children),
  );
}

export function Fold({ label, title, children }: { label: string; title: ReactNode; children: ReactNode }): ReactNode {
  const [open, setOpen] = useState(false);
  return h(
    "div",
    { className: "md-fold", "data-open": open ? "true" : "false" },
    h(
      "button",
      {
        type: "button",
        className: "md-fold-head",
        "aria-expanded": open,
        onClick: () => setOpen((value) => !value),
      },
      h("span", { className: "md-fold-chevron", "aria-hidden": true }, open ? "▾" : "▸"),
      h("span", { className: "md-fold-title" }, title ?? label),
    ),
    h("div", { className: "md-fold-body", hidden: !open }, children),
  );
}

export interface RichPanel {
  readonly title: ReactNode;
  readonly content: ReactNode;
}

export function Tabs({ panels }: { panels: readonly RichPanel[] }): ReactNode {
  const [active, setActive] = useState(0);
  const current = Math.min(active, panels.length - 1);
  return h(
    "div",
    { className: "md-tabs" },
    h(
      "div",
      { className: "md-tabs-bar", role: "tablist" },
      panels.map((panel, index) =>
        h(
          "button",
          {
            key: index,
            type: "button",
            role: "tab",
            className: "md-tab-btn",
            "aria-selected": index === current,
            tabIndex: index === current ? 0 : -1,
            onClick: () => setActive(index),
          },
          panel.title,
        ),
      ),
    ),
    panels.map((panel, index) =>
      h("div", { key: index, role: "tabpanel", className: "md-tab-panel", hidden: index !== current }, panel.content),
    ),
  );
}

export function Columns({ panels }: { panels: readonly RichPanel[] }): ReactNode {
  return h(
    "div",
    { className: "md-columns" },
    panels.map((panel, index) =>
      h(
        "div",
        { key: index, className: "md-column" },
        panel.title === null ? null : h("div", { className: "md-column-head" }, panel.title),
        h("div", { className: "md-column-body" }, panel.content),
      ),
    ),
  );
}

export function Cards({ panels }: { panels: readonly RichPanel[] }): ReactNode {
  return h(
    "div",
    { className: "md-cards" },
    panels.map((panel, index) =>
      h(
        "div",
        { key: index, className: "md-card" },
        panel.title === null ? null : h("div", { className: "md-card-head" }, panel.title),
        h("div", { className: "md-card-body" }, panel.content),
      ),
    ),
  );
}

export interface StepItem {
  readonly status: "done" | "failed" | "pending";
  readonly number: number;
  readonly content: ReactNode;
}

const STEP_GLYPH: Readonly<Record<StepItem["status"], string>> = {
  done: "✓",
  failed: "✗",
  pending: "○",
};

export function Steps({ items }: { items: readonly StepItem[] }): ReactNode {
  return h(
    "ol",
    { className: "md-steps" },
    items.map((item, index) =>
      h(
        "li",
        { key: index, className: "md-step", "data-status": item.status },
        h("span", { className: "md-step-mark", "aria-hidden": true }, STEP_GLYPH[item.status]),
        h("span", { className: "md-step-n" }, `${item.number}.`),
        h("div", { className: "md-step-body" }, item.content),
      ),
    ),
  );
}

export interface StatItem {
  readonly before?: string;
  readonly after?: string;
  readonly value?: string;
  readonly label: string;
  readonly delta?: number;
}

export function Stats({ items }: { items: readonly StatItem[] }): ReactNode {
  return h(
    "div",
    { className: "md-stats" },
    items.map((item, index) =>
      h(
        "div",
        { key: index, className: "md-stat" },
        h(
          "span",
          { className: "md-stat-value" },
          item.before !== undefined && item.after !== undefined
            ? [
                h("span", { key: "before", className: "md-stat-before" }, item.before),
                h("span", { key: "arrow", className: "md-stat-arrow", "aria-hidden": true }, " → "),
                h("span", { key: "after", className: "md-stat-after" }, item.after),
                item.delta === undefined
                  ? null
                  : h(
                      "span",
                      { key: "delta", className: "md-stat-delta" },
                      ` (${item.delta < 0 ? "−" : "+"}${Math.abs(item.delta)}%)`,
                    ),
              ]
            : h("span", { className: "md-stat-after" }, item.value),
        ),
        item.label === "" ? null : [" ", h("span", { key: "label", className: "md-stat-label" }, item.label)],
      ),
    ),
  );
}

export interface TreeNodeData {
  readonly label: ReactNode;
  readonly directory: boolean;
  readonly others: ReactNode;
  readonly children: readonly TreeNodeData[];
}

function TreeBranch({ nodes, prefix }: { nodes: readonly TreeNodeData[]; prefix: string }): ReactNode {
  return nodes.map((node, index) => {
    const last = index === nodes.length - 1;
    const branch = `${prefix}${last ? "└── " : "├── "}`;
    const childPrefix = `${prefix}${last ? "    " : "│   "}`;
    return h(
      "div",
      { key: index, className: "md-tree-item" },
      h(
        "div",
        { className: "md-tree-row" },
        h("span", { className: "md-tree-branch", "aria-hidden": true }, branch),
        h("span", { className: node.directory ? "md-tree-dir" : "md-tree-label" }, node.label),
      ),
      node.others === null ? null : h("div", { className: "md-tree-extra" }, node.others),
      node.children.length > 0 ? h(TreeBranch, { nodes: node.children, prefix: childPrefix }) : null,
    );
  });
}

export function Tree({ nodes }: { nodes: readonly TreeNodeData[] }): ReactNode {
  return h("div", { className: "md-tree" }, h(TreeBranch, { nodes, prefix: "" }));
}

export function InlineTag({ label, tone }: { label: string; tone: RichTone }): ReactNode {
  return h("span", { className: "md-tag", "data-tone": tone }, label);
}
