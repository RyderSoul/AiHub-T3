import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import {
  ProviderThreadId,
  ProviderTurnId,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ComposerContextCapsule, ComposerContextCapsuleDetails } from "./ComposerContextCapsule";
import { selectComposerContextCapsule } from "./ComposerContextCapsule.logic";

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

  it("renders compact used / max and % with neutral, warning, and error tones", () => {
    const neutralHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot()}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(neutralHtml).toContain('data-context-tone="neutral"');
    expect(neutralHtml).toContain("19k / 1m · 2%");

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
    expect(warningHtml).toContain("170k / 200k · 85%");
    expect(warningHtml).toContain("text-warning-foreground");

    const errorHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 186_000,
          maxTokens: 200_000,
          usedPercentage: 93,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(errorHtml).toContain('data-context-tone="error"');
    expect(errorHtml).toContain("186k / 200k · 93%");
    expect(errorHtml).toContain("text-error-foreground");

    const unknownMaxHtml = renderWithGT(
      <ComposerContextCapsule
        contextWindow={snapshot({
          usedTokens: 12_000,
          maxTokens: null,
          usedPercentage: null,
          remainingTokens: null,
        })}
        liveTokenUsage={null}
        projection={null}
        reportsContextWindow
      />,
    );
    expect(unknownMaxHtml).toContain("12k");
    expect(unknownMaxHtml).toContain(">12k</span>");
    expect(unknownMaxHtml).not.toContain(" / ");
  });

  it("renders full context window details, turn breakdown, and compact action inside the popover", () => {
    const activeProviderThreadId = ProviderThreadId.make("provider-thread-1");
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
          id: ProviderTurnId.make("turn-1"),
          providerThreadId: activeProviderThreadId,
          ordinal: 1,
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

    const state = selectComposerContextCapsule({
      contextWindow: snapshot({
        usedTokens: 170_000,
        maxTokens: 200_000,
        usedPercentage: 85,
        remainingTokens: 30_000,
        autoCompactThreshold: 180_000,
      }),
      liveTokenUsage,
      projection,
      reportsContextWindow: true,
    });
    expect(state).not.toBeNull();

    const html = renderWithGT(
      <ComposerContextCapsuleDetails
        state={state!}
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
    expect(html).toContain("Latest turn tokens");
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
    expect(html).toContain("Compact context");
    expect(html).toContain("data-composer-compact-context");
    expect(html).not.toMatch(/<button[^>]*data-composer-compact-context[^>]*disabled/);

    const disabledHtml = renderWithGT(
      <ComposerContextCapsuleDetails
        state={state!}
        compactAvailable
        compactDisabled
        onCompactContext={vi.fn()}
      />,
    );
    expect(disabledHtml).toMatch(/disabled/);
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
    expect(html).toContain("19k / 1m · 2%");
  });
});
