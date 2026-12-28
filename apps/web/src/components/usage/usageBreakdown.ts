import type { UsageProviderKind, UsageTokenTotals } from "@t3tools/contracts/usage";
import {
  isModelCostUnknown,
  splitOutputTokens,
  type CategoryCost,
  type ModelThroughputTotals,
  type ModelTotals,
  type ProjectTotals,
  type ProviderThroughputTotals,
  type SpeedCost,
} from "@t3tools/shared/usageMerge";
import { formatDateTimeShort, formatHourShort } from "@t3tools/shared/usageFormat";

import { msg } from "gt-react";

import type { ShareSegment } from "./UsageShareBar";

// A 24-hour window across spring-forward opens and closes on the same wall hour; date those two rows.
export function breakdownHourLabel(
  hourStart: string,
  hours: readonly string[],
  timeZone: string,
  hour12: boolean,
  locale?: string,
) {
  const label = (hour: string) => formatHourShort(hour, timeZone, hour12, locale);
  const first = hours[0];
  const last = hours.at(-1);
  const endsCollide =
    first !== undefined && last !== undefined && first !== last && label(first) === label(last);
  return endsCollide && (hourStart === first || hourStart === last)
    ? formatDateTimeShort(hourStart, timeZone, hour12, locale)
    : label(hourStart);
}

export function sortModelsByTokens(models: readonly ModelTotals[]) {
  return models.toSorted(
    (left, right) => right.totalTokens - left.totalTokens || right.costUsd - left.costUsd,
  );
}

export function sortProjectsByMetric(
  projects: readonly ProjectTotals[],
  metric: "cost" | "tokens",
) {
  return projects.toSorted((left, right) => {
    const primary =
      metric === "tokens" ? right.totalTokens - left.totalTokens : right.costUsd - left.costUsd;
    if (primary !== 0) return primary;
    const secondary = right.totalTokens - left.totalTokens;
    if (secondary !== 0) return secondary;
    return String(left.key).localeCompare(String(right.key));
  });
}

export function projectShare(project: ProjectTotals, metric: "cost" | "tokens"): number | null {
  if (metric === "tokens") return project.tokenShare;
  return project.records > 0 && project.unpricedRecords === project.records
    ? null
    : project.costShare;
}

export function sortThroughputProviders(providers: readonly ProviderThroughputTotals[]) {
  return providers.toSorted(
    (left, right) =>
      right.outputTokens - left.outputTokens ||
      (right.tokensPerSecond ?? -1) - (left.tokensPerSecond ?? -1) ||
      left.provider.localeCompare(right.provider),
  );
}

export function sortThroughputModels(models: readonly ModelThroughputTotals[]) {
  return models.toSorted(
    (left, right) =>
      right.outputTokens - left.outputTokens ||
      (right.tokensPerSecond ?? -1) - (left.tokensPerSecond ?? -1) ||
      left.provider.localeCompare(right.provider) ||
      left.model.localeCompare(right.model),
  );
}

export function modelThroughputFor(
  models: readonly ModelThroughputTotals[],
  provider: UsageProviderKind,
  model: string,
): ModelThroughputTotals | undefined {
  return models.find((entry) => entry.provider === provider && entry.model === model);
}

/** Unknown cost yields null cost share; unpriced models still have token shares. */
export function modelShare(model: ModelTotals, metric: "cost" | "tokens"): number | null {
  if (metric === "tokens") return model.tokenShare;
  return isModelCostUnknown(model) ? null : model.costShare;
}

/** Returns null without input; cache writes count as misses because input was fully processed. */
export function cacheHitRate({ tokens }: ModelTotals): number | null {
  const input = tokens.uncachedInputTokens + tokens.cachedInputTokens + tokens.cacheCreationTokens;
  return input === 0 ? null : tokens.cachedInputTokens / input;
}

/** Effective USD per million priced tokens, or `null` when none were priced. */
export function costPerMillionTokens(model: ModelTotals): number | null {
  const pricedTokens = model.totalTokens - model.unpricedTokens;
  return pricedTokens <= 0 || isModelCostUnknown(model)
    ? null
    : (model.costUsd / pricedTokens) * 1_000_000;
}

const ink = (percent: number) =>
  `color-mix(in oklab, var(--foreground) ${percent}%, var(--background))`;

const TYPE_COLORS = {
  input: ink(60),
  cacheRead: ink(30),
  cacheWrite: ink(72),
  output: ink(100),
  other: ink(44),
};

export function costTypeSegments(cost: CategoryCost): readonly ShareSegment[] {
  return [
    {
      label: msg({ context: "input tokens" })`Input`,
      value: cost.input,
      color: TYPE_COLORS.input,
    },
    { label: msg("Cache read"), value: cost.cacheRead, color: TYPE_COLORS.cacheRead },
    { label: msg("Cache write"), value: cost.cacheWrite, color: TYPE_COLORS.cacheWrite },
    { label: msg("Output"), value: cost.output, color: TYPE_COLORS.output },
    {
      label: msg("Other"),
      value: cost.unsplit >= 0.005 ? cost.unsplit : 0,
      color: TYPE_COLORS.other,
    },
  ];
}

export function tokenTypeSegments(tokens: UsageTokenTotals): readonly ShareSegment[] {
  const { thinking, otherOutput } = splitOutputTokens(tokens);
  return [
    {
      label: msg({ context: "input tokens" })`Input`,
      value: tokens.uncachedInputTokens,
      color: TYPE_COLORS.input,
    },
    { label: msg("Cache read"), value: tokens.cachedInputTokens, color: TYPE_COLORS.cacheRead },
    { label: msg("Cache write"), value: tokens.cacheCreationTokens, color: TYPE_COLORS.cacheWrite },
    { label: msg("Thinking"), value: thinking, color: TYPE_COLORS.other },
    {
      label: thinking > 0 ? msg("Other output") : msg("Output"),
      value: otherOutput,
      color: TYPE_COLORS.output,
    },
  ];
}

export function speedCostSegments(cost: SpeedCost): readonly ShareSegment[] {
  return [
    { label: msg("Standard"), value: cost.standard, color: ink(34) },
    { label: msg("Fast"), value: cost.fast, color: ink(66) },
    { label: msg("Ultrafast"), value: cost.ultrafast, color: ink(100) },
  ];
}
