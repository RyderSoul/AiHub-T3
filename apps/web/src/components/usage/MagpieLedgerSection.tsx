import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  type EnvironmentId,
  type MagpieQuotaEntry,
  type MagpieQuotaWindow,
  type MagpieUsageSnapshot,
  type MagpieUsageTotals,
} from "@t3tools/contracts";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

export type MagpieWindowDaysInput = 1 | 7 | 30 | 90 | null;

const NEGATIVE_BALANCE_SENTINELS = new Set(["$-1.00", "-$1.00", "-1", "-1.00"]);

function totalTokensOf(totals: MagpieUsageTotals): number {
  return (
    totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  );
}

function cacheTokensOf(totals: MagpieUsageTotals): number {
  return totals.cacheReadTokens + totals.cacheWriteTokens;
}

function resolveMagpieDays(
  windowDays: MagpieWindowDaysInput,
  showAllTime: boolean,
): 7 | 30 | 90 | null {
  if (showAllTime || windowDays === null) return null;
  return windowDays === 1 ? 7 : windowDays;
}

function isUnavailableBalance(balance: string | null): boolean {
  if (balance === null) return true;
  const trimmed = balance.trim();
  return trimmed.length === 0 || NEGATIVE_BALANCE_SENTINELS.has(trimmed);
}

function figureClass(loading: boolean): string {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function withUniqueKeys<T>(
  items: readonly T[],
  baseKeyOf: (item: T) => string,
): ReadonlyArray<{ readonly key: string; readonly item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const baseKey = baseKeyOf(item);
    const count = seen.get(baseKey) ?? 0;
    seen.set(baseKey, count + 1);
    return {
      key: count === 0 ? baseKey : `${baseKey}#${count}`,
      item,
    };
  });
}

function formatQuotaWindowValue(
  window: MagpieQuotaWindow,
  locale: string,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (window.remainingPercent !== undefined) {
    return gt("{percent}% left", { percent: Math.round(window.remainingPercent) });
  }
  if (window.usedPercent !== undefined) {
    return gt("{percent}% used", { percent: Math.round(window.usedPercent) });
  }
  if (window.remaining !== undefined && window.limit !== undefined) {
    return `${formatCount(window.remaining, locale)} / ${formatCount(window.limit, locale)}`;
  }
  if (window.used !== undefined && window.limit !== undefined) {
    return `${formatCount(window.used, locale)} / ${formatCount(window.limit, locale)}`;
  }
  return window.summary ?? null;
}

function QuotaCard({
  quota,
  cardKey,
  locale,
}: {
  readonly quota: MagpieQuotaEntry;
  readonly cardKey: string;
  readonly locale: string;
}) {
  const gt = useGT();
  const hasBalance = !isUnavailableBalance(quota.balance);
  const windowRows = withUniqueKeys(
    quota.windows,
    (window) => `${cardKey}:${window.label ?? window.summary ?? window.resetAt ?? "window"}`,
  );

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/60 px-3 py-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-medium text-foreground">{quota.name}</span>
          {quota.provider !== quota.name ? (
            <Badge variant="outline" size="sm">
              {quota.provider}
            </Badge>
          ) : null}
        </div>
        {hasBalance ? (
          <span className="shrink-0 text-sm font-semibold text-foreground tabular-nums">
            {quota.balance}
          </span>
        ) : (
          <span className="shrink-0 text-xs text-muted-foreground">
            <T>Balance unavailable</T>
          </span>
        )}
      </div>

      {windowRows.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border/40 pt-1.5">
          {windowRows.map(({ key, item: window }) => {
            const valueText = formatQuotaWindowValue(window, locale, gt);
            return (
              <div key={key} className="flex items-baseline justify-between gap-2 text-xs">
                <span className="truncate text-muted-foreground">
                  {window.label ?? gt("Window")}
                </span>
                {valueText !== null ? (
                  <span className="shrink-0 text-foreground tabular-nums">{valueText}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function formatEstimatedCost(
  estimatedCostUsd: number | undefined,
  calls: number,
  unpricedModels: readonly string[] | undefined,
  locale: string,
  gt: ReturnType<typeof useGT>,
): { readonly text: string; readonly muted: boolean } {
  if (estimatedCostUsd !== undefined) {
    return { text: formatUsd(estimatedCostUsd, locale), muted: false };
  }
  if (calls > 0 && (unpricedModels?.length ?? 0) > 0) {
    return { text: gt("Unpriced"), muted: true };
  }
  return { text: "-", muted: true };
}

function formatUnpricedModelList(models: readonly string[], gt: ReturnType<typeof useGT>): string {
  if (models.length <= 4) return models.join(", ");
  return gt("{models} (+{count} more)", {
    models: models.slice(0, 4).join(", "),
    count: models.length - 4,
  });
}

function SummaryMetric({
  label,
  value,
  loading,
  muted = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly loading: boolean;
  readonly muted?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "text-base font-medium tabular-nums",
          muted ? "text-muted-foreground" : "text-foreground",
          figureClass(loading),
        )}
      >
        {value}
      </dd>
    </div>
  );
}

export function MagpieLedgerSection({
  windowDays,
  environmentId,
  snapshot,
}: {
  readonly windowDays: MagpieWindowDaysInput;
  readonly environmentId?: EnvironmentId | null;
  readonly snapshot?: MagpieUsageSnapshot | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const [showAllTime, setShowAllTime] = useState(false);

  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const resolvedEnvironmentId = environmentId !== undefined ? environmentId : localEnvironmentId;
  const canReadDiagnostics = useEnvironmentScope(resolvedEnvironmentId, AuthDiagnosticsReadScope);

  const days = resolveMagpieDays(windowDays, showAllTime);
  const query = useEnvironmentQuery(
    snapshot !== undefined || resolvedEnvironmentId === null || !canReadDiagnostics
      ? null
      : serverEnvironment.magpieUsage({
          environmentId: resolvedEnvironmentId,
          input: { days },
        }),
    resolve,
  );

  const data = snapshot !== undefined ? snapshot : query.data;
  if (!data?.available) return null;

  const loading = snapshot === undefined && query.isPending;
  const rowFigures = figureClass(loading);
  const totalTokens = totalTokensOf(data.totals);
  const windowLabel =
    days === null
      ? gt("All time · {calls} calls · {tokens} tokens", {
          calls: formatCount(data.totals.calls, locale),
          tokens: formatTokens(totalTokens),
        })
      : windowDays === 1
        ? gt("Showing last 7 days · {calls} calls · {tokens} tokens", {
            calls: formatCount(data.totals.calls, locale),
            tokens: formatTokens(totalTokens),
          })
        : gt("Last {days} days · {calls} calls · {tokens} tokens", {
            days,
            calls: formatCount(data.totals.calls, locale),
            tokens: formatTokens(totalTokens),
          });
  const selectedWindowDays = windowDays === 1 ? 7 : windowDays;

  const computerPeak = data.computers.reduce(
    (peak, entry) => Math.max(peak, totalTokensOf(entry)),
    0,
  );
  const agentPeak = data.agents.reduce((peak, entry) => Math.max(peak, totalTokensOf(entry)), 0);
  const modelPeak = data.models.reduce((peak, entry) => Math.max(peak, totalTokensOf(entry)), 0);
  const quotaRows = withUniqueKeys(
    data.quotas,
    (quota) => `${quota.provider}:${quota.name}:${quota.readAt ?? ""}`,
  );
  const totalUnpricedModels = data.totals.unpricedModels ?? [];
  const totalCost = formatEstimatedCost(
    data.totals.estimatedCostUsd,
    data.totals.calls,
    totalUnpricedModels,
    locale,
    gt,
  );

  return (
    <section
      aria-busy={loading}
      className="flex flex-col gap-6 border-t border-border pt-6"
      data-magpie-ledger-section
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Magpie Multi-Device Ledger & Quotas</T>
          </h2>
          <p className={cn("text-xs text-muted-foreground tabular-nums", rowFigures)}>
            {windowLabel}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {selectedWindowDays !== null ? (
            <ToggleGroup
              aria-label={gt("Magpie ledger period")}
              variant="segmented"
              value={[showAllTime ? "all" : "window"]}
              onValueChange={(next) => {
                const value = next[0];
                if (value === "all") setShowAllTime(true);
                if (value === "window") setShowAllTime(false);
              }}
            >
              <Toggle value="window">{gt("{days} days", { days: selectedWindowDays })}</Toggle>
              <Toggle value="all">
                <T>All time</T>
              </Toggle>
            </ToggleGroup>
          ) : null}
          {snapshot === undefined ? (
            <Button
              onClick={query.refresh}
              aria-label={gt("Refresh Magpie ledger")}
              aria-busy={loading}
              disabled={loading}
              size="icon-sm"
              variant="ghost"
            >
              <RefreshIcon size="sm" refreshing={loading} />
            </Button>
          ) : null}
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 sm:grid-cols-3 md:grid-cols-6">
        <SummaryMetric
          loading={loading}
          label={gt("Calls")}
          value={formatCount(data.totals.calls, locale)}
        />
        <SummaryMetric
          loading={loading}
          label={gt("Input", { $context: "input tokens" })}
          value={formatTokens(data.totals.inputTokens)}
        />
        <SummaryMetric
          loading={loading}
          label={gt("Output", { $context: "output tokens" })}
          value={formatTokens(data.totals.outputTokens)}
        />
        <SummaryMetric
          loading={loading}
          label={gt("Cache read")}
          value={formatTokens(data.totals.cacheReadTokens)}
        />
        <SummaryMetric
          loading={loading}
          label={gt("Cache write")}
          value={formatTokens(data.totals.cacheWriteTokens)}
        />
        <SummaryMetric
          loading={loading}
          label={gt("Estimated cost")}
          value={totalCost.text}
          muted={totalCost.muted}
        />
      </dl>

      {totalUnpricedModels.length > 0 ? (
        <p className={cn("-mt-3 text-xs text-muted-foreground", rowFigures)}>
          {data.totals.estimatedCostUsd !== undefined
            ? gt("API estimate excludes unpriced models: {models}", {
                models: formatUnpricedModelList(totalUnpricedModels, gt),
              })
            : gt("No pricing rates available for: {models}", {
                models: formatUnpricedModelList(totalUnpricedModels, gt),
              })}
        </p>
      ) : null}

      <div className="flex flex-col gap-3">
        <h3 className="text-sm font-medium text-foreground">
          <T>Channel Balances</T>
        </h3>
        {quotaRows.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No channel quotas reported.</T>
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {quotaRows.map(({ key, item: quota }) => (
              <QuotaCard key={key} cardKey={key} quota={quota} locale={locale} />
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="text-sm font-medium text-foreground">
          <T>By Computer</T>
        </h3>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Computer</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Calls</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T>Input</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal sm:table-cell">
                <T>Output</T>
              </th>
              <th className="hidden py-2 pl-6 font-normal md:table-cell">
                <T>Cache</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Est. cost</T>
              </th>
              <th className="py-2 pr-2 pl-6 font-normal">
                <T>Tokens</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.computers.length === 0 ? (
              <tr>
                <td colSpan={8} className="py-4 text-center text-muted-foreground">
                  <T>No activity in this window.</T>
                </td>
              </tr>
            ) : (
              data.computers.map((computer, index) => {
                const entryTokens = totalTokensOf(computer);
                const hasBar = entryTokens > 0 && computerPeak > 0;
                const computerUnpriced = computer.unpricedModels ?? [];
                const computerCost = formatEstimatedCost(
                  computer.estimatedCostUsd,
                  computer.calls,
                  computerUnpriced,
                  locale,
                  gt,
                );
                return (
                  <tr
                    key={computer.computerId}
                    className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                  >
                    <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                    <td className="py-2.5 text-left whitespace-normal">
                      <span className="flex flex-wrap items-center gap-2 text-foreground">
                        <span>{computer.name}</span>
                        {computer.isLocal ? (
                          <Badge variant="secondary" size="sm">
                            <T>Local</T>
                          </Badge>
                        ) : null}
                      </span>
                      {hasBar ? (
                        <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                          <div
                            className="h-full rounded-full bg-foreground/75"
                            style={{ width: `max(0.5rem, ${(entryTokens / computerPeak) * 100}%)` }}
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className={cn("py-2.5 pl-6", rowFigures)}>
                      {formatCount(computer.calls, locale)}
                    </td>
                    <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                      {formatTokens(computer.inputTokens)}
                    </td>
                    <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                      {formatTokens(computer.outputTokens)}
                    </td>
                    <td className={cn("hidden py-2.5 pl-6 md:table-cell", rowFigures)}>
                      {formatTokens(cacheTokensOf(computer))}
                    </td>
                    <td
                      className={cn(
                        "py-2.5 pl-6",
                        computerCost.muted ? "text-muted-foreground" : "text-foreground",
                        rowFigures,
                      )}
                    >
                      {computerCost.text}
                    </td>
                    <td className={cn("py-2.5 pr-2 pl-6 text-foreground", rowFigures)}>
                      {formatTokens(entryTokens)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="text-sm font-medium text-foreground">
          <T>By Agent</T>
        </h3>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Agent</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Calls</T>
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
            {data.agents.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-4 text-center text-muted-foreground">
                  <T>No activity in this window.</T>
                </td>
              </tr>
            ) : (
              data.agents.map((entry, index) => {
                const entryTokens = totalTokensOf(entry);
                const share = totalTokens > 0 ? entryTokens / totalTokens : null;
                const hasBar = entryTokens > 0 && agentPeak > 0;
                return (
                  <tr
                    key={entry.agent}
                    className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                  >
                    <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                    <td className="py-2.5 text-left whitespace-normal">
                      <span className="block text-foreground">{entry.agent}</span>
                      {hasBar ? (
                        <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                          <div
                            className="h-full rounded-full bg-foreground/75"
                            style={{ width: `max(0.5rem, ${(entryTokens / agentPeak) * 100}%)` }}
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className={cn("py-2.5 pl-6", rowFigures)}>
                      {formatCount(entry.calls, locale)}
                    </td>
                    <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                      {share === null ? "" : formatPercent(share)}
                    </td>
                    <td className={cn("py-2.5 pr-2 pl-6 text-foreground", rowFigures)}>
                      {formatTokens(entryTokens)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="flex flex-col gap-3">
        <h3 className="text-sm font-medium text-foreground">
          <T>By Model</T>
        </h3>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-right text-xs text-muted-foreground">
              <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
              <th className="w-full py-2 text-left font-normal">
                <T>Model</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Calls</T>
              </th>
              <th className="py-2 pl-6 font-normal">
                <T>Est. cost</T>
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
            {data.models.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-4 text-center text-muted-foreground">
                  <T>No activity in this window.</T>
                </td>
              </tr>
            ) : (
              data.models.map((entry, index) => {
                const entryTokens = totalTokensOf(entry);
                const share = totalTokens > 0 ? entryTokens / totalTokens : null;
                const hasBar = entryTokens > 0 && modelPeak > 0;
                const modelCost = formatEstimatedCost(
                  entry.estimatedCostUsd,
                  entry.calls,
                  entry.unpricedModels,
                  locale,
                  gt,
                );
                return (
                  <tr
                    key={entry.model}
                    className="border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50"
                  >
                    <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                    <td className="py-2.5 text-left whitespace-normal">
                      <span className="flex flex-wrap items-center gap-2 text-foreground">
                        <span>{entry.model}</span>
                        {entry.provider !== undefined ? (
                          <Badge variant="outline" size="sm">
                            {entry.provider}
                          </Badge>
                        ) : null}
                      </span>
                      {hasBar ? (
                        <div aria-hidden className={cn("mt-1.5 h-0.5 max-w-48", rowFigures)}>
                          <div
                            className="h-full rounded-full bg-foreground/75"
                            style={{ width: `max(0.5rem, ${(entryTokens / modelPeak) * 100}%)` }}
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className={cn("py-2.5 pl-6", rowFigures)}>
                      {formatCount(entry.calls, locale)}
                    </td>
                    <td
                      className={cn(
                        "py-2.5 pl-6",
                        modelCost.muted ? "text-muted-foreground" : "text-foreground",
                        rowFigures,
                      )}
                    >
                      {modelCost.text}
                    </td>
                    <td className={cn("hidden py-2.5 pl-6 sm:table-cell", rowFigures)}>
                      {share === null ? "" : formatPercent(share)}
                    </td>
                    <td className={cn("py-2.5 pr-2 pl-6 text-foreground", rowFigures)}>
                      {formatTokens(entryTokens)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
