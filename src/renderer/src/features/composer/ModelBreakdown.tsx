// 上下文浮层左栏的按模型明细（照 Claude Code 的 Usage → Breakdown）：头一行本会话 token 总数，每个模型的输入 / 输出 / 缓存读取 / 缓存写入、
// 缓存命中率（没有缓存数据时不显示）、AI credits（会话文件里有 aiu 才显示）和费用。
// 数据由主进程读会话文件得到（getSessionModelUsage），范围和 omp 的会话统计一致；压缩过时底部另给整个会话（含压缩前）的合计。
// 缺失计量的提示：unknownCalls/aiuMissing 让 AI credits 显示为下限（末尾 +），tokensMissing 明确提示 token 和美元可能少算。
// cacheReadMissing（provider 没上报缓存读取）：全部缺失时缓存读取和命中率显示 —（不是实测 0），部分缺失时命中率标 ≥ 并在悬停说明是下限。
// 浮层打开时读一次；打开期间一轮结束（updatedAt 变了）再读。还没有回复（会话文件里没有模型记录）时没有左栏，浮层保持单栏。
import { useEffect, useState } from "react";
import type { ModelKey, SessionModelUsage, TaskState } from "../../../../shared/ipc.ts";
import { useT } from "../../i18n/use-t.ts";
import { describeError } from "../../ui/errors.ts";
import { deriveComposerFacts, sameComposerFacts } from "../../../../shared/tsp/composer-facts.ts";
import { useTspDerived } from "../tsp/tsp-store.ts";
import { formatTokensPerSecond } from "./speed-limit-format.ts";
import { cacheHitRate, formatAiuCredits, formatCount, formatMoney, formatPercent } from "./usage-format.ts";

export type ModelUsageLoad =
  { kind: "idle" } | { kind: "ready"; data: SessionModelUsage } | { kind: "error"; error: unknown };

/** enabled（浮层打开）时读这个任务的按模型用量；task 为 undefined（草稿）时不读。 */
export function useModelUsage(task: TaskState | undefined, enabled: boolean): ModelUsageLoad {
  const [load, setLoad] = useState<ModelUsageLoad>({ kind: "idle" });
  const taskId = task?.id;
  const updatedAt = task?.updatedAt;
  useEffect(() => {
    if (!enabled || taskId === undefined) return;
    let current = true;
    window.studio.getSessionModelUsage(taskId).then(
      (data) => current && setLoad({ kind: "ready", data }),
      (error: unknown) => current && setLoad({ kind: "error", error }),
    );
    return () => {
      current = false;
    };
  }, [taskId, updatedAt, enabled]);
  return load;
}

/** 有数据可展开：读到了且有模型记录，或者读失败（让用户看到原因）。 */
export function hasModelUsage(load: ModelUsageLoad): boolean {
  return load.kind === "error" || (load.kind === "ready" && load.data.models.length > 0);
}

/** 输出速度：text 是给 `composer.usage.tps` 的数字，live 表示是 omp 的实时速度。 */
export interface Speed {
  text: string;
  live: boolean;
}

/** omp 记下的模型平均速度（agent.db 的 model_perf），按 `provider/modelId` 记住：切任务、切回来时直接有，不闪。 */
const modelSpeeds = new Map<string, number | null>();

/** 空闲时读一次（每轮结束 omp 记下这一轮，平均值跟着变）；运行中不读，用 omp 的实时速度。 */
function useModelSpeed(key: ModelKey | null, busy: boolean): number | null {
  const provider = key?.provider ?? null;
  const modelId = key?.modelId ?? null;
  const id = provider === null || modelId === null ? null : `${provider}/${modelId}`;
  const [, setLoaded] = useState(0);
  useEffect(() => {
    if (provider === null || modelId === null || id === null || busy) return;
    let current = true;
    window.studio.getModelPerf([{ provider, modelId }]).then(
      (perf) => {
        modelSpeeds.set(id, perf[id]?.tokensPerSecond ?? null);
        if (current) setLoaded((n) => n + 1);
      },
      (error: unknown) => console.warn("getModelPerf 失败", error),
    );
    return () => {
      current = false;
    };
  }, [provider, modelId, id, busy]);
  return id === null ? null : (modelSpeeds.get(id) ?? null);
}

/**
 * 输出速度（输入框下方的状态行显示）：运行中有 omp 的实时速度（输入框卡片里的 `omp.composer.rate`，omp 设置 `composer.tokenRate`
 * 开着时才有，shared/tsp/composer-facts.ts）就用它（取整）；否则是 omp 记下的当前模型平均速度（同模型选择器里的实测速度；
 * 所有者定 2026-11-25：不用最后一条回复的 output ÷ (duration − ttft)，整段一次到达的回复会算出几千上万）。都没有时 null。
 */
export function useSpeed(task: TaskState): Speed | null {
  const busy = task.status === "running" || task.status === "needs_you";
  const modelRate = useModelSpeed(task.model?.key ?? null, busy);
  const liveRate = useTspDerived(task.id, deriveComposerFacts, sameComposerFacts)?.rate ?? null;
  if (busy && liveRate !== null) return { text: String(Math.max(1, Math.round(liveRate))), live: true };
  const text = formatTokensPerSecond(modelRate);
  return text === null ? null : { text, live: false };
}

export function ModelBreakdown({ task, load }: { task: TaskState; load: ModelUsageLoad }) {
  const t = useT();
  const tokensMissingCalls = load.kind === "ready" ? (load.data.tokensMissingCalls ?? 0) : 0;
  const wholeTokensMissingCalls =
    load.kind === "ready" && load.data.whole !== null ? (load.data.whole.tokensMissingCalls ?? 0) : 0;
  const cacheReadMissingCalls = load.kind === "ready" ? (load.data.cacheReadMissingCalls ?? 0) : 0;
  const cacheReadAllMissing = load.kind === "ready" && load.data.cacheReadMissing === true;
  const nameOf = (provider: string, modelId: string) =>
    task.model?.key.provider === provider && task.model.key.modelId === modelId ? task.model.name : modelId;
  return (
    <div className="mb" data-testid="model-breakdown">
      <div className="ctx-head">
        <strong className="mb-title">{t("composer.breakdown.title")}</strong>
        {task.sessionUsage !== null && <span className="ctx-num">{formatCount(task.sessionUsage.tokens.total)}</span>}
      </div>
      {load.kind === "ready" && load.data.aiu !== undefined && (
        <div
          className="mb-model-head"
          data-testid="model-usage-aiu"
          data-lower-bound={load.data.aiu.unknownCalls > 0 || undefined}
          title={
            load.data.aiu.unknownCalls > 0
              ? t("usage.session.aiuLowerBound", { count: load.data.aiu.unknownCalls })
              : t("usage.session.aiuTip")
          }
        >
          <span>{t("usage.session.aiu")}</span>
          <span className="ctx-num">{formatAiuCredits(load.data.aiu)}</span>
        </div>
      )}
      {load.kind === "ready" && load.data.aiu !== undefined && load.data.aiu.unknownCalls > 0 && (
        <p className="ctx-note" data-testid="model-usage-aiu-lower">
          {t("usage.session.aiuLowerBound", { count: load.data.aiu.unknownCalls })}
        </p>
      )}
      {load.kind === "ready" && tokensMissingCalls > 0 && (
        <p className="ctx-note" data-testid="model-usage-tokens-missing">
          {t("usage.session.tokensMissing", { count: tokensMissingCalls })}
        </p>
      )}
      {load.kind === "ready" && cacheReadMissingCalls > 0 && (
        <p className="ctx-note" data-testid="model-usage-cache-read-missing">
          {cacheReadAllMissing
            ? "Cache reads not reported by provider"
            : `${cacheReadMissingCalls} calls did not report cache reads; cache hit rates are lower bounds`}
        </p>
      )}
      {load.kind === "error" && (
        <p className="ctx-note" role="alert">
          {t("composer.breakdown.failed", { message: describeError(t, load.error) })}
        </p>
      )}
      {load.kind === "ready" &&
        load.data.models.map((row) => {
          const missingCalls = row.cacheReadMissingCalls ?? 0;
          const allMissing = row.cacheReadMissing === true || (row.requests > 0 && missingCalls >= row.requests);
          const partialMissing = !allMissing && (row.cacheReadPartial === true || missingCalls > 0);
          const hitRate = allMissing ? null : cacheHitRate(row);
          const missingTip = allMissing
            ? "Cache read not reported by provider"
            : partialMissing
              ? `${missingCalls} call${missingCalls === 1 ? "" : "s"} did not report cache reads; cache hit rate is a lower bound`
              : undefined;
          return (
            <section key={`${row.provider}/${row.modelId}`} className="mb-model" data-testid="model-usage">
              <div className="mb-model-head">
                <span className="mb-model-name" title={`${row.provider}/${row.modelId}`}>
                  {nameOf(row.provider, row.modelId)}
                </span>
                <span className="ctx-num">{row.cost > 0 ? formatMoney(row.cost) : null}</span>
              </div>
              <dl className="mb-grid">
                <div>
                  <dt>{t("composer.usage.input")}</dt>
                  <dd className="ctx-num">{formatCount(row.input)}</dd>
                </div>
                <div>
                  <dt>{t("composer.usage.output")}</dt>
                  <dd className="ctx-num">{formatCount(row.output)}</dd>
                </div>
                <div>
                  <dt>{t("composer.usage.cache")}</dt>
                  <dd
                    className="ctx-num"
                    data-missing={allMissing || undefined}
                    data-partial={partialMissing || undefined}
                    title={missingTip}
                  >
                    {allMissing ? "—" : formatCount(row.cacheRead)}
                  </dd>
                </div>
                <div>
                  <dt>{t("composer.usage.cacheWrite")}</dt>
                  <dd className="ctx-num">{formatCount(row.cacheWrite)}</dd>
                </div>
                {(allMissing || partialMissing || hitRate !== null) && (
                  <div>
                    <dt>{t("composer.usage.cacheHit")}</dt>
                    <dd
                      className="ctx-num"
                      data-testid="model-usage-cache-hit"
                      data-missing={allMissing || undefined}
                      data-partial={partialMissing || undefined}
                      title={missingTip}
                    >
                      {allMissing || (partialMissing && hitRate === null)
                        ? "—"
                        : hitRate !== null
                          ? `${partialMissing ? "≥" : ""}${formatPercent(hitRate * 100)}%`
                          : null}
                    </dd>
                  </div>
                )}
                {row.aiu !== undefined && (
                  <div>
                    <dt>{t("usage.session.aiu")}</dt>
                    <dd
                      className="ctx-num"
                      data-testid="model-usage-aiu-row"
                      data-lower-bound={row.aiu.unknownCalls > 0 || undefined}
                      title={
                        row.aiu.unknownCalls > 0
                          ? t("usage.session.aiuLowerBound", { count: row.aiu.unknownCalls })
                          : t("usage.session.aiuTip")
                      }
                    >
                      {formatAiuCredits(row.aiu)}
                    </dd>
                  </div>
                )}
              </dl>
            </section>
          );
        })}
      {load.kind === "ready" && load.data.whole !== null && (
        <>
          <p className="ctx-note" data-testid="model-usage-whole">
            {t("composer.breakdown.whole", {
              tokens: formatCount(load.data.whole.total),
              cost: formatMoney(load.data.whole.cost),
            })}
          </p>
          {load.data.whole.aiu !== undefined && (
            <p className="ctx-note" data-testid="model-usage-whole-aiu">
              {t("usage.session.wholeAiu", { aiu: formatAiuCredits(load.data.whole.aiu) })}
            </p>
          )}
          {wholeTokensMissingCalls > 0 && (
            <p className="ctx-note" data-testid="model-usage-whole-tokens-missing">
              {t("usage.session.tokensMissing", { count: wholeTokensMissingCalls })}
            </p>
          )}
          {(load.data.whole.cacheReadMissingCalls ?? 0) > 0 && (
            <p className="ctx-note" data-testid="model-usage-whole-cache-read-missing">
              {load.data.whole.cacheReadMissing === true
                ? "Cache reads not reported by provider (including before compaction)"
                : `${load.data.whole.cacheReadMissingCalls} calls did not report cache reads (including before compaction); cache hit rates are lower bounds`}
            </p>
          )}
        </>
      )}
    </div>
  );
}
