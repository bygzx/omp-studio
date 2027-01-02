// 每轮用量脚注（omp.turn.usage）的文字：omp 恢复会话时不重发这一行，studio 用会话文件算出的数据补一行。
// 格式和 omp 的 `tLo`（packages/tui/src/overlays/usage-row.ts）完全一致（"13.4s · 728 tok · <$0.01 this turn"，悬停 "This turn: …"），
// 恢复出来的行和实时的行写法相同；"this turn" 是 omp 自己写死的英文，不走 i18n。悬停里 studio 补的两行（缓存命中率、完成时刻）
// 同样是英文（过程区文字不汉化）。
import type { TspTurnFooter } from "../../../../shared/ipc.ts";
import { cacheHitRate, formatPercent } from "../composer/usage-format.ts";

/**
 * studio 恢复脚注只支持的 `display.usage.items`（omp 的 USAGE_ITEMS 里还有 request.*，恢复脚注不消费，
 * 解析时和未知项一样过滤掉）。
 */
const USAGE_ITEMS = ["turn.time", "turn.tokens", "turn.cost"] as const;

export type UsageItem = (typeof USAGE_ITEMS)[number];

/** omp 的默认选择：每轮脚注显示时间、token、费用。 */
const DEFAULT_USAGE_ITEMS: readonly UsageItem[] = ["turn.time", "turn.tokens", "turn.cost"];

const knownUsageItems: ReadonlySet<string> = new Set(USAGE_ITEMS);
const defaultUsageItemSet: ReadonlySet<UsageItem> = new Set(DEFAULT_USAGE_ITEMS);
const emptyUsageItemSet: ReadonlySet<UsageItem> = new Set();

/**
 * `omp config list --json` 的 display.usage.enabled / display.usage.items → 恢复脚注要显示的项。
 * 和 omp 的 `usageItems(settings)` 一样：enabled=false 时一项都不显示；items 没设置（undefined）用 omp 默认；
 * 显式空数组表示全不选；不认识的项忽略。读不到设置（undefined）按 omp 默认显示完整脚注。
 */
export function resolveUsageItems(enabled: unknown, items: unknown): ReadonlySet<UsageItem> {
  if (enabled === false) return emptyUsageItemSet;
  if (!Array.isArray(items)) return defaultUsageItemSet;
  return new Set(items.filter((item): item is UsageItem => typeof item === "string" && knownUsageItems.has(item)));
}

/** omp 的费用写法：不到半分钱 `<$0.01`，否则两位小数。 */
function formatTurnCost(usd: number): string {
  return usd < 0.005 ? "<$0.01" : `$${usd.toFixed(2)}`;
}

/** omp 的 `bt`：毫秒 → 244ms / 13.4s / 2m5s / 1h3m / 2d4h。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.floor(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.floor((ms % 60_000) / 1000);
    return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
  }
  if (ms < 86_400_000) {
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor((ms % 3_600_000) / 60_000);
    return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(ms / 86_400_000);
  const hours = Math.floor((ms % 86_400_000) / 3_600_000);
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

/** omp 的 `_e`：token 数 → 728 / 1.2K / 13K / 1.5M。 */
export function formatTokens(count: number): string {
  const one = (value: number): string => {
    const text = value.toFixed(1);
    return text.endsWith(".0") ? text.slice(0, -2) : text;
  };
  if (count < 1000) return String(count);
  if (count < 10_000) return `${one(count / 1000)}K`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}K`;
  if (count < 10_000_000) return `${one(count / 1_000_000)}M`;
  if (count < 1_000_000_000) return `${Math.round(count / 1_000_000)}M`;
  return `${one(count / 1_000_000_000)}B`;
}

/** 回答完成的时刻，写法同 omp 用户消息时间的悬停（"2026/10/22 02:47:57"，本地时间）。 */
function formatFinishedAt(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** omp 悬停里的 token 那一段："7,508 tokens (4,880 in · 2,628 out)"。 */
function tokenDetail(footer: TspTurnFooter): string {
  const total = footer.input + footer.output;
  return `${total.toLocaleString("en-US")} tokens (${footer.input.toLocaleString("en-US")} in · ${footer.output.toLocaleString("en-US")} out)`;
}

/**
 * 脚注的文字和悬停提示（omp 的 `formatTurnUsage` / `tLo`）；悬停再加缓存命中率和回答完成的时刻（omp 没有，studio 补，见 withTurnDetails）。
 * `items` 是 display.usage.items 里选中的项（默认全部三项）；只显示选中的 turn.* 项，没选中或这一轮没有用量数据时返回 null（不画虚假零值行）。
 */
export function formatTurnFooter(
  footer: TspTurnFooter,
  items: ReadonlySet<UsageItem> = defaultUsageItemSet,
): { text: string; title: string } | null {
  const total = footer.input + footer.output;
  // 没有用量数据（被打断/出错且没有 token 也没有费用）的轮不画行，即便选了时间项也不造出 0ms / 0 tok 的假行。
  if (total <= 0 && footer.cost <= 0) return null;
  const cost = items.has("turn.cost") && footer.cost > 0 ? formatTurnCost(footer.cost) : undefined;
  const elapsed =
    items.has("turn.time") && footer.elapsedMs !== null && footer.elapsedMs > 0
      ? formatDuration(footer.elapsedMs)
      : undefined;
  const counted = items.has("turn.tokens");
  const short = [elapsed, counted ? `${formatTokens(total)} tok` : undefined, cost].filter(
    (part) => part !== undefined,
  );
  if (short.length === 0) return null;
  const long = [elapsed, counted ? tokenDetail(footer) : undefined, cost].filter((part) => part !== undefined);
  return {
    text: `${short.join(" · ")} this turn`,
    title: withTurnDetails(`This turn: ${long.join(" · ")}`, footer),
  };
}

/**
 * omp 实时用量行的悬停（"This turn: 23.0s · 7,508 tokens (4,880 in · 2,628 out) · <$0.01"）和会话文件里的这一轮 token 数一样。
 * 用时不比：omp 自己计时，和会话文件算出来的可能差零点几秒。
 */
export function matchesTurnTitle(footer: TspTurnFooter, ompTitle: unknown): boolean {
  return typeof ompTitle === "string" && ompTitle.includes(` ${tokenDetail(footer)}`);
}

/**
 * 用量行的悬停加上这一轮的缓存命中率和回答完成的时刻（omp 实时画的用量行也用它）：
 * `Cache hit rate 96%`（缓存读取 ÷ 整个提示；脚注的 input 含缓存写入，这里拆出来，算法同 cacheHitRate），这一轮没有缓存数据时不加；
 * `Finished 2026/11/08 09:05:07`，会话文件里没有完成时刻时不加。没有这一轮的数据（footer 为 null）时原样返回。
 */
export function withTurnDetails(title: string, footer: TspTurnFooter | null): string {
  if (footer === null) return title;
  const lines = [title];
  const rate =
    footer.cacheReadMissing === true || footer.cacheReadPartial === true
      ? null
      : cacheHitRate({
          input: footer.input - footer.cacheWrite,
          cacheRead: footer.cacheRead,
          cacheWrite: footer.cacheWrite,
        });
  if (rate !== null) lines.push(`Cache hit rate ${formatPercent(rate * 100)}%`);
  if (footer.completedAt !== null) lines.push(`Finished ${formatFinishedAt(footer.completedAt)}`);
  return lines.join("\n");
}
