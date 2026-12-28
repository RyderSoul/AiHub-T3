import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { GaugeIcon, RefreshCwIcon } from "lucide-react";
import { memo, useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentScope } from "../../state/session";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import {
  type ComposerUsageLimitsAccessPrompt,
  type ComposerUsageLimitItem,
  type ComposerUsageLimitWindowSlot,
  type ComposerUsageLimitsCapsuleState,
  type ComposerUsageLimitsDualRing,
  type ComposerUsageLimitsTone,
  selectComposerUsageLimitsAccessPrompt,
  selectComposerUsageLimitsCapsule,
} from "./ComposerUsageLimitsCapsule.logic";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const DUAL_OUTER_RADIUS = 7;
const DUAL_OUTER_CIRCUMFERENCE = 2 * Math.PI * DUAL_OUTER_RADIUS;
const DUAL_INNER_RADIUS = 3.8;
const DUAL_INNER_CIRCUMFERENCE = 2 * Math.PI * DUAL_INNER_RADIUS;

export interface ComposerUsageLimitsCapsuleProps {
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly now: number;
  readonly timestampFormat: TimestampFormat;
  readonly refreshing?: boolean | undefined;
  readonly onRefresh?: (() => void) | undefined;
  readonly onOpenUsage?: (() => void) | undefined;
  readonly popoverSide?: "top" | "bottom" | undefined;
  readonly popoverAlign?: "start" | "center" | "end" | undefined;
}

function toneBarClass(tone: ComposerUsageLimitsTone, slot?: ComposerUsageLimitWindowSlot): string {
  if (tone === "error") return "bg-error";
  if (tone === "warning") return "bg-warning";
  if (slot === "session") return "bg-sky-600 dark:bg-sky-400";
  if (slot === "weekly") return "bg-violet-600 dark:bg-violet-400";
  return "bg-foreground/80";
}

function toneTextClass(tone: ComposerUsageLimitsTone): string | undefined {
  if (tone === "error") return "text-error-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return undefined;
}

function slotRingClass(slot: ComposerUsageLimitWindowSlot, tone: ComposerUsageLimitsTone): string {
  if (tone === "error") return "text-error-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return slot === "session"
    ? "text-sky-600 dark:text-sky-400"
    : "text-violet-600 dark:text-violet-400";
}

function visualRingPercent(remainingPercent: number): number {
  return remainingPercent <= 0 ? 0 : Math.min(100, Math.max(4, remainingPercent));
}

function QuotaProgressRing({
  remainingPercent,
  tone,
}: {
  readonly remainingPercent: number;
  readonly tone: ComposerUsageLimitsTone;
}) {
  const visualPercentage = visualRingPercent(remainingPercent);
  const dashOffset = RING_CIRCUMFERENCE * (1 - visualPercentage / 100);

  return (
    <svg
      viewBox="0 0 16 16"
      className={cn("size-3.5 shrink-0 -rotate-90", toneTextClass(tone) ?? "text-muted-foreground")}
      data-quota-ring="single"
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

function QuotaConcentricRing({ outer, inner }: ComposerUsageLimitsDualRing) {
  const outerVisual = visualRingPercent(outer.remainingPercent);
  const innerVisual = visualRingPercent(inner.remainingPercent);
  const outerDashOffset = DUAL_OUTER_CIRCUMFERENCE * (1 - outerVisual / 100);
  const innerDashOffset = DUAL_INNER_CIRCUMFERENCE * (1 - innerVisual / 100);

  return (
    <svg
      viewBox="0 0 18 18"
      className="size-4 shrink-0 -rotate-90"
      data-quota-ring="dual"
      aria-hidden
    >
      <g className={slotRingClass("session", outer.tone)} data-quota-ring-layer="outer">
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
      <g className={slotRingClass("weekly", inner.tone)} data-quota-ring-layer="inner">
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

function UsageLimitItemRow({
  item,
  now,
  timestampFormat,
  showSlotIndicator,
}: {
  readonly item: ComposerUsageLimitItem;
  readonly now: number;
  readonly timestampFormat: TimestampFormat;
  readonly showSlotIndicator: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const resetsAtMs = item.resetsAt !== null ? Date.parse(item.resetsAt) : Number.NaN;
  const hasFutureReset = item.resetsAt !== null && Number.isFinite(resetsAtMs) && resetsAtMs > now;
  const fillWidth = item.remainingPercent > 0 ? `max(${item.remainingPercent}%, 4px)` : "0%";
  const indicatorSlot = showSlotIndicator ? item.slot : undefined;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          {indicatorSlot !== undefined ? (
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                toneBarClass(item.tone, indicatorSlot),
              )}
              data-quota-slot-dot={indicatorSlot}
              aria-hidden
            />
          ) : null}
          <span className="truncate font-medium text-foreground/85">{item.label}</span>
          {item.accountLabel ? (
            <span className="truncate text-2xs text-muted-foreground">{item.accountLabel}</span>
          ) : null}
        </span>
        <span
          className={cn(
            "shrink-0 font-medium tabular-nums",
            toneTextClass(item.tone) ?? "text-foreground/85",
          )}
        >
          {gt`${{ percent: item.remainingPercent }}% left`}
        </span>
      </div>

      <div className="relative h-1.5 w-full rounded-full bg-muted-foreground/20">
        {item.remainingPercent > 0 ? (
          <div
            className={cn(
              "h-full rounded-full transition-[width]",
              toneBarClass(item.tone, indicatorSlot),
            )}
            style={{ width: fillWidth }}
          />
        ) : null}
        {item.timeLeft !== null ? (
          <span
            aria-hidden
            className="absolute -top-0.5 h-2.5 w-px -translate-x-1/2 bg-foreground/75"
            style={{ left: `clamp(0.5px, ${item.timeLeft}%, calc(100% - 0.5px))` }}
          />
        ) : null}
      </div>

      {hasFutureReset && item.resetsAt !== null ? (
        <p className="text-2xs tabular-nums text-muted-foreground/90">
          {item.restoresPercent !== null
            ? gt`+${{ percent: item.restoresPercent }}% in ${{ duration: formatDuration(resetsAtMs - now, m) }} · ${{ time: formatUpcomingTimestamp(item.resetsAt, timestampFormat, now, undefined, m) }}`
            : gt`Resets in ${{ duration: formatDuration(resetsAtMs - now, m) }} · ${{ time: formatUpcomingTimestamp(item.resetsAt, timestampFormat, now, undefined, m) }}`}
        </p>
      ) : null}
    </div>
  );
}

export const ComposerUsageLimitsCapsuleDetails = memo(function ComposerUsageLimitsCapsuleDetails({
  state,
  now,
  timestampFormat,
  refreshing = false,
  onRefresh,
  onOpenUsage,
  onRequestClose,
}: {
  readonly state: ComposerUsageLimitsCapsuleState;
  readonly now: number;
  readonly timestampFormat: TimestampFormat;
  readonly refreshing?: boolean | undefined;
  readonly onRefresh?: (() => void) | undefined;
  readonly onOpenUsage?: (() => void) | undefined;
  readonly onRequestClose?: (() => void) | undefined;
}) {
  const gt = useGT();

  return (
    <section
      className="space-y-3 text-xs text-muted-foreground"
      data-composer-usage-limits-popover
      aria-label={gt`Usage limits`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">{gt`Usage limits`}</span>
      </div>

      <div className="space-y-2.5">
        {state.items.map((item) => (
          <UsageLimitItemRow
            key={item.id}
            item={item}
            now={now}
            timestampFormat={timestampFormat}
            showSlotIndicator={state.dualRing !== undefined}
          />
        ))}
      </div>

      {onOpenUsage !== undefined || onRefresh !== undefined ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
          {onOpenUsage !== undefined ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-composer-open-usage
              onClick={() => {
                onRequestClose?.();
                onOpenUsage();
              }}
            >
              <span>{gt`Open usage`}</span>
            </Button>
          ) : (
            <span />
          )}
          {onRefresh !== undefined ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={refreshing}
              data-composer-refresh-usage-limits
              onClick={onRefresh}
            >
              <RefreshCwIcon className={cn("size-3", refreshing && "animate-spin")} aria-hidden />
              <span>{gt`Refresh`}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});

function ComposerUsageLimitsAccessFallback({
  prompt,
  onOpenUsage,
  popoverSide,
  popoverAlign,
}: {
  readonly prompt: ComposerUsageLimitsAccessPrompt;
  readonly onOpenUsage?: (() => void) | undefined;
  readonly popoverSide: "top" | "bottom";
  readonly popoverAlign: "start" | "center" | "end";
}) {
  const gt = useGT();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  if (onOpenUsage === undefined) return null;
  const notice = limitsNotice(prompt.limits, m);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="micro"
            variant="ghost-muted"
            aria-label={notice ?? gt`Usage limits`}
            data-composer-usage-limits-access-capsule
          />
        }
      >
        <GaugeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span>
          {gt({ context: "usage limits row label" })`Limits`} ·{" "}
          {gt({ context: "allow reading an agent's usage limits" })`Set up`}
        </span>
      </PopoverTrigger>
      <PopoverPopup side={popoverSide} align={popoverAlign} sideOffset={8} className="w-72">
        <section
          className="space-y-2.5 text-xs text-muted-foreground"
          data-composer-usage-limits-popover
          aria-label={gt`Usage limits`}
        >
          <div className="font-medium text-foreground">{gt`Usage limits`}</div>
          {notice ? <p>{notice}</p> : null}
          <div className="flex items-center justify-end border-t border-border/60 pt-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-composer-open-usage
              onClick={() => {
                setOpen(false);
                onOpenUsage();
              }}
            >
              <span>{gt`Open usage`}</span>
            </Button>
          </div>
        </section>
      </PopoverPopup>
    </Popover>
  );
}

function ComposerUsageLimitsAccessWithScope({
  environmentId,
  prompt,
  onOpenUsage,
  popoverSide,
  popoverAlign,
}: {
  readonly environmentId: EnvironmentId;
  readonly prompt: ComposerUsageLimitsAccessPrompt;
  readonly onOpenUsage?: (() => void) | undefined;
  readonly popoverSide: "top" | "bottom";
  readonly popoverAlign: "start" | "center" | "end";
}) {
  const gt = useGT();
  const m = useMessages();
  const [dialogOpen, setDialogOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);

  if (!canAnswer) {
    return (
      <ComposerUsageLimitsAccessFallback
        prompt={prompt}
        onOpenUsage={onOpenUsage}
        popoverSide={popoverSide}
        popoverAlign={popoverAlign}
      />
    );
  }

  return (
    <>
      <Button
        type="button"
        size="micro"
        variant="ghost-muted"
        aria-label={limitsNotice(prompt.limits, m) ?? gt`Usage limits`}
        data-composer-usage-limits-access-capsule
        onClick={() => setDialogOpen(true)}
      >
        <GaugeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span>
          {gt({ context: "usage limits row label" })`Limits`} ·{" "}
          {gt({ context: "allow reading an agent's usage limits" })`Set up`}
        </span>
      </Button>
      {dialogOpen ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId: prompt.instanceId,
              driver: prompt.driver,
            },
          ]}
          onOpenChange={setDialogOpen}
        />
      ) : null}
    </>
  );
}

export function ComposerUsageLimitsCapsule({
  environmentId,
  providerInstanceId,
  model,
  providers,
  sources,
  now,
  timestampFormat,
  refreshing = false,
  onRefresh,
  onOpenUsage,
  popoverSide = "top",
  popoverAlign = "end",
}: ComposerUsageLimitsCapsuleProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);

  const capsuleInput = {
    providerInstanceId,
    model,
    providers,
    sources,
    now,
  };
  const state = selectComposerUsageLimitsCapsule(capsuleInput);
  if (state === null) {
    const accessPrompt = selectComposerUsageLimitsAccessPrompt(capsuleInput);
    if (accessPrompt === null) return null;
    if (environmentId != null) {
      return (
        <ComposerUsageLimitsAccessWithScope
          environmentId={environmentId}
          prompt={accessPrompt}
          onOpenUsage={onOpenUsage}
          popoverSide={popoverSide}
          popoverAlign={popoverAlign}
        />
      );
    }
    return (
      <ComposerUsageLimitsAccessFallback
        prompt={accessPrompt}
        onOpenUsage={onOpenUsage}
        popoverSide={popoverSide}
        popoverAlign={popoverAlign}
      />
    );
  }

  const dualRing = state.dualRing;
  const summaryLabel = gt`Quota ${{ percent: state.primary.remainingPercent }}%`;
  const ariaLabel = dualRing
    ? gt`Usage limits: ${{ outerLabel: dualRing.outer.label }} ${{ outerPercent: dualRing.outer.remainingPercent }}% left, ${{ innerLabel: dualRing.inner.label }} ${{ innerPercent: dualRing.inner.remainingPercent }}% left`
    : gt`Usage limits: ${{ label: state.primary.label }} ${{ percent: state.primary.remainingPercent }}% left`;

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
            data-composer-usage-limits-capsule
            data-usage-limits-tone={state.tone ?? "neutral"}
          />
        }
      >
        {dualRing !== undefined ? (
          <>
            <QuotaConcentricRing outer={dualRing.outer} inner={dualRing.inner} />
            <span className="inline-flex items-center gap-0.5 tabular-nums">
              <span className={toneTextClass(dualRing.outer.tone)}>
                {dualRing.outer.remainingPercent}%
              </span>
              <span className="text-muted-foreground/45" aria-hidden>
                /
              </span>
              <span className={toneTextClass(dualRing.inner.tone)}>
                {dualRing.inner.remainingPercent}%
              </span>
            </span>
          </>
        ) : (
          <>
            <QuotaProgressRing
              remainingPercent={state.primary.remainingPercent}
              tone={state.tone}
            />
            <span className={cn("tabular-nums", toneTextClass(state.tone))}>{summaryLabel}</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverPopup side={popoverSide} align={popoverAlign} sideOffset={8} className="w-80">
        <ComposerUsageLimitsCapsuleDetails
          state={state}
          now={now}
          timestampFormat={timestampFormat}
          refreshing={refreshing}
          onRefresh={onRefresh}
          onOpenUsage={onOpenUsage}
          onRequestClose={() => setOpen(false)}
        />
      </PopoverPopup>
    </Popover>
  );
}
