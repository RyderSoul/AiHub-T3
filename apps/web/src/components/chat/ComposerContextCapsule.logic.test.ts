import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  ProviderThreadId,
  ProviderTurnId,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { contextCapsuleTone, selectComposerContextCapsule } from "./ComposerContextCapsule.logic";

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
    ).toEqual({ kind: "idle" });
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
          },
        },
      ],
    } as unknown as Pick<ThreadStructure, "thread" | "providerTurns">;

    const result = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 170_000,
        maxTokens: 200_000,
        usedPercentage: 85,
        autoCompactThreshold: 180_000,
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
      },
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
    });
  });
});
