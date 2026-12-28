import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerConfig as T3ServerConfig } from "@t3tools/contracts/server";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import {
  computeMobileTurnThroughputReading,
  deriveMobileContextCapsule,
  deriveMobileQuotaCapsule,
  deriveMobileTurnThroughput,
  type TelemetryTone,
} from "./ThreadTelemetryCapsules.logic";

function tonePillClass(tone: TelemetryTone): string {
  if (tone === "error") return "border-danger-border bg-danger";
  if (tone === "warning") return "border-warning-border bg-warning";
  return "border-border-subtle bg-grouped-card/90";
}

function toneTextClass(tone: TelemetryTone): string {
  if (tone === "error") return "text-danger-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return "text-foreground-muted";
}

function formatRate(rate: number): string {
  return rate >= 100 ? `${Math.round(rate)}` : rate.toFixed(1);
}

export function ThreadTelemetryCapsules(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly serverConfig: T3ServerConfig | null;
  readonly contentMaxWidth?: number | undefined;
  readonly onOpenUsageLimits: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const structure = useQuietThreadStructure({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const nowMinute = useNowMinuteMs();
  const [contextExpanded, setContextExpanded] = useState(false);

  const projection = structure?.projection ?? null;
  const context = deriveMobileContextCapsule(projection);
  const quota = deriveMobileQuotaCapsule({
    providerInstanceId: props.modelSelection.instanceId,
    model: props.modelSelection.model,
    providers: props.serverConfig?.providers ?? [],
    now: nowMinute,
  });
  const throughput = deriveMobileTurnThroughput(projection);

  const [tickNow, setTickNow] = useState(() => Date.now());
  const isRunning = throughput?.running === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks elapsed turn timer once per second only while a turn is actively running
  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => setTickNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const reading = throughput
    ? computeMobileTurnThroughputReading(
        throughput,
        isRunning ? Math.max(tickNow, nowMinute) : nowMinute,
      )
    : null;
  const showThroughput =
    throughput !== null &&
    reading !== null &&
    (throughput.running || reading.rate !== null || reading.elapsedMs >= 1_000);

  if (quota === null && context === null && !showThroughput) {
    return null;
  }

  return (
    <View
      className="self-center px-3 pb-1"
      style={{ width: "100%", maxWidth: props.contentMaxWidth }}
    >
      {contextExpanded && context !== null ? (
        <View className="mb-1.5 gap-2 rounded-2xl border border-border-subtle bg-grouped-card px-3.5 py-3">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
              <T>Context & session</T>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Close context details`}
              hitSlop={10}
              onPress={() => setContextExpanded(false)}
              className="active:opacity-60"
            >
              <SymbolView
                name="xmark"
                size={12}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
              />
            </Pressable>
          </View>
          <View className="flex-row flex-wrap gap-x-4 gap-y-1.5">
            <View>
              <Text className="text-[11px] text-foreground-tertiary">
                <T>Used</T>
              </Text>
              <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                {context.maxTokens !== null
                  ? `${formatTokens(context.usedTokens, locale)} / ${formatTokens(context.maxTokens, locale)}`
                  : formatTokens(context.usedTokens, locale)}
              </Text>
            </View>
            {context.remainingTokens !== null ? (
              <View>
                <Text className="text-[11px] text-foreground-tertiary">
                  <T>Remaining</T>
                </Text>
                <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                  {formatTokens(context.remainingTokens, locale)}
                </Text>
              </View>
            ) : null}
            {context.cacheHitPercent !== null ? (
              <View>
                <Text className="text-[11px] text-foreground-tertiary">
                  <T>Cache hit</T>
                </Text>
                <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                  {context.cacheHitPercent}%
                </Text>
              </View>
            ) : null}
            {context.outputTokens !== null ? (
              <View>
                <Text className="text-[11px] text-foreground-tertiary">
                  <T>Output</T>
                </Text>
                <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                  {formatTokens(context.outputTokens, locale)}
                </Text>
              </View>
            ) : null}
            {context.runCount > 0 ? (
              <View>
                <Text className="text-[11px] text-foreground-tertiary">
                  <T>Turns</T>
                </Text>
                <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                  {context.completedRounds}/{context.runCount}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : null}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="flex-row items-center gap-1.5"
      >
        {quota !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Subscription quota ${{ remaining: quota.primary.remainingPercent }}% left`}
            onPress={props.onOpenUsageLimits}
            className={cn(
              "flex-row items-center gap-1 rounded-full border px-2.5 py-1 active:opacity-70",
              tonePillClass(quota.tone),
            )}
          >
            <SymbolView
              name="bolt.circle"
              size={11}
              tintColorClassName={
                quota.tone === "error"
                  ? "accent-danger-foreground"
                  : quota.tone === "warning"
                    ? "accent-warning-foreground"
                    : "accent-icon-muted"
              }
              type="monochrome"
            />
            <Text
              className={cn("text-[11px] font-t3-medium tabular-nums", toneTextClass(quota.tone))}
            >
              <T>
                <Var>{quota.primary.remainingPercent}</Var>%
              </T>
            </Text>
          </Pressable>
        ) : null}

        {context !== null ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              context.percentage !== null
                ? gt`Context window ${{ percent: context.percentage }}% used`
                : gt`Context window ${{ tokens: formatTokens(context.usedTokens, locale) }} tokens`
            }
            onPress={() => setContextExpanded((open) => !open)}
            className={cn(
              "flex-row items-center gap-1 rounded-full border px-2.5 py-1 active:opacity-70",
              tonePillClass(context.tone),
            )}
          >
            <Text
              className={cn("text-[11px] font-t3-medium tabular-nums", toneTextClass(context.tone))}
            >
              {context.percentage !== null
                ? `${context.percentage}% · ${formatTokens(context.usedTokens, locale)}`
                : formatTokens(context.usedTokens, locale)}
            </Text>
            {context.cacheHitPercent !== null && context.cacheHitPercent > 0 ? (
              <Text className="text-[11px] tabular-nums text-foreground-tertiary">
                · {context.cacheHitPercent}%
              </Text>
            ) : null}
          </Pressable>
        ) : null}

        {showThroughput && throughput && reading ? (
          <View className="flex-row items-center gap-1 rounded-full border border-border-subtle bg-grouped-card/90 px-2.5 py-1">
            <Text className="text-[11px] tabular-nums text-foreground-muted">
              {reading.rate !== null
                ? gt`${{ rate: formatRate(reading.rate) }} tok/s`
                : messages(throughput.phase)}
            </Text>
            {reading.elapsedMs >= 1_000 ? (
              <Text className="text-[11px] tabular-nums text-foreground-tertiary">
                · {formatDuration(reading.elapsedMs, messages)}
              </Text>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
