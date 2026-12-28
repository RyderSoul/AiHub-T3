import type { ServerProvider } from "@t3tools/contracts/server";
import {
  AntigravityAuthMethod,
  AntigravitySettings,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const ANTIGRAVITY_PERSONAL_CAPABILITY_RISK_NOTICE =
  "Personal OAuth Antigravity instance: multi-agent concurrency is capped by the user's optional quota-preservation setting (concurrency > 1 is blocked until 'Allow personal OAuth multi-agent fan-out' is turned on in Settings > Providers > Antigravity). Prefer Codex, Claude, Gemini API key, Vertex AI, or Gemini Enterprise for parallel fan-out while this cap is on.";

export const ANTIGRAVITY_PERSONAL_FANOUT_ERROR =
  "Multi-agent fan-out on this personal Google OAuth Antigravity instance is capped by the user's optional quota-preservation setting; target Codex, Claude, Gemini API key, Vertex AI, or Gemini Enterprise, or turn on 'Allow personal OAuth multi-agent fan-out' in Settings > Providers > Antigravity.";

export const ANTIGRAVITY_PERSONAL_DELEGATION_WARNING =
  "Running a single delegated task on a personal Google OAuth Antigravity instance. Multi-agent concurrency is capped by the user's optional quota-preservation setting; target Codex, Claude, Gemini API key, Vertex AI, or Gemini Enterprise, or turn on 'Allow personal OAuth multi-agent fan-out' in Settings > Providers > Antigravity.";

export const ANTIGRAVITY_PERSONAL_SWARM_ERROR =
  "Automated /xswarm worker fan-out on this personal Google OAuth Antigravity instance (oauth-personal) is capped by the user's optional quota-preservation setting. Target Codex, Claude, Gemini API key, Vertex AI, or Gemini Enterprise, or turn on 'Allow personal OAuth multi-agent fan-out' in Settings > Providers > Antigravity.";

const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const isAntigravityAuthMethod = Schema.is(AntigravityAuthMethod);

function isAntigravityPersonalFanoutAllowed(rawConfig: unknown): boolean {
  if (rawConfig === null || rawConfig === undefined || typeof rawConfig !== "object") {
    return true;
  }
  const decoded = decodeAntigravitySettings(rawConfig);
  if (Option.isSome(decoded)) {
    return decoded.value.allowPersonalOAuthFanout !== false;
  }
  return !("allowPersonalOAuthFanout" in rawConfig && rawConfig.allowPersonalOAuthFanout === false);
}

function resolveAntigravityAuthMethodFromConfig(
  rawConfig: unknown,
  authType?: string,
): AntigravityAuthMethod {
  const hasExplicitAuthMethod =
    rawConfig !== null &&
    typeof rawConfig === "object" &&
    "authMethod" in rawConfig &&
    rawConfig.authMethod !== undefined;
  if (hasExplicitAuthMethod) {
    const decoded = decodeAntigravitySettings(rawConfig);
    if (Option.isSome(decoded)) return decoded.value.authMethod;
  }
  if (isAntigravityAuthMethod(authType)) {
    return authType;
  }
  if (rawConfig !== undefined) {
    const decoded = decodeAntigravitySettings(rawConfig);
    if (Option.isSome(decoded)) return decoded.value.authMethod;
  }
  return "oauth-personal";
}

export function resolveAntigravityAuthMethod(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "auth">,
  settings: Pick<ServerSettingsContract, "providerInstances">,
): AntigravityAuthMethod | null {
  if (provider.driver !== "antigravity") return null;
  return resolveAntigravityAuthMethodFromConfig(
    settings.providerInstances?.[provider.instanceId]?.config,
    provider.auth.type,
  );
}

export function isRestrictedPersonalAntigravityConfig(
  driver: ServerProvider["driver"] | undefined,
  rawConfig: unknown,
  authType?: string,
): boolean {
  if (driver !== "antigravity") return false;
  return (
    resolveAntigravityAuthMethodFromConfig(rawConfig, authType) === "oauth-personal" &&
    !isAntigravityPersonalFanoutAllowed(rawConfig)
  );
}

export function isRestrictedPersonalAntigravityProvider(
  provider: Pick<ServerProvider, "instanceId" | "driver" | "auth">,
  settings: Pick<ServerSettingsContract, "providerInstances">,
): boolean {
  return isRestrictedPersonalAntigravityConfig(
    provider.driver,
    settings.providerInstances?.[provider.instanceId]?.config,
    provider.auth.type,
  );
}

export function isPersonalAntigravityInstance(
  instanceId: ServerProvider["instanceId"],
  driver: ServerProvider["driver"] | undefined,
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettingsContract, "providerInstances">,
): boolean {
  const configured = settings.providerInstances?.[instanceId];
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider !== undefined) {
    return isRestrictedPersonalAntigravityProvider(provider, settings);
  }
  const resolvedDriver = driver ?? configured?.driver;
  return isRestrictedPersonalAntigravityConfig(resolvedDriver, configured?.config);
}
