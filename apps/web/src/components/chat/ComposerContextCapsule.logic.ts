import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2ProviderTurnTokenUsage, TurnTokenUsage } from "@t3tools/contracts";

export type ComposerContextTone = "error" | "warning" | null;

export interface ComposerTurnTokenBreakdown {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly reasoningTokens: number | null;
}

export type ComposerContextCapsuleState =
  | {
      readonly kind: "idle";
    }
  | {
      readonly kind: "active";
      readonly usedTokens: number;
      readonly maxTokens: number | null;
      readonly remainingTokens: number | null;
      readonly percentage: number | null;
      readonly rawPercentage: number | null;
      readonly tone: ComposerContextTone;
      readonly autoCompactThreshold: number | null;
      readonly thresholdPercentage: number | null;
      readonly breakdown: ComposerTurnTokenBreakdown | null;
    };

export interface ComposerContextCapsuleInput {
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly projection: Pick<ThreadStructure, "thread" | "providerTurns"> | null;
  readonly reportsContextWindow: boolean;
}

function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function contextCapsuleTone(percentage: number | null): ComposerContextTone {
  if (percentage === null) return null;
  if (percentage >= 90) return "error";
  if (percentage >= 80) return "warning";
  return null;
}

function selectUsableTurnUsage(
  projection: Pick<ThreadStructure, "thread" | "providerTurns"> | null,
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
  readonly projection: Pick<ThreadStructure, "thread" | "providerTurns"> | null;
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

  if (
    inputTokens === null &&
    outputTokens === null &&
    cachedInputTokens === null &&
    cacheCreationTokens === null &&
    reasoningTokens === null
  ) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningTokens,
  };
}

export function selectComposerContextCapsule(
  input: ComposerContextCapsuleInput,
): ComposerContextCapsuleState | null {
  const { contextWindow, liveTokenUsage, projection, reportsContextWindow } = input;
  if (contextWindow === null) {
    return reportsContextWindow ? { kind: "idle" } : null;
  }

  const usedTokens = Math.max(0, contextWindow.usedTokens);
  const maxTokens =
    contextWindow.maxTokens != null && contextWindow.maxTokens > 0 ? contextWindow.maxTokens : null;
  const remainingTokens =
    maxTokens !== null ? Math.max(0, Math.round(maxTokens - usedTokens)) : null;
  const rawPercentage =
    maxTokens !== null
      ? Math.max(0, Math.min(100, contextWindow.usedPercentage ?? (usedTokens / maxTokens) * 100))
      : null;
  const percentage = rawPercentage !== null ? Math.round(rawPercentage) : null;
  const autoCompactThreshold =
    contextWindow.autoCompactThreshold != null && contextWindow.autoCompactThreshold > 0
      ? contextWindow.autoCompactThreshold
      : null;
  const thresholdPercentage =
    maxTokens !== null && autoCompactThreshold !== null && autoCompactThreshold < maxTokens
      ? (autoCompactThreshold / maxTokens) * 100
      : null;

  return {
    kind: "active",
    usedTokens,
    maxTokens,
    remainingTokens,
    percentage,
    rawPercentage,
    tone: contextCapsuleTone(percentage),
    autoCompactThreshold,
    thresholdPercentage,
    breakdown: selectLatestTurnTokenBreakdown({
      contextWindow,
      liveTokenUsage,
      projection,
    }),
  };
}
