import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  ComposerUsageLimitsCapsule,
  ComposerUsageLimitsCapsuleDetails,
} from "./ComposerUsageLimitsCapsule";
import { selectComposerUsageLimitsCapsule } from "./ComposerUsageLimitsCapsule.logic";

initializeGT({ defaultLocale: "en", locales: ["en"] });

const now = new Date(2026, 9, 30, 12, 0).getTime();
const checkedAt = new Date(2026, 9, 30, 11, 59).toISOString();
const resetSameDay = new Date(2026, 9, 30, 13, 17).toISOString();
const resetLaterDay = new Date(2026, 10, 4, 12, 0).toISOString();

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");

function makeProvider(usageLimits?: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId: claudeInstanceId,
    driver: claudeDriver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(usageLimits ? { usageLimits } : {}),
  };
}

function makeLimits(
  windows: readonly ServerProviderUsageWindow[],
  overrides: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows,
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

describe("ComposerUsageLimitsCapsule", () => {
  it("renders nothing when no quota data exists or usageLimits is unavailable", () => {
    expect(
      renderWithGT(
        <ComposerUsageLimitsCapsule
          providerInstanceId={null}
          model={null}
          providers={[makeProvider()]}
          sources={[]}
          now={now}
          timestampFormat="24-hour"
        />,
      ),
    ).toBe("");

    expect(
      renderWithGT(
        <ComposerUsageLimitsCapsule
          providerInstanceId={claudeInstanceId}
          model={null}
          providers={[makeProvider(makeLimits([], { unavailable: { reason: "unsupported" } }))]}
          sources={[]}
          now={now}
          timestampFormat="24-hour"
        />,
      ),
    ).toBe("");

    expect(
      renderWithGT(
        <ComposerUsageLimitsCapsule
          providerInstanceId={claudeInstanceId}
          model={null}
          providers={[makeProvider(makeLimits([], { unavailable: { reason: "probeFailed" } }))]}
          sources={[]}
          now={now}
          timestampFormat="24-hour"
        />,
      ),
    ).toBe("");
  });

  it("renders compact capsule trigger with neutral, warning, and error tones including 0% remaining", () => {
    const neutralHtml = renderWithGT(
      <ComposerUsageLimitsCapsule
        providerInstanceId={claudeInstanceId}
        model={null}
        providers={[
          makeProvider(
            makeLimits([
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 20,
                windowDurationMins: 300,
                resetsAt: resetSameDay,
              },
            ]),
          ),
        ]}
        sources={[]}
        now={now}
        timestampFormat="24-hour"
      />,
    );
    expect(neutralHtml).toContain("data-composer-usage-limits-capsule");
    expect(neutralHtml).toContain('data-usage-limits-tone="neutral"');
    expect(neutralHtml).toContain("Quota 80%");
    expect(neutralHtml).not.toContain("text-warning-foreground");
    expect(neutralHtml).not.toContain("text-error-foreground");

    const warningHtml = renderWithGT(
      <ComposerUsageLimitsCapsule
        providerInstanceId={claudeInstanceId}
        model={null}
        providers={[
          makeProvider(
            makeLimits([
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 85,
                windowDurationMins: 300,
                resetsAt: resetSameDay,
              },
            ]),
          ),
        ]}
        sources={[]}
        now={now}
        timestampFormat="24-hour"
      />,
    );
    expect(warningHtml).toContain("data-composer-usage-limits-capsule");
    expect(warningHtml).toContain('data-usage-limits-tone="warning"');
    expect(warningHtml).toContain("Quota 15%");
    expect(warningHtml).toContain("text-warning-foreground");

    const zeroErrorHtml = renderWithGT(
      <ComposerUsageLimitsCapsule
        providerInstanceId={claudeInstanceId}
        model={null}
        providers={[
          makeProvider(
            makeLimits([
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 100,
                windowDurationMins: 300,
                resetsAt: resetSameDay,
              },
            ]),
          ),
        ]}
        sources={[]}
        now={now}
        timestampFormat="24-hour"
      />,
    );
    expect(zeroErrorHtml).toContain("data-composer-usage-limits-capsule");
    expect(zeroErrorHtml).toContain('data-usage-limits-tone="error"');
    expect(zeroErrorHtml).toContain("Quota 0%");
    expect(zeroErrorHtml).toContain("text-error-foreground");
  });

  it("renders ComposerUsageLimitsCapsuleDetails with all window rows, reset countdown, open usage, and refresh state", () => {
    const state = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider(
          makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 85,
              windowDurationMins: 300,
              resetsAt: resetSameDay,
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              windowDurationMins: 10_080,
              resetsAt: resetLaterDay,
            },
          ]),
        ),
      ],
      sources: [],
      now,
    });
    expect(state).not.toBeNull();

    const html = renderWithGT(
      <ComposerUsageLimitsCapsuleDetails
        state={state!}
        now={now}
        timestampFormat="24-hour"
        refreshing={false}
        onRefresh={vi.fn()}
        onOpenUsage={vi.fn()}
      />,
    );

    expect(html).toContain("data-composer-usage-limits-popover");
    expect(html).toContain("Usage limits");
    expect(html).toContain("Session");
    expect(html).toContain("15% left");
    expect(html).toContain("Weekly");
    expect(html).toContain("80% left");
    expect(html).toContain("Resets in 1h 17m · 13:17");
    expect(html).toContain("Resets in 5d 0h ·");
    expect(html).toContain("data-composer-open-usage");
    expect(html).toContain("Open usage");
    expect(html).toContain("data-composer-refresh-usage-limits");
    expect(html).toContain("Refresh");
    const refreshButtonTag = (markup: string) =>
      markup.match(/<button\b[^>]*data-composer-refresh-usage-limits[^>]*>/)?.[0];
    expect(refreshButtonTag(html)).toBeDefined();
    expect(refreshButtonTag(html)).not.toMatch(/\sdisabled(?:="")?(?=[\s>])/);

    const refreshingHtml = renderWithGT(
      <ComposerUsageLimitsCapsuleDetails
        state={state!}
        now={now}
        timestampFormat="24-hour"
        refreshing
        onRefresh={vi.fn()}
        onOpenUsage={vi.fn()}
      />,
    );
    expect(refreshButtonTag(refreshingHtml)).toMatch(/\sdisabled(?:="")?(?=[\s>])/);
    expect(refreshingHtml).toContain("animate-spin");
  });

  it("renders account labels and pooled restore countdowns inside details", () => {
    const html = renderWithGT(
      <ComposerUsageLimitsCapsuleDetails
        state={{
          primary: {
            id: "five_hour",
            label: "Session",
            remainingPercent: 20,
            tone: "warning",
            windowDurationMins: 300,
            pace: "ahead",
            timeLeft: 70,
            resetsAt: resetSameDay,
            restoresPercent: 45,
            accountCount: 2,
            sourceLabels: ["CLI Proxy Hub"],
          },
          items: [
            {
              id: "five_hour",
              label: "Session",
              remainingPercent: 20,
              tone: "warning",
              windowDurationMins: 300,
              pace: "ahead",
              timeLeft: 70,
              resetsAt: resetSameDay,
              restoresPercent: 45,
              accountCount: 2,
              sourceLabels: ["CLI Proxy Hub"],
            },
            {
              id: "http-monthly",
              label: "Monthly",
              accountLabel: "Work plan",
              remainingPercent: 5,
              tone: "error",
              pace: null,
              timeLeft: null,
              resetsAt: null,
              restoresPercent: null,
              accountCount: 1,
            },
          ],
          tone: "warning",
          checkedAt: null,
        }}
        now={now}
        timestampFormat="24-hour"
      />,
    );

    expect(html).toContain("Session");
    expect(html).toContain("20% left");
    expect(html).toContain("+45% in 1h 17m · 13:17");
    expect(html).toContain("Monthly");
    expect(html).toContain("Work plan");
    expect(html).toContain("5% left");
  });

  it("renders cleanly when popoverSide and popoverAlign are customized", () => {
    const html = renderWithGT(
      <ComposerUsageLimitsCapsule
        providerInstanceId={claudeInstanceId}
        model={null}
        providers={[
          makeProvider(
            makeLimits([
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 11,
                windowDurationMins: 300,
                resetsAt: resetSameDay,
              },
            ]),
          ),
        ]}
        sources={[]}
        now={now}
        timestampFormat="24-hour"
        popoverSide="top"
        popoverAlign="start"
      />,
    );
    expect(html).toContain("data-composer-usage-limits-capsule");
    expect(html).toContain("Quota 89%");
  });

  it("renders a setup prompt capsule when provider limits require usageAccess", () => {
    const html = renderWithGT(
      <ComposerUsageLimitsCapsule
        providerInstanceId={claudeInstanceId}
        model={null}
        providers={[makeProvider(makeLimits([], { needsUsageAccess: true }))]}
        sources={[]}
        now={now}
        timestampFormat="24-hour"
        onOpenUsage={vi.fn()}
      />,
    );
    expect(html).toContain("data-composer-usage-limits-access-capsule");
    expect(html).toContain("Limits");
    expect(html).toContain("Set up");
  });

  it("renders concentric dual rings distinguishing 5h (outer) and 1w (inner) with per-ring tones", () => {
    const html = renderWithGT(
      <ComposerUsageLimitsCapsule
        providerInstanceId={claudeInstanceId}
        model={null}
        providers={[
          makeProvider(
            makeLimits([
              {
                id: "five_hour",
                kind: "session",
                label: "Session",
                usedPercent: 84,
                windowDurationMins: 300,
                resetsAt: resetSameDay,
              },
              {
                id: "seven_day",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 27,
                windowDurationMins: 10_080,
                resetsAt: resetLaterDay,
              },
            ]),
          ),
        ]}
        sources={[]}
        now={now}
        timestampFormat="24-hour"
      />,
    );

    expect(html).toContain('data-quota-ring="dual"');
    expect(html).toContain('data-quota-ring-layer="outer"');
    expect(html).toContain('data-quota-ring-layer="inner"');
    expect(html).toContain("text-warning-foreground");
    expect(html).toContain("text-violet-600 dark:text-violet-400");
    expect(html).toContain("16%");
    expect(html).toContain("73%");
    expect(html).toContain("Usage limits: Session 16% left, Weekly 73% left");
  });
});
