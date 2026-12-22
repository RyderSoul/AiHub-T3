import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
  UsageTokenTotals,
} from "@t3tools/contracts";

import type { UsageRecord, UsageSpeed } from "@t3tools/provider-core/server/usage";

export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
  /** Cache writes with a 1-hour TTL; the 5-minute rate when unpublished. */
  readonly cacheCreation1hCostPerToken: number;
}

interface SpeedRates extends TokenRates {
  readonly fast: TokenRates | null;
  readonly ultrafast: TokenRates | null;
}

/** A request whose prompt exceeds `thresholdTokens` bills every token at this tier. */
interface ContextTier {
  readonly thresholdTokens: number;
  readonly rate: SpeedRates;
}

/** Omits LiteLLM's flex and batches variants, which transcripts do not record. */
export interface ModelRate extends SpeedRates {
  /** Sorted by descending threshold. */
  readonly contextTiers: readonly ContextTier[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => {
      const cacheCreationCostPerToken =
        (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000;
      return [
        model.trim(),
        {
          inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
          outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
          cacheReadCostPerToken:
            (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
          cacheCreationCostPerToken,
          cacheCreation1hCostPerToken: cacheCreationCostPerToken,
          fast: null,
          ultrafast: null,
          contextTiers: [],
        },
      ];
    }),
  );
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// Missing cache rates fall back to input pricing, and a missing 1-hour write rate to the 5-minute one.
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
  outputFallback?: number,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]) ?? outputFallback ?? null;
  if (input === null || output === null) return null;
  const cacheRate = (
    name: string,
    field: "cacheReadCostPerToken" | "cacheCreationCostPerToken" | "cacheCreation1hCostPerToken",
    fallback = input,
  ) =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? (standard[field] / standard.inputCostPerToken) * input
      : fallback);
  const cacheCreationCostPerToken = cacheRate(
    "cache_creation_input_token_cost",
    "cacheCreationCostPerToken",
  );
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost", "cacheReadCostPerToken"),
    cacheCreationCostPerToken,
    cacheCreation1hCostPerToken: cacheRate(
      "cache_creation_input_token_cost_above_1hr",
      "cacheCreation1hCostPerToken",
      cacheCreationCostPerToken,
    ),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    cacheCreation1hCostPerToken: rates.cacheCreation1hCostPerToken * multiple,
  };
}

function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, standard: TokenRates, suffix = ""): SpeedRates {
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

const CONTEXT_TIER_INPUT_KEY =
  /^input_cost_per_token_above_(\d{1,7})k_tokens(?:_priority|_ultrafast)?$/;

// Fields a tier omits fall back to base rates, so a priority-only tier still prices standard requests at base.
function readContextTiers(entry: LiteLlmEntry, base: TokenRates): ContextTier[] {
  const thresholds = new Set<string>();
  for (const key of Object.keys(entry)) {
    const match = CONTEXT_TIER_INPUT_KEY.exec(key);
    if (match !== null) thresholds.add(match[1]!);
  }
  return [...thresholds]
    .map((threshold) => {
      const suffix = `_above_${threshold}k_tokens`;
      const standard = readTokenRates(entry, suffix, base, base.outputCostPerToken) ?? base;
      return {
        thresholdTokens: Number(threshold) * 1_000,
        rate: readSpeedRates(entry, standard, suffix),
      };
    })
    .toSorted((a, b) => b.thresholdTokens - a.thresholdTokens);
}

// LiteLLM prefixes for the model makers' own APIs; their price beats a cloud's or reseller's for a bare name.
const FIRST_PARTY_PROVIDERS = new Set([
  "anthropic",
  "deepseek",
  "gemini",
  "meta",
  "mistral",
  "openai",
  "xai",
]);

/** Drops models missing input or output rates to avoid understating cost. */
export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  for (const [name, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const standard = readTokenRates(entry, "");
    if (standard === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    table.set(key, {
      ...readSpeedRates(entry, standard),
      contextTiers: readContextTiers(entry, standard),
    });
  }

  const aliasCandidates = new Map<string, { rate: ModelRate | null; firstParty: boolean }>();
  for (const [key, rate] of table) {
    const slash = key.indexOf("/");
    const alias = slash === -1 ? bedrockBaseModelName(key) : bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    const firstParty = slash !== -1 && FIRST_PARTY_PROVIDERS.has(key.slice(0, slash));
    const held = aliasCandidates.get(alias);
    if (held === undefined || (firstParty && !held.firstParty)) {
      aliasCandidates.set(alias, { rate, firstParty });
    } else if (held.rate !== null && firstParty === held.firstParty) {
      aliasCandidates.set(alias, { rate: mergeAliasRate(held.rate, rate), firstParty });
    }
  }
  for (const [alias, { rate }] of aliasCandidates) {
    if (rate !== null) table.set(alias, rate);
  }

  return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.cacheCreation1hCostPerToken === b.cacheCreation1hCostPerToken
  );
}

function sameSpeedRates(a: SpeedRates, b: SpeedRates): boolean {
  return (
    sameTokenRates(a, b) &&
    sameTokenRates(a.fast, b.fast) &&
    sameTokenRates(a.ultrafast, b.ultrafast)
  );
}

function sameModelRate(a: ModelRate, b: ModelRate): boolean {
  return (
    sameSpeedRates(a, b) &&
    a.contextTiers.length === b.contextTiers.length &&
    a.contextTiers.every((tier, index) => {
      const other = b.contextTiers[index]!;
      return (
        tier.thresholdTokens === other.thresholdTokens && sameSpeedRates(tier.rate, other.rate)
      );
    })
  );
}

/** Whether two tables price every model, alias and speed identically, regardless of key order. */
export function sameRateTable(a: RateTable, b: RateTable): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, rate] of a) {
    const other = b.get(key);
    if (other === undefined || !sameModelRate(rate, other)) return false;
  }
  return true;
}

// Resellers often omit speed and context tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeSpeedRates(a: SpeedRates, b: SpeedRates): SpeedRates | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a, b) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  return { ...a, fast, ultrafast };
}

function mergeContextTiers(
  a: readonly ContextTier[],
  b: readonly ContextTier[],
): readonly ContextTier[] | null {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  if (a.length !== b.length) return null;
  const merged: ContextTier[] = [];
  for (const [index, tier] of a.entries()) {
    const other = b[index]!;
    const rate = mergeSpeedRates(tier.rate, other.rate);
    if (tier.thresholdTokens !== other.thresholdTokens || rate === null) return null;
    merged.push({ thresholdTokens: tier.thresholdTokens, rate });
  }
  return merged;
}

function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const speeds = mergeSpeedRates(a, b);
  const contextTiers = mergeContextTiers(a.contextTiers, b.contextTiers);
  return speeds === null || contextTiers === null ? null : { ...speeds, contextTiers };
}

function promptTokens(totals: UsageTokenTotals): number {
  return totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
}

// A tier without the requested speed keeps the base tier's rate for that speed.
function ratesAt(
  rate: ModelRate,
  speed: UsageSpeed,
  totals: UsageTokenTotals,
  modelCalls?: number,
): TokenRates {
  // Tiers apply per request; a multi-call turn sums its calls, so compare the average.
  const prompt = promptTokens(totals) / Math.max(1, modelCalls ?? 1);
  const tier = rate.contextTiers.find((tier) => prompt > tier.thresholdTokens)?.rate;
  if (speed === "standard") return tier ?? rate;
  return tier?.[speed] ?? rate[speed] ?? tier ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

// Only Bedrock's base ID gives a bare alias; its regional (us., eu.) and GovCloud IDs carry markups.
function bedrockBaseModelName(key: string): string {
  return key.startsWith("anthropic.") ? key.slice("anthropic.".length) : key;
}

// Price Claude's bracketed context variants at the base tier, the only name the rate table knows.
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

// Synthetic messages are unbilled; bare family names are generation-ambiguous and remain unpriced.
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

const TRAILING_MODEL_SUFFIX =
  /-(?:search|latest|20\d{2}-\d{2}-\d{2}|20\d{6}|(?:preview|exp)-\d{2}-\d{2})$/;
const CLAUDE_EFFORT_SUFFIX = /-thinking$/;
const GEMINI_EFFORT_SUFFIX = /-(?:extra-low|low|medium|high|minimal|max|thinking)$/;

function pushInnerGatewayCandidates(candidates: string[], rest: string): void {
  candidates.push(rest);
  if (rest.startsWith("ai-studio/")) {
    candidates.push(rest.slice("ai-studio/".length));
    return;
  }
  if (rest.startsWith("group/mix-")) {
    candidates.push(rest.slice("group/mix-".length), rest.slice("group/".length));
    return;
  }
  if (rest.startsWith("group/")) {
    candidates.push(rest.slice("group/".length));
    return;
  }
  const slash = rest.indexOf("/");
  if (slash === -1) return;
  const afterProvider = rest.slice(slash + 1);
  if (
    afterProvider.startsWith("ai-studio/") ||
    afterProvider.startsWith("group/mix-") ||
    afterProvider.startsWith("group/")
  ) {
    pushInnerGatewayCandidates(candidates, afterProvider);
    return;
  }
  candidates.push(afterProvider);
  if (afterProvider.includes("/")) candidates.push(bareModelName(afterProvider));
}

function gatewayCandidates(key: string): readonly string[] {
  const candidates = [key];
  if (key.startsWith("remote-magpie/")) {
    pushInnerGatewayCandidates(candidates, key.slice("remote-magpie/".length));
  } else if (key.startsWith("magpie/")) {
    pushInnerGatewayCandidates(candidates, key.slice("magpie/".length));
  } else if (key.startsWith("ai-studio/")) {
    candidates.push(key.slice("ai-studio/".length));
  } else if (key.startsWith("group/mix-")) {
    candidates.push(key.slice("group/mix-".length));
  }
  return [...new Set(candidates)];
}

function normalizeClaudeAlias(name: string): readonly string[] {
  const bare = bareModelName(name);
  if (!bare.startsWith("claude-")) return [];
  const prefix = name.slice(0, name.length - bare.length);
  const dottedToDashed = bare.replace(/(\d+)\.(\d+)/g, "$1-$2");
  const familyFirst = dottedToDashed.replace(
    /^claude-(4(?:-\d+)?)-(sonnet|opus|haiku)$/,
    "claude-$2-$1",
  );
  const dashedToDotted = dottedToDashed.replace(
    /^claude-(sonnet|opus|haiku)-(\d+)-(\d+)$/,
    "claude-$1-$2.$3",
  );
  return [...new Set([dottedToDashed, familyFirst, dashedToDotted])]
    .filter((variant) => variant !== bare)
    .map((variant) => prefix + variant);
}

function modelVariants(candidate: string): readonly string[] {
  const variants = new Set<string>([candidate]);
  const bare = bareModelName(candidate);
  const isClaude = bare.startsWith("claude-");
  const isGemini = bare.startsWith("gemini-");

  let current = candidate;
  for (let step = 0; step < 4; step += 1) {
    let next = current.replace(TRAILING_MODEL_SUFFIX, "");
    if (next === current && isClaude) next = current.replace(CLAUDE_EFFORT_SUFFIX, "");
    if (next === current && isGemini) next = current.replace(GEMINI_EFFORT_SUFFIX, "");
    if (next === current || bareModelName(next).length === 0) break;
    variants.add(next);
    current = next;
  }

  const claudeAliases: string[] = [];
  for (const entry of variants) {
    claudeAliases.push(...normalizeClaudeAlias(entry));
  }
  for (const alias of claudeAliases) variants.add(alias);
  return [...variants];
}

function geminiTierFallback(table: RateTable, candidate: string): ModelRate | null {
  if (candidate.includes("/")) return null;
  if (candidate.startsWith("gemini-4")) {
    if (candidate.includes("flash-lite") || candidate.includes("-lite")) {
      return table.get("gemini-4-flash-lite") ?? null;
    }
    if (candidate.includes("-flash")) {
      return table.get("gemini-4-flash") ?? null;
    }
    return table.get("gemini-4-pro") ?? table.get("gemini-4-carbon") ?? null;
  }
  if (candidate.startsWith("gemini-3.1-pro") || candidate.startsWith("gemini-3-pro")) {
    return table.get("gemini-3.1-pro") ?? table.get("gemini-3-pro") ?? null;
  }
  if (candidate.startsWith("gemini-3-flash")) {
    return table.get("gemini-3-flash") ?? table.get("gemini-3-flash-preview") ?? null;
  }
  return null;
}

const perMillion = (
  input: number,
  output: number,
  cacheRead?: number,
  extras?: Readonly<Record<string, unknown>>,
) => ({
  input_cost_per_token: input / 1_000_000,
  output_cost_per_token: output / 1_000_000,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead / 1_000_000 }),
  ...extras,
});

const anthropicPerMillion = (
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  cacheWrite1h: number,
  extras?: Readonly<Record<string, unknown>>,
) =>
  perMillion(input, output, cacheRead, {
    cache_creation_input_token_cost: cacheWrite / 1_000_000,
    cache_creation_input_token_cost_above_1hr: cacheWrite1h / 1_000_000,
    ...extras,
  });

const CLAUDE_SONNET_200K_TIER = {
  input_cost_per_token_above_200k_tokens: 6e-6,
  output_cost_per_token_above_200k_tokens: 22.5e-6,
  cache_read_input_token_cost_above_200k_tokens: 0.6e-6,
  cache_creation_input_token_cost_above_200k_tokens: 7.5e-6,
  cache_creation_input_token_cost_above_1hr_above_200k_tokens: 12e-6,
} as const;

const GEMINI_PRO_3_200K_TIER = {
  input_cost_per_token_above_200k_tokens: 4e-6,
  output_cost_per_token_above_200k_tokens: 18e-6,
  cache_read_input_token_cost_above_200k_tokens: 0.4e-6,
} as const;

/**
 * Offline fallback rates for mainstream OpenAI, Anthropic, and Google Gemini models.
 * Layered strictly underneath user overrides and fetched/cached LiteLLM rates.
 */
export const BUILTIN_DEFAULT_RATES: RateTable = parseRateTable({
  // OpenAI
  "gpt-4o": perMillion(2.5, 10, 1.25),
  "gpt-4o-mini": perMillion(0.15, 0.6, 0.075),
  "gpt-4.1": perMillion(2, 8, 0.5),
  "gpt-4.1-mini": perMillion(0.4, 1.6, 0.1),
  "gpt-4.1-nano": perMillion(0.1, 0.4, 0.025),
  o3: perMillion(2, 8, 0.5),
  "o3-mini": perMillion(1.1, 4.4, 0.55),
  "o4-mini": perMillion(1.1, 4.4, 0.275),
  "gpt-5": perMillion(1.25, 10, 0.125),
  "gpt-5-mini": perMillion(0.25, 2, 0.025),
  "gpt-5-nano": perMillion(0.05, 0.4, 0.005),
  "gpt-5-codex": perMillion(1.25, 10, 0.125),
  "gpt-5.1": perMillion(1.25, 10, 0.125),
  "gpt-5.1-codex": perMillion(1.25, 10, 0.125),
  "gpt-5.1-codex-max": perMillion(1.25, 10, 0.125),
  "gpt-5.1-codex-mini": perMillion(0.25, 2, 0.025),
  "gpt-5.2": perMillion(1.75, 14, 0.175),
  "gpt-5.2-codex": perMillion(1.75, 14, 0.175),
  "gpt-5.3": perMillion(1.75, 14, 0.175),
  "gpt-5.3-codex": perMillion(1.75, 14, 0.175),
  "gpt-5.3-codex-spark": perMillion(0.25, 2, 0.025),
  "gpt-5.4": perMillion(2.5, 15, 0.25, {
    input_cost_per_token_priority: 5e-6,
    output_cost_per_token_priority: 30e-6,
    cache_read_input_token_cost_priority: 0.5e-6,
    input_cost_per_token_above_272k_tokens: 5e-6,
    output_cost_per_token_above_272k_tokens: 22.5e-6,
    cache_read_input_token_cost_above_272k_tokens: 0.5e-6,
  }),
  "gpt-5.4-mini": perMillion(0.75, 4.5, 0.075),
  "gpt-5.4-nano": perMillion(0.2, 1.25, 0.02),
  "gpt-5.5": perMillion(2.5, 15, 0.25),
  "gpt-5.6-sol": perMillion(4, 20, 0.4),
  "gpt-5.6-terra": perMillion(2, 10, 0.2),
  "gpt-5.6-luna": perMillion(0.25, 2, 0.025),
  "gpt-6": perMillion(2, 10, 0.2),
  "gpt-6-astra": perMillion(10, 50, 1),
  "gpt-6-sol": perMillion(2, 10, 0.2),
  "gpt-6.1-sol": perMillion(2, 10, 0.1),
  "gpt-6-luna": perMillion(0.1, 0.5, 0.01),

  // Anthropic
  "claude-3-5-sonnet": anthropicPerMillion(3, 15, 0.3, 3.75, 6),
  "claude-3-5-haiku": anthropicPerMillion(0.8, 4, 0.08, 1, 1.6),
  "claude-3-7-sonnet": anthropicPerMillion(3, 15, 0.3, 3.75, 6),
  "claude-sonnet-4": anthropicPerMillion(3, 15, 0.3, 3.75, 6, CLAUDE_SONNET_200K_TIER),
  "claude-opus-4": anthropicPerMillion(15, 75, 1.5, 18.75, 30),
  "claude-opus-4-1": anthropicPerMillion(15, 75, 1.5, 18.75, 30),
  "claude-haiku-4": anthropicPerMillion(1, 5, 0.1, 1.25, 2),
  "claude-sonnet-4-5": anthropicPerMillion(3, 15, 0.3, 3.75, 6, CLAUDE_SONNET_200K_TIER),
  "claude-opus-4-5": anthropicPerMillion(5, 25, 0.5, 6.25, 10),
  "claude-haiku-4-5": anthropicPerMillion(1, 5, 0.1, 1.25, 2),
  "claude-sonnet-4-6": anthropicPerMillion(3, 15, 0.3, 3.75, 6),
  "claude-opus-4-6": anthropicPerMillion(5, 25, 0.5, 6.25, 10),
  "claude-opus-4-7": anthropicPerMillion(5, 25, 0.5, 6.25, 10),
  "claude-opus-4-8": anthropicPerMillion(5, 25, 0.5, 6.25, 10),
  "claude-sonnet-5": anthropicPerMillion(2, 10, 0.2, 2.5, 4),
  "claude-sonnet-5-5": anthropicPerMillion(2, 10, 0.2, 2.5, 4),
  "claude-opus-5": anthropicPerMillion(4, 20, 0.4, 5, 8, {
    provider_specific_entry: { fast: 2 },
  }),
  "claude-opus-5-5": anthropicPerMillion(4, 20, 0.4, 5, 8, {
    provider_specific_entry: { fast: 2 },
  }),
  "claude-haiku-5-5": anthropicPerMillion(0.1, 0.5, 0.025, 0.125, 0.2),

  // Google Gemini
  "gemini-2.5-pro": perMillion(1.25, 10, 0.125, {
    input_cost_per_token_above_200k_tokens: 2.5e-6,
    output_cost_per_token_above_200k_tokens: 15e-6,
    cache_read_input_token_cost_above_200k_tokens: 0.25e-6,
  }),
  "gemini-2.5-flash": perMillion(0.3, 2.5, 0.03),
  "gemini-2.5-flash-lite": perMillion(0.1, 0.4, 0.01),
  "gemini-3-pro": perMillion(2, 12, 0.2, GEMINI_PRO_3_200K_TIER),
  "gemini-3-pro-preview": perMillion(2, 12, 0.2, GEMINI_PRO_3_200K_TIER),
  "gemini-3.1-pro": perMillion(2, 12, 0.2, GEMINI_PRO_3_200K_TIER),
  "gemini-3.1-pro-preview": perMillion(2, 12, 0.2, GEMINI_PRO_3_200K_TIER),
  "gemini-3-flash": perMillion(0.5, 3, 0.05),
  "gemini-3-flash-preview": perMillion(0.5, 3, 0.05),
  "gemini-3.1-flash-lite": perMillion(0.25, 1.5, 0.025),
  "gemini-3.5-flash": perMillion(0.5, 3, 0.05),
  "gemini-3.6-flash": perMillion(0.75, 3.75, 0.075),
  "gemini-3.7-flash": perMillion(0.75, 3.75, 0.075),
  "gemini-3.8-flash": perMillion(0.75, 3.75, 0.075),
  "gemini-4": perMillion(2, 10, 0.2),
  "gemini-4-pro": perMillion(2, 12, 0.2),
  "gemini-4-pro-preview": perMillion(2, 12, 0.2),
  "gemini-4-flash": perMillion(0.75, 3.75, 0.075),
  "gemini-4-flash-preview": perMillion(0.75, 3.75, 0.075),
  "gemini-4-flash-lite": perMillion(0.25, 1.5, 0.025),
  "gemini-4-argon": perMillion(2, 10, 0.2),
  "gemini-4-carbon": perMillion(2, 10, 0.2),
  "gemini-4-hydrogen": perMillion(1.5, 7.5, 0.15),
  "gemini-4-neon": perMillion(3, 15, 0.15),
});

/** Layers fetched/cached rates over BUILTIN_DEFAULT_RATES without overwriting fetched entries. */
export function withBuiltinDefaultRates(rates: RateTable): RateTable {
  if (rates.size === 0) return BUILTIN_DEFAULT_RATES;
  const merged = new Map(BUILTIN_DEFAULT_RATES);
  for (const [key, rate] of rates) merged.set(key, rate);
  return merged;
}

// Immutable tables permit caching rates across twice-per-record pricing lookups.
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  let resolved = resolvedRates.get(table);
  if (resolved === undefined) {
    resolved = new Map();
    resolvedRates.set(table, resolved);
  }
  let rate = resolved.get(model);
  if (rate === undefined) {
    rate = resolveRate(table, model, true);
    resolved.set(model, rate);
  }
  return rate;
}

/** A priceable model the table has no rate for; a newer table may list it. */
export function isUnlistedModel(table: RateTable, model: string): boolean {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const candidates = gatewayCandidates(key);
  if (
    candidates.some((candidate) => {
      const bare = bareModelName(candidate);
      return bare.length === 0 || UNPRICEABLE_MODELS.has(bare);
    })
  ) {
    return false;
  }
  return resolveRate(table, model, false) === null;
}

function resolveRate(
  table: RateTable,
  model: string,
  allowTierFallback: boolean,
): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const candidates = gatewayCandidates(key);
  for (const candidate of candidates) {
    const bareName = bareModelName(candidate);
    if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
    for (const variant of modelVariants(candidate)) {
      const hit = table.get(variant);
      if (hit !== undefined) return hit;
    }
  }
  if (!allowTierFallback) return null;
  for (const candidate of candidates) {
    for (const variant of modelVariants(candidate)) {
      const tier = geminiTierFallback(table, variant);
      if (tier !== null) return tier;
    }
  }
  return null;
}

export type PricedRecord = Pick<
  UsageRecord,
  | "model"
  | "rateModel"
  | "totals"
  | "cacheCreation1hTokens"
  | "speed"
  | "modelCalls"
  | "reportedCostUsd"
>;

function recordRate(table: RateTable, record: PricedRecord): ModelRate | null {
  const rate = record.rateModel === undefined ? null : lookupRate(table, record.rateModel);
  return rate ?? lookupRate(table, record.model);
}

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  readonly categoryCostUsd: UsageCategoryCost | null;
  readonly speedPremiumUsd: number;
}

export interface PricedUsageWithSavings extends PricedUsage {
  readonly cacheSavingsUsd: number;
}

function costByCategory(record: PricedRecord, rates: TokenRates): UsageCategoryCost {
  const { totals } = record;
  const oneHour = Math.min(record.cacheCreation1hTokens ?? 0, totals.cacheCreationTokens);
  return {
    input: totals.uncachedInputTokens * rates.inputCostPerToken,
    cacheRead: totals.cachedInputTokens * rates.cacheReadCostPerToken,
    cacheWrite:
      (totals.cacheCreationTokens - oneHour) * rates.cacheCreationCostPerToken +
      oneHour * rates.cacheCreation1hCostPerToken,
    output: totals.outputTokens * rates.outputCostPerToken,
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return cost.input + cost.cacheRead + cost.cacheWrite + cost.output;
}

/** Single-pass pricing and cache-savings calculation to avoid repeating rate resolution per record. */
export function priceUsageWithCacheSavings(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsageWithSavings {
  const { model, totals, reportedCostUsd } = record;
  const override = overrides?.get(model.trim());
  const reported =
    override === undefined &&
    reportedCostUsd !== null &&
    reportedCostUsd >= 0 &&
    Number.isFinite(reportedCostUsd)
      ? reportedCostUsd
      : null;
  const unsplit = (
    costUsd: number,
    costSource: UsageCostSource,
    savings: number,
  ): PricedUsageWithSavings => ({
    costUsd,
    costSource,
    categoryCostUsd: null,
    speedPremiumUsd: 0,
    cacheSavingsUsd: savings,
  });
  const rate = override ?? recordRate(table, record);
  if (rate === null) {
    return reported === null ? unsplit(0, "unpriced", 0) : unsplit(reported, "providerReported", 0);
  }

  const effectiveRates = ratesAt(rate, record.speed, totals, record.modelCalls);
  const savings =
    totals.cachedInputTokens *
    (effectiveRates.inputCostPerToken - effectiveRates.cacheReadCostPerToken);
  const listCost = costByCategory(record, effectiveRates);
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, "providerReported", savings);
  const premiumUsd =
    record.speed === "standard"
      ? 0
      : listCostUsd -
        sumCategories(costByCategory(record, ratesAt(rate, "standard", totals, record.modelCalls)));
  const scale = reported === null ? 1 : reported / listCostUsd;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: listCost.input * scale,
      cacheRead: listCost.cacheRead * scale,
      cacheWrite: listCost.cacheWrite * scale,
      output: listCost.output * scale,
    },
    speedPremiumUsd: premiumUsd * scale,
    cacheSavingsUsd: savings,
  };
}

/** Reasoning tokens are already included in outputTokens; do not charge twice. */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsage {
  const { cacheSavingsUsd: _savings, ...priced } = priceUsageWithCacheSavings(
    table,
    record,
    overrides,
  );
  return priced;
}

export function cacheSavingsUsd(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): number {
  const rate = overrides?.get(record.model.trim()) ?? recordRate(table, record);
  if (rate === null) return 0;
  const rates = ratesAt(rate, record.speed, record.totals, record.modelCalls);
  return record.totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken);
}
