import type { TelemetryTier } from "@t3tools/contracts/settings";
import { relayClerkTokenOptions } from "@t3tools/shared/relayAuth";
import { makeConsent } from "@t3tools/shared/relayTracing";
import * as Schema from "effect/Schema";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  return {
    clerkPublishableKey: null,
    clerkJwtTemplate: null,
    relayUrl: null,
    relayTracing: {
      tracesUrl: null,
      tracesDataset: null,
      tracesToken: null,
    },
  };
}

/** Relay tracing is permanently disabled in this telemetry-free fork. */
export const relayTracingConsent = makeConsent(() => false);

export function setServerRelayTelemetry(_allowed: boolean | null): void {}

export function setClientTelemetryTier(_tier: TelemetryTier | null): void {}

export const getClientTelemetryTier = (): TelemetryTier | null => "off";

export function setClientLabsReader(_read: () => ReadonlyArray<string>): void {}

export const getClientLabs = (): ReadonlyArray<string> => [];

export function relayTelemetryEnabled(): boolean | null {
  return false;
}

export function resolveRelayTracingConfig() {
  return null;
}

export function hasCloudPublicConfig(_config?: CloudPublicConfig): boolean {
  return false;
}

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}
