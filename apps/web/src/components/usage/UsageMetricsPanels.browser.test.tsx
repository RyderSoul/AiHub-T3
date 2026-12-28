import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MergedThroughput, ModelTotals, ProjectTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { UsageProjectsSection, UsageThroughputSection } from "./UsageMetricsPanels";

describe("UsageMetricsPanels", () => {
  it("renders ranked project cost and token attribution rows including unlinked buckets", async () => {
    const projects: readonly ProjectTotals[] = [
      {
        key: "unlinked",
        kind: "unlinked",
        costUsd: 2,
        totalTokens: 1_000,
        records: 2,
        unpricedRecords: 0,
        costShare: 0.25,
        tokenShare: 0.25,
      },
      {
        key: ProjectId.make("p-1"),
        kind: "project",
        environmentId: EnvironmentId.make("env-1"),
        environmentLabel: "Local",
        projectId: ProjectId.make("p-1"),
        title: "Core Platform",
        costUsd: 6,
        totalTokens: 3_000,
        records: 4,
        unpricedRecords: 0,
        costShare: 0.75,
        tokenShare: 0.75,
      },
    ];

    await using _screen = await render(
      <UsageProjectsSection projects={projects} metric="cost" loading={false} />,
      { router: false },
    );

    await expect.element(page.getByText("Core Platform")).toBeVisible();
    await expect.element(page.getByText("Outside AiHub-T3 threads")).toBeVisible();
    await expect.element(page.getByText("$6.00")).toBeVisible();
    await expect.element(page.getByText("75.0%")).toBeVisible();
  });

  it("renders provider cards and clickable model throughput rows", async () => {
    const onSelectModel = vi.fn();
    const throughput: MergedThroughput = {
      total: { outputTokens: 1_400, modelMs: 20_000, turns: 3, tokensPerSecond: 70 },
      byProvider: [
        { provider: "codex", outputTokens: 800, modelMs: 10_000, turns: 2, tokensPerSecond: 80 },
        { provider: "claude", outputTokens: 600, modelMs: 10_000, turns: 1, tokensPerSecond: 60 },
      ],
      byModel: [
        {
          provider: "codex",
          model: "gpt-5.4",
          outputTokens: 800,
          modelMs: 10_000,
          turns: 2,
          tokensPerSecond: 80,
        },
        {
          provider: "claude",
          model: "claude-sonnet-4-5",
          outputTokens: 600,
          modelMs: 10_000,
          turns: 1,
          tokensPerSecond: 60,
        },
      ],
    };
    const models: readonly ModelTotals[] = [
      {
        model: "gpt-5.4",
        provider: "codex",
        costUsd: 1,
        totalTokens: 1_000,
        tokens: {
          uncachedInputTokens: 200,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 800,
          reasoningTokens: 0,
        },
        records: 2,
        unpricedRecords: 0,
        unpricedTokens: 0,
        costShare: 1,
        tokenShare: 1,
      },
    ];

    await using _screen = await render(
      <UsageThroughputSection
        throughput={throughput}
        models={models}
        loading={false}
        loadingProviders={new Set()}
        onSelectModel={onSelectModel}
      />,
      { router: false },
    );

    await expect.element(page.getByText("Overall average: 70.0 tok/s")).toBeVisible();
    await expect.element(page.getByText("80.0 tok/s").first()).toBeVisible();
    await expect.element(page.getByText("60.0 tok/s").first()).toBeVisible();
    const button = page.getByRole("button", { name: "gpt-5.4" });
    await button.click();
    expect(onSelectModel).toHaveBeenCalledWith("codex:gpt-5.4");
  });
});
