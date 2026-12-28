import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  type LimitPace,
  type LimitPoolWindow,
  effectiveUsageWindows,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

export type ComposerUsageLimitsTone = "error" | "warning" | null;
export type ComposerUsageLimitWindowSlot = "session" | "weekly";

export interface ComposerUsageLimitItem {
  readonly id: string;
  readonly kind?: ServerProviderUsageWindow["kind"] | undefined;
  readonly slot?: ComposerUsageLimitWindowSlot | undefined;
  readonly label: string;
  readonly remainingPercent: number;
  readonly tone: ComposerUsageLimitsTone;
  readonly windowDurationMins?: number | undefined;
  readonly pace: LimitPace | null;
  readonly timeLeft: number | null;
  readonly resetsAt: string | null;
  readonly restoresPercent: number | null;
  readonly accountCount: number;
  readonly accountLabel?: string | undefined;
  readonly sourceLabels?: readonly string[] | undefined;
  readonly modelIds?: readonly string[] | undefined;
  readonly providerIds?: readonly string[] | undefined;
}

export interface ComposerUsageLimitsDualRing {
  readonly outer: ComposerUsageLimitItem;
  readonly inner: ComposerUsageLimitItem;
}

export interface ComposerUsageLimitsCapsuleState {
  readonly primary: ComposerUsageLimitItem;
  readonly dualRing?: ComposerUsageLimitsDualRing | undefined;
  readonly items: readonly ComposerUsageLimitItem[];
  readonly tone: ComposerUsageLimitsTone;
  readonly checkedAt: string | null;
}

export interface ComposerUsageLimitsAccessPrompt {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ServerProvider["driver"];
  readonly limits: ServerProviderUsageLimits;
}

export interface ComposerUsageLimitsCapsuleInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
}

export function usageLimitsCapsuleTone(remaining: number): ComposerUsageLimitsTone {
  if (remaining <= 10) return "error";
  if (remaining <= 20) return "warning";
  return null;
}

const SESSION_WINDOW_ID_PATTERN = /(?:^|[-_])(5h|five_hour|session|primary)(?:$|[-_])/i;
const WEEKLY_WINDOW_ID_PATTERN = /(?:^|[-_])(7d|1w|seven_day|weekly|secondary)(?:$|[-_])/i;
const SESSION_MAX_DURATION_MINS = 1_440;
const WEEKLY_MAX_DURATION_MINS = 15_000;

export function resolveUsageLimitWindowSlot(input: {
  readonly id: string;
  readonly kind?: ServerProviderUsageWindow["kind"] | undefined;
  readonly windowDurationMins?: number | undefined;
}): ComposerUsageLimitWindowSlot | undefined {
  if (input.kind === "session") return "session";
  if (input.kind === "weekly") return "weekly";
  if (input.kind === "monthly") return undefined;
  if (input.windowDurationMins !== undefined && input.windowDurationMins > 0) {
    if (input.windowDurationMins <= SESSION_MAX_DURATION_MINS) return "session";
    if (input.windowDurationMins <= WEEKLY_MAX_DURATION_MINS) return "weekly";
    return undefined;
  }
  if (SESSION_WINDOW_ID_PATTERN.test(input.id)) return "session";
  if (WEEKLY_WINDOW_ID_PATTERN.test(input.id)) return "weekly";
  return undefined;
}

function windowToItem(
  window: ServerProviderUsageWindow,
  now: number,
  overrides?: {
    readonly id?: string | undefined;
    readonly accountLabel?: string | undefined;
  },
): ComposerUsageLimitItem {
  const remaining = remainingPercent(window);
  const id = overrides?.id ?? window.id;
  const slot = resolveUsageLimitWindowSlot({
    id,
    kind: window.kind,
    windowDurationMins: window.windowDurationMins,
  });
  return {
    id,
    kind: window.kind,
    ...(slot !== undefined ? { slot } : {}),
    label: window.label,
    remainingPercent: remaining,
    tone: usageLimitsCapsuleTone(remaining),
    ...(window.windowDurationMins !== undefined
      ? { windowDurationMins: window.windowDurationMins }
      : {}),
    pace: paceOf(window, now),
    timeLeft: paceRemainingPercent(window, now),
    resetsAt: window.resetsAt ?? null,
    restoresPercent: null,
    accountCount: 1,
    ...(overrides?.accountLabel !== undefined ? { accountLabel: overrides.accountLabel } : {}),
    ...(window.modelIds !== undefined ? { modelIds: window.modelIds } : {}),
    ...(window.providerIds !== undefined ? { providerIds: window.providerIds } : {}),
  };
}

function poolWindowToItem(window: LimitPoolWindow, now: number): ComposerUsageLimitItem {
  const firstWindow = window.members[0]?.window;
  const next = nextPoolReset(window, now);
  const from = poolSources(window);
  const slot = resolveUsageLimitWindowSlot({
    id: window.id,
    kind: window.kind,
    windowDurationMins: firstWindow?.windowDurationMins,
  });
  return {
    id: window.id,
    kind: window.kind,
    ...(slot !== undefined ? { slot } : {}),
    label: window.label,
    remainingPercent: window.remainingPercent,
    tone: usageLimitsCapsuleTone(window.remainingPercent),
    ...(firstWindow?.windowDurationMins !== undefined
      ? { windowDurationMins: firstWindow.windowDurationMins }
      : {}),
    pace: window.pace,
    timeLeft: firstWindow ? paceRemainingPercent(firstWindow, now) : null,
    resetsAt: next?.member.window.resetsAt ?? null,
    restoresPercent: window.members.length > 1 && next ? next.restoresPercent : null,
    accountCount: window.members.length,
    ...(from.hubs.length > 0 ? { sourceLabels: from.hubs } : {}),
  };
}

function filterRelevantItems(
  items: readonly ComposerUsageLimitItem[],
  driver: ServerProvider["driver"] | null,
  model: string | null,
): readonly ComposerUsageLimitItem[] {
  if (model === null) return items;
  const providerPrefix = model.split("/")[0] ?? "";
  let filtered = items.filter(
    (item) =>
      (item.modelIds === undefined || item.modelIds.includes(model)) &&
      (item.providerIds === undefined || item.providerIds.includes(providerPrefix)),
  );
  switch (driver) {
    case "antigravity": {
      const isGemini = /^gemini/i.test(model);
      filtered = filtered.filter((item) =>
        /^gemini[-_]/.test(item.id)
          ? isGemini
          : /^(?:3p|third_party)[-_]/.test(item.id)
            ? !isGemini
            : true,
      );
      break;
    }
    case "cursor": {
      const isAuto = /^(auto|default|grok|composer)/i.test(model);
      filtered = filtered.filter((item) =>
        isAuto
          ? item.id === "autoPercentUsed" ||
            item.id === "apiPercentUsed" ||
            item.id === "totalPercentUsed"
          : item.id === "apiPercentUsed" || item.id === "totalPercentUsed",
      );
      break;
    }
    case "codex": {
      if (filtered.some((item) => item.id === "primary" || item.id === "secondary")) {
        filtered = filtered.filter((item) => item.id !== "individual");
      }
      break;
    }
    case "opencode": {
      filtered = filtered.filter(
        (item) => !item.id.startsWith("go_") || model.startsWith("opencode-go/"),
      );
      break;
    }
    default:
      break;
  }
  return filtered.length > 0 ? filtered : items;
}

function isWindowActive(resetsAt: string | null, now: number): boolean {
  if (resetsAt === null) return true;
  const parsed = Date.parse(resetsAt);
  return !Number.isFinite(parsed) || parsed > now;
}

function pickPrimaryItem(
  candidates: readonly ComposerUsageLimitItem[],
  now: number,
): ComposerUsageLimitItem {
  const active = candidates.filter((item) => isWindowActive(item.resetsAt, now));
  const pool = active.length > 0 ? active : candidates;
  let best = pool[0]!;
  for (const candidate of pool.slice(1)) {
    if (candidate.remainingPercent < best.remainingPercent) {
      best = candidate;
      continue;
    }
    if (candidate.remainingPercent === best.remainingPercent) {
      const candidateDuration = candidate.windowDurationMins ?? Number.POSITIVE_INFINITY;
      const bestDuration = best.windowDurationMins ?? Number.POSITIVE_INFINITY;
      if (candidateDuration < bestDuration) {
        best = candidate;
      }
    }
  }
  return best;
}

function selectDualRing(
  relevant: readonly ComposerUsageLimitItem[],
  now: number,
): ComposerUsageLimitsDualRing | undefined {
  const sessionItems = relevant.filter((item) => item.slot === "session");
  if (sessionItems.length === 0) return undefined;
  const outer = pickPrimaryItem(sessionItems, now);
  const weeklyItems = relevant.filter((item) => item.id !== outer.id && item.slot === "weekly");
  if (weeklyItems.length === 0) return undefined;
  const inner = pickPrimaryItem(weeklyItems, now);
  return { outer, inner };
}

export function selectComposerUsageLimitsCapsule(
  input: ComposerUsageLimitsCapsuleInput,
): ComposerUsageLimitsCapsuleState | null {
  const { providerInstanceId, model, providers, sources, now } = input;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  const quotas = resolveThreadHttpQuotas(providerInstanceId, sources);

  const items: ComposerUsageLimitItem[] = [];
  if (resolved?.kind === "pool") {
    for (const window of resolved.windows) {
      items.push(poolWindowToItem(window, now));
    }
  } else if (resolved?.kind === "instance" && limitsNotice(resolved.limits) === null) {
    for (const window of effectiveUsageWindows(provider?.driver, resolved.limits, now)) {
      items.push(windowToItem(window, now));
    }
  }
  for (const { key, accountLabel, window } of quotas) {
    items.push(windowToItem(window, now, { id: key, accountLabel }));
  }

  if (items.length === 0) {
    return null;
  }

  const relevant = filterRelevantItems(items, provider?.driver ?? null, model);
  const primary = pickPrimaryItem(relevant, now);
  const dualRing = selectDualRing(relevant, now);
  return {
    primary,
    ...(dualRing !== undefined ? { dualRing } : {}),
    items,
    tone: usageLimitsCapsuleTone(primary.remainingPercent),
    checkedAt:
      resolved?.kind === "instance" && limitsNotice(resolved.limits) === null
        ? resolved.limits.checkedAt
        : null,
  };
}

export function selectComposerUsageLimitsAccessPrompt(
  input: ComposerUsageLimitsCapsuleInput,
): ComposerUsageLimitsAccessPrompt | null {
  const { providerInstanceId, model, providers, sources, now } = input;
  if (providerInstanceId === null) return null;
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  if (selectComposerUsageLimitsCapsule(input) !== null) return null;
  const resolved = resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now);
  if (resolved?.kind !== "instance" || resolved.limits.needsUsageAccess !== true) {
    return null;
  }
  return {
    instanceId: provider.instanceId,
    driver: provider.driver,
    limits: resolved.limits,
  };
}
