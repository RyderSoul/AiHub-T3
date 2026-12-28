import type {
  ServerSetTelemetryTierInput,
  ServerTelemetryStatus,
  TelemetryLockedError,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { TelemetryOwner } from "./Identify.ts";

/**
 * An automatic error report: closed codes and app frames, never a message or a stack.
 * Retained as a type only; telemetry and error reporting are disabled in this fork.
 */
export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

const DISABLED_TELEMETRY_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
};

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** This host's tier; always off in this telemetry-free fork. */
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    /** Emits the disabled status for subscribers without making network calls. */
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    /** Whether the event was queued to send; always false in this telemetry-free fork. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;

    /** No-op error report; always false in this telemetry-free fork. */
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;

    /** No-op tier update; always returns off in this telemetry-free fork. */
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;

    readonly flush: Effect.Effect<void>;

    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;

    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/telemetry/AnalyticsService") {}

/** Telemetry is permanently disabled in this fork; returns a strict local no-op service. */
export const make = Effect.gen(function* () {
  const statusRef = yield* SubscriptionRef.make(DISABLED_TELEMETRY_STATUS);
  return AnalyticsService.of({
    status: Effect.succeed(DISABLED_TELEMETRY_STATUS),
    statusChanges: SubscriptionRef.changes(statusRef),
    record: Effect.fn("AnalyticsService.record")(() => Effect.succeed(false)),
    recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
    setTier: Effect.fn("AnalyticsService.setTier")(() => Effect.succeed(DISABLED_TELEMETRY_STATUS)),
    flush: Effect.void,
    recordOwners: Effect.fn("AnalyticsService.recordOwners")(() => Effect.void),
    watchOwners: Effect.fn("AnalyticsService.watchOwners")(() => Effect.void),
  });
});

export const layer = Layer.effect(AnalyticsService, make);
