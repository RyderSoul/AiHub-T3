import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { MagpieQuotaWindow, MagpieUsageTotals } from "@t3tools/contracts/magpieUsage";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import type { MergedThroughput, ProjectTotals } from "@t3tools/shared/usageMerge";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";
import { PROVIDER_LABEL, useProviderColors } from "./usageProviders";

const NEGATIVE_BALANCE_SENTINELS = new Set(["$-1.00", "-$1.00", "-1", "-1.00"]);

type MagpieTokenBreakdown = Pick<
  MagpieUsageTotals,
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
>;

function magpieTotalTokens(totals: MagpieTokenBreakdown): number {
  return (
    totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  );
}

function compareMagpieEntries(
  left: MagpieTokenBreakdown & { readonly estimatedCostUsd?: number | undefined },
  right: MagpieTokenBreakdown & { readonly estimatedCostUsd?: number | undefined },
): number {
  const costDelta = (right.estimatedCostUsd ?? 0) - (left.estimatedCostUsd ?? 0);
  if (costDelta !== 0) return costDelta;
  return magpieTotalTokens(right) - magpieTotalTokens(left);
}

function buildQuotaWindowRows(
  quotaProvider: string,
  quotaName: string,
  windows: readonly MagpieQuotaWindow[],
  locale: string,
  gt: ReturnType<typeof useGT>,
): ReadonlyArray<{ readonly key: string; readonly label: string; readonly summary: string }> {
  const seen = new Map<string, number>();
  const rows: Array<{ readonly key: string; readonly label: string; readonly summary: string }> =
    [];
  for (const window of windows) {
    const summary = formatMagpieQuotaWindow(window, locale, gt);
    if (!summary) continue;
    const label = window.label ?? quotaProvider;
    const baseKey = `${quotaProvider}:${quotaName}:${label}:${window.resetAt ?? ""}:${summary}`;
    const count = seen.get(baseKey) ?? 0;
    seen.set(baseKey, count + 1);
    rows.push({
      key: count === 0 ? baseKey : `${baseKey}#${count}`,
      label,
      summary,
    });
  }
  return rows;
}

function formatMagpieQuotaWindow(
  window: MagpieQuotaWindow,
  locale: string,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (window.remainingPercent !== undefined) {
    return gt`${{ percent: Math.round(window.remainingPercent) }}% left`;
  }
  if (window.usedPercent !== undefined) {
    return gt`${{ percent: Math.round(window.usedPercent) }}% used`;
  }
  if (window.remaining !== undefined && window.limit !== undefined) {
    return `${formatCount(window.remaining, locale)} / ${formatCount(window.limit, locale)}`;
  }
  if (window.used !== undefined && window.limit !== undefined) {
    return `${formatCount(window.used, locale)} / ${formatCount(window.limit, locale)}`;
  }
  return window.summary ?? null;
}

export function UsageProjectsSection(props: {
  readonly projects: readonly ProjectTotals[];
  readonly metric: "cost" | "tokens";
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  if (props.projects.length === 0) return null;

  // Hermes lacks toSorted.
  const sorted = [...props.projects].sort((left, right) => {
    const primary =
      props.metric === "tokens"
        ? right.totalTokens - left.totalTokens
        : right.costUsd - left.costUsd;
    if (primary !== 0) return primary;
    const secondary = right.totalTokens - left.totalTokens;
    if (secondary !== 0) return secondary;
    return String(left.key).localeCompare(String(right.key));
  });
  const environmentIds = new Set(
    sorted.flatMap((project) => (project.kind === "project" ? [project.environmentId] : [])),
  );
  const showEnvironmentLabel = environmentIds.size > 1;

  return (
    <SettingsSection title={gt`By project`}>
      {sorted.map((project, index) => {
        const title =
          project.kind === "project"
            ? showEnvironmentLabel
              ? `${project.title} (${project.environmentLabel})`
              : project.title
            : project.kind === "unlinked"
              ? gt`Outside AiHub-T3 threads`
              : gt`Not reported by this server`;
        const allUnpriced = project.records > 0 && project.unpricedRecords === project.records;
        const share =
          props.metric === "tokens" ? project.tokenShare : allUnpriced ? null : project.costShare;
        return (
          <View
            key={String(project.key)}
            className={cn("gap-1.5 p-4", index > 0 && "border-t border-border-subtle")}
          >
            <View className="flex-row items-baseline justify-between gap-3">
              <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
                {title}
              </Text>
              <Text className="text-base tabular-nums text-foreground">
                {props.metric === "tokens"
                  ? formatTokens(project.totalTokens, locale)
                  : allUnpriced
                    ? gt({ context: "model with no known price" })`Unpriced`
                    : formatUsd(project.costUsd, locale)}
              </Text>
            </View>
            {share !== null && share > 0 ? (
              <View className="h-1 flex-row overflow-hidden rounded-full bg-subtle">
                <View className="h-full rounded-full bg-primary" style={{ flex: share }} />
                <View style={{ flex: Math.max(0, 1 - share) }} />
              </View>
            ) : null}
            <Text className="text-xs text-foreground-muted tabular-nums">
              {props.metric === "tokens"
                ? gt`${{ share: share !== null ? formatPercent(share, undefined, locale) : "-" }} · ${{ cost: allUnpriced ? gt`Unpriced` : formatUsd(project.costUsd, locale) }} · ${{ records: formatCount(project.records, locale) }}`
                : gt`${{ share: share !== null ? formatPercent(share, undefined, locale) : "-" }} · ${{ tokens: formatTokens(project.totalTokens, locale) }} · ${{ records: formatCount(project.records, locale) }}`}
            </Text>
          </View>
        );
      })}
    </SettingsSection>
  );
}

export function UsageThroughputSection(props: { readonly throughput: MergedThroughput }) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const colors = useProviderColors();
  const { throughput } = props;
  if (throughput.byProvider.length === 0 && throughput.byModel.length === 0) {
    return null;
  }

  const sortedProviders = [...throughput.byProvider].sort(
    (left, right) =>
      right.outputTokens - left.outputTokens ||
      (right.tokensPerSecond ?? -1) - (left.tokensPerSecond ?? -1),
  );
  const sortedModels = [...throughput.byModel].sort(
    (left, right) =>
      right.outputTokens - left.outputTokens ||
      (right.tokensPerSecond ?? -1) - (left.tokensPerSecond ?? -1),
  );

  return (
    <SettingsSection title={gt`Output throughput`}>
      <View className="gap-1 p-4">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text className="text-sm text-foreground-muted">
            <T>Overall average</T>
          </Text>
          <Text className="text-lg font-t3-medium tabular-nums text-foreground">
            {throughput.total.tokensPerSecond !== null
              ? gt`${{ rate: throughput.total.tokensPerSecond.toFixed(1) }} tok/s`
              : "-"}
          </Text>
        </View>
        <Text className="text-xs text-foreground-tertiary">
          <T>Measured across completed turns using output tokens over model generation time.</T>
        </Text>
      </View>

      {sortedProviders.length > 0 ? (
        <View className="border-t border-border-subtle px-4 py-3">
          <View className="flex-row flex-wrap gap-2">
            {sortedProviders.map((entry) => (
              <View
                key={entry.provider}
                className="min-w-[46%] flex-1 gap-0.5 rounded-xl bg-subtle/60 px-3 py-2"
              >
                <View className="flex-row items-center justify-between gap-2">
                  <View className="flex-row items-center gap-1.5">
                    <View
                      className="size-2 rounded-full"
                      style={{ backgroundColor: colors[entry.provider] }}
                    />
                    <Text className="text-xs font-t3-medium text-foreground" numberOfLines={1}>
                      {PROVIDER_LABEL[entry.provider]}
                    </Text>
                  </View>
                  <Text className="text-xs font-t3-bold tabular-nums text-foreground">
                    {entry.tokensPerSecond !== null
                      ? gt`${{ rate: entry.tokensPerSecond.toFixed(1) }} tok/s`
                      : "-"}
                  </Text>
                </View>
                <Text className="text-[11px] tabular-nums text-foreground-muted">
                  {gt`${{ tokens: formatTokens(entry.outputTokens, locale) }} · ${plural(
                    { turns: entry.turns },
                    {
                      one: part`${{ count: formatCount(entry.turns, locale) }} turn`,
                      other: part`${{ count: formatCount(entry.turns, locale) }} turns`,
                    },
                  )}`}
                </Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {sortedModels.map((entry) => (
        <View
          key={`${entry.provider}:${entry.model}`}
          className="flex-row items-center gap-3 border-t border-border-subtle p-4"
        >
          <View
            className="size-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: colors[entry.provider] }}
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-base text-foreground" numberOfLines={1}>
              {entry.model}
            </Text>
            <Text className="text-xs tabular-nums text-foreground-muted">
              {gt`${{ tokens: formatTokens(entry.outputTokens, locale) }} output · ${{ duration: formatDuration(entry.modelMs, messages) }} · ${{ turns: formatCount(entry.turns, locale) }}`}
            </Text>
          </View>
          <Text className="text-sm font-t3-medium tabular-nums text-foreground">
            {entry.tokensPerSecond !== null
              ? gt`${{ rate: entry.tokensPerSecond.toFixed(1) }} tok/s`
              : "-"}
          </Text>
        </View>
      ))}
    </SettingsSection>
  );
}

export function MagpieLedgerSection(props: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly windowDays: number;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const canRead = useEnvironmentScope(props.environmentId, AuthDiagnosticsReadScope);
  const days: 7 | 30 | 90 = props.windowDays <= 7 ? 7 : props.windowDays <= 30 ? 30 : 90;
  const query = useEnvironmentQuery(
    props.environmentId !== null && canRead
      ? serverEnvironment.magpieUsage({
          environmentId: props.environmentId,
          input: { days },
        })
      : null,
  );

  if (props.environmentId === null || !canRead) return null;
  if (query.isPending && !query.data) {
    return (
      <SettingsSection title={gt`Magpie multi-device ledger`}>
        <View className="flex-row items-center gap-3 p-4">
          <AppActivityIndicator size="small" />
          <Text className="text-sm text-foreground-muted">
            <T>Loading Magpie usage…</T>
          </Text>
        </View>
      </SettingsSection>
    );
  }
  const snapshot = query.data;
  if (!snapshot || !snapshot.available) return null;

  const totalTokens = magpieTotalTokens(snapshot.totals);
  const computers = [...snapshot.computers].sort(compareMagpieEntries);
  const models = [...snapshot.models].sort(compareMagpieEntries).slice(0, 8);

  return (
    <SettingsSection
      title={
        props.environmentLabel
          ? gt`Magpie ledger · ${{ environment: props.environmentLabel }}`
          : gt`Magpie multi-device ledger`
      }
    >
      <View className="gap-1 p-4">
        <View className="flex-row items-baseline justify-between gap-3">
          <Text className="text-sm text-foreground-muted">
            <T>
              Past <Var>{days}</Var> days
            </T>
          </Text>
          <Text className="text-xl font-t3-bold tabular-nums text-foreground">
            {snapshot.totals.estimatedCostUsd !== undefined
              ? formatUsd(snapshot.totals.estimatedCostUsd, locale)
              : formatTokens(totalTokens, locale)}
          </Text>
        </View>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {gt`${{ tokens: formatTokens(totalTokens, locale) }} tokens · ${{ calls: formatCount(snapshot.totals.calls, locale) }} calls`}
        </Text>
      </View>

      {computers.length > 0 ? (
        <View className="border-t border-border-subtle px-4 py-3 gap-2">
          <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
            <T>Devices</T>
          </Text>
          {computers.map((computer) => (
            <View
              key={computer.computerId}
              className="flex-row items-baseline justify-between gap-3"
            >
              <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                {computer.name}
              </Text>
              <Text className="text-xs tabular-nums text-foreground-muted">
                {computer.estimatedCostUsd !== undefined
                  ? `${formatUsd(computer.estimatedCostUsd, locale)} · ${formatTokens(magpieTotalTokens(computer), locale)}`
                  : formatTokens(magpieTotalTokens(computer), locale)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {models.length > 0 ? (
        <View className="border-t border-border-subtle px-4 py-3 gap-2">
          <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
            <T>Top models</T>
          </Text>
          {models.map((entry) => (
            <View
              key={`${entry.provider ?? ""}:${entry.model}`}
              className="flex-row items-baseline justify-between gap-3"
            >
              <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                {entry.model}
              </Text>
              <Text className="text-xs tabular-nums text-foreground-muted">
                {entry.estimatedCostUsd !== undefined
                  ? `${formatUsd(entry.estimatedCostUsd, locale)} · ${formatTokens(magpieTotalTokens(entry), locale)}`
                  : formatTokens(magpieTotalTokens(entry), locale)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {snapshot.quotas.length > 0 ? (
        <View className="border-t border-border-subtle px-4 py-3 gap-2">
          <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
            <T>Magpie quotas</T>
          </Text>
          {snapshot.quotas.map((quota) => {
            const hasBalance =
              quota.balance !== null &&
              quota.balance.trim().length > 0 &&
              !NEGATIVE_BALANCE_SENTINELS.has(quota.balance.trim());
            return (
              <View key={`${quota.provider}:${quota.name}`} className="gap-0.5">
                <View className="flex-row items-baseline justify-between gap-3">
                  <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
                    {quota.name}
                  </Text>
                  {hasBalance ? (
                    <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                      {quota.balance}
                    </Text>
                  ) : null}
                </View>
                {buildQuotaWindowRows(quota.provider, quota.name, quota.windows, locale, gt).map(
                  (row) => (
                    <View key={row.key} className="flex-row items-baseline justify-between gap-2">
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {row.label}
                      </Text>
                      <Text className="text-xs tabular-nums text-foreground-muted">
                        {row.summary}
                      </Text>
                    </View>
                  ),
                )}
              </View>
            );
          })}
        </View>
      ) : null}
    </SettingsSection>
  );
}
