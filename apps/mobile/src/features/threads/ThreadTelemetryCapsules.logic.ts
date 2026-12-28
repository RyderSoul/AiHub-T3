import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { latestProviderTurnForAttempt } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { effectiveUsageWindows, remainingPercent } from "@t3tools/shared/usageLimits";
import { MIN_THROUGHPUT_MODEL_MS, TURN_TOOL_ITEM_TYPES } from "@t3tools/shared/usageMerge";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-react-native";

export type TelemetryTone = "error" | "warning" | null;

export interface MobileContextCapsuleState {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly remainingTokens: number | null;
  readonly percentage: number | null;
  readonly tone: TelemetryTone;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly cacheHitPercent: number | null;
  readonly runCount: number;
  readonly completedRounds: number;
}

export interface MobileQuotaCapsuleItem {
  readonly id: string;
  readonly label: string;
  readonly remainingPercent: number;
  readonly tone: TelemetryTone;
  readonly resetsAt: string | null;
}

export interface MobileQuotaCapsuleState {
  readonly driver: ServerProvider["driver"];
  readonly label: string;
  readonly primary: MobileQuotaCapsuleItem;
  readonly items: readonly MobileQuotaCapsuleItem[];
  readonly tone: TelemetryTone;
}

export interface MobileTurnThroughputSnapshot {
  readonly key: string;
  readonly model: string;
  readonly running: boolean;
  readonly phase: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly outputTokens: number | null;
  readonly partial: boolean;
}

export interface MobileTurnThroughputReading {
  readonly rate: number | null;
  readonly elapsedMs: number;
}

const COMPLETED_ROUND_STATUSES = new Set(["completed", "failed", "cancelled", "interrupted"]);
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
const WORKING_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const ACTIVE_ITEM_STATUSES = new Set(["pending", "running", "waiting"]);
const TOOL_ITEM_TYPES = new Set<string>(TURN_TOOL_ITEM_TYPES);
const AWAITING_USER_TYPES = new Set(["approval_request", "user_input_request", "secret_request"]);

const TERMINAL_PHASE_LABELS: Readonly<Record<string, string>> = {
  completed: msg("Completed"),
  failed: msg("Failed"),
  cancelled: msg("Cancelled"),
  interrupted: msg("Interrupted"),
  rolled_back: msg("Rolled back"),
};

function contextTone(percentage: number | null): TelemetryTone {
  if (percentage === null) return null;
  if (percentage >= 90) return "error";
  if (percentage >= 75) return "warning";
  return null;
}

function quotaTone(remaining: number): TelemetryTone {
  if (remaining <= 10) return "error";
  if (remaining <= 20) return "warning";
  return null;
}

function deriveCacheHitPercent(snapshot: ContextWindowSnapshot): number | null {
  const input = snapshot.lastInputTokens ?? snapshot.inputTokens ?? null;
  const cached = snapshot.lastCachedInputTokens ?? snapshot.cachedInputTokens ?? null;
  if (input === null || cached === null || cached < 0) return null;
  const totalInput = Math.max(input, cached);
  if (totalInput <= 0) return null;
  return Math.min(100, Math.round((cached / totalInput) * 100));
}

export function deriveMobileContextCapsule(
  projection: ThreadStructure | null,
): MobileContextCapsuleState | null {
  if (projection === null) return null;
  const activeProviderThreadId = projection.thread.activeProviderThreadId;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === activeProviderThreadId,
  );
  const liveUsage = latestProviderTurnTokenUsage(
    projection.providerTurns,
    projection,
    providerThread,
  );
  const snapshot = deriveLatestContextWindowSnapshot(
    projection.visibleTurnItems,
    liveUsage,
    providerThread,
  );
  if (snapshot === null) return null;
  const rawMaxTokens = snapshot.maxTokens ?? null;
  const autoCompactThreshold =
    snapshot.autoCompactThreshold != null && snapshot.autoCompactThreshold > 0
      ? snapshot.autoCompactThreshold
      : null;
  const usesCompactionCap =
    rawMaxTokens !== null &&
    autoCompactThreshold !== null &&
    autoCompactThreshold < rawMaxTokens &&
    autoCompactThreshold <= rawMaxTokens * 0.75;
  const maxTokens = usesCompactionCap ? autoCompactThreshold : rawMaxTokens;
  const remainingTokens =
    maxTokens !== null ? Math.max(0, Math.round(maxTokens - snapshot.usedTokens)) : null;
  const percentage =
    maxTokens !== null
      ? Math.round(
          Math.max(
            0,
            Math.min(
              100,
              !usesCompactionCap && snapshot.usedPercentage !== null
                ? snapshot.usedPercentage
                : (snapshot.usedTokens / maxTokens) * 100,
            ),
          ),
        )
      : null;
  let completedRounds = 0;
  for (const run of projection.runs) {
    if (COMPLETED_ROUND_STATUSES.has(run.status)) completedRounds += 1;
  }
  return {
    usedTokens: snapshot.usedTokens,
    maxTokens,
    remainingTokens,
    percentage,
    tone: contextTone(percentage),
    inputTokens: snapshot.lastInputTokens ?? snapshot.inputTokens ?? null,
    outputTokens: snapshot.lastOutputTokens ?? snapshot.outputTokens ?? null,
    cachedInputTokens: snapshot.lastCachedInputTokens ?? snapshot.cachedInputTokens ?? null,
    reasoningTokens: snapshot.lastReasoningOutputTokens ?? snapshot.reasoningOutputTokens ?? null,
    cacheHitPercent: deriveCacheHitPercent(snapshot),
    runCount: projection.runs.length,
    completedRounds,
  };
}

function filterModelWindows(
  windows: readonly ServerProviderUsageWindow[],
  driver: ServerProvider["driver"],
  model: string | null,
): readonly ServerProviderUsageWindow[] {
  if (!model) return windows;
  const providerPrefix = model.split("/")[0] ?? "";
  let filtered = windows.filter(
    (window) =>
      (window.modelIds === undefined || window.modelIds.includes(model)) &&
      (window.providerIds === undefined || window.providerIds.includes(providerPrefix)),
  );
  if (driver === "antigravity") {
    const isGemini = /^gemini/i.test(model);
    filtered = filtered.filter((window) =>
      /^gemini[-_]/.test(window.id)
        ? isGemini
        : /^(?:3p|third_party)[-_]/.test(window.id)
          ? !isGemini
          : true,
    );
  }
  return filtered.length > 0 ? filtered : windows;
}

export function deriveMobileQuotaCapsule(input: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
}): MobileQuotaCapsuleState | null {
  const provider =
    input.providers.find((entry) => entry.instanceId === input.providerInstanceId) ?? null;
  if (!provider?.usageLimits || provider.usageLimits.windows.length === 0) {
    return null;
  }
  const effective = effectiveUsageWindows(provider.driver, provider.usageLimits, input.now);
  const relevant = filterModelWindows(effective, provider.driver, input.model);
  if (relevant.length === 0) return null;

  const items: MobileQuotaCapsuleItem[] = relevant.map((window) => {
    const remaining = remainingPercent(window);
    return {
      id: window.id,
      label: window.label,
      remainingPercent: remaining,
      tone: quotaTone(remaining),
      resetsAt: window.resetsAt ?? null,
    };
  });
  const primary = items.reduce((tightest, candidate) =>
    candidate.remainingPercent < tightest.remainingPercent ? candidate : tightest,
  );
  return {
    driver: provider.driver,
    label: provider.displayName?.trim() || String(provider.driver),
    primary,
    items,
    tone: primary.tone,
  };
}

export function deriveMobileTurnThroughput(
  projection: ThreadStructure | null,
): MobileTurnThroughputSnapshot | null {
  if (projection === null || projection.runs.length === 0) return null;
  let working: ThreadStructure["runs"][number] | undefined;
  let latest: ThreadStructure["runs"][number] | undefined;
  for (const run of projection.runs) {
    if (!latest || run.ordinal > latest.ordinal) latest = run;
    if (WORKING_RUN_STATUSES.has(run.status) && (!working || run.ordinal > working.ordinal)) {
      working = run;
    }
  }
  const run =
    working ??
    (latest && TERMINAL_RUN_STATUSES.has(latest.status) && latest.completedAt ? latest : undefined);
  if (!run) return null;

  let latestAttempt: ThreadStructure["attempts"][number] | undefined;
  for (const attempt of projection.attempts) {
    if (
      attempt.runId === run.id &&
      (!latestAttempt || attempt.attemptOrdinal > latestAttempt.attemptOrdinal)
    ) {
      latestAttempt = attempt;
    }
  }
  const turn = latestProviderTurnForAttempt(
    projection.providerTurns,
    run.activeAttemptId ?? latestAttempt?.id,
  );
  const running = !TERMINAL_RUN_STATUSES.has(run.status);
  const start = turn?.startedAt ?? run.startedAt ?? run.requestedAt;
  const startMs = DateTime.toEpochMillis(start);
  const end = turn?.completedAt ?? run.completedAt;
  const usage = turn?.turnTokenUsage;
  const rawOutput = usage?.usageStatus !== "unavailable" ? usage?.outputTokens : undefined;
  const outputTokens =
    typeof rawOutput === "number" && Number.isFinite(rawOutput) && rawOutput >= 0
      ? rawOutput
      : null;

  let lastType: string | null = null;
  let lastActiveMs = -Infinity;
  for (const item of projection.turnItems) {
    if (item.runId !== run.id || (turn && item.providerTurnId !== turn.id)) continue;
    const updated = DateTime.toEpochMillis("updatedAt" in item ? item.updatedAt : start);
    if (ACTIVE_ITEM_STATUSES.has(item.status) && updated >= lastActiveMs) {
      lastActiveMs = updated;
      lastType = item.type;
    }
  }

  let phase: string = msg("Working");
  if (!running) phase = TERMINAL_PHASE_LABELS[run.status] ?? run.status;
  else if (run.status === "preparing" || run.status === "starting") phase = msg("Preparing");
  else if (lastType !== null && AWAITING_USER_TYPES.has(lastType)) phase = msg("Waiting for input");
  else if (lastType !== null && TOOL_ITEM_TYPES.has(lastType)) phase = msg("Running tools");
  else if (lastType === "reasoning") phase = msg("Thinking");
  else if (lastType === "assistant_message" || lastType === "proposed_plan")
    phase = msg("Generating");

  return {
    key: `${run.id}:${turn?.id ?? "pending"}`,
    model: run.modelSelection.model,
    running,
    phase,
    startMs,
    endMs: end ? DateTime.toEpochMillis(end) : null,
    outputTokens,
    partial: usage?.usageStatus === "partial",
  };
}

export function computeMobileTurnThroughputReading(
  snapshot: MobileTurnThroughputSnapshot,
  now: number,
): MobileTurnThroughputReading {
  const end = snapshot.endMs ?? now;
  const elapsedMs = Math.max(0, end - snapshot.startMs);
  const rate =
    snapshot.outputTokens !== null && elapsedMs >= MIN_THROUGHPUT_MODEL_MS
      ? snapshot.outputTokens / (elapsedMs / 1000)
      : null;
  return { rate, elapsedMs };
}
