// 后台作业类型 → 类型图标块用的图标名（StatusPills.tsx 的 JobsCard）。
// 名字对应 icons.tsx 的现有图标组件：terminal = Terminal，code = Code，users = Users，plug = Plug。
// 只认 omp 的 bash / eval / task；其它（包括不算药丸作业的 agent 和以后新增的类型）落到通用的插头。
export type JobTypeIcon = "terminal" | "code" | "users" | "plug";

export function jobTypeIcon(type: string): JobTypeIcon {
  switch (type) {
    case "bash":
      return "terminal";
    case "eval":
      return "code";
    case "task":
      return "users";
    default:
      return "plug";
  }
}
