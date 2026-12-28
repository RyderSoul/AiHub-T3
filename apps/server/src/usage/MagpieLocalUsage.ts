import type {
  MagpieAgentTotals,
  MagpieComputerTotals,
  MagpieModelTotals,
  MagpieQuotaEntry,
  MagpieQuotaWindow,
  MagpieUsageInput,
  MagpieUsageSnapshot,
  MagpieUsageTotals,
} from "@t3tools/contracts/magpieUsage";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { resolveModelAliases } from "./usageAggregation.ts";
import {
  BUILTIN_DEFAULT_RATES,
  createOverrideRateTable,
  priceUsageWithCacheSavings,
  type PricedUsageWithSavings,
  type RateTable,
} from "./usagePricing.ts";

const DAY_MS = 86_400_000;
const PEER_DAY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.json$/;
const NEGATIVE_BALANCE_SENTINELS = new Set(["$-1.00", "-$1.00", "-1", "-1.00"]);

interface MutableTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface MutablePricedTotals extends MutableTotals {
  pricedCalls: number;
  estimatedCostUsd: number;
  readonly unpricedModels: Set<string>;
}

interface MutableComputerTotals extends MutablePricedTotals {
  readonly computerId: string;
  readonly name: string;
  readonly isLocal: boolean;
}

interface MutableModelTotals extends MutablePricedTotals {
  readonly model: string;
  providerState: string | null | undefined;
}

function createMutableTotals(): MutableTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

function createMutablePricedTotals(): MutablePricedTotals {
  return {
    ...createMutableTotals(),
    pricedCalls: 0,
    estimatedCostUsd: 0,
    unpricedModels: new Set<string>(),
  };
}

function emptyTotals(): MagpieUsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function totalTokensOf(entry: MagpieUsageTotals): number {
  return entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens;
}

function addCounts(target: MutableTotals, delta: MagpieUsageTotals): void {
  target.calls += delta.calls;
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cacheReadTokens;
  target.cacheWriteTokens += delta.cacheWriteTokens;
}

function addPricedCounts(
  target: MutablePricedTotals,
  delta: MagpieUsageTotals,
  model: string,
  priced: PricedUsageWithSavings,
): void {
  addCounts(target, delta);
  if (priced.costSource === "unpriced") {
    target.unpricedModels.add(model);
  } else {
    target.pricedCalls += 1;
    target.estimatedCostUsd += priced.costUsd;
  }
}

function toCostFields(entry: MutablePricedTotals): {
  readonly estimatedCostUsd?: number;
  readonly unpricedModels?: readonly string[];
} {
  return {
    ...(entry.pricedCalls > 0 ? { estimatedCostUsd: entry.estimatedCostUsd } : {}),
    ...(entry.unpricedModels.size > 0
      ? { unpricedModels: [...entry.unpricedModels].toSorted((a, b) => a.localeCompare(b)) }
      : {}),
  };
}

function parseJsonObject(raw: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveConfigDir(env: NodeJS.ProcessEnv, homeDir: string, path: Path.Path): string {
  const configured = env.MAGPIE_CONFIG_DIR?.trim();
  if (!configured) {
    return path.join(homeDir, ".config", "magpie");
  }
  if (configured === "~") return homeDir;
  if (configured.startsWith("~/")) {
    return path.join(homeDir, configured.slice(2));
  }
  return path.resolve(configured);
}

function isSafePeerDirectoryName(name: string): boolean {
  return (
    name.length > 0 &&
    !name.startsWith(".") &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..")
  );
}

function normalizeBalance(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return `$${raw.toFixed(2)}`;
  }
  const text = nonEmptyString(raw);
  if (text === undefined || NEGATIVE_BALANCE_SENTINELS.has(text)) {
    return null;
  }
  return text;
}

function parseQuotaWindow(raw: unknown): MagpieQuotaWindow | null {
  const summaryOnly = nonEmptyString(raw);
  if (summaryOnly !== undefined) {
    return { summary: summaryOnly };
  }
  if (!isRecord(raw)) return null;

  const label =
    nonEmptyString(raw.label) ??
    nonEmptyString(raw.name) ??
    nonEmptyString(raw.window) ??
    nonEmptyString(raw.id);
  const usedPercent =
    toFiniteNumber(raw.usedPercent) ?? toFiniteNumber(raw.usedPct) ?? toFiniteNumber(raw.used_pct);
  const remainingPercent =
    toFiniteNumber(raw.remainingPercent) ??
    toFiniteNumber(raw.remainingPct) ??
    toFiniteNumber(raw.remaining_pct);
  const used = toFiniteNumber(raw.used);
  const limit = toFiniteNumber(raw.limit) ?? toFiniteNumber(raw.total);
  const remaining = toFiniteNumber(raw.remaining);
  const resetAt =
    nonEmptyString(raw.resetAt) ?? nonEmptyString(raw.resetsAt) ?? nonEmptyString(raw.reset_at);
  const summary = nonEmptyString(raw.summary) ?? nonEmptyString(raw.text);

  if (
    label === undefined &&
    usedPercent === undefined &&
    remainingPercent === undefined &&
    used === undefined &&
    limit === undefined &&
    remaining === undefined &&
    resetAt === undefined &&
    summary === undefined
  ) {
    return null;
  }

  return {
    ...(label === undefined ? {} : { label }),
    ...(usedPercent === undefined ? {} : { usedPercent }),
    ...(remainingPercent === undefined ? {} : { remainingPercent }),
    ...(used === undefined ? {} : { used }),
    ...(limit === undefined ? {} : { limit }),
    ...(remaining === undefined ? {} : { remaining }),
    ...(resetAt === undefined ? {} : { resetAt }),
    ...(summary === undefined ? {} : { summary }),
  };
}

function parseQuotasJson(raw: string): ReadonlyArray<MagpieQuotaEntry> {
  const parsed = parseJsonObject(raw);
  if (parsed === null) return [];

  const entries: MagpieQuotaEntry[] = [];
  // Iterate values only so outer object keys (which may encode upstream key IDs/hosts) are stripped.
  for (const rawEntry of Object.values(parsed)) {
    if (!isRecord(rawEntry)) continue;
    const quotaObj = isRecord(rawEntry.quota)
      ? rawEntry.quota
      : "provider" in rawEntry || "balance" in rawEntry || "windows" in rawEntry
        ? rawEntry
        : null;
    if (quotaObj === null) continue;

    const provider = nonEmptyString(quotaObj.provider) ?? nonEmptyString(quotaObj.name);
    if (provider === undefined) continue;
    const name = nonEmptyString(quotaObj.name) ?? provider;
    const balance = normalizeBalance(quotaObj.balance);
    const windows = Array.isArray(quotaObj.windows)
      ? quotaObj.windows.flatMap((item) => {
          const parsedWindow = parseQuotaWindow(item);
          return parsedWindow === null ? [] : [parsedWindow];
        })
      : [];
    const readAt = nonEmptyString(quotaObj.readAt) ?? nonEmptyString(rawEntry.at) ?? null;

    entries.push({ provider, name, balance, windows, readAt });
  }

  return entries.toSorted(
    (left, right) =>
      left.name.localeCompare(right.name) || left.provider.localeCompare(right.provider),
  );
}

interface MagpieAggregator {
  recordCall: (input: {
    readonly rawCall: unknown;
    readonly computerId: string;
    readonly computerName: string;
    readonly isLocal: boolean;
    readonly fallbackDay?: string;
  }) => void;
  finish: (input: {
    readonly configDir: string;
    readonly localComputerId: string | undefined;
    readonly quotas: ReadonlyArray<MagpieQuotaEntry>;
    readonly updatedAt: string;
  }) => MagpieUsageSnapshot;
}

function makeMagpieAggregator(
  cutoffMs: number | null,
  pricing: {
    readonly rateTable: RateTable;
    readonly overrideTable: RateTable | undefined;
    readonly modelAliases: ReadonlyMap<string, string> | undefined;
  },
): MagpieAggregator {
  const totals = createMutablePricedTotals();
  const byComputer = new Map<string, MutableComputerTotals>();
  const byAgent = new Map<string, MutableTotals>();
  const byModel = new Map<string, MutableModelTotals>();

  const recordCall: MagpieAggregator["recordCall"] = ({
    rawCall,
    computerId,
    computerName,
    isLocal,
    fallbackDay,
  }) => {
    if (!isRecord(rawCall)) return;

    const inputTokens = toNonNegativeInt(rawCall.in);
    const outputTokens = toNonNegativeInt(rawCall.out);
    if (rawCall.handed_on === true && inputTokens === 0 && outputTokens === 0) {
      return;
    }

    if (cutoffMs !== null) {
      const timestamp = nonEmptyString(rawCall.t);
      const parsedMs =
        timestamp !== undefined
          ? Date.parse(timestamp)
          : fallbackDay !== undefined
            ? Date.parse(`${fallbackDay}T12:00:00Z`)
            : Number.NaN;
      if (!Number.isFinite(parsedMs) || parsedMs < cutoffMs) {
        return;
      }
    }

    const cacheReadTokens = toNonNegativeInt(rawCall.cache_read);
    const cacheWriteTokens = toNonNegativeInt(rawCall.cache_write);
    const delta: MagpieUsageTotals = {
      calls: 1,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    };

    const model =
      nonEmptyString(rawCall.served) ??
      nonEmptyString(rawCall.model) ??
      nonEmptyString(rawCall.req) ??
      "unknown";
    const directOverride = pricing.overrideTable?.has(model.trim()) === true;
    const pricingModel = directOverride ? model : (pricing.modelAliases?.get(model) ?? model);
    const priced = priceUsageWithCacheSavings(
      pricing.rateTable,
      {
        model: pricingModel,
        totals: {
          uncachedInputTokens: inputTokens,
          cachedInputTokens: cacheReadTokens,
          cacheCreationTokens: cacheWriteTokens,
          outputTokens,
          reasoningTokens: 0,
        },
        speed: "standard",
        modelCalls: 1,
        reportedCostUsd: null,
      },
      pricing.overrideTable,
    );

    addPricedCounts(totals, delta, model, priced);

    let computerTotals = byComputer.get(computerId);
    if (computerTotals === undefined) {
      computerTotals = {
        computerId,
        name: computerName,
        isLocal,
        ...createMutablePricedTotals(),
      };
      byComputer.set(computerId, computerTotals);
    }
    addPricedCounts(computerTotals, delta, model, priced);

    const agent = nonEmptyString(rawCall.agent) ?? "unknown";
    let agentTotals = byAgent.get(agent);
    if (agentTotals === undefined) {
      agentTotals = createMutableTotals();
      byAgent.set(agent, agentTotals);
    }
    addCounts(agentTotals, delta);

    const provider = nonEmptyString(rawCall.provider);
    let modelTotals = byModel.get(model);
    if (modelTotals === undefined) {
      modelTotals = {
        model,
        providerState: provider,
        ...createMutablePricedTotals(),
      };
      byModel.set(model, modelTotals);
    } else if (provider !== undefined) {
      if (modelTotals.providerState === undefined) {
        modelTotals.providerState = provider;
      } else if (modelTotals.providerState !== provider) {
        modelTotals.providerState = null;
      }
    }
    addPricedCounts(modelTotals, delta, model, priced);
  };

  const finish: MagpieAggregator["finish"] = ({
    configDir,
    localComputerId,
    quotas,
    updatedAt,
  }) => {
    const computers: MagpieComputerTotals[] = [...byComputer.values()]
      .map((entry) => ({
        computerId: entry.computerId,
        name: entry.name,
        isLocal: entry.isLocal,
        calls: entry.calls,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        ...toCostFields(entry),
      }))
      .toSorted((left, right) => {
        if (left.isLocal !== right.isLocal) return left.isLocal ? -1 : 1;
        return (
          totalTokensOf(right) - totalTokensOf(left) ||
          right.calls - left.calls ||
          left.name.localeCompare(right.name)
        );
      });

    const agents: MagpieAgentTotals[] = [...byAgent.entries()]
      .map(([agent, counts]) => ({ agent, ...counts }))
      .toSorted(
        (left, right) =>
          totalTokensOf(right) - totalTokensOf(left) ||
          right.calls - left.calls ||
          left.agent.localeCompare(right.agent),
      );

    const models: MagpieModelTotals[] = [...byModel.values()]
      .map((entry) => ({
        model: entry.model,
        ...(typeof entry.providerState === "string" ? { provider: entry.providerState } : {}),
        calls: entry.calls,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        cacheReadTokens: entry.cacheReadTokens,
        cacheWriteTokens: entry.cacheWriteTokens,
        ...toCostFields(entry),
      }))
      .toSorted(
        (left, right) =>
          totalTokensOf(right) - totalTokensOf(left) ||
          right.calls - left.calls ||
          left.model.localeCompare(right.model),
      );

    return {
      available: true,
      configDir,
      ...(localComputerId === undefined ? {} : { localComputerId }),
      computers,
      agents,
      models,
      quotas,
      totals: {
        calls: totals.calls,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheWriteTokens: totals.cacheWriteTokens,
        ...toCostFields(totals),
      },
      updatedAt,
    };
  };

  return { recordCall, finish };
}

const readOptionalFileString = Effect.fn("MagpieLocalUsage.readOptionalFileString")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
): Effect.fn.Return<string | null> {
  return yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
});

const readLocalUsageLines = Effect.fn("MagpieLocalUsage.readLocalUsageLines")(function* (
  fs: FileSystem.FileSystem,
  filePath: string,
  onLine: (line: string) => void,
): Effect.fn.Return<void> {
  yield* fs.stream(filePath).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEachArray((lines) => Effect.sync(() => lines.forEach(onLine))),
    Effect.orElseSucceed(() => undefined),
  );
});

const readPeerComputers = Effect.fn("MagpieLocalUsage.readPeerComputers")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly usageOthersDir: string;
  readonly localComputerId: string | undefined;
  readonly cutoffMs: number | null;
  readonly aggregator: MagpieAggregator;
}): Effect.fn.Return<void> {
  const { fs, path, usageOthersDir, localComputerId, cutoffMs, aggregator } = input;
  const stat = yield* fs.stat(usageOthersDir).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "Directory") return;

  const entries = yield* fs.readDirectory(usageOthersDir).pipe(Effect.orElseSucceed(() => []));
  for (const entry of entries) {
    if (!isSafePeerDirectoryName(entry)) continue;
    if (localComputerId !== undefined && entry === localComputerId) continue;

    const peerDir = path.join(usageOthersDir, entry);
    const peerStat = yield* fs.stat(peerDir).pipe(Effect.orElseSucceed(() => null));
    if (peerStat === null || peerStat.type !== "Directory") continue;

    const rawName = yield* readOptionalFileString(fs, path.join(peerDir, "name"));
    const peerNameFromFile = rawName === null ? undefined : nonEmptyString(rawName);
    const peerFiles = yield* fs.readDirectory(peerDir).pipe(Effect.orElseSucceed(() => []));

    for (const fileName of peerFiles) {
      const dayMatch = PEER_DAY_FILE_PATTERN.exec(fileName);
      if (dayMatch === null) continue;
      const day = dayMatch[1]!;

      if (cutoffMs !== null) {
        const dayEndMs = Date.parse(`${day}T23:59:59.999Z`);
        // Allow 24h timezone slack before skipping older daily snapshot files.
        if (Number.isFinite(dayEndMs) && dayEndMs + DAY_MS < cutoffMs) {
          continue;
        }
      }

      const rawDay = yield* readOptionalFileString(fs, path.join(peerDir, fileName));
      if (rawDay === null) continue;
      const parsedDay = parseJsonObject(rawDay);
      if (parsedDay === null || !Array.isArray(parsedDay.calls)) continue;

      const peerComputerId = nonEmptyString(parsedDay.computer) ?? entry;
      if (localComputerId !== undefined && peerComputerId === localComputerId) continue;
      const peerName = peerNameFromFile ?? nonEmptyString(parsedDay.name) ?? peerComputerId;
      const fallbackDay = nonEmptyString(parsedDay.day) ?? day;

      for (const call of parsedDay.calls) {
        aggregator.recordCall({
          rawCall: call,
          computerId: peerComputerId,
          computerName: peerName,
          isLocal: false,
          fallbackDay,
        });
      }
    }
  }
});

export interface ReadMagpieLocalUsageOptions {
  readonly rateTable?: RateTable;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>>;
  readonly modelAliases?: Readonly<Record<string, string>>;
}

/**
 * Read-only aggregation of local and synced peer Magpie usage ledgers plus sanitized channel
 * quotas. Reads only `usage-computer.json`, `usage.jsonl`, `usage-others/<id>/name`,
 * `usage-others/<id>/YYYY-MM-DD.json`, and `quotas.json`.
 */
export const readMagpieLocalUsage = Effect.fn("MagpieLocalUsage.read")(function* (
  input: MagpieUsageInput,
  options?: ReadMagpieLocalUsageOptions,
): Effect.fn.Return<MagpieUsageSnapshot, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const hostname = yield* HostProcess.Hostname;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const updatedAt = DateTime.formatIso(now);

  const configDir = resolveConfigDir(env, homeDir, path);
  const rootStat = yield* fs.stat(configDir).pipe(Effect.orElseSucceed(() => null));
  if (rootStat === null || rootStat.type !== "Directory") {
    return {
      available: false,
      computers: [],
      agents: [],
      models: [],
      quotas: [],
      totals: emptyTotals(),
      updatedAt,
    };
  }

  const rawComputer = yield* readOptionalFileString(
    fs,
    path.join(configDir, "usage-computer.json"),
  );
  const computerObj = rawComputer === null ? null : parseJsonObject(rawComputer);
  const localComputerId = computerObj === null ? undefined : nonEmptyString(computerObj.id);
  const localComputerKey = localComputerId ?? "local";
  const localComputerName = nonEmptyString(hostname) ?? "Local";

  const cutoffMs = input.days === null ? null : nowMs - input.days * DAY_MS;
  const overrideTable =
    options?.priceOverrides === undefined
      ? undefined
      : createOverrideRateTable(options.priceOverrides);
  const modelAliases =
    options?.modelAliases === undefined ? undefined : resolveModelAliases(options.modelAliases);
  const aggregator = makeMagpieAggregator(cutoffMs, {
    rateTable: options?.rateTable ?? BUILTIN_DEFAULT_RATES,
    overrideTable,
    modelAliases,
  });

  yield* readLocalUsageLines(fs, path.join(configDir, "usage.jsonl"), (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const parsed = parseJsonObject(trimmed);
    if (parsed === null) return;
    aggregator.recordCall({
      rawCall: parsed,
      computerId: localComputerKey,
      computerName: localComputerName,
      isLocal: true,
    });
  });

  yield* readPeerComputers({
    fs,
    path,
    usageOthersDir: path.join(configDir, "usage-others"),
    localComputerId,
    cutoffMs,
    aggregator,
  });

  const rawQuotas = yield* readOptionalFileString(fs, path.join(configDir, "quotas.json"));
  const quotas = rawQuotas === null ? [] : parseQuotasJson(rawQuotas);

  return aggregator.finish({
    configDir,
    localComputerId,
    quotas,
    updatedAt,
  });
});
