import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { Minimize2Icon } from "lucide-react";
import { memo, useState } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import {
  type ComposerContextCapsuleState,
  type ComposerContextProjection,
  type ComposerContextTone,
  formatCompactTokenCount,
  formatSessionCost,
  selectComposerContextCapsule,
} from "./ComposerContextCapsule.logic";
import { useVisibleTurnClock } from "./TurnThroughputStatus";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const DUAL_OUTER_RADIUS = 7;
const DUAL_OUTER_CIRCUMFERENCE = 2 * Math.PI * DUAL_OUTER_RADIUS;
const DUAL_INNER_RADIUS = 3.8;
const DUAL_INNER_CIRCUMFERENCE = 2 * Math.PI * DUAL_INNER_RADIUS;

const ACTIVE_RUN_STATUS_LABELS: Readonly<Partial<Record<OrchestrationV2RunStatus, string>>> = {
  preparing: msg("Preparing"),
  starting: msg("Connecting"),
  queued: msg("Queued"),
  waiting: msg("Waiting"),
};
const IN_PROGRESS_STATUS_LABEL = msg("In progress");

export interface ComposerContextCapsuleProps {
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly projection: ComposerContextProjection | null;
  readonly reportsContextWindow: boolean;
  readonly disconnected?: boolean | undefined;
  readonly compactAvailable?: boolean | undefined;
  readonly compactDisabled?: boolean | undefined;
  readonly onCompactContext?: (() => void) | undefined;
  readonly popoverSide?: "top" | "bottom" | undefined;
  readonly popoverAlign?: "start" | "center" | "end" | undefined;
}

function toneBarClass(tone: ComposerContextTone): string {
  if (tone === "error") return "bg-error";
  if (tone === "warning") return "bg-warning";
  return "bg-foreground/80";
}

function toneTextClass(tone: ComposerContextTone): string | undefined {
  if (tone === "error") return "text-error-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return undefined;
}

function contextRingToneClass(tone: ComposerContextTone): string {
  if (tone === "error") return "text-error-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return "text-muted-foreground";
}

function visualRingPercentage(percentage: number | null): number {
  return percentage === null || percentage <= 0 ? 0 : Math.min(100, Math.max(4, percentage));
}

function ContextProgressRing({
  percentage,
  tone,
}: {
  readonly percentage: number | null;
  readonly tone: ComposerContextTone;
}) {
  const visualPercentage = visualRingPercentage(percentage);
  const dashOffset = RING_CIRCUMFERENCE * (1 - visualPercentage / 100);

  return (
    <svg
      viewBox="0 0 16 16"
      className={cn("size-4 shrink-0 -rotate-90", contextRingToneClass(tone))}
      data-context-ring="single"
      aria-hidden
    >
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.22}
        strokeWidth="2"
      />
      {visualPercentage > 0 ? (
        <circle
          cx="8"
          cy="8"
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
        />
      ) : null}
    </svg>
  );
}

function ContextConcentricRing({
  percentage,
  tone,
  cacheHitPercent,
}: {
  readonly percentage: number | null;
  readonly tone: ComposerContextTone;
  readonly cacheHitPercent: number;
}) {
  const outerVisual = visualRingPercentage(percentage);
  const innerVisual = visualRingPercentage(cacheHitPercent);
  const outerDashOffset = DUAL_OUTER_CIRCUMFERENCE * (1 - outerVisual / 100);
  const innerDashOffset = DUAL_INNER_CIRCUMFERENCE * (1 - innerVisual / 100);

  return (
    <svg
      viewBox="0 0 18 18"
      className="size-4 shrink-0 -rotate-90"
      data-context-ring="dual"
      aria-hidden
    >
      <g className={contextRingToneClass(tone)} data-context-ring-layer="outer">
        <circle
          cx="9"
          cy="9"
          r={DUAL_OUTER_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.22}
          strokeWidth="2"
        />
        {outerVisual > 0 ? (
          <circle
            cx="9"
            cy="9"
            r={DUAL_OUTER_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={DUAL_OUTER_CIRCUMFERENCE}
            strokeDashoffset={outerDashOffset}
          />
        ) : null}
      </g>
      <g className="text-success" data-context-ring-layer="inner">
        <circle
          cx="9"
          cy="9"
          r={DUAL_INNER_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeOpacity={0.22}
          strokeWidth="2"
        />
        {innerVisual > 0 ? (
          <circle
            cx="9"
            cy="9"
            r={DUAL_INNER_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={DUAL_INNER_CIRCUMFERENCE}
            strokeDashoffset={innerDashOffset}
          />
        ) : null}
      </g>
    </svg>
  );
}

export const ComposerContextCapsuleDetails = memo(function ComposerContextCapsuleDetails({
  state,
  disconnected = false,
  now,
  compactAvailable = false,
  compactDisabled = true,
  onCompactContext,
  onRequestClose,
}: {
  readonly state: ComposerContextCapsuleState;
  readonly disconnected?: boolean | undefined;
  readonly now?: number | undefined;
  readonly compactAvailable?: boolean | undefined;
  readonly compactDisabled?: boolean | undefined;
  readonly onCompactContext?: (() => void) | undefined;
  readonly onRequestClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const m = useMessages();
  const localNow = useVisibleTurnClock(
    now === undefined && state.session?.current != null && !disconnected,
  );
  const effectiveNow = now ?? localNow;

  const headerValue =
    state.kind === "idle"
      ? gt`0%`
      : state.percentage !== null
        ? gt`${{ percent: state.percentage }}%`
        : formatContextWindowTokens(state.usedTokens, formattingLocale);
  const fillWidth =
    state.kind === "active" && state.rawPercentage !== null
      ? state.rawPercentage > 0
        ? `max(${state.rawPercentage}%, 4px)`
        : "0%"
      : "0%";

  const promptCacheExpiresAtMs =
    state.kind === "active" && state.promptCacheExpiresAt !== null
      ? Date.parse(state.promptCacheExpiresAt)
      : Number.NaN;
  const promptCacheRemainingMs = Number.isFinite(promptCacheExpiresAtMs)
    ? promptCacheExpiresAtMs - effectiveNow
    : Number.NaN;

  const session = state.session;
  const showSessionOverview = session !== null && (session.runCount > 0 || session.timedTurns > 0);
  const showSessionTokens = session !== null && session.usageReported;
  const activeStatusLabel =
    session?.current != null
      ? disconnected
        ? gt`Disconnected`
        : m(ACTIVE_RUN_STATUS_LABELS[session.current.status] ?? IN_PROGRESS_STATUS_LABEL)
      : null;
  const displayRounds =
    session !== null
      ? session.current !== null
        ? session.completedRounds + 1
        : session.completedRounds
      : 0;
  const costText =
    state.kind === "active" && state.cost !== null ? formatSessionCost(state.cost, locale) : null;
  const hasSessionBreakdown =
    session !== null &&
    (session.inputTokens !== null ||
      session.outputTokens !== null ||
      (session.cacheCreationTokens !== null && session.cacheCreationTokens > 0) ||
      (session.reasoningTokens !== null && session.reasoningTokens > 0) ||
      (session.otherTokens !== null && session.otherTokens > 0) ||
      costText !== null);

  return (
    <section
      className="space-y-3 text-xs text-muted-foreground"
      data-composer-context-popover
      aria-label={gt`Context window`}
    >
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">{gt`Context window`}</span>
          <span
            className={cn(
              "font-medium tabular-nums",
              state.kind === "active" && state.tone === "error" && "text-error-foreground",
              state.kind === "active" && state.tone === "warning" && "text-warning-foreground",
              state.kind === "active" && state.tone === null && "text-foreground/85",
            )}
          >
            {headerValue}
          </span>
        </div>

        <div className="relative h-1.5 w-full rounded-full bg-muted-foreground/20">
          {state.kind === "active" && state.rawPercentage !== null && state.rawPercentage > 0 ? (
            <div
              className={cn("h-full rounded-full transition-[width]", toneBarClass(state.tone))}
              style={{ width: fillWidth }}
            />
          ) : null}
          {state.kind === "active" && state.thresholdPercentage !== null ? (
            <span
              aria-hidden
              className="absolute -top-0.5 h-2.5 w-px -translate-x-1/2 bg-foreground/75"
              style={{ left: `clamp(0.5px, ${state.thresholdPercentage}%, calc(100% - 0.5px))` }}
            />
          ) : null}
        </div>

        {state.kind === "idle" ? (
          <p>{gt`No context usage reported yet.`}</p>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 tabular-nums">
              <span>
                {state.maxTokens !== null
                  ? gt`${{ used: state.usedTokens.toLocaleString(locale) }} of ${{ max: state.maxTokens.toLocaleString(locale) }} tokens`
                  : gt`${{ used: state.usedTokens.toLocaleString(locale) }} tokens used`}
              </span>
              {state.remainingTokens !== null ? (
                <span>
                  {gt`${{ remaining: formatContextWindowTokens(state.remainingTokens, formattingLocale) }} left`}
                </span>
              ) : null}
            </div>
            {state.autoCompactThreshold !== null ? (
              <p className="text-2xs text-muted-foreground/90">
                {formatContextWindowCompactionMessage(state.autoCompactThreshold, m, locale)}
                {state.modelMaxTokens !== undefined
                  ? ` · ${gt`Model window ${{ max: formatContextWindowTokens(state.modelMaxTokens, formattingLocale) }}`}`
                  : null}
              </p>
            ) : null}
            {promptCacheRemainingMs > 0 ? (
              <p className="text-2xs text-muted-foreground/90 tabular-nums">
                {gt`Prompt cache expires in ${{ duration: formatDuration(promptCacheRemainingMs, m) }}`}
              </p>
            ) : null}
          </div>
        )}
      </div>

      {showSessionOverview ? (
        <div className="space-y-2 border-t border-border/60 pt-2.5" data-composer-session-overview>
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground/85">{gt`Session overview`}</span>
            {activeStatusLabel !== null ? (
              <Badge size="sm" variant={disconnected ? "warning" : "info"}>
                <span className="tabular-nums">{activeStatusLabel}</span>
              </Badge>
            ) : session.totalDurationMs > 0 ? (
              <span className="text-2xs tabular-nums text-muted-foreground">
                {formatDuration(session.totalDurationMs, m)}
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-md bg-muted/40 px-2.5 py-1.5">
              <div className="text-2xs text-muted-foreground">{gt`Rounds & steps`}</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {gt`${plural(
                  { count: displayRounds },
                  {
                    one: part`${{ count: displayRounds }} round`,
                    other: part`${{ count: displayRounds }} rounds`,
                  },
                )}`}
              </div>
              <div className="text-2xs text-muted-foreground tabular-nums">
                {gt`${plural(
                  { count: session.steps },
                  {
                    one: part`${{ count: session.steps }} step`,
                    other: part`${{ count: session.steps }} steps`,
                  },
                )}`}
              </div>
            </div>

            <div className="rounded-md bg-muted/40 px-2.5 py-1.5">
              <div className="text-2xs text-muted-foreground">{gt`Average rate`}</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {session.outputRate !== null
                  ? gt`${{ rate: session.outputRate.toFixed(1) }} tok/s`
                  : gt`Not reported`}
              </div>
              {session.firstResponseMs !== null ? (
                <div className="text-2xs text-muted-foreground tabular-nums">
                  {gt`First reply ${{ duration: formatDuration(session.firstResponseMs, m) }}`}
                </div>
              ) : null}
            </div>
          </div>

          {session.current !== null ? (
            <div className="flex items-center justify-between gap-2 text-2xs tabular-nums">
              <span>
                {gt`Round ${{ round: session.current.roundNumber }} · ${plural(
                  { steps: session.current.steps },
                  {
                    one: part`${{ steps: session.current.steps }} step`,
                    other: part`${{ steps: session.current.steps }} steps`,
                  },
                )}`}
              </span>
              <span className="text-foreground/85">
                {disconnected
                  ? gt`Disconnected`
                  : gt`Elapsed ${{
                      duration: formatDuration(
                        Math.max(0, effectiveNow - session.current.startMs),
                        m,
                      ),
                    }}`}
              </span>
            </div>
          ) : null}

          {session.modelTimePercent !== null && session.toolTimePercent !== null ? (
            <div className="space-y-1">
              <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/20">
                {session.modelTimePercent > 0 ? (
                  <div
                    className="h-full bg-foreground/75"
                    style={{ width: `${session.modelTimePercent}%` }}
                  />
                ) : null}
                {session.toolTimePercent > 0 ? (
                  <div
                    className="h-full bg-info"
                    style={{ width: `${session.toolTimePercent}%` }}
                  />
                ) : null}
              </div>
              <div className="flex items-center justify-between gap-2 text-2xs tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <span
                    className="inline-block size-1.5 shrink-0 rounded-full bg-foreground/75"
                    aria-hidden
                  />
                  <span>
                    {gt`Model ${{ percent: session.modelTimePercent }}% · ${{ duration: formatDuration(session.modelMs, m) }}`}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <span
                    className="inline-block size-1.5 shrink-0 rounded-full bg-info"
                    aria-hidden
                  />
                  <span>
                    {gt`Tools ${{ percent: session.toolTimePercent }}% · ${{ duration: formatDuration(session.toolMs, m) }}`}
                  </span>
                </span>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {showSessionTokens ? (
        <div className="space-y-2 border-t border-border/60 pt-2.5" data-composer-session-tokens>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground/85">
              {session.cacheHitPercent !== null && session.cacheHitPercent > 0 ? (
                <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden />
              ) : null}
              <span>{gt`Session tokens & cache`}</span>
            </span>
            {session.cacheHitPercent !== null ? (
              <Badge size="sm" variant={session.cacheHitPercent >= 50 ? "success" : "secondary"}>
                <span className="tabular-nums">
                  {gt`Hit ${{ percent: session.cacheHitPercent }}%`}
                </span>
              </Badge>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-md bg-muted/40 px-2.5 py-1.5">
              <div className="text-2xs text-muted-foreground">{gt`Total tokens`}</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {session.totalTokens !== null
                  ? formatCompactTokenCount(session.totalTokens)
                  : gt`Not reported`}
              </div>
            </div>

            <div className="rounded-md bg-muted/40 px-2.5 py-1.5">
              <div className="text-2xs text-muted-foreground">{gt`Cache read`}</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {session.cachedInputTokens !== null
                  ? formatCompactTokenCount(session.cachedInputTokens)
                  : gt`Not reported`}
              </div>
            </div>
          </div>

          {hasSessionBreakdown ? (
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-2xs tabular-nums">
              {session.inputTokens !== null ? (
                <div className="flex items-center justify-between gap-2">
                  <span>{gt({ context: "input tokens" })`Input`}</span>
                  <span className="font-medium text-foreground">
                    {formatCompactTokenCount(session.inputTokens)}
                  </span>
                </div>
              ) : null}
              {session.outputTokens !== null ? (
                <div className="flex items-center justify-between gap-2">
                  <span>{gt`Output`}</span>
                  <span className="font-medium text-foreground">
                    {formatCompactTokenCount(session.outputTokens)}
                  </span>
                </div>
              ) : null}
              {session.cacheCreationTokens !== null && session.cacheCreationTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span>{gt`Cache write`}</span>
                  <span className="font-medium text-foreground">
                    {formatCompactTokenCount(session.cacheCreationTokens)}
                  </span>
                </div>
              ) : null}
              {session.reasoningTokens !== null && session.reasoningTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span>{gt`Reasoning`}</span>
                  <span className="font-medium text-foreground">
                    {formatCompactTokenCount(session.reasoningTokens)}
                  </span>
                </div>
              ) : null}
              {session.otherTokens !== null && session.otherTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span>{gt`Subagents & other`}</span>
                  <span className="font-medium text-foreground">
                    {formatCompactTokenCount(session.otherTokens)}
                  </span>
                </div>
              ) : null}
              {costText !== null ? (
                <div className="flex items-center justify-between gap-2">
                  <span>{gt`Cost`}</span>
                  <span className="font-medium text-foreground">{costText}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {state.kind === "active" && state.breakdown !== null ? (
        <div className="space-y-1.5 border-t border-border/60 pt-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground/85">{gt`Latest turn tokens`}</span>
            {state.breakdown.cacheHitPercent !== null && state.breakdown.cacheHitPercent > 0 ? (
              <span className="text-2xs tabular-nums text-muted-foreground">
                {gt`Cache ${{ percent: state.breakdown.cacheHitPercent }}%`}
              </span>
            ) : null}
          </div>
          <dl
            className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 tabular-nums"
            data-composer-context-breakdown
          >
            {state.breakdown.inputTokens !== null ? (
              <>
                <dt>{gt({ context: "input tokens" })`Input`}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.inputTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.outputTokens !== null ? (
              <>
                <dt>{gt`Output`}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.outputTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.cachedInputTokens !== null && state.breakdown.cachedInputTokens > 0 ? (
              <>
                <dt>{gt`Cached input`}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.cachedInputTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.cacheCreationTokens !== null &&
            state.breakdown.cacheCreationTokens > 0 ? (
              <>
                <dt>{gt`Cache creation`}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.cacheCreationTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.reasoningTokens !== null && state.breakdown.reasoningTokens > 0 ? (
              <>
                <dt>{gt`Reasoning`}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.reasoningTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.models.length > 0 ? (
              <>
                <dt>{gt`Model`}</dt>
                <dd className="min-w-0 text-right break-words text-foreground">
                  {state.breakdown.models.join(", ")}
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : null}

      {compactAvailable && onCompactContext !== undefined ? (
        <div className="flex justify-end border-t border-border/60 pt-2.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={compactDisabled}
            data-composer-compact-context
            onClick={() => {
              onRequestClose?.();
              onCompactContext();
            }}
          >
            <Minimize2Icon className="size-3" aria-hidden />
            <span>{gt`Compact context`}</span>
          </Button>
        </div>
      ) : null}
    </section>
  );
});

export function ComposerContextCapsule({
  contextWindow,
  liveTokenUsage,
  projection,
  reportsContextWindow,
  disconnected = false,
  compactAvailable = false,
  compactDisabled = true,
  onCompactContext,
  popoverSide = "top",
  popoverAlign = "end",
}: ComposerContextCapsuleProps) {
  const gt = useGT();
  const formattingLocale = useFormattingLocale();
  const [open, setOpen] = useState(false);

  const state = selectComposerContextCapsule({
    contextWindow,
    liveTokenUsage,
    projection,
    reportsContextWindow,
  });
  const shouldTick = open && state?.session?.current != null && !disconnected;
  const liveNow = useVisibleTurnClock(shouldTick);
  if (state === null) return null;

  const usedLabel =
    state.kind === "active" ? formatContextWindowTokens(state.usedTokens, formattingLocale) : null;
  const maxLabel =
    state.kind === "active" && state.maxTokens !== null
      ? formatContextWindowTokens(state.maxTokens, formattingLocale)
      : null;

  const cacheHitPercent =
    state.kind === "active" &&
    state.triggerCacheHitPercent !== null &&
    state.triggerCacheHitPercent > 0
      ? state.triggerCacheHitPercent
      : null;

  const ariaLabel =
    state.kind === "idle"
      ? gt`Context window: no usage reported yet`
      : maxLabel !== null && state.percentage !== null && usedLabel !== null
        ? cacheHitPercent !== null
          ? gt`Context window: ${{ used: usedLabel }} of ${{ max: maxLabel }} (${{ percent: state.percentage }}%) · Cache ${{ cachePercent: cacheHitPercent }}%`
          : gt`Context window: ${{ used: usedLabel }} of ${{ max: maxLabel }} (${{ percent: state.percentage }}%)`
        : cacheHitPercent !== null && usedLabel !== null
          ? gt`Context window: ${{ used: usedLabel }} tokens used · Cache ${{ cachePercent: cacheHitPercent }}%`
          : gt`Context window: ${{ used: usedLabel ?? "" }} tokens used`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="micro"
            variant="ghost-muted"
            aria-label={ariaLabel}
            title={ariaLabel}
            data-composer-context-capsule
            data-context-tone={state.kind === "active" ? (state.tone ?? "neutral") : "idle"}
          />
        }
      >
        {state.kind === "active" && cacheHitPercent !== null ? (
          <ContextConcentricRing
            percentage={state.rawPercentage}
            tone={state.tone}
            cacheHitPercent={cacheHitPercent}
          />
        ) : (
          <ContextProgressRing
            percentage={state.kind === "active" ? state.rawPercentage : null}
            tone={state.kind === "active" ? state.tone : null}
          />
        )}
        {state.kind === "idle" ? (
          <span className="tabular-nums">{gt`Context`}</span>
        ) : (
          <span className="inline-flex items-center gap-1 tabular-nums">
            <span className={toneTextClass(state.tone)}>
              {maxLabel !== null ? `${usedLabel} / ${maxLabel}` : usedLabel}
            </span>
            {state.percentage !== null || cacheHitPercent !== null ? (
              <>
                <span className="text-muted-foreground/45" aria-hidden>
                  ·
                </span>
                {state.percentage !== null && cacheHitPercent !== null ? (
                  <span className="inline-flex items-center gap-0.5">
                    <span className={toneTextClass(state.tone)}>{state.percentage}%</span>
                    <span className="text-muted-foreground/45" aria-hidden>
                      /
                    </span>
                    <span className="text-success-foreground">{cacheHitPercent}%</span>
                  </span>
                ) : state.percentage !== null ? (
                  <span className={toneTextClass(state.tone)}>{state.percentage}%</span>
                ) : (
                  <span className="text-success-foreground">{cacheHitPercent}%</span>
                )}
              </>
            ) : null}
          </span>
        )}
      </PopoverTrigger>
      <PopoverPopup side={popoverSide} align={popoverAlign} sideOffset={8} width="lg">
        <ComposerContextCapsuleDetails
          state={state}
          disconnected={disconnected}
          now={shouldTick ? liveNow : undefined}
          compactAvailable={compactAvailable}
          compactDisabled={compactDisabled}
          onCompactContext={onCompactContext}
          onRequestClose={() => setOpen(false)}
        />
      </PopoverPopup>
    </Popover>
  );
}
