import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ComposerContextCapsule, ComposerContextCapsuleDetails } from "./ComposerContextCapsule";
import {
  type ComposerContextProjection,
  selectComposerContextCapsule,
} from "./ComposerContextCapsule.logic";

initializeGT({ defaultLocale: "en", locales: ["en"] });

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

function renderWithGT(node: React.ReactElement) {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      {node}
    </GTProvider>,
  );
}

describe("ComposerContextCapsule", () => {
  it("renders nothing when reportsContextWindow is false and no contextWindow exists", () => {
    const html = renderWithGT(
      <ComposerContextCapsule
        contextWindow={null}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow={false}
      />,
    );
    expect(html).toBe("");
  });

  it("renders an idle Context pill before the first turn on context-reporting providers", () => {
    const html = renderWithGT(
      <ComposerContextCapsule
        contextWindow={null}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(html).toContain("data-composer-context-capsule");
    expect(html).toContain('data-context-tone="idle"');
    expect(html).toContain("Context");
  });

  it("renders compact used / max and % with neutral, warning, and error tones plus cache badge", () => {
    const neutralHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot()}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(neutralHtml).toContain('data-context-tone="neutral"');
    expect(neutralHtml).toContain('data-context-ring="dual"');
    expect(neutralHtml).toContain('data-context-ring-layer="inner"');
    expect(neutralHtml).toContain("text-success");
    expect(neutralHtml).toContain("text-success-foreground");
    expect(neutralHtml).toContain("19k / 1m");
    expect(neutralHtml).toContain(">2%</span>");
    expect(neutralHtml).toContain(">33%</span>");
    expect(neutralHtml).toContain("Cache 33%");

    const compactionCappedHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 225_000,
          maxTokens: 1_048_576,
          usedPercentage: 21.46,
          autoCompactThreshold: 512_000,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(compactionCappedHtml).toContain('data-context-ring="dual"');
    expect(compactionCappedHtml).toContain("225k / 512k");
    expect(compactionCappedHtml).toContain(">44%</span>");
    expect(compactionCappedHtml).toContain(">33%</span>");

    const warningHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 170_000,
          maxTokens: 200_000,
          usedPercentage: 85,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(warningHtml).toContain('data-context-tone="warning"');
    expect(warningHtml).toContain("170k / 200k");
    expect(warningHtml).toContain(">85%</span>");
    expect(warningHtml).toContain(">33%</span>");
    expect(warningHtml).toContain("text-warning-foreground");
    expect(warningHtml).toContain("text-success-foreground");

    const errorHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 186_000,
          maxTokens: 200_000,
          usedPercentage: 93,
          cachedInputTokens: 0,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(errorHtml).toContain('data-context-tone="error"');
    expect(errorHtml).toContain('data-context-ring="single"');
    expect(errorHtml).toContain("186k / 200k");
    expect(errorHtml).toContain(">93%</span>");
    expect(errorHtml).toContain("text-error-foreground");
    expect(errorHtml).not.toContain("text-success-foreground");

    const unknownMaxHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 12_000,
          maxTokens: null,
          usedPercentage: null,
          remainingTokens: null,
          inputTokens: null,
          cachedInputTokens: null,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(unknownMaxHtml).toContain("12k");
    expect(unknownMaxHtml).toContain(">12k</span>");
    expect(unknownMaxHtml).not.toContain(" / ");

    const unknownMaxCachedHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 12_000,
          maxTokens: null,
          usedPercentage: null,
          remainingTokens: null,
          inputTokens: 10_000,
          cachedInputTokens: 6_000,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(unknownMaxCachedHtml).toContain('data-context-ring="dual"');
    expect(unknownMaxCachedHtml).toContain(">12k</span>");
    expect(unknownMaxCachedHtml).toContain(">60%</span>");
    expect(unknownMaxCachedHtml).toContain("text-success-foreground");
  });

  it("renders full context window details, session overview, session tokens, turn breakdown, and compact action inside the popover", () => {
    const at = (ms: number) => DateTime.makeUnsafe(ms);
    const activeProviderThreadId = ProviderThreadId.make("provider-thread-1");
    const runId = RunId.make("run-1");
    const turnId = ProviderTurnId.make("turn-1");
    const expiresAt = "2026-11-30T08:15:00.000Z";
    const nowMs = Date.parse("2026-11-30T08:05:00.000Z");

    const liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
      usedTokens: 170_000,
      maxTokens: 200_000,
      inputTokens: 162_000,
      cachedInputTokens: 90_000,
      outputTokens: 8_000,
      reasoningOutputTokens: 1_500,
      autoCompactThreshold: 180_000,
      promptCacheExpiresAt: expiresAt,
      updatedAt: "2026-11-30T08:05:00.000Z",
    };
    const projection = {
      thread: { activeProviderThreadId },
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          requestedAt: at(1_000),
          startedAt: at(1_000),
          completedAt: at(11_000),
        },
      ],
      providerTurns: [
        {
          id: turnId,
          providerThreadId: activeProviderThreadId,
          ordinal: 1,
          status: "completed",
          startedAt: at(1_000),
          completedAt: at(11_000),
          tokenUsage: liveTokenUsage,
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: true,
            inputTokens: 162_000,
            outputTokens: 8_000,
            cachedInputTokens: 90_000,
            cacheCreationTokens: 12_500,
            reasoningTokens: 1_500,
            otherUsage: { inputTokens: 2_000, outputTokens: 500 },
            models: ["claude-sonnet-4-5"],
          },
        },
      ],
      turnItems: [
        {
          id: TurnItemId.make("tool-1"),
          type: "command_execution",
          status: "completed",
          runId,
          providerTurnId: turnId,
          startedAt: at(2_000),
          completedAt: at(6_000),
        },
        {
          id: TurnItemId.make("msg-1"),
          type: "assistant_message",
          status: "completed",
          runId,
          providerTurnId: turnId,
          startedAt: at(2_500),
          completedAt: at(11_000),
        },
      ],
    } as unknown as ComposerContextProjection;

    const state = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 170_000,
        maxTokens: 200_000,
        usedPercentage: 85,
        remainingTokens: 30_000,
        autoCompactThreshold: 180_000,
        cost: { amount: 0.425, currency: "USD" },
      }),
      liveTokenUsage,
      projection,
      reportsContextWindow: true,
    });
    expect(state).not.toBeNull();

    const html = renderWithGT(
      <ComposerContextCapsuleDetails
        state={state!}
        now={nowMs}
        compactAvailable
        compactDisabled={false}
        onCompactContext={vi.fn()}
      />,
    );

    expect(html).toContain("Context window");
    expect(html).toContain("85%");
    expect(html).toContain("170,000 of 200,000 tokens");
    expect(html).toContain("30k left");
    expect(html).toContain("180,000");
    expect(html).toContain("Prompt cache expires in 10m 0s");
    expect(html).toContain("data-composer-session-overview");
    expect(html).toContain("Session overview");
    expect(html).toContain("1 round");
    expect(html).toContain("1 step");
    expect(html).toContain("800.0 tok/s");
    expect(html).toContain("First reply 1s");
    expect(html).toContain("Model 60% · 6s");
    expect(html).toContain("Tools 40% · 4s");
    expect(html).toContain("data-composer-session-tokens");
    expect(html).toContain("Session tokens &amp; cache");
    expect(html).toContain("Hit 56%");
    expect(html).toContain("170K");
    expect(html).toContain("90.0K");
    expect(html).toContain("Subagents &amp; other");
    expect(html).toContain("2.5K");
    expect(html).toContain("$0.425");
    expect(html).toContain("Latest turn tokens");
    expect(html).toContain("Cache 56%");
    expect(html).toContain("Input");
    expect(html).toContain("162,000");
    expect(html).toContain("Output");
    expect(html).toContain("8,000");
    expect(html).toContain("Cached input");
    expect(html).toContain("90,000");
    expect(html).toContain("Cache creation");
    expect(html).toContain("12,500");
    expect(html).toContain("Reasoning");
    expect(html).toContain("1,500");
    expect(html).toContain("claude-sonnet-4-5");
    expect(html).toContain("Compact context");
    expect(html).toContain("data-composer-compact-context");
    expect(html).not.toMatch(/<button[^>]*data-composer-compact-context[^>]*disabled/);

    const disabledHtml = renderWithGT(
      <ComposerContextCapsuleDetails
        state={state!}
        now={nowMs}
        compactAvailable
        compactDisabled
        onCompactContext={vi.fn()}
      />,
    );
    expect(disabledHtml).toMatch(/disabled/);
  });

  it("renders session overview even when context window is idle during an active run", () => {
    const at = (ms: number) => DateTime.makeUnsafe(ms);
    const runId = RunId.make("run-active");
    const state = selectComposerContextCapsule({
      contextWindow: null,
      liveTokenUsage: null,
      projection: {
        thread: { activeProviderThreadId: null },
        runs: [
          {
            id: runId,
            ordinal: 1,
            status: "running",
            requestedAt: at(1_000),
            startedAt: at(1_000),
            completedAt: null,
          },
        ],
        providerTurns: [],
        turnItems: [
          {
            id: TurnItemId.make("step-1"),
            type: "command_execution",
            status: "running",
            runId,
            providerTurnId: null,
            startedAt: at(2_000),
            completedAt: null,
          },
        ],
      } as unknown as ComposerContextProjection,
      reportsContextWindow: true,
    });

    expect(state).not.toBeNull();
    const html = renderWithGT(<ComposerContextCapsuleDetails state={state!} now={16_000} />);
    expect(html).toContain("No context usage reported yet.");
    expect(html).toContain("data-composer-session-overview");
    expect(html).toContain("In progress");
    expect(html).toContain("Round 1 · 1 step");
    expect(html).toContain("Elapsed 15s");
  });

  it("renders cleanly when popoverSide and popoverAlign are customized", () => {
    const html = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot()}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
        popoverSide="top"
        popoverAlign="start"
      />,
    );
    expect(html).toContain("data-composer-context-capsule");
    expect(html).toContain("19k / 1m");
    expect(html).toContain(">2%</span>");
    expect(html).toContain(">33%</span>");
  });
});
