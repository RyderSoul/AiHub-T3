import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MagpieUsageSnapshot } from "@t3tools/contracts/magpieUsage";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { MagpieLedgerSection } from "./MagpieLedgerSection";

initializeGT({ defaultLocale: "en", locales: ["en"] });

const TEST_ENV_ID = EnvironmentId.make("env-local");

function renderLedger(windowDays: 1 | 7 | 30 | 90 | null, snapshot: MagpieUsageSnapshot | null) {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <MagpieLedgerSection
        windowDays={windowDays}
        environmentId={TEST_ENV_ID}
        snapshot={snapshot}
      />
    </GTProvider>,
  );
}

describe("MagpieLedgerSection", () => {
  it("returns null when Magpie data is missing or unavailable", () => {
    expect(renderLedger(30, null)).toBe("");
    expect(
      renderLedger(30, {
        available: false,
        computers: [],
        agents: [],
        models: [],
        quotas: [],
        totals: {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        updatedAt: "2026-11-30T12:00:00.000Z",
      }),
    ).toBe("");
  });

  it("renders quotas, computers, agents, and models cleanly", () => {
    const html = renderLedger(30, {
      available: true,
      configDir: "/Users/test/.config/magpie",
      localComputerId: "comp-local",
      computers: [
        {
          computerId: "comp-local",
          name: "StudioBook.local",
          isLocal: true,
          calls: 10,
          inputTokens: 5_000,
          outputTokens: 1_000,
          cacheReadTokens: 500,
          cacheWriteTokens: 100,
          estimatedCostUsd: 1.5,
          unpricedModels: ["gpt-6.2-sol"],
        },
        {
          computerId: "comp-peer",
          name: "MacMiniM4.lan",
          isLocal: false,
          calls: 4,
          inputTokens: 2_000,
          outputTokens: 400,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      ],
      agents: [
        {
          agent: "t3code",
          calls: 9,
          inputTokens: 4_500,
          outputTokens: 900,
          cacheReadTokens: 500,
          cacheWriteTokens: 100,
        },
        {
          agent: "codex",
          calls: 5,
          inputTokens: 2_500,
          outputTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      ],
      models: [
        {
          model: "gpt-6.2-sol",
          provider: "heihei",
          calls: 11,
          inputTokens: 5_500,
          outputTokens: 1_100,
          cacheReadTokens: 500,
          cacheWriteTokens: 100,
          unpricedModels: ["gpt-6.2-sol"],
        },
        {
          model: "claude-sonnet-4-5",
          provider: "claude",
          calls: 3,
          inputTokens: 1_500,
          outputTokens: 300,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 1.5,
        },
      ],
      quotas: [
        {
          provider: "heihei",
          name: "heihei",
          balance: "$67.18",
          windows: [{ label: "5h", remainingPercent: 80 }],
          readAt: "2026-11-30T11:50:00Z",
        },
        {
          provider: "fufu",
          name: "fufu",
          balance: "$-1.00",
          windows: [],
          readAt: "2026-11-30T11:50:00Z",
        },
      ],
      totals: {
        calls: 14,
        inputTokens: 7_000,
        outputTokens: 1_400,
        cacheReadTokens: 500,
        cacheWriteTokens: 100,
        estimatedCostUsd: 1.5,
        unpricedModels: ["gpt-6.2-sol"],
      },
      updatedAt: "2026-11-30T12:00:00.000Z",
    });

    expect(html).toContain("Magpie Multi-Device Ledger &amp; Quotas");
    expect(html).toContain("Estimated cost");
    expect(html).toContain("$1.50");
    expect(html).toContain("Unpriced");
    expect(html).toContain("API estimate excludes unpriced models: gpt-6.2-sol");
    expect(html).toContain("Channel Balances");
    expect(html).toContain("By Computer");
    expect(html).toContain("By Agent");
    expect(html).toContain("By Model");
    expect(html).toContain("heihei");
    expect(html).toContain("$67.18");
    expect(html).toContain("80% left");
    expect(html).toContain("fufu");
    expect(html).toContain("Balance unavailable");
    expect(html).not.toContain("$-1.00");
    expect(html).toContain("StudioBook.local");
    expect(html).toContain("Local");
    expect(html).toContain("MacMiniM4.lan");
    expect(html).toContain("t3code");
    expect(html).toContain("codex");
    expect(html).toContain("gpt-6.2-sol");
    expect(html).toContain("claude-sonnet-4-5");
    expect(html).toContain("Last 30 days");
  });

  it("renders unpriced notice cleanly when no models have pricing rates", () => {
    const html = renderLedger(7, {
      available: true,
      computers: [
        {
          computerId: "comp-1",
          name: "LocalBox",
          isLocal: true,
          calls: 2,
          inputTokens: 200,
          outputTokens: 50,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          unpricedModels: ["custom-a", "custom-b", "custom-c", "custom-d", "custom-e"],
        },
      ],
      agents: [],
      models: [],
      quotas: [],
      totals: {
        calls: 2,
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        unpricedModels: ["custom-a", "custom-b", "custom-c", "custom-d", "custom-e"],
      },
      updatedAt: "2026-11-30T12:00:00.000Z",
    });

    expect(html).toContain("Unpriced");
    expect(html).toContain(
      "No pricing rates available for: custom-a, custom-b, custom-c, custom-d (+1 more)",
    );
  });

  it("maps 24h UsagePage window cleanly to 7 days for Magpie ledger", () => {
    const html = renderLedger(1, {
      available: true,
      computers: [],
      agents: [],
      models: [],
      quotas: [],
      totals: {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      updatedAt: "2026-11-30T12:00:00.000Z",
    });

    expect(html).toContain("Showing last 7 days");
    expect(html).toContain("No channel quotas reported.");
    expect(html).toContain("No activity in this window.");
  });
});
