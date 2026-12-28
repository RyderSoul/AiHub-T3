import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import { mSource, msg } from "gt-i18n";

import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import { connectionRoutes, routeHttpBaseUrl } from "./routes.ts";

const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 6_000;

export interface EnvironmentHealthProbeSuccess {
  readonly ok: true;
  readonly httpBaseUrl: string;
  readonly rttMs: number;
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly environmentMismatch: boolean;
}

export interface EnvironmentHealthProbeFailure {
  readonly ok: false;
  readonly httpBaseUrl: string;
  readonly rttMs: number;
  readonly error: string;
}

export type EnvironmentHealthProbeResult =
  | EnvironmentHealthProbeSuccess
  | EnvironmentHealthProbeFailure;

/**
 * Picks the best HTTP base URL to probe for a catalog entry, preferring the
 * live active URL when available (which also covers active SSH tunnels).
 */
export function resolveCatalogEntryProbeUrl(
  entry: ConnectionCatalogEntry,
  activeHttpBaseUrl?: string | null,
): string | null {
  if (typeof activeHttpBaseUrl === "string" && activeHttpBaseUrl.trim() !== "") {
    return activeHttpBaseUrl;
  }
  for (const route of connectionRoutes(entry)) {
    const candidate = routeHttpBaseUrl(route);
    if (candidate !== null) return candidate;
  }
  return null;
}

/**
 * Probes a server's local metadata descriptor endpoint (`/.well-known/t3/environment`)
 * and reports reachability plus round-trip latency in milliseconds.
 */
export const probeEnvironmentEndpoint = Effect.fn(
  "clientRuntime.connection.healthProbe.probeEnvironmentEndpoint",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly expectedEnvironmentId?: EnvironmentId;
  readonly timeoutMs?: number;
}): Effect.fn.Return<EnvironmentHealthProbeResult, never, HttpClient.HttpClient> {
  const normalizedUrlResult = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(input.httpBaseUrl),
    catch: (cause) =>
      cause instanceof Error ? cause.message : mSource(msg("The environment URL is invalid.")),
  }).pipe(Effect.result);
  if (normalizedUrlResult._tag === "Failure") {
    return {
      ok: false,
      httpBaseUrl: input.httpBaseUrl,
      rttMs: 0,
      error: normalizedUrlResult.failure,
    };
  }
  const normalizedUrl = normalizedUrlResult.success;

  const startedAt = yield* Clock.currentTimeMillis;
  const result = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: normalizedUrl,
    timeoutMs: input.timeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError), Effect.result);
  const endedAt = yield* Clock.currentTimeMillis;
  const rttMs = Math.max(0, Math.round(endedAt - startedAt));

  if (result._tag === "Failure") {
    const cause = result.failure;
    return {
      ok: false,
      httpBaseUrl: normalizedUrl,
      rttMs,
      error: cause instanceof Error ? cause.message : mSource(msg("Probe failed.")),
    };
  }

  const descriptor = result.success;
  return {
    ok: true,
    httpBaseUrl: normalizedUrl,
    rttMs,
    descriptor,
    environmentMismatch:
      input.expectedEnvironmentId !== undefined &&
      descriptor.environmentId !== input.expectedEnvironmentId,
  };
});
