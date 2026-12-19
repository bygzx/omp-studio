// `tabs`：一排标签，当前的下划线；`variant: "segmented"`（omp 声明了 button 后 /git 的 File/Split/Inline/Hunks 等）画成 ui 的分段控件。
// 当前项归 omp：点击发 `select`（item 是标签自己的 id，不是节点 id），收到新的 `active` 才变。
// `actions.click: "activate"`（模型 / 代理中心的 chip 条）时发 `activate`，按规范 actions 的约定。
// 19.8 的 tabs 项还能带 icon（墨色跟 tone）、badge（淡色小字，如作业时长）、title / aria 和 close（× 的悬停/读屏名）：
// 点 × 发 `action close-tab`，`value` 是这个 tab 的 id（omp 的 /jobs 用它取消对应运行中作业，不切换当前 tab）。
import { Fragment } from "react";
import type { TspEvent, TspTabsProps } from "../../../../../shared/tsp/tsp.generated.ts";
import { isRecord } from "../../../../../shared/type-guards.ts";
import { TspIcon } from "../icons.tsx";
import { nodeDomProps } from "../node-dom.ts";
import type { NodeProps } from "../node-props.ts";
import { TspSpans } from "../spans.tsx";

/** 点一个 tab 发出的事件（`select`，或 `actions.click: "activate"` 时的 `activate`）。 */
export function tabSelectEvent(sf: string, nodeId: string, tabId: string, activate = false): TspEvent {
  return activate ? { ev: "activate", sf, id: nodeId, item: tabId } : { ev: "select", sf, id: nodeId, item: tabId };
}

/** 点 tab 的 × 发出的事件：`close-tab` 的 `value` 是这个 tab 的 id。 */
export function tabCloseEvent(sf: string, nodeId: string, tabId: string): TspEvent {
  return { ev: "action", sf, id: nodeId, act: "close-tab", value: tabId };
}

export function Tabs(props: NodeProps) {
  const { node, ctx } = props;
  const p = node.p as unknown as TspTabsProps;
  const actions = node.p.actions;
  const activate = isRecord(actions) && actions.click === "activate";
  const segmented = p.variant === "segmented";
  const dom = nodeDomProps(props, segmented ? "ui-seg" : "ui-tabs", { pointer: false });
  return (
    <div {...dom} data-size={segmented ? "sm" : undefined} role="tablist">
      {(p.items ?? [])
        .filter((tab) => typeof tab.id === "string")
        .map((tab) => {
          const close =
            typeof tab.close === "string" && tab.close !== "" ? (
              <button
                type="button"
                className="ui-tab-close"
                aria-label={tab.close}
                title={tab.close}
                onClick={(event) => {
                  event.stopPropagation();
                  ctx.send(tabCloseEvent(ctx.sf, node.id, tab.id));
                }}
              >
                ×
              </button>
            ) : null;
          const button = (
            <button
              type="button"
              role="tab"
              data-tab={tab.id}
              data-tone={tab.tone}
              aria-selected={tab.id === p.active}
              aria-label={tab.aria}
              title={tab.title}
              className={segmented ? undefined : "ui-tab"}
              onClick={() => ctx.send(tabSelectEvent(ctx.sf, node.id, tab.id, activate))}
            >
              {typeof tab.icon === "string" && tab.icon !== "" && <TspIcon name={tab.icon} size={14} />}
              <TspSpans text={tab.label} />
              {typeof tab.badge === "string" && tab.badge !== "" && <span className="ui-tab-badge">{tab.badge}</span>}
            </button>
          );
          if (segmented) {
            return (
              <Fragment key={tab.id}>
                {button}
                {close}
              </Fragment>
            );
          }
          return (
            <span key={tab.id} className="tsp-tab-item">
              {button}
              {close}
            </span>
          );
        })}
    </div>
  );
}
