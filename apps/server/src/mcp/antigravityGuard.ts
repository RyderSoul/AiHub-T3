import {
  AntigravityAuthMethod,
  AntigravitySettings,
  type ServerProvider,
  type ServerSettings as ServerSettingsContract,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const ANTIGRAVITY_PERSONAL_CAPABILITY_RISK_NOTICE =
  "Personal OAuth Antigravity instance: do not schedule multi-agent fan-out or concurrent delegated tasks here to protect account safety (concurrency > 1 is blocked). Prefer codex, claudeAgent, or an Antigravity instance configured with Gemini API key, Vertex AI / Agent Platform, or Gemini Enterprise.";

export const ANTIGRAVITY_PERSONAL_FANOUT_ERROR =
  "Multi-agent fan-out is disabled on personal OAuth Antigravity instances to protect account safety; switch to Codex, Claude, or a Gemini API Key / Vertex AI / Gemini Enterprise instance.";

export const ANTIGRAVITY_PERSONAL_DELEGATION_WARNING =
  "Running a single delegated task on a personal OAuth Antigravity instance. Concurrent fan-out is blocked to protect account safety; switch to Codex, Claude, or a Gemini API Key / Vertex AI / Gemini Enterprise instance for multi-agent workflows.";

export const ANTIGRAVITY_PERSONAL_SWARM_ERROR =
  "Personal Google OAuth Antigravity instances (oauth-personal) are isolated from automated /swarm worker fan-out to protect account safety. Target Codex, Claude, or a dedicated Antigravity instance configured with gemini-api-key (GEMINI_API_KEY), agent-platform (Vertex AI), or oauth-business (Gemini Enterprise).";

const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);
const isAntigravityAuthMethod = Schema.is(AntigravityAuthMethod);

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

export function isPersonalAntigravityInstance(
  instanceId: ServerProvider["instanceId"],
  driver: ServerProvider["driver"] | undefined,
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettingsContract, "providerInstances">,
): boolean {
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider !== undefined) {
    return resolveAntigravityAuthMethod(provider, settings) === "oauth-personal";
  }
  const configured = settings.providerInstances?.[instanceId];
  const resolvedDriver = driver ?? configured?.driver;
  if (resolvedDriver !== "antigravity") return false;
  return resolveAntigravityAuthMethodFromConfig(configured?.config) === "oauth-personal";
}
