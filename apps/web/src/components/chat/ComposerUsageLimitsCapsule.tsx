import type {
  ProviderInstanceId,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { RefreshCwIcon } from "lucide-react";
import { memo, useState } from "react";

import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  type ComposerUsageLimitItem,
  type ComposerUsageLimitsCapsuleState,
  type ComposerUsageLimitsTone,
  selectComposerUsageLimitsCapsule,
} from "./ComposerUsageLimitsCapsule.logic";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface ComposerUsageLimitsCapsuleProps {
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

function toneBarClass(tone: ComposerUsageLimitsTone): string {
  if (tone === "error") return "bg-error";
  if (tone === "warning") return "bg-warning";
  return "bg-foreground/80";
}

function toneTextClass(tone: ComposerUsageLimitsTone): string | undefined {
  if (tone === "error") return "text-error-foreground";
  if (tone === "warning") return "text-warning-foreground";
  return undefined;
}

function QuotaProgressRing({
  remainingPercent,
  tone,
}: {
  readonly remainingPercent: number;
  readonly tone: ComposerUsageLimitsTone;
}) {
  const visualPercentage = remainingPercent <= 0 ? 0 : Math.min(100, Math.max(4, remainingPercent));
  const dashOffset = RING_CIRCUMFERENCE * (1 - visualPercentage / 100);

  return (
    <svg
      viewBox="0 0 16 16"
      className={cn("size-3.5 shrink-0 -rotate-90", toneTextClass(tone) ?? "text-muted-foreground")}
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

function UsageLimitItemRow({
  item,
  now,
  timestampFormat,
}: {
  readonly item: ComposerUsageLimitItem;
  readonly now: number;
  readonly timestampFormat: TimestampFormat;
}) {
  const gt = useGT();
  const m = useMessages();
  const resetsAtMs = item.resetsAt !== null ? Date.parse(item.resetsAt) : Number.NaN;
  const hasFutureReset = item.resetsAt !== null && Number.isFinite(resetsAtMs) && resetsAtMs > now;
  const fillWidth = item.remainingPercent > 0 ? `max(${item.remainingPercent}%, 4px)` : "0%";

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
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
          {gt("{percent}% left", { percent: item.remainingPercent })}
        </span>
      </div>

      <div className="relative h-1.5 w-full rounded-full bg-muted-foreground/20">
        {item.remainingPercent > 0 ? (
          <div
            className={cn("h-full rounded-full transition-[width]", toneBarClass(item.tone))}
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
            ? gt("+{percent}% in {duration} · {time}", {
                percent: item.restoresPercent,
                duration: formatDuration(resetsAtMs - now, m),
                time: formatUpcomingTimestamp(item.resetsAt, timestampFormat, now, undefined, m),
              })
            : gt("Resets in {duration} · {time}", {
                duration: formatDuration(resetsAtMs - now, m),
                time: formatUpcomingTimestamp(item.resetsAt, timestampFormat, now, undefined, m),
              })}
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
      aria-label={gt("Usage limits")}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">{gt("Usage limits")}</span>
      </div>

      <div className="space-y-2.5">
        {state.items.map((item) => (
          <UsageLimitItemRow
            key={item.id}
            item={item}
            now={now}
            timestampFormat={timestampFormat}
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
              <span>{gt("Open usage")}</span>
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
              <span>{gt("Refresh")}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
});

export function ComposerUsageLimitsCapsule({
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

  const state = selectComposerUsageLimitsCapsule({
    providerInstanceId,
    model,
    providers,
    sources,
    now,
  });
  if (state === null) return null;

  const summaryLabel = gt("Quota {percent}%", { percent: state.primary.remainingPercent });
  const ariaLabel = gt("Usage limits: {label} {percent}% left", {
    label: state.primary.label,
    percent: state.primary.remainingPercent,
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
            data-composer-usage-limits-capsule
            data-usage-limits-tone={state.tone ?? "neutral"}
          />
        }
      >
        <QuotaProgressRing remainingPercent={state.primary.remainingPercent} tone={state.tone} />
        <span className={cn("tabular-nums", toneTextClass(state.tone))}>{summaryLabel}</span>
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
