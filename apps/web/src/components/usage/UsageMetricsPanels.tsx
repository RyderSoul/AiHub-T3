import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import type { MergedThroughput, ModelTotals, ProjectTotals } from "@t3tools/shared/usageMerge";
import { T, part, plural, useGT, useLocale, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  projectShare,
  sortProjectsByMetric,
  sortThroughputModels,
  sortThroughputProviders,
} from "./usageBreakdown";
import { PROVIDER_PRESENTATION } from "./usageProviders";

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function ProviderBadge({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

export function UsageProjectsSection({
  projects,
  metric,
  loading,
}: {
  readonly projects: readonly ProjectTotals[];
  readonly metric: "cost" | "tokens";
  readonly loading: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  if (projects.length === 0) return null;

  const sorted = sortProjectsByMetric(projects, metric);
  const peak = sorted.reduce(
    (max, project) => Math.max(max, metric === "tokens" ? project.totalTokens : project.costUsd),
    0,
  );
  const rowFigures = figureClass(loading);
  const environmentIds = new Set(
    sorted.flatMap((project) => (project.kind === "project" ? [project.environmentId] : [])),
  );
  const showEnvironmentLabel = environmentIds.size > 1;

  return (
    <section className="flex flex-col gap-3" data-usage-projects-panel>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Projects</T>
        </h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {gt`${plural(
            { count: sorted.length },
            {
              one: part`${{ formatted: formatCount(sorted.length, locale) }} bucket`,
              other: part`${{ formatted: formatCount(sorted.length, locale) }} buckets`,
            },
          )}`}
        </span>
      </div>

      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs text-muted-foreground">
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th className="w-full py-2 text-left font-normal">
              <T>Project</T>
            </th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">
              <T>Records</T>
            </th>
            <th className="py-2 pl-6 font-normal">
              <T>Cost</T>
            </th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th className="py-2 pr-2 pl-6 font-normal">
              <T>Tokens</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((project, index) => {
            const label =
              project.kind === "project"
                ? showEnvironmentLabel
                  ? `${project.title} (${project.environmentLabel})`
                  : project.title
                : project.kind === "unlinked"
                  ? gt`Outside AiHub-T3 threads`
                  : gt`Not reported by this server`;
            const metricValue = metric === "tokens" ? project.totalTokens : project.costUsd;
            const hasBar = metricValue > 0 && peak > 0;
            const share = projectShare(project, metric);
            const allUnpriced = project.records > 0 && project.unpricedRecords === project.records;
            return (
              <tr
                key={String(project.key)}
                className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
              >
                <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                <td className="py-2.5 text-left whitespace-normal">
                  <span
                    className={cn(
                      "block text-foreground",
                      project.kind !== "project" && "text-muted-foreground",
                    )}
                  >
                    {label}
                  </span>
                  {hasBar ? (
                    <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                      <div
                        className="h-full rounded-full bg-foreground/75"
                        style={{
                          width: `max(0.5rem, ${(metricValue / peak) * 100}%)`,
                        }}
                      />
                    </div>
                  ) : null}
                </td>
                <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                  {formatCount(project.records, locale)}
                </td>
                <td className={cn("py-2.5 pl-6 text-foreground", rowFigures)}>
                  {allUnpriced ? (
                    <span className="text-muted-foreground">
                      <T>Unpriced</T>
                    </span>
                  ) : (
                    formatUsd(project.costUsd, locale)
                  )}
                </td>
                <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                  {share === null ? "" : formatPercent(share)}
                </td>
                <td className={cn("py-2.5 pr-2 pl-6", rowFigures)}>
                  {formatTokens(project.totalTokens)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

export function UsageThroughputSection({
  throughput,
  models,
  loading,
  loadingProviders,
  onSelectModel,
}: {
  readonly throughput: MergedThroughput;
  readonly models: readonly ModelTotals[];
  readonly loading: boolean;
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  readonly onSelectModel?: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  const overallRate = throughput.total.tokensPerSecond;
  const sortedProviders = sortThroughputProviders(throughput.byProvider);
  const sortedModels = sortThroughputModels(throughput.byModel);
  const clickableModels = new Set(models.map((entry) => `${entry.provider}:${entry.model}`));
  const peakOutput = sortedModels.reduce((max, entry) => Math.max(max, entry.outputTokens), 0);

  return (
    <section className="flex flex-col gap-3" data-usage-throughput-panel>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Output throughput</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              Measures completed AiHub-T3 turns by dividing output tokens by model generation time,
              excluding tool execution.
            </T>
          </p>
        </div>
        {overallRate !== null ? (
          <span
            className={cn("text-xs font-medium text-foreground tabular-nums", figureClass(loading))}
          >
            {gt`Overall average: ${{ rate: overallRate.toFixed(1) }} tok/s`}
          </span>
        ) : null}
      </div>

      {sortedProviders.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {sortedProviders.map((entry) => {
            const presentation = PROVIDER_PRESENTATION[entry.provider];
            const providerLoading = figureClass(loadingProviders.has(entry.provider));
            return (
              <div
                key={entry.provider}
                className="flex flex-col gap-1 rounded-lg border border-border/60 px-3 py-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-foreground">
                    <ProviderBadge provider={entry.provider} className="size-3.5 shrink-0" />
                    <span className="truncate">{presentation.label}</span>
                  </span>
                  <span
                    className={cn(
                      "shrink-0 text-sm font-medium text-foreground tabular-nums",
                      providerLoading,
                    )}
                  >
                    {entry.tokensPerSecond !== null
                      ? gt`${{ rate: entry.tokensPerSecond.toFixed(1) }} tok/s`
                      : gt`Low duration`}
                  </span>
                </div>
                <p className={cn("text-xs text-muted-foreground tabular-nums", providerLoading)}>
                  {gt`${{ tokens: formatTokens(entry.outputTokens) }} output · ${plural(
                    { turns: entry.turns },
                    {
                      one: part`${{ count: formatCount(entry.turns, locale) }} turn`,
                      other: part`${{ count: formatCount(entry.turns, locale) }} turns`,
                    },
                  )}`}
                </p>
              </div>
            );
          })}
        </div>
      ) : null}

      {sortedModels.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">
          <T>No completed AiHub-T3 turns with recorded throughput in this window.</T>
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Model</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Output rate</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T>Model time</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T>Turns</T>
              </th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T>Output</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {sortedModels.map((entry, index) => {
              const key = `${entry.provider}:${entry.model}`;
              const canOpen = onSelectModel !== undefined && clickableModels.has(key);
              const rowFigures = figureClass(loadingProviders.has(entry.provider));
              const hasBar = entry.outputTokens > 0 && peakOutput > 0;
              return (
                <tr
                  key={key}
                  className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                >
                  <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                  <td className="py-2.5 text-left whitespace-normal">
                    {canOpen ? (
                      <button
                        type="button"
                        onClick={() => onSelectModel(key)}
                        className={cn(
                          "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                          !hasBar && "py-1",
                        )}
                      >
                        <ProviderBadge provider={entry.provider} className="size-3.5" />
                        {entry.model}
                      </button>
                    ) : (
                      <span className="flex items-center gap-2 text-foreground">
                        <ProviderBadge provider={entry.provider} className="size-3.5" />
                        {entry.model}
                      </span>
                    )}
                    {hasBar ? (
                      <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `max(0.5rem, ${(entry.outputTokens / peakOutput) * 100}%)`,
                            backgroundColor: PROVIDER_PRESENTATION[entry.provider].color,
                          }}
                        />
                      </div>
                    ) : null}
                  </td>
                  <td className={cn("py-2.5 pl-6 text-foreground", rowFigures)}>
                    {entry.tokensPerSecond !== null ? (
                      gt`${{ rate: entry.tokensPerSecond.toFixed(1) }} tok/s`
                    ) : (
                      <span className="text-muted-foreground">-</span>
                    )}
                  </td>
                  <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                    {formatDuration(entry.modelMs, m)}
                  </td>
                  <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                    {formatCount(entry.turns, locale)}
                  </td>
                  <td className={cn("py-2.5 pr-2 pl-6", rowFigures)}>
                    {formatTokens(entry.outputTokens)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
