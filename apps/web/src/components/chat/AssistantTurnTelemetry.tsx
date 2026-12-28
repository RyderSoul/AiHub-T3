import {
  formatTurnModelLabel,
  formatTurnThroughputRate,
  type AssistantTurnTelemetry,
} from "@t3tools/client-runtime/state/turn-telemetry";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useLocale, useMessages } from "gt-react";
import { memo } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useAssistantTurnTelemetry } from "../../state/v2ItemSupport";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function AssistantTurnTelemetryDetails({
  telemetry,
}: {
  readonly telemetry: AssistantTurnTelemetry;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const modelText = formatTurnModelLabel(telemetry);

  const hasTimingBreakdown =
    telemetry.durationMs !== null &&
    telemetry.durationMs > 0 &&
    telemetry.toolMs !== null &&
    telemetry.toolMs > 0 &&
    telemetry.modelMs !== null &&
    telemetry.modelMs > 0;

  return (
    <div className="space-y-1 py-0.5 text-2xs tabular-nums" data-assistant-turn-telemetry-tooltip>
      {modelText !== null ? <div className="font-medium text-foreground">{modelText}</div> : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-muted-foreground">
        {telemetry.inputTokens !== null ? (
          <>
            <dt>{gt({ context: "input tokens" })`Input`}</dt>
            <dd className="text-right text-foreground">
              {telemetry.inputTokens.toLocaleString(locale)}
            </dd>
          </>
        ) : null}
        {telemetry.outputTokens !== null ? (
          <>
            <dt>{gt`Output`}</dt>
            <dd className="text-right text-foreground">
              {telemetry.outputTokens.toLocaleString(locale)}
            </dd>
          </>
        ) : null}
        {telemetry.cachedInputTokens !== null && telemetry.cachedInputTokens > 0 ? (
          <>
            <dt>{gt`Cached input`}</dt>
            <dd className="text-right text-foreground">
              {telemetry.cacheHitPercent !== null
                ? `${telemetry.cachedInputTokens.toLocaleString(locale)} (${telemetry.cacheHitPercent}%)`
                : telemetry.cachedInputTokens.toLocaleString(locale)}
            </dd>
          </>
        ) : null}
        {telemetry.cacheCreationTokens !== null && telemetry.cacheCreationTokens > 0 ? (
          <>
            <dt>{gt`Cache creation`}</dt>
            <dd className="text-right text-foreground">
              {telemetry.cacheCreationTokens.toLocaleString(locale)}
            </dd>
          </>
        ) : null}
        {telemetry.reasoningTokens !== null && telemetry.reasoningTokens > 0 ? (
          <>
            <dt>{gt`Reasoning`}</dt>
            <dd className="text-right text-foreground">
              {telemetry.reasoningTokens.toLocaleString(locale)}
            </dd>
          </>
        ) : null}
        {telemetry.outputRate !== null ? (
          <>
            <dt>{gt({ context: "token generation throughput rate" })`Speed`}</dt>
            <dd className="text-right text-foreground">
              {gt`${{ rate: formatTurnThroughputRate(telemetry.outputRate) }} tok/s`}
            </dd>
          </>
        ) : null}
        {telemetry.durationMs !== null && telemetry.durationMs > 0 ? (
          <>
            <dt>{gt`Duration`}</dt>
            <dd className="text-right text-foreground">
              {hasTimingBreakdown
                ? gt`${{ total: formatDuration(telemetry.durationMs, m) }} (model ${{ model: formatDuration(telemetry.modelMs!, m) }})`
                : formatDuration(telemetry.durationMs, m)}
            </dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}

export const AssistantTurnTelemetryView = memo(function AssistantTurnTelemetryView({
  telemetry,
  showThroughput = true,
}: {
  readonly telemetry: AssistantTurnTelemetry;
  readonly showThroughput?: boolean | undefined;
}) {
  const gt = useGT();
  const modelText = formatTurnModelLabel(telemetry);
  const rateText =
    showThroughput && telemetry.outputRate !== null
      ? gt`${{ rate: formatTurnThroughputRate(telemetry.outputRate) }} tok/s`
      : null;

  if (modelText === null && rateText === null) return null;

  const hasDetails =
    telemetry.inputTokens !== null ||
    telemetry.outputTokens !== null ||
    (telemetry.cachedInputTokens !== null && telemetry.cachedInputTokens > 0) ||
    (telemetry.cacheCreationTokens !== null && telemetry.cacheCreationTokens > 0) ||
    (telemetry.reasoningTokens !== null && telemetry.reasoningTokens > 0) ||
    telemetry.outputRate !== null ||
    (telemetry.durationMs !== null && telemetry.durationMs > 0);

  const inlineSummary = (
    <span
      tabIndex={hasDetails ? 0 : undefined}
      data-assistant-turn-telemetry
      className={cn(
        "ml-auto inline-flex min-w-0 max-w-full items-center gap-1.5 text-2xs tabular-nums text-muted-foreground/75 transition-colors duration-150",
        "group-hover/assistant:text-muted-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-none",
        hasDetails && "cursor-default",
      )}
    >
      {modelText !== null ? <span className="truncate">{modelText}</span> : null}
      {modelText !== null && rateText !== null ? (
        <span className="hidden shrink-0 text-muted-foreground/45 sm:inline" aria-hidden>
          ·
        </span>
      ) : null}
      {rateText !== null ? (
        <span className={cn("shrink-0", modelText !== null && "hidden sm:inline")}>{rateText}</span>
      ) : null}
    </span>
  );

  if (!hasDetails) return inlineSummary;

  return (
    <SharedTooltipTrigger
      render={inlineSummary}
      align="end"
      side="top"
      label={<AssistantTurnTelemetryDetails telemetry={telemetry} />}
    />
  );
});

export const AssistantTurnTelemetrySummary = memo(function AssistantTurnTelemetrySummary({
  environmentId,
  sourceThreadId,
  sourceItemId,
}: {
  readonly environmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}) {
  const telemetry = useAssistantTurnTelemetry({
    environmentId,
    sourceThreadId,
    sourceItemId,
  });
  const turnThroughputEnabled = useClientSettings((settings) => settings.turnThroughputEnabled);
  if (telemetry === null) return null;
  return (
    <AssistantTurnTelemetryView telemetry={telemetry} showThroughput={turnThroughputEnabled} />
  );
});
