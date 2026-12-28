import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type ComposerContextProjection,
  contextCapsuleTone,
  formatCompactTokenCount,
  formatSessionCost,
  selectComposerContextCapsule,
  selectSessionStats,
} from "./ComposerContextCapsule.logic";

function snapshot(overrides: Partial<ContextWindowSnapshot> = {}): ContextWindowSnapshot {
  return {
    usedTokens: 18_500,
    totalProcessedTokens: null,
    maxTokens: 1_000_000,
    remainingTokens: 981_500,
    usedPercentage: 1.85,
    remainingPercentage: 98.15,
    inputTokens: 18_000,
    cachedInputTokens: 6_000,
    outputTokens: 500,
    reasoningOutputTokens: 120,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: null,
    durationMs: null,
    compactsAutomatically: true,
    autoCompactThreshold: null,
    cost: null,
    updatedAt: "2026-11-30T08:00:00.000Z",
    ...overrides,
  };
}

describe("selectComposerContextCapsule", () => {
  it("returns null before usage when the provider does not report context windows", () => {
    expect(
      selectComposerContextCapsule({
        contextWindow: null,
        liveTokenUsage: null,
        projection: null,
        reportsContextWindow: false,
      }),
    ).toBeNull();
  });

  it("returns an idle capsule before first turn when the provider reports context windows", () => {
    expect(
      selectComposerContextCapsule({
        contextWindow: null,
        liveTokenUsage: null,
        projection: null,
        reportsContextWindow: true,
      }),
    ).toEqual({ kind: "idle", session: null });
  });

  it("assigns neutral, warning (>=80%), and error (>=90%) tones accurately", () => {
    expect(contextCapsuleTone(null)).toBeNull();
    expect(contextCapsuleTone(79)).toBeNull();
    expect(contextCapsuleTone(80)).toBe("warning");
    expect(contextCapsuleTone(89)).toBe("warning");
    expect(contextCapsuleTone(90)).toBe("error");
    expect(contextCapsuleTone(100)).toBe("error");
  });

  it("derives active context metrics, auto-compact tick, and latest turn breakdown including cache creation", () => {
    const activeProviderThreadId = ProviderThreadId.make("provider-thread-1");
    const retiredProviderThreadId = ProviderThreadId.make("provider-thread-old");
    const liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
      usedTokens: 170_000,
      maxTokens: 200_000,
      inputTokens: 162_000,
      cachedInputTokens: 90_000,
      outputTokens: 8_000,
      reasoningOutputTokens: 1_500,
      autoCompactThreshold: 180_000,
      promptCacheExpiresAt: "2026-11-30T08:10:00.000Z",
      updatedAt: "2026-11-30T08:05:00.000Z",
    };
    const projection = {
      thread: { activeProviderThreadId },
      providerTurns: [
        {
          id: ProviderTurnId.make("turn-old-provider"),
          providerThreadId: retiredProviderThreadId,
          ordinal: 9,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 999,
            outputTokens: 99,
            cacheCreationTokens: 888,
          },
        },
        {
          id: ProviderTurnId.make("turn-current"),
          providerThreadId: activeProviderThreadId,
          ordinal: 2,
          tokenUsage: liveTokenUsage,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 162_000,
            outputTokens: 8_000,
            cachedInputTokens: 90_000,
            cacheCreationTokens: 12_500,
            reasoningTokens: 1_500,
            models: ["claude-sonnet-4-5", "claude-sonnet-4-5"],
          },
        },
      ],
    } as unknown as ComposerContextProjection;

    const result = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 170_000,
        maxTokens: 200_000,
        usedPercentage: 85,
        autoCompactThreshold: 180_000,
        cost: { amount: 0.425, currency: "USD" },
      }),
      liveTokenUsage,
      projection,
      reportsContextWindow: true,
    });

    expect(result).toEqual({
      kind: "active",
      usedTokens: 170_000,
      maxTokens: 200_000,
      remainingTokens: 30_000,
      percentage: 85,
      rawPercentage: 85,
      tone: "warning",
      autoCompactThreshold: 180_000,
      thresholdPercentage: 90,
      breakdown: {
        inputTokens: 162_000,
        outputTokens: 8_000,
        cachedInputTokens: 90_000,
        cacheCreationTokens: 12_500,
        reasoningTokens: 1_500,
        cacheHitPercent: 56,
        models: ["claude-sonnet-4-5"],
      },
      session: {
        runCount: 0,
        completedRounds: 0,
        steps: 0,
        current: null,
        timedTurns: 0,
        modelMs: 0,
        toolMs: 0,
        totalDurationMs: 0,
        modelTimePercent: null,
        toolTimePercent: null,
        firstResponseMs: null,
        outputRate: null,
        usageReported: true,
        totalTokens: 162_999 + 8_099,
        inputTokens: 162_999,
        outputTokens: 8_099,
        cachedInputTokens: 90_000,
        cacheCreationTokens: 13_388,
        reasoningTokens: 1_500,
        otherTokens: null,
        cacheHitRate: 90_000 / 162_999,
        cacheHitPercent: 55,
      },
      triggerCacheHitPercent: 55,
      cost: { amount: 0.425, currency: "USD" },
      promptCacheExpiresAt: "2026-11-30T08:10:00.000Z",
    });
  });

  it("handles unknown maxTokens cleanly without percentages or ticks", () => {
    const result = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 24_000,
        maxTokens: null,
        remainingTokens: null,
        usedPercentage: null,
        remainingPercentage: null,
        inputTokens: null,
        cachedInputTokens: null,
        outputTokens: null,
        reasoningOutputTokens: null,
        autoCompactThreshold: 150_000,
      }),
      liveTokenUsage: null,
      projection: null,
      reportsContextWindow: false,
    });

    expect(result).toEqual({
      kind: "active",
      usedTokens: 24_000,
      maxTokens: null,
      remainingTokens: null,
      percentage: null,
      rawPercentage: null,
      tone: null,
      autoCompactThreshold: 150_000,
      thresholdPercentage: null,
      breakdown: null,
      session: null,
      triggerCacheHitPercent: null,
      cost: null,
      promptCacheExpiresAt: null,
    });
  });

  it("uses autoCompactThreshold as the effective cap when a harness compacts well below maxTokens", () => {
    const result = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 225_000,
        maxTokens: 1_048_576,
        usedPercentage: 21.46,
        remainingTokens: 823_576,
        autoCompactThreshold: 512_000,
      }),
      liveTokenUsage: null,
      projection: null,
      reportsContextWindow: true,
    });

    expect(result).toMatchObject({
      kind: "active",
      usedTokens: 225_000,
      maxTokens: 512_000,
      modelMaxTokens: 1_048_576,
      remainingTokens: 287_000,
      percentage: 44,
      tone: null,
      autoCompactThreshold: 512_000,
      thresholdPercentage: null,
    });

    const nearCompact = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 465_000,
        maxTokens: 1_048_576,
        usedPercentage: 44.3,
        autoCompactThreshold: 512_000,
      }),
      liveTokenUsage: null,
      projection: null,
      reportsContextWindow: true,
    });
    expect(nearCompact).toMatchObject({
      kind: "active",
      maxTokens: 512_000,
      percentage: 91,
      tone: "error",
    });
  });
});

describe("selectSessionStats", () => {
  const at = (ms: number) => DateTime.makeUnsafe(ms);

  it("aggregates multi-round duration split, first reply, throughput, and excludes local/unavailable/rolled_back entries", () => {
    const turn1Id = ProviderTurnId.make("turn-1");
    const turn2Id = ProviderTurnId.make("turn-2");
    const turnLocalId = ProviderTurnId.make("turn-local");
    const turnUnavailableId = ProviderTurnId.make("turn-unavail");
    const run1Id = RunId.make("run-1");
    const run2Id = RunId.make("run-2");
    const runRolledBackId = RunId.make("run-rolled-back");

    const projection = {
      thread: { activeProviderThreadId: ProviderThreadId.make("pt-1") },
      runs: [
        {
          id: run1Id,
          ordinal: 1,
          status: "completed",
          requestedAt: at(1_000),
          startedAt: at(1_000),
          completedAt: at(11_000),
        },
        {
          id: run2Id,
          ordinal: 2,
          status: "completed",
          requestedAt: at(20_000),
          startedAt: at(20_000),
          completedAt: at(30_000),
        },
        {
          id: runRolledBackId,
          ordinal: 3,
          status: "rolled_back",
          requestedAt: at(40_000),
          startedAt: at(40_000),
          completedAt: at(41_000),
        },
      ],
      providerTurns: [
        {
          id: turn1Id,
          providerThreadId: ProviderThreadId.make("pt-1"),
          ordinal: 1,
          status: "completed",
          startedAt: at(1_000),
          completedAt: at(11_000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: true,
            inputTokens: 1_000,
            outputTokens: 200,
            cachedInputTokens: 600,
            cacheCreationTokens: 100,
            reasoningTokens: 50,
            otherUsage: { inputTokens: 300, outputTokens: 100 },
          },
        },
        {
          id: turn2Id,
          providerThreadId: ProviderThreadId.make("pt-1"),
          ordinal: 2,
          status: "completed",
          startedAt: at(20_000),
          completedAt: at(30_000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 2_000,
            outputTokens: 300,
            cachedInputTokens: 1_800,
          },
        },
        {
          id: turnLocalId,
          providerThreadId: ProviderThreadId.make("pt-1"),
          ordinal: 3,
          status: "completed",
          startedAt: null,
          completedAt: null,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            localCommand: true,
            inputTokens: 9_999,
            outputTokens: 9_999,
          },
        },
        {
          id: turnUnavailableId,
          providerThreadId: ProviderThreadId.make("pt-1"),
          ordinal: 4,
          status: "completed",
          startedAt: null,
          completedAt: null,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
            inputTokens: 8_888,
          },
        },
      ],
      turnItems: [
        {
          id: TurnItemId.make("tool-1a"),
          type: "command_execution",
          status: "completed",
          runId: run1Id,
          providerTurnId: turn1Id,
          startedAt: at(2_000),
          completedAt: at(6_000),
        },
        {
          id: TurnItemId.make("tool-1b"),
          type: "file_search",
          status: "completed",
          runId: run1Id,
          providerTurnId: turn1Id,
          startedAt: at(4_000),
          completedAt: at(7_000),
        },
        {
          id: TurnItemId.make("msg-1"),
          type: "assistant_message",
          status: "completed",
          runId: run1Id,
          providerTurnId: turn1Id,
          startedAt: at(1_500),
          completedAt: at(11_000),
        },
        {
          id: TurnItemId.make("tool-2a"),
          type: "subagent",
          status: "completed",
          runId: run2Id,
          providerTurnId: turn2Id,
          startedAt: at(22_000),
          completedAt: at(27_000),
        },
      ],
    } as unknown as ComposerContextProjection;

    const stats = selectSessionStats(projection);
    expect(stats).toEqual({
      runCount: 3,
      completedRounds: 2,
      steps: 3,
      current: null,
      timedTurns: 2,
      modelMs: 10_000,
      toolMs: 10_000,
      totalDurationMs: 20_000,
      modelTimePercent: 50,
      toolTimePercent: 50,
      firstResponseMs: 1_250,
      outputRate: 25,
      usageReported: true,
      totalTokens: 3_500,
      inputTokens: 3_000,
      outputTokens: 500,
      cachedInputTokens: 2_400,
      cacheCreationTokens: 100,
      reasoningTokens: 50,
      otherTokens: 400,
      cacheHitRate: 0.8,
      cacheHitPercent: 80,
    });

    // WeakMap cache returns identical object when turnItems, runs, and providerTurns are unchanged.
    expect(selectSessionStats(projection)).toBe(stats);
  });

  it("picks an active working run over queued runs, and falls back to the earliest queued run", () => {
    const projectionWithRunning = {
      thread: { activeProviderThreadId: null },
      runs: [
        {
          id: RunId.make("run-done"),
          ordinal: 1,
          status: "completed",
          requestedAt: at(1_000),
          startedAt: at(1_000),
          completedAt: at(2_000),
        },
        {
          id: RunId.make("run-queued"),
          ordinal: 2,
          status: "queued",
          requestedAt: at(3_000),
          startedAt: null,
          completedAt: null,
        },
        {
          id: RunId.make("run-running"),
          ordinal: 3,
          status: "running",
          requestedAt: at(4_000),
          startedAt: at(4_500),
          completedAt: null,
        },
      ],
      providerTurns: [],
      turnItems: [
        {
          id: TurnItemId.make("tool-running"),
          type: "command_execution",
          status: "running",
          runId: RunId.make("run-running"),
          providerTurnId: null,
          startedAt: at(4_600),
          completedAt: null,
        },
      ],
    } as unknown as ComposerContextProjection;

    expect(selectSessionStats(projectionWithRunning)?.current).toEqual({
      status: "running",
      roundNumber: 2,
      startMs: 4_500,
      steps: 1,
    });

    const projectionQueuedOnly = {
      thread: { activeProviderThreadId: null },
      runs: [
        {
          id: RunId.make("run-queued-2"),
          ordinal: 2,
          status: "queued",
          requestedAt: at(6_000),
          startedAt: null,
          completedAt: null,
        },
        {
          id: RunId.make("run-queued-1"),
          ordinal: 1,
          status: "queued",
          requestedAt: at(5_000),
          startedAt: null,
          completedAt: null,
        },
      ],
      providerTurns: [],
      turnItems: [],
    } as unknown as ComposerContextProjection;

    expect(selectSessionStats(projectionQueuedOnly)?.current).toEqual({
      status: "queued",
      roundNumber: 1,
      startMs: 5_000,
      steps: 0,
    });
  });
});

describe("formatting helpers", () => {
  it("formats compact token counts", () => {
    expect(formatCompactTokenCount(850)).toBe("850");
    expect(formatCompactTokenCount(1_250)).toBe("1.3K");
    expect(formatCompactTokenCount(125_400)).toBe("125K");
    expect(formatCompactTokenCount(1_250_000)).toBe("1.25M");
    expect(formatCompactTokenCount(12_500_000)).toBe("12.5M");
  });

  it("formats session costs and falls back for non-ISO currencies", () => {
    expect(formatSessionCost({ amount: 0.425, currency: "USD" }, "en-US")).toBe("$0.425");
    expect(formatSessionCost({ amount: 1.25, currency: "CREDITS" }, "en-US")).toBe(
      "CREDITS 1.2500",
    );
  });
});
