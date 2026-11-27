/**
 * Telemetry disabled in this fork: no-op layer with zero domain event tracking.
 *
 * @module DelegatedTaskAnalytics
 */
import * as Layer from "effect/Layer";

export const layer = Layer.empty;
