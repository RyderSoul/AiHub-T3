import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { enumerateHourStarts, formatHourShort, makeWindow } from "@t3tools/shared/usageFormat";
import type {
  ModelThroughputTotals,
  ModelTotals,
  ProjectTotals,
  ProviderThroughputTotals,
} from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import {
  breakdownHourLabel,
  cacheHitRate,
  costPerMillionTokens,
  modelThroughputFor,
  projectShare,
  sortProjectsByMetric,
  sortThroughputModels,
  sortThroughputProviders,
} from "./usageBreakdown";

const model = (
  name: string,
  totalTokens: number,
  costUsd: number,
  overrides: Partial<ModelTotals> = {},
): ModelTotals => ({
  model: name,
  provider: "codex",
  costUsd,
  totalTokens,
  tokens: {
    uncachedInputTokens: totalTokens,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  },
  records: 1,
  unpricedRecords: 0,
  unpricedTokens: 0,
  costShare: 0,
  tokenShare: 0,
  ...overrides,
});

describe("model rates", () => {
  it("counts cache writes as misses and leaves unpriced tokens out of $/1M", () => {
    const mixed = model("mixed", 4_000_000, 6, {
      tokens: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        cacheCreationTokens: 2_000_000,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      records: 4,
      unpricedRecords: 1,
      unpricedTokens: 1_000_000,
    });

    expect(cacheHitRate(mixed)).toBe(0.25);
    expect(costPerMillionTokens(mixed)).toBe(2);
    expect(costPerMillionTokens({ ...mixed, unpricedRecords: 4 })).toBeNull();
  });

  it("sorts projects by selected metric and computes share safely", () => {
    const alpha: ProjectTotals = {
      key: ProjectId.make("alpha"),
      kind: "project",
      environmentId: EnvironmentId.make("env-1"),
      environmentLabel: "Local",
      projectId: ProjectId.make("alpha"),
      title: "Alpha",
      costUsd: 12,
      totalTokens: 1_000,
      records: 1,
      unpricedRecords: 0,
      costShare: 0.75,
      tokenShare: 1 / 6,
    };
    const beta: ProjectTotals = {
      key: "unlinked",
      kind: "unlinked",
      costUsd: 4,
      totalTokens: 5_000,
      records: 1,
      unpricedRecords: 0,
      costShare: 0.25,
      tokenShare: 5 / 6,
    };

    expect(sortProjectsByMetric([beta, alpha], "cost").map((row) => row.key)).toEqual([
      "alpha",
      "unlinked",
    ]);
    expect(sortProjectsByMetric([alpha, beta], "tokens").map((row) => row.key)).toEqual([
      "unlinked",
      "alpha",
    ]);
    expect(projectShare(alpha, "cost")).toBe(0.75);
    expect(projectShare(beta, "tokens")).toBeCloseTo(5 / 6);
    expect(projectShare({ ...alpha, unpricedRecords: 1 }, "cost")).toBeNull();
  });

  it("sorts throughput providers and models and resolves model throughput", () => {
    const providers: readonly ProviderThroughputTotals[] = [
      { provider: "codex", outputTokens: 500, modelMs: 5_000, turns: 1, tokensPerSecond: 100 },
      { provider: "claude", outputTokens: 900, modelMs: 15_000, turns: 2, tokensPerSecond: 60 },
    ];
    const models: readonly ModelThroughputTotals[] = [
      {
        provider: "codex",
        model: "gpt-5.4",
        outputTokens: 500,
        modelMs: 5_000,
        turns: 1,
        tokensPerSecond: 100,
      },
      {
        provider: "claude",
        model: "claude-sonnet-4-5",
        outputTokens: 900,
        modelMs: 15_000,
        turns: 2,
        tokensPerSecond: 60,
      },
    ];

    expect(sortThroughputProviders(providers).map((p) => p.provider)).toEqual(["claude", "codex"]);
    expect(sortThroughputModels(models).map((m) => m.model)).toEqual([
      "claude-sonnet-4-5",
      "gpt-5.4",
    ]);
    expect(modelThroughputFor(models, "codex", "gpt-5.4")?.tokensPerSecond).toBe(100);
    expect(modelThroughputFor(models, "codex", "missing")).toBeUndefined();
  });
});

describe("breakdownHourLabel", () => {
  it("dates the repeated wall hour on either side of a spring-forward day", () => {
    const window = {
      ...makeWindow(1, new Date("2026-03-08T14:30:00Z"), "hour"),
      timeZone: "America/New_York",
    };
    const hours = enumerateHourStarts(window.sinceTime ?? "", window.untilTime ?? "");
    const first = hours[0] ?? "";
    const last = hours.at(-1) ?? "";
    expect([first, last]).toEqual(["2026-03-07T14:30:00.000Z", "2026-03-08T13:30:00.000Z"]);

    expect(breakdownHourLabel(first, hours, window.timeZone, true)).toBe("Mar 7, 9 AM");
    expect(breakdownHourLabel(last, hours, window.timeZone, true)).toBe("Mar 8, 9 AM");
    expect(breakdownHourLabel(hours[1] ?? "", hours, window.timeZone, true)).toBe("10 AM");
  });

  it("keeps hour-only labels when the window's ends differ", () => {
    const window = {
      ...makeWindow(1, new Date("2026-03-10T14:30:00Z"), "hour"),
      timeZone: "America/New_York",
    };
    const hours = enumerateHourStarts(window.sinceTime ?? "", window.untilTime ?? "");
    expect(hours.map((hour) => breakdownHourLabel(hour, hours, window.timeZone, true))).toEqual(
      hours.map((hour) => formatHourShort(hour, window.timeZone, true)),
    );
  });
});
