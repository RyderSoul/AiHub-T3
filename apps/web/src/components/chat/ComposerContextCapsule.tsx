import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react";
import { Minimize2Icon } from "lucide-react";
import { memo, useState } from "react";

import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import {
  type ComposerContextCapsuleState,
  type ComposerContextTone,
  selectComposerContextCapsule,
} from "./ComposerContextCapsule.logic";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface ComposerContextCapsuleProps {
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly liveTokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly projection: Pick<ThreadStructure, "thread" | "providerTurns"> | null;
  readonly reportsContextWindow: boolean;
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

function ContextProgressRing({
  percentage,
  tone,
}: {
  readonly percentage: number | null;
  readonly tone: ComposerContextTone;
}) {
  const visualPercentage =
    percentage === null || percentage <= 0 ? 0 : Math.min(100, Math.max(4, percentage));
  const dashOffset = RING_CIRCUMFERENCE * (1 - visualPercentage / 100);

  return (
    <svg
      viewBox="0 0 16 16"
      className={cn(
        "size-3.5 shrink-0 -rotate-90",
        tone === "error"
          ? "text-error-foreground"
          : tone === "warning"
            ? "text-warning-foreground"
            : "text-muted-foreground",
      )}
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

export const ComposerContextCapsuleDetails = memo(function ComposerContextCapsuleDetails({
  state,
  compactAvailable = false,
  compactDisabled = true,
  onCompactContext,
  onRequestClose,
}: {
  readonly state: ComposerContextCapsuleState;
  readonly compactAvailable?: boolean | undefined;
  readonly compactDisabled?: boolean | undefined;
  readonly onCompactContext?: (() => void) | undefined;
  readonly onRequestClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();

  const headerValue =
    state.kind === "idle"
      ? gt("0%")
      : state.percentage !== null
        ? gt("{percent}%", { percent: state.percentage })
        : formatContextWindowTokens(state.usedTokens);
  const fillWidth =
    state.kind === "active" && state.rawPercentage !== null
      ? state.rawPercentage > 0
        ? `max(${state.rawPercentage}%, 4px)`
        : "0%"
      : "0%";

  return (
    <section
      className="space-y-3 text-xs text-muted-foreground"
      data-composer-context-popover
      aria-label={gt("Context window")}
    >
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-foreground">{gt("Context window")}</span>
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
          <p>{gt("No context usage reported yet.")}</p>
        ) : (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 tabular-nums">
              <span>
                {state.maxTokens !== null
                  ? gt("{used} of {max} tokens", {
                      used: state.usedTokens.toLocaleString(locale),
                      max: state.maxTokens.toLocaleString(locale),
                    })
                  : gt("{used} tokens used", {
                      used: state.usedTokens.toLocaleString(locale),
                    })}
              </span>
              {state.remainingTokens !== null ? (
                <span>
                  {gt("{remaining} left", {
                    remaining: formatContextWindowTokens(state.remainingTokens),
                  })}
                </span>
              ) : null}
            </div>
            {state.autoCompactThreshold !== null ? (
              <p className="text-2xs text-muted-foreground/90">
                {formatContextWindowCompactionMessage(state.autoCompactThreshold, m, locale)}
              </p>
            ) : null}
          </div>
        )}
      </div>

      {state.kind === "active" && state.breakdown !== null ? (
        <div className="space-y-1.5 border-t border-border/60 pt-2.5">
          <div className="font-medium text-foreground/85">{gt("Latest turn tokens")}</div>
          <dl
            className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 tabular-nums"
            data-composer-context-breakdown
          >
            {state.breakdown.inputTokens !== null ? (
              <>
                <dt>{gt("Input", { $context: "input tokens" })}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.inputTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.outputTokens !== null ? (
              <>
                <dt>{gt("Output")}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.outputTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.cachedInputTokens !== null && state.breakdown.cachedInputTokens > 0 ? (
              <>
                <dt>{gt("Cached input")}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.cachedInputTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.cacheCreationTokens !== null &&
            state.breakdown.cacheCreationTokens > 0 ? (
              <>
                <dt>{gt("Cache creation")}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.cacheCreationTokens.toLocaleString(locale)}
                </dd>
              </>
            ) : null}
            {state.breakdown.reasoningTokens !== null && state.breakdown.reasoningTokens > 0 ? (
              <>
                <dt>{gt("Reasoning")}</dt>
                <dd className="text-right text-foreground">
                  {state.breakdown.reasoningTokens.toLocaleString(locale)}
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
            <span>{gt("Compact context")}</span>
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
  compactAvailable = false,
  compactDisabled = true,
  onCompactContext,
  popoverSide = "top",
  popoverAlign = "end",
}: ComposerContextCapsuleProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);

  const state = selectComposerContextCapsule({
    contextWindow,
    liveTokenUsage,
    projection,
    reportsContextWindow,
  });
  if (state === null) return null;

  const summaryLabel =
    state.kind === "idle"
      ? gt("Context")
      : state.maxTokens !== null && state.percentage !== null
        ? `${formatContextWindowTokens(state.usedTokens)} / ${formatContextWindowTokens(state.maxTokens)} · ${state.percentage}%`
        : formatContextWindowTokens(state.usedTokens);

  const ariaLabel =
    state.kind === "idle"
      ? gt("Context window: no usage reported yet")
      : state.maxTokens !== null && state.percentage !== null
        ? gt("Context window: {used} of {max} ({percent}%)", {
            used: formatContextWindowTokens(state.usedTokens),
            max: formatContextWindowTokens(state.maxTokens),
            percent: state.percentage,
          })
        : gt("Context window: {used} tokens used", {
            used: formatContextWindowTokens(state.usedTokens),
          });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="micro"
            variant="ghost-muted"
            aria-label={ariaLabel}
            data-composer-context-capsule
            data-context-tone={state.kind === "active" ? (state.tone ?? "neutral") : "idle"}
          />
        }
      >
        <ContextProgressRing
          percentage={state.kind === "active" ? state.rawPercentage : null}
          tone={state.kind === "active" ? state.tone : null}
        />
        <span
          className={cn(
            "tabular-nums",
            state.kind === "active" && state.tone === "error" && "text-error-foreground",
            state.kind === "active" && state.tone === "warning" && "text-warning-foreground",
          )}
        >
          {summaryLabel}
        </span>
      </PopoverTrigger>
      <PopoverPopup side={popoverSide} align={popoverAlign} sideOffset={8} className="w-80">
        <ComposerContextCapsuleDetails
          state={state}
          compactAvailable={compactAvailable}
          compactDisabled={compactDisabled}
          onCompactContext={onCompactContext}
          onRequestClose={() => setOpen(false)}
        />
      </PopoverPopup>
    </Popover>
  );
}
