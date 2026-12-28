import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import "~/index.css";
import zh from "../../i18n/translations/zh.json";
import { ComposerContextCapsule } from "./ComposerContextCapsule";
import type { ComposerContextProjection } from "./ComposerContextCapsule.logic";

function createTestFixture(activeRunning: boolean) {
  const at = (ms: number) => DateTime.makeUnsafe(ms);
  const providerThreadId = ProviderThreadId.make("pt-browser-1");
  const run1Id = RunId.make("run-browser-1");
  const run2Id = RunId.make("run-browser-2");
  const turn1Id = ProviderTurnId.make("turn-browser-1");

  const liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage = {
    usedTokens: 120_000,
    maxTokens: 200_000,
    inputTokens: 112_000,
    cachedInputTokens: 78_400,
    outputTokens: 8_000,
    reasoningOutputTokens: 1_200,
    autoCompactThreshold: 180_000,
    updatedAt: "2026-11-30T08:00:00.000Z",
  };

  const contextWindow: ContextWindowSnapshot = {
    usedTokens: 120_000,
    totalProcessedTokens: null,
    maxTokens: 200_000,
    remainingTokens: 80_000,
    usedPercentage: 60,
    remainingPercentage: 40,
    inputTokens: 112_000,
    cachedInputTokens: 78_400,
    outputTokens: 8_000,
    reasoningOutputTokens: 1_200,
    lastUsedTokens: null,
    lastInputTokens: null,
    lastCachedInputTokens: null,
    lastOutputTokens: null,
    lastReasoningOutputTokens: null,
    toolUses: null,
    durationMs: null,
    compactsAutomatically: true,
    autoCompactThreshold: 180_000,
    cost: { amount: 0.3125, currency: "USD" },
    updatedAt: "2026-11-30T08:00:00.000Z",
  };

  const projection = {
    thread: { activeProviderThreadId: providerThreadId },
    runs: [
      {
        id: run1Id,
        ordinal: 1,
        status: "completed",
        requestedAt: at(1_000),
        startedAt: at(1_000),
        completedAt: at(11_000),
      },
      ...(activeRunning
        ? [
            {
              id: run2Id,
              ordinal: 2,
              status: "running",
              requestedAt: at(20_000),
              startedAt: at(20_000),
              completedAt: null,
            },
          ]
        : []),
    ],
    providerTurns: [
      {
        id: turn1Id,
        providerThreadId,
        ordinal: 1,
        status: "completed",
        startedAt: at(1_000),
        completedAt: at(11_000),
        tokenUsage: liveTokenUsage,
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 112_000,
          outputTokens: 8_000,
          cachedInputTokens: 78_400,
          cacheCreationTokens: 5_000,
          reasoningTokens: 1_200,
          models: ["claude-sonnet-4-5"],
        },
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("tool-browser-1"),
        type: "command_execution",
        status: "completed",
        runId: run1Id,
        providerTurnId: turn1Id,
        startedAt: at(2_000),
        completedAt: at(6_000),
      },
      ...(activeRunning
        ? [
            {
              id: TurnItemId.make("tool-browser-2"),
              type: "file_search",
              status: "running",
              runId: run2Id,
              providerTurnId: null,
              startedAt: at(21_000),
              completedAt: null,
            },
          ]
        : []),
    ],
  } as unknown as ComposerContextProjection;

  return { contextWindow, liveTokenUsage, projection };
}

function renderCapsule(input: {
  readonly locale: "en" | "zh";
  readonly activeRunning: boolean;
  readonly disconnected?: boolean;
}) {
  const fixture = createTestFixture(input.activeRunning);
  return (
    <GTProvider locale={input.locale} translations={{ zh, en: {} } as never}>
      <ComposerContextCapsule
        contextWindow={fixture.contextWindow}
        liveTokenUsage={fixture.liveTokenUsage}
        projection={fixture.projection}
        reportsContextWindow
        disconnected={input.disconnected}
        compactAvailable
        compactDisabled={false}
        onCompactContext={vi.fn()}
        popoverAlign="start"
      />
    </GTProvider>
  );
}

it("renders the expanded context popover without overflow in English and Chinese", async () => {
  await page.viewport(960, 720);
  await using screen = await render(renderCapsule({ locale: "en", activeRunning: false }), {
    router: false,
  });

  const trigger = screen.getByRole("button", { name: /^Context window:/ });
  await expect.element(trigger).toBeVisible();
  const triggerText = trigger.element().textContent ?? "";
  expect(triggerText).toContain("120k / 200k");
  expect(triggerText).toContain("60%");
  expect(triggerText).toContain("70%");
  expect(trigger.element().getAttribute("aria-label") ?? "").toContain("Cache 70%");
  expect(trigger.element().querySelector('[data-context-ring="dual"]')).not.toBeNull();

  await trigger.click();

  const popover = page.getByRole("region", { name: /Context window|上下文窗口/ });
  await expect.element(popover).toBeVisible();
  expect(document.querySelector("[data-composer-session-overview]")).not.toBeNull();
  expect(document.querySelector("[data-composer-session-tokens]")).not.toBeNull();
  expect(document.querySelector("[data-composer-context-breakdown]")).not.toBeNull();

  const enText = popover.element().textContent ?? "";
  expect(enText).toContain("Session overview");
  expect(enText).toContain("1 round");
  expect(enText).toContain("800.0 tok/s");
  expect(enText).toContain("Session tokens & cache");
  expect(enText).toContain("Hit 70%");
  expect(enText).toContain("Latest turn tokens");
  expect(enText).toContain("claude-sonnet-4-5");
  expect(enText).toContain("Compact context");
  expect(enText).not.toMatch(/\p{Script=Han}/u);

  const popoverEl = document.querySelector("[data-composer-context-popover]");
  expect(popoverEl).not.toBeNull();
  expect(popoverEl!.scrollWidth).toBeLessThanOrEqual(popoverEl!.clientWidth + 1);

  await screen.rerender(renderCapsule({ locale: "zh", activeRunning: false }));
  const zhText = popover.element().textContent ?? "";
  expect(zhText).toContain("上下文窗口");
  expect(zhText).toContain("会话概览");
  expect(zhText).toContain("轮次与步骤");
  expect(zhText).toContain("平均速率");
  expect(zhText).toContain("会话 token 与缓存");
  expect(zhText).toContain("命中 70%");
  expect(zhText).toContain("最近一轮 token");
  expect(zhText).toContain("压缩上下文");
  expect(zhText).not.toContain("Session overview");
  expect(zhText).not.toContain("Rounds & steps");
});

it("runs the 1s live clock only while the popover is open, visible, and connected", async () => {
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await using screen = await render(renderCapsule({ locale: "en", activeRunning: true }), {
    router: false,
  });
  using _timers = fakeTimers();
  vi.setSystemTime(25_000);
  const activeOneSecondIntervals = new Set<unknown>();
  const fakeSetInterval = globalThis.setInterval;
  const fakeClearInterval = globalThis.clearInterval;
  using _setIntervalSpy = vi
    .spyOn(globalThis, "setInterval")
    .mockImplementation((handler, timeout, ...args) => {
      const id = fakeSetInterval(handler, timeout, ...args);
      if (timeout === 1000) activeOneSecondIntervals.add(id);
      return id;
    });
  using _clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation((id) => {
    if (id !== undefined) activeOneSecondIntervals.delete(id);
    return fakeClearInterval(id);
  });

  // Zero timers when the popover is closed.
  expect(vi.getTimerCount()).toBe(0);
  expect(activeOneSecondIntervals.size).toBe(0);

  const triggerEl = screen.container.querySelector(
    "[data-composer-context-capsule]",
  ) as HTMLButtonElement | null;
  expect(triggerEl).not.toBeNull();

  await act(() => {
    triggerEl!.click();
  });

  const popoverEl = document.querySelector("[data-composer-context-popover]");
  expect(popoverEl).not.toBeNull();
  expect(popoverEl!.textContent).toContain("Round 2 · 1 step");
  expect(popoverEl!.textContent).toContain("Elapsed 5s");
  expect(activeOneSecondIntervals.size).toBe(1);

  await act(() => {
    vi.advanceTimersByTime(3_000);
  });
  expect(document.querySelector("[data-composer-context-popover]")?.textContent).toContain(
    "Elapsed 8s",
  );

  await act(() => {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(activeOneSecondIntervals.size).toBe(0);

  await act(() => {
    vi.advanceTimersByTime(5_000);
  });
  expect(document.querySelector("[data-composer-context-popover]")?.textContent).toContain(
    "Elapsed 8s",
  );

  await act(() => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(activeOneSecondIntervals.size).toBe(1);
  expect(document.querySelector("[data-composer-context-popover]")?.textContent).toContain(
    "Elapsed 13s",
  );

  await screen.rerender(renderCapsule({ locale: "en", activeRunning: true, disconnected: true }));
  expect(activeOneSecondIntervals.size).toBe(0);
  expect(document.querySelector("[data-composer-context-popover]")?.textContent).toContain(
    "Disconnected",
  );

  await screen.unmount();
  await act(() => {
    vi.runOnlyPendingTimers();
  });
  expect(activeOneSecondIntervals.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
