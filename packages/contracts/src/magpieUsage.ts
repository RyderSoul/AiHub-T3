import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MagpieUsageInput = Schema.Struct({
  days: Schema.NullOr(Schema.Literals([7, 30, 90])),
});
export type MagpieUsageInput = typeof MagpieUsageInput.Type;

export const MagpieUsageTotals = Schema.Struct({
  calls: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
  estimatedCostUsd: Schema.optional(Schema.Number),
  unpricedModels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MagpieUsageTotals = typeof MagpieUsageTotals.Type;

export const MagpieComputerTotals = Schema.Struct({
  computerId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  isLocal: Schema.Boolean,
  calls: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
  estimatedCostUsd: Schema.optional(Schema.Number),
  unpricedModels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MagpieComputerTotals = typeof MagpieComputerTotals.Type;

export const MagpieAgentTotals = Schema.Struct({
  agent: TrimmedNonEmptyString,
  calls: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
});
export type MagpieAgentTotals = typeof MagpieAgentTotals.Type;

export const MagpieModelTotals = Schema.Struct({
  model: TrimmedNonEmptyString,
  provider: Schema.optional(TrimmedNonEmptyString),
  calls: NonNegativeInt,
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  cacheWriteTokens: NonNegativeInt,
  estimatedCostUsd: Schema.optional(Schema.Number),
  unpricedModels: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type MagpieModelTotals = typeof MagpieModelTotals.Type;

export const MagpieQuotaWindow = Schema.Struct({
  label: Schema.optional(TrimmedNonEmptyString),
  usedPercent: Schema.optional(Schema.Number),
  remainingPercent: Schema.optional(Schema.Number),
  used: Schema.optional(Schema.Number),
  limit: Schema.optional(Schema.Number),
  remaining: Schema.optional(Schema.Number),
  resetAt: Schema.optional(IsoDateTime),
  summary: Schema.optional(TrimmedNonEmptyString),
});
export type MagpieQuotaWindow = typeof MagpieQuotaWindow.Type;

export const MagpieQuotaEntry = Schema.Struct({
  provider: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  balance: Schema.NullOr(Schema.String),
  windows: Schema.Array(MagpieQuotaWindow),
  readAt: Schema.NullOr(IsoDateTime),
});
export type MagpieQuotaEntry = typeof MagpieQuotaEntry.Type;

export const MagpieUsageSnapshot = Schema.Struct({
  available: Schema.Boolean,
  configDir: Schema.optional(TrimmedNonEmptyString),
  localComputerId: Schema.optional(TrimmedNonEmptyString),
  computers: Schema.Array(MagpieComputerTotals),
  agents: Schema.Array(MagpieAgentTotals),
  models: Schema.Array(MagpieModelTotals),
  quotas: Schema.Array(MagpieQuotaEntry),
  totals: MagpieUsageTotals,
  updatedAt: IsoDateTime,
});
export type MagpieUsageSnapshot = typeof MagpieUsageSnapshot.Type;
