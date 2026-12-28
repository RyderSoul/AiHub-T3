import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  computeTurnModelDuration,
  MIN_THROUGHPUT_MODEL_MS,
  TURN_TOOL_ITEM_TYPES,
} from "@t3tools/shared/usageMerge";
import * as DateTime from "effect/DateTime";

export type ComposerContextTone = "error" | "warning" | null;

export type ComposerContextProjection = Pick<ThreadStructure, "thread" | "providerTurns"> &
  Partial<Pick<ThreadStructure, "runs" | "turnItems">>;

export interface ComposerSessionCurrentRun {
  readonly status: OrchestrationV2RunStatus;
  readonly roundNumber: number;
  readonly startMs: number;
  readonly steps: number;
}

export interface ComposerSessionStats {
  readonly runCount: number;
  readonly completedRounds: number;
  readonly steps: number;
  readonly current: ComposerSessionCurrentRun | null;
  readonly timedTurns: number;
  readonly modelMs: number;
  readonly toolMs: number;
  readonly totalDurationMs: number;
  readonly modelTimePercent: number | null;
  readonly toolTimePercent: number | null;
  readonly firstResponseMs: number | null;
  readonly outputRate: number | null;
  readonly usageReported: boolean;
  readonly totalTokens: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly otherTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly cacheHitPercent: number | null;
}

export interface ComposerTurnTokenBreakdown {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly cacheHitPercent: number | null;
  readonly models: ReadonlyArray<string>;
}

export type ComposerContextCapsuleState =
  | {
      readonly kind: "idle";
      readonly session: ComposerSessionStats | null;
    }
  | {
      readonly kind: "active";
      readonly usedTokens: number;
      readonly maxTokens: number | null;
      readonly modelMaxTokens?: number | undefined;
      readonly remainingTokens: number | null;
      readonly percentage: number | null;
      readonly rawPercentage: number | null;
      readonly tone: ComposerContextTone;
      readonly autoCompactThreshold: number | null;
      readonly thresholdPercentage: number | null;
      readonly breakdown: ComposerTurnTokenBreakdown | null;
      readonly session: ComposerSessionStats | null;
      readonly triggerCacheHitPercent: number | null;
      readonly cost: { readonly amount: number; readonly currency: string } | null;
      readonly promptCacheExpiresAt: string | null;
    };

export interface ComposerContextCapsuleInput {
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly projection: ComposerContextProjection | null;
  readonly reportsContextWindow: boolean;
}

const COMPLETED_ROUND_STATUSES = new Set<OrchestrationV2RunStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
const WORKING_RUN_STATUSES = new Set<OrchestrationV2RunStatus>([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const RESPONSE_ITEM_TYPES = new Set<string>([
  "assistant_message",
  "reasoning",
  "proposed_plan",
  ...TURN_TOOL_ITEM_TYPES,
]);

type Instant = Parameters<typeof DateTime.toEpochMillis>[0];
const toMillis = (value: Instant | null | undefined): number | null =>
  value == null ? null : DateTime.toEpochMillis(value);

// Projection arrays are immutable; metadata-only updates preserve these references.
const sessionStatsCache = new WeakMap<
  ThreadStructure["turnItems"],
  {
    readonly runs: ThreadStructure["runs"] | undefined;
    readonly providerTurns: ThreadStructure["providerTurns"];
    readonly stats: ComposerSessionStats | null;
  }
>();

function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function selectCurrentRun(
  runs: ReadonlyArray<ThreadStructure["runs"][number]>,
): ThreadStructure["runs"][number] | undefined {
  let working: ThreadStructure["runs"][number] | undefined;
  let queued: ThreadStructure["runs"][number] | undefined;
  for (const run of runs) {
    if (WORKING_RUN_STATUSES.has(run.status)) {
      if (working === undefined || run.ordinal > working.ordinal) {
        working = run;
      }
    } else if (run.status === "queued") {
      if (queued === undefined || run.ordinal < queued.ordinal) {
        queued = run;
      }
    }
  }
  return working ?? queued;
}

function computeSessionStats(projection: ComposerContextProjection): ComposerSessionStats | null {
  const runs = projection.runs ?? [];
  const turnItems = projection.turnItems ?? [];
  const completedRounds = runs.filter((run) => COMPLETED_ROUND_STATUSES.has(run.status)).length;
  const toolItems = turnItems.filter((item) => TURN_TOOL_ITEM_TYPES.has(item.type));
  const currentRun = selectCurrentRun(runs);

  const toolIntervalsByTurn = new Map<string, Array<readonly [number, number]>>();
  for (const item of toolItems) {
    const start = toMillis(item.startedAt);
    const end = toMillis(item.completedAt);
    if (!item.providerTurnId || start === null || end === null) continue;
    const key = String(item.providerTurnId);
    const intervals = toolIntervalsByTurn.get(key) ?? [];
    intervals.push([start, end]);
    toolIntervalsByTurn.set(key, intervals);
  }

  const firstItemByTurn = new Map<string, number>();
  for (const item of turnItems) {
    if (!item.providerTurnId || !RESPONSE_ITEM_TYPES.has(item.type)) continue;
    const at = toMillis(item.startedAt) ?? ("updatedAt" in item ? toMillis(item.updatedAt) : null);
    if (at === null) continue;
    const key = String(item.providerTurnId);
    firstItemByTurn.set(key, Math.min(firstItemByTurn.get(key) ?? Number.POSITIVE_INFINITY, at));
  }

  let timedTurns = 0;
  let modelMs = 0;
  let toolMs = 0;
  let measuredOutputMs = 0;
  let measuredOutputTokens = 0;
  const firstResponses: number[] = [];

  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cachedInputTokens: number | null = null;
  let cacheCreationTokens: number | null = null;
  let reasoningTokens: number | null = null;
  let otherTokensSum = 0;
  let hasOtherTokens = false;

  for (const turn of projection.providerTurns) {
    const start = toMillis(turn.startedAt);
    const end = toMillis(turn.completedAt);
    const timing =
      start !== null && end !== null
        ? computeTurnModelDuration(start, end, toolIntervalsByTurn.get(String(turn.id)) ?? [])
        : null;
    if (timing !== null) {
      timedTurns += 1;
      modelMs += timing.modelMs;
      toolMs += timing.toolMs;
    }

    const first = firstItemByTurn.get(String(turn.id));
    if (start !== null && first !== undefined && first >= start) {
      firstResponses.push(first - start);
    }

    const usage = turn.turnTokenUsage;
    if (!usage || usage.usageStatus === "unavailable" || usage.localCommand === true) continue;

    const turnInput = asNonNegativeNumber(usage.inputTokens);
    const turnOutput = asNonNegativeNumber(usage.outputTokens);
    const turnCached = asNonNegativeNumber(usage.cachedInputTokens);
    const turnCacheWrite = asNonNegativeNumber(usage.cacheCreationTokens);
    const turnReasoning = asNonNegativeNumber(usage.reasoningTokens);

    if (turnInput !== null) inputTokens = (inputTokens ?? 0) + turnInput;
    if (turnOutput !== null) outputTokens = (outputTokens ?? 0) + turnOutput;
    if (turnCached !== null) cachedInputTokens = (cachedInputTokens ?? 0) + turnCached;
    if (turnCacheWrite !== null) {
      cacheCreationTokens = (cacheCreationTokens ?? 0) + turnCacheWrite;
    }
    if (turnReasoning !== null) reasoningTokens = (reasoningTokens ?? 0) + turnReasoning;
    if (usage.otherUsage !== undefined) {
      const otherInput = asNonNegativeNumber(usage.otherUsage.inputTokens) ?? 0;
      const otherOutput = asNonNegativeNumber(usage.otherUsage.outputTokens) ?? 0;
      const turnOther = otherInput + otherOutput;
      if (turnOther > 0) {
        otherTokensSum += turnOther;
        hasOtherTokens = true;
      }
    }

    if (timing !== null && turnOutput !== null) {
      measuredOutputMs += timing.durationMs;
      measuredOutputTokens += turnOutput;
    }
  }

  const otherTokens = hasOtherTokens && otherTokensSum > 0 ? otherTokensSum : null;
  const usageReported =
    inputTokens !== null ||
    outputTokens !== null ||
    cachedInputTokens !== null ||
    cacheCreationTokens !== null ||
    reasoningTokens !== null ||
    otherTokens !== null;

  if (runs.length === 0 && !usageReported && timedTurns === 0) {
    return null;
  }

  const totalDurationMs = modelMs + toolMs;
  const modelTimePercent =
    timedTurns > 0 && totalDurationMs > 0 ? Math.round((modelMs / totalDurationMs) * 100) : null;
  const toolTimePercent = modelTimePercent !== null ? 100 - modelTimePercent : null;
  const firstResponseMs =
    firstResponses.length > 0
      ? firstResponses.reduce((sum, value) => sum + value, 0) / firstResponses.length
      : null;
  const outputRate =
    measuredOutputMs >= MIN_THROUGHPUT_MODEL_MS
      ? measuredOutputTokens / (measuredOutputMs / 1000)
      : null;
  const totalTokens =
    inputTokens !== null || outputTokens !== null ? (inputTokens ?? 0) + (outputTokens ?? 0) : null;
  const cacheHitRate =
    inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null
      ? Math.min(1, cachedInputTokens / inputTokens)
      : null;
  const cacheHitPercent = cacheHitRate !== null ? Math.round(cacheHitRate * 100) : null;

  return {
    runCount: runs.length,
    completedRounds,
    steps: toolItems.length,
    current: currentRun
      ? {
          status: currentRun.status,
          roundNumber: completedRounds + 1,
          startMs: DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(currentRun)),
          steps: toolItems.filter((item) => item.runId === currentRun.id).length,
        }
      : null,
    timedTurns,
    modelMs,
    toolMs,
    totalDurationMs,
    modelTimePercent,
    toolTimePercent,
    firstResponseMs,
    outputRate,
    usageReported,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningTokens,
    otherTokens,
    cacheHitRate,
    cacheHitPercent,
  };
}

export function selectSessionStats(
  projection: ComposerContextProjection | null,
): ComposerSessionStats | null {
  if (projection === null) return null;
  if (projection.turnItems !== undefined) {
    const previous = sessionStatsCache.get(projection.turnItems);
    if (
      previous !== undefined &&
      previous.runs === projection.runs &&
      previous.providerTurns === projection.providerTurns
    ) {
      return previous.stats;
    }
    const stats = computeSessionStats(projection);
    sessionStatsCache.set(projection.turnItems, {
      runs: projection.runs,
      providerTurns: projection.providerTurns,
      stats,
    });
    return stats;
  }
  return computeSessionStats(projection);
}

export function formatCompactTokenCount(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const safe = Math.max(0, value);
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(safe >= 10_000_000 ? 1 : 2)}M`;
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(safe >= 100_000 ? 0 : 1)}K`;
  }
  return String(Math.round(safe));
}

export function formatSessionCost(
  cost: { readonly amount: number; readonly currency: string },
  locale: string,
): string {
  const safeAmount = Number.isFinite(cost.amount) ? cost.amount : 0;
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: cost.currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    }).format(safeAmount);
  } catch {
    return `${cost.currency} ${safeAmount.toFixed(4)}`;
  }
}

export function contextCapsuleTone(percentage: number | null): ComposerContextTone {
  if (percentage === null) return null;
  if (percentage >= 90) return "error";
  if (percentage >= 80) return "warning";
  return null;
}

function selectUsableTurnUsage(
  projection: ComposerContextProjection | null,
  liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage | null,
): TurnTokenUsage | null {
  const turns = projection?.providerTurns;
  if (!turns || turns.length === 0) return null;

  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const scopedTurns =
    activeProviderThreadId != null
      ? turns.filter((turn) => turn.providerThreadId === activeProviderThreadId)
      : turns;

  if (liveTokenUsage !== null) {
    for (let index = scopedTurns.length - 1; index >= 0; index -= 1) {
      const turn = scopedTurns[index];
      if (
        turn?.tokenUsage?.updatedAt === liveTokenUsage.updatedAt &&
        turn.turnTokenUsage !== undefined &&
        turn.turnTokenUsage.usageStatus !== "unavailable"
      ) {
        return turn.turnTokenUsage;
      }
    }
  }

  let latestUsable: { readonly ordinal: number; readonly usage: TurnTokenUsage } | null = null;
  for (const turn of scopedTurns) {
    const turnUsage = turn.turnTokenUsage;
    if (turnUsage === undefined || turnUsage.usageStatus === "unavailable") continue;
    if (latestUsable === null || turn.ordinal >= latestUsable.ordinal) {
      latestUsable = { ordinal: turn.ordinal, usage: turnUsage };
    }
  }
  return latestUsable?.usage ?? null;
}

function selectLatestTurnTokenBreakdown(input: {
  readonly contextWindow: ContextWindowSnapshot;
  readonly liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly projection: ComposerContextProjection | null;
}): ComposerTurnTokenBreakdown | null {
  const { contextWindow, liveTokenUsage, projection } = input;
  const turnUsage = selectUsableTurnUsage(projection, liveTokenUsage);

  const inputTokens =
    asNonNegativeNumber(liveTokenUsage?.inputTokens) ??
    asNonNegativeNumber(turnUsage?.inputTokens) ??
    asNonNegativeNumber(contextWindow.lastInputTokens) ??
    asNonNegativeNumber(contextWindow.inputTokens);
  const outputTokens =
    asNonNegativeNumber(liveTokenUsage?.outputTokens) ??
    asNonNegativeNumber(turnUsage?.outputTokens) ??
    asNonNegativeNumber(contextWindow.lastOutputTokens) ??
    asNonNegativeNumber(contextWindow.outputTokens);
  const cachedInputTokens =
    asNonNegativeNumber(liveTokenUsage?.cachedInputTokens) ??
    asNonNegativeNumber(turnUsage?.cachedInputTokens) ??
    asNonNegativeNumber(contextWindow.lastCachedInputTokens) ??
    asNonNegativeNumber(contextWindow.cachedInputTokens);
  const cacheCreationTokens = asNonNegativeNumber(turnUsage?.cacheCreationTokens);
  const reasoningTokens =
    asNonNegativeNumber(liveTokenUsage?.reasoningOutputTokens) ??
    asNonNegativeNumber(turnUsage?.reasoningTokens) ??
    asNonNegativeNumber(contextWindow.lastReasoningOutputTokens) ??
    asNonNegativeNumber(contextWindow.reasoningOutputTokens);

  const models: string[] = [];
  if (turnUsage?.models !== undefined) {
    for (const model of turnUsage.models) {
      const trimmed = model.trim();
      if (trimmed.length > 0 && !models.includes(trimmed)) {
        models.push(trimmed);
      }
    }
  }

  if (
    inputTokens === null &&
    outputTokens === null &&
    cachedInputTokens === null &&
    cacheCreationTokens === null &&
    reasoningTokens === null &&
    models.length === 0
  ) {
    return null;
  }

  const cacheHitPercent =
    inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null
      ? Math.round(Math.min(1, cachedInputTokens / inputTokens) * 100)
      : null;

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningTokens,
    cacheHitPercent,
    models,
  };
}

export function selectComposerContextCapsule(
  input: ComposerContextCapsuleInput,
): ComposerContextCapsuleState | null {
  const { contextWindow, liveTokenUsage, projection, reportsContextWindow } = input;
  const session = selectSessionStats(projection);
  if (contextWindow === null) {
    return reportsContextWindow ? { kind: "idle", session } : null;
  }

  const usedTokens = Math.max(0, contextWindow.usedTokens);
  const rawMaxTokens =
    contextWindow.maxTokens != null && contextWindow.maxTokens > 0 ? contextWindow.maxTokens : null;
  const autoCompactThreshold =
    contextWindow.autoCompactThreshold != null && contextWindow.autoCompactThreshold > 0
      ? contextWindow.autoCompactThreshold
      : null;
  const usesCompactionCap =
    rawMaxTokens !== null &&
    autoCompactThreshold !== null &&
    autoCompactThreshold < rawMaxTokens &&
    autoCompactThreshold <= rawMaxTokens * 0.75;
  const maxTokens = usesCompactionCap ? autoCompactThreshold : rawMaxTokens;
  const remainingTokens =
    maxTokens !== null ? Math.max(0, Math.round(maxTokens - usedTokens)) : null;
  const rawPercentage =
    maxTokens !== null
      ? Math.max(
          0,
          Math.min(
            100,
            !usesCompactionCap && contextWindow.usedPercentage != null
              ? contextWindow.usedPercentage
              : (usedTokens / maxTokens) * 100,
          ),
        )
      : null;
  const percentage = rawPercentage !== null ? Math.round(rawPercentage) : null;
  const thresholdPercentage =
    !usesCompactionCap &&
    maxTokens !== null &&
    autoCompactThreshold !== null &&
    autoCompactThreshold < maxTokens
      ? (autoCompactThreshold / maxTokens) * 100
      : null;
  const breakdown = selectLatestTurnTokenBreakdown({
    contextWindow,
    liveTokenUsage,
    projection,
  });
  const triggerCacheHitPercent = session?.cacheHitPercent ?? breakdown?.cacheHitPercent ?? null;

  return {
    kind: "active",
    usedTokens,
    maxTokens,
    ...(usesCompactionCap ? { modelMaxTokens: rawMaxTokens } : {}),
    remainingTokens,
    percentage,
    rawPercentage,
    tone: contextCapsuleTone(percentage),
    autoCompactThreshold,
    thresholdPercentage,
    breakdown,
    session,
    triggerCacheHitPercent,
    cost: contextWindow.cost ?? null,
    promptCacheExpiresAt: liveTokenUsage?.promptCacheExpiresAt ?? null,
  };
}
