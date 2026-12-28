import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import {
  computeTurnModelDuration,
  MIN_THROUGHPUT_MODEL_MS,
  TURN_TOOL_ITEM_TYPES,
} from "@t3tools/shared/usageMerge";
import * as DateTime from "effect/DateTime";

import { formatModelSelectionEffort, formatSelectedEffort } from "./threadExecution.ts";

export type TurnTelemetryProjection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerTurns" | "turnItems" | "visibleTurnItems"
>;

export type TurnTelemetryProvider = Pick<ServerProvider, "instanceId" | "driver" | "models">;

export interface AssistantTurnTelemetry {
  readonly modelLabel: string | null;
  readonly effortLabel: string | null;
  readonly outputRate: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly cacheCreationTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly cacheHitPercent: number | null;
  readonly durationMs: number | null;
  readonly modelMs: number | null;
  readonly toolMs: number | null;
}

const IGNORED_RAW_EFFORT_VALUES = new Set(["none", "off", "default", "auto"]);

const FALLBACK_EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  ultrathink: "Ultrathink",
};

function trimOrNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function normalizeCatalogModelName(name: string, subProvider: string | undefined): string {
  // Routing groups append route details after " · "; keep the concise model name for turn footers.
  const withoutRoutingSuffix = name.split(/\s+·\s+/u)[0]?.trim() || name.trim();
  const qualifier = subProvider?.trim();
  if (!qualifier) return withoutRoutingSuffix;
  const pattern = new RegExp(`^${escapeRegExp(qualifier)}(?:\\s*[.:/-]\\s*|\\s+)`, "iu");
  return withoutRoutingSuffix.replace(pattern, "").trim() || withoutRoutingSuffix;
}

function formatFallbackEffort(raw: string | null): string | null {
  const trimmed = trimOrNull(raw);
  if (trimmed === null) return null;
  const lower = trimmed.toLowerCase();
  if (IGNORED_RAW_EFFORT_VALUES.has(lower)) return null;
  const known = FALLBACK_EFFORT_LABELS[lower];
  if (known !== undefined) return known;
  return `${trimmed.slice(0, 1).toUpperCase()}${trimmed.slice(1)}`;
}

function resolveTurnModelAndEffort(input: {
  readonly modelSelection: ModelSelection | null;
  readonly reportedModel: string | null;
  readonly provider: TurnTelemetryProvider | undefined;
}): { readonly modelLabel: string | null; readonly effortLabel: string | null } {
  const requestedModel = trimOrNull(input.modelSelection?.model);
  const rawModel = input.reportedModel ?? requestedModel;
  const provider = input.provider;

  let modelLabel: string | null = null;
  if (rawModel !== null) {
    const resolvedSlug = provider
      ? (resolveSelectableModel(provider.driver, rawModel, provider.models) ?? rawModel)
      : rawModel;
    const catalogModel = provider?.models.find((candidate) => candidate.slug === resolvedSlug);
    if (catalogModel !== undefined) {
      modelLabel = normalizeCatalogModelName(catalogModel.name, catalogModel.subProvider);
    } else if (input.reportedModel === null && requestedModel !== null && provider !== undefined) {
      const requestedCatalog = provider.models.find(
        (candidate) => candidate.slug === requestedModel,
      );
      modelLabel =
        requestedCatalog !== undefined
          ? normalizeCatalogModelName(requestedCatalog.name, requestedCatalog.subProvider)
          : formatModelSlugName(rawModel);
    } else {
      modelLabel = formatModelSlugName(rawModel);
    }
  }

  let effortLabel: string | null = null;
  if (input.modelSelection !== null) {
    const catalogEffort = provider
      ? formatModelSelectionEffort(input.modelSelection, provider.models)
      : null;
    if (catalogEffort !== null) {
      effortLabel = IGNORED_RAW_EFFORT_VALUES.has(catalogEffort.trim().toLowerCase())
        ? null
        : catalogEffort.trim();
    } else {
      effortLabel = formatFallbackEffort(formatSelectedEffort(input.modelSelection));
    }
  }

  if (
    modelLabel !== null &&
    effortLabel !== null &&
    modelLabel.toLowerCase().includes(`(${effortLabel.toLowerCase()})`)
  ) {
    effortLabel = null;
  }

  return { modelLabel, effortLabel };
}

export function formatTurnModelLabel(
  telemetry: Pick<AssistantTurnTelemetry, "modelLabel" | "effortLabel">,
): string | null {
  if (telemetry.modelLabel === null) return null;
  return telemetry.effortLabel !== null
    ? `${telemetry.modelLabel} (${telemetry.effortLabel})`
    : telemetry.modelLabel;
}

export function formatTurnThroughputRate(rate: number): string {
  return rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1);
}

export function deriveAssistantTurnTelemetry(input: {
  readonly projection: TurnTelemetryProjection;
  readonly sourceItemId: TurnItemId;
  readonly providers: ReadonlyArray<TurnTelemetryProvider>;
}): AssistantTurnTelemetry | null {
  const { projection, sourceItemId, providers } = input;
  const item =
    projection.turnItems.find((candidate) => candidate.id === sourceItemId) ??
    projection.visibleTurnItems.find((candidate) => candidate.sourceItemId === sourceItemId)
      ?.item ??
    null;
  if (item === null) return null;

  const run =
    item.runId === null
      ? null
      : (projection.runs.find((candidate) => candidate.id === item.runId) ?? null);

  let turn =
    item.providerTurnId === null
      ? null
      : (projection.providerTurns.find((candidate) => candidate.id === item.providerTurnId) ??
        null);
  if (turn === null && run !== null) {
    let latestAttempt: TurnTelemetryProjection["attempts"][number] | undefined;
    for (const attempt of projection.attempts) {
      if (
        attempt.runId === run.id &&
        (latestAttempt === undefined || attempt.attemptOrdinal > latestAttempt.attemptOrdinal)
      ) {
        latestAttempt = attempt;
      }
    }
    turn =
      latestProviderTurnForAttempt(
        projection.providerTurns,
        run.activeAttemptId ?? latestAttempt?.id,
      ) ?? null;
  }

  const usage = turn?.turnTokenUsage;
  if (usage?.localCommand === true) {
    return null;
  }

  const provider =
    run !== null
      ? providers.find((candidate) => candidate.instanceId === run.providerInstanceId)
      : undefined;
  const reportedModel = trimOrNull(turn?.model) ?? trimOrNull(usage?.models?.[0]);
  const { modelLabel, effortLabel } = resolveTurnModelAndEffort({
    modelSelection: run?.modelSelection ?? null,
    reportedModel,
    provider,
  });

  const usableUsage = usage !== undefined && usage.usageStatus !== "unavailable" ? usage : null;
  const inputTokens = asNonNegativeNumber(usableUsage?.inputTokens);
  const outputTokens = asNonNegativeNumber(usableUsage?.outputTokens);
  const cachedInputTokens = asNonNegativeNumber(usableUsage?.cachedInputTokens);
  const cacheCreationTokens = asNonNegativeNumber(usableUsage?.cacheCreationTokens);
  const reasoningTokens = asNonNegativeNumber(usableUsage?.reasoningTokens);
  const cacheHitPercent =
    inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null
      ? Math.round(Math.min(1, cachedInputTokens / inputTokens) * 100)
      : null;

  let durationMs: number | null = null;
  let modelMs: number | null = null;
  let toolMs: number | null = null;
  let outputRate: number | null = null;

  if (turn !== null && turn.startedAt !== null && turn.completedAt !== null) {
    const startMs = DateTime.toEpochMillis(turn.startedAt);
    const endMs = DateTime.toEpochMillis(turn.completedAt);
    const toolIntervals: Array<readonly [number, number]> = [];
    for (const candidate of projection.turnItems) {
      if (
        candidate.providerTurnId !== turn.id ||
        !TURN_TOOL_ITEM_TYPES.has(candidate.type) ||
        candidate.startedAt === null ||
        candidate.completedAt === null
      ) {
        continue;
      }
      toolIntervals.push([
        DateTime.toEpochMillis(candidate.startedAt),
        DateTime.toEpochMillis(candidate.completedAt),
      ]);
    }
    const timing = computeTurnModelDuration(startMs, endMs, toolIntervals);
    if (timing !== null) {
      durationMs = timing.durationMs;
      modelMs = timing.modelMs;
      toolMs = timing.toolMs;
      if (outputTokens !== null && outputTokens > 0 && timing.modelMs >= MIN_THROUGHPUT_MODEL_MS) {
        outputRate = outputTokens / (timing.modelMs / 1000);
      }
    }
  }

  if (
    modelLabel === null &&
    outputRate === null &&
    inputTokens === null &&
    outputTokens === null &&
    durationMs === null
  ) {
    return null;
  }

  return {
    modelLabel,
    effortLabel,
    outputRate,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    reasoningTokens,
    cacheHitPercent,
    durationMs,
    modelMs,
    toolMs,
  };
}

export function assistantTurnTelemetryEqual(
  left: AssistantTurnTelemetry | null,
  right: AssistantTurnTelemetry | null,
): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return (
    left.modelLabel === right.modelLabel &&
    left.effortLabel === right.effortLabel &&
    left.outputRate === right.outputRate &&
    left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.cachedInputTokens === right.cachedInputTokens &&
    left.cacheCreationTokens === right.cacheCreationTokens &&
    left.reasoningTokens === right.reasoningTokens &&
    left.cacheHitPercent === right.cacheHitPercent &&
    left.durationMs === right.durationMs &&
    left.modelMs === right.modelMs &&
    left.toolMs === right.toolMs
  );
}
