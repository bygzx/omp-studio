// 会话是不是正被别的 omp 进程占着：`omp session lease --json -- <id>`（omp://session.md「Persistence」：只观察、不占用、
// 不会让对方分叉），输出 `{"held":[...],"unknown":[...]}`。删除会话前用（TaskPool.deleteTask 的临时进程路径）：
// omp 18.18.6 实测，别的进程占着租约时另一个 omp 里的 `/delete` 照样说 `Session deleted`，文件却没删、还被截成半个，恢复不了
// （docs/architecture/session-history.md「删除会话」）。任务 `--resume` 已有会话文件前也用（TspRunner 的 session_in_use）：别的进程占着时
// omp 不报错，而是第一次写盘时把整段对话悄悄搬到新文件（omp://session.md）。
// 三态（held / free / unknown）：omp 的 daemon 卡顿时会把会话放进 `unknown`（或老版本没有 `unknown` 字段），这时既不能说
// 被占着也不能说空闲，按不可用拒绝——删除或 `--resume` 都可能截坏/分叉别的进程正在写的文件。这只针对明确返回的 `unknown`
// 列表；输出认不出、命令失败、超时仍然抛错，由调用方按 2026-11-12 的旧规则（检查失败按未占用、照常启动）处理。
import { readSessionHeader } from "../session-info/session-header.ts";
import { requireSuccess, type RunOmp } from "../usage/usage-service.ts";

/** 会话租约状态：被占着、空闲、或无法确定（daemon 卡顿 / 异常形状 / 老版本无 unknown 字段之外的未知形状）。 */
export type SessionLeaseState = "held" | "free" | "unknown";

/**
 * `omp session lease --json` 的输出 → 三态：`id` 在 `held` 里 → held；存在 `unknown` 字段且（非数组或数组含 `id`）→ unknown；
 * 其余（老版本没有 `unknown` 字段，或 `unknown` 数组不含该 id）→ free。`held` 不是数组或不是 JSON 时抛错（拿不准就不删）。
 */
export function parseSessionLease(stdout: string, sessionId: string): SessionLeaseState {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== "object" || parsed === null || !("held" in parsed))
    throw new Error("unexpected output from omp session lease");
  const held = parsed.held;
  if (!Array.isArray(held)) throw new Error("unexpected output from omp session lease");
  if (held.includes(sessionId)) return "held";
  if ("unknown" in parsed) {
    const unknown = parsed.unknown;
    if (!Array.isArray(unknown) || unknown.includes(sessionId)) return "unknown";
  }
  return "free";
}

/**
 * 会话文件对应的会话租约三态：被占着 `"held"`、空闲 `"free"`、daemon 卡住等返回的 `"unknown"`。
 * 删除和 `--resume` 路径据此区分占用与租约状态未知（unknown 两者都拒绝，但提示用户稍后重试）。读不出会话头时抛错。
 */
export async function sessionLeaseState(run: RunOmp, sessionFile: string): Promise<SessionLeaseState> {
  const header = await readSessionHeader(sessionFile);
  if (header === null) throw new Error("not an omp session file");
  const result = await run(["session", "lease", "--json", "--", header.id]);
  requireSuccess("omp session lease", result);
  return parseSessionLease(result.stdout, header.id);
}
