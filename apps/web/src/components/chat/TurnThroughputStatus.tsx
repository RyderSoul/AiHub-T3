import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as Option from "effect/Option";
import { useGT, useLocale, useMessages } from "gt-react";
import { GaugeIcon } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { useEnvironmentThread } from "../../state/threads";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { selectTurnThroughput, throughputReading } from "./turnThroughput";

/** Local one-second clock only; no polling requests or updates to the chat timeline. */
export function useVisibleTurnClock(ticking: boolean) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the elapsed-time clock running only while the document is visible and the turn is active.
  useEffect(() => {
    if (!ticking) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const sync = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      if (document.visibilityState !== "hidden") {
        setNow(Date.now());
        timer = setInterval(() => setNow(Date.now()), 1000);
      }
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      if (timer !== undefined) clearInterval(timer);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [ticking]);
  return now;
}

export const TurnThroughput = memo(function TurnThroughput({
  projection,
  disconnected = false,
  now,
}: {
  projection: ThreadStructure;
  disconnected?: boolean;
  now?: number | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const snapshot = selectTurnThroughput(projection);
  const localNow = useVisibleTurnClock(
    now === undefined && snapshot?.running === true && !disconnected,
  );
  if (!snapshot) {
    return <p className="text-muted-foreground">{gt("Turn usage has not been reported.")}</p>;
  }
  const reading = throughputReading(snapshot, now ?? localNow);
  const notReported = gt("Not reported");
  const rate =
    reading.rate === null ? notReported : gt("{rate} tok/s", { rate: reading.rate.toFixed(1) });
  const phase = disconnected ? gt("Disconnected") : m(snapshot.phase);

  return (
    <section
      className="space-y-2 text-xs text-muted-foreground"
      data-turn-throughput
      aria-label={gt("Current turn usage")}
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5" data-throughput-details>
        <dt>{gt("Status")}</dt>
        <dd className="text-right text-foreground">{phase}</dd>
        <dt>{gt("Elapsed time")}</dt>
        <dd className="text-right tabular-nums">{formatDuration(reading.elapsedMs, m)}</dd>
        <dt>{gt("Output")}</dt>
        <dd className="text-right tabular-nums">
          {snapshot.outputTokens === null
            ? notReported
            : snapshot.partial
              ? gt("{count} tokens (partial)", {
                  count: snapshot.outputTokens.toLocaleString(locale),
                })
              : gt("{count} tokens", {
                  count: snapshot.outputTokens.toLocaleString(locale),
                })}
        </dd>
        <dt>{gt("Average end-to-end rate")}</dt>
        <dd className="text-right tabular-nums">
          {disconnected ? gt("Usage data is stale") : rate}
        </dd>
        <dt>{gt("Model")}</dt>
        <dd className="min-w-0 text-right break-words">
          {snapshot.provider} / {snapshot.model}
        </dd>
        {snapshot.running && reading.reportAgeMs !== null ? (
          <>
            <dt>{gt("Last report")}</dt>
            <dd className="text-right tabular-nums">
              {gt("{duration} ago", {
                duration: formatDuration(reading.reportAgeMs, m),
              })}
            </dd>
          </>
        ) : null}
      </dl>
      <p className="leading-relaxed">
        {gt(
          "Includes thinking, tool calls, and network waits. Main task only. Usage reports may be delayed.",
        )}
      </p>
    </section>
  );
});

/** The live subscription exists only while the usage details are expanded. */
function LiveTurnThroughput(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projection: ThreadStructure;
  disconnected: boolean;
  now?: number | undefined;
}) {
  const live = useEnvironmentThread(props.environmentId, props.threadId);
  return (
    <TurnThroughput
      projection={Option.getOrNull(live.data) ?? props.projection}
      disconnected={props.disconnected}
      now={props.now}
    />
  );
}

/** Compact trigger under the composer; subscribes to live turn state only while open. */
export function TurnThroughputTrigger({
  environmentId,
  threadId,
  projection,
  disconnected = false,
  inline = false,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  projection: ThreadStructure;
  disconnected?: boolean;
  inline?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [open, setOpen] = useState(false);
  const snapshot = selectTurnThroughput(projection);
  const localNow = useVisibleTurnClock(!open && snapshot?.running === true && !disconnected);
  if (!snapshot) return null;

  const reading = throughputReading(snapshot, localNow);
  const summaryLabel = disconnected
    ? gt("Disconnected")
    : reading.rate !== null
      ? gt("{rate} tok/s", { rate: reading.rate.toFixed(1) })
      : snapshot.outputTokens !== null
        ? gt("{count} tok", { count: snapshot.outputTokens.toLocaleString(locale) })
        : m(snapshot.phase);

  const popover = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="micro"
            variant="ghost-muted"
            aria-label={gt("Current turn usage")}
            data-turn-throughput-trigger
          />
        }
      >
        <GaugeIcon className="size-3 shrink-0" aria-hidden />
        <span className="tabular-nums">{summaryLabel}</span>
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" sideOffset={8} className="w-76">
        <LiveTurnThroughput
          environmentId={environmentId}
          threadId={threadId}
          projection={projection}
          disconnected={disconnected}
        />
      </PopoverPopup>
    </Popover>
  );

  if (inline) {
    return popover;
  }

  return (
    <div className="pointer-events-auto flex items-center justify-end px-2 pt-1">{popover}</div>
  );
}
