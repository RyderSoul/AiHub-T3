import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  SwarmBoardMessageKind,
  SwarmMember,
  SwarmMemberStatus,
  SwarmSessionStatus,
} from "@t3tools/contracts/swarm";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/models";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import {
  readAntigravityAllowPersonalFanout,
  readAntigravityAuthMethod,
} from "../settings/ProviderSetupSection";

export interface SwarmStatusBadgeMeta {
  readonly variant: "default" | "info" | "success" | "warning" | "error" | "secondary" | "outline";
  readonly label: string;
}

export const SWARM_BOARD_COMPOSER_KINDS: ReadonlyArray<SwarmBoardMessageKind> = [
  "note",
  "plan",
  "progress",
  "finding",
  "blocker",
  "done",
];

/**
 * Detect whether at least one enabled personal Google OAuth (`oauth-personal`)
 * Antigravity instance explicitly has `allowPersonalOAuthFanout === false`,
 * so the UI can surface the local quota-cap notice and native `agy CLI` quick-launch control.
 */
export function hasEnabledPersonalAntigravity(input: {
  readonly providerInstances?: UnifiedSettings["providerInstances"] | undefined;
  readonly providerStatuses?: ReadonlyArray<ServerProvider> | undefined;
}): boolean {
  const configuredEntries = Object.entries(input.providerInstances ?? {}).filter(
    ([, instance]) => instance.driver === "antigravity",
  );
  for (const [, instance] of configuredEntries) {
    if (
      instance.enabled !== false &&
      readAntigravityAuthMethod(instance.config) === "oauth-personal" &&
      !readAntigravityAllowPersonalFanout(instance.config)
    ) {
      return true;
    }
  }

  for (const status of input.providerStatuses ?? []) {
    if (status.driver !== "antigravity" || !status.enabled) continue;
    const configured = input.providerInstances?.[status.instanceId];
    if (
      configured !== undefined &&
      configured.enabled !== false &&
      readAntigravityAuthMethod(configured.config) === "oauth-personal" &&
      !readAntigravityAllowPersonalFanout(configured.config)
    ) {
      return true;
    }
  }

  return false;
}

const NATIVE_ANTIGRAVITY_SWARM_TOOL_PATTERN =
  /^(?:(?:run(?:ning)?\s+)?(?:swarm|post_message|read_board|swarm_wait)\??$|add\s+(?:\d+\s+)?swarm\s+workers?(?:\s|$)|stop\s+swarm\s+worker(?:\s|$)|(?:check|read)\s+swarm\s+status$|list\s+swarm\s+models$|switch\s+(?:@\S+|swarm)\s+model(?:\s|$)|set\s+swarm\s+title(?:\s|$)|swarm\s+channel\b|manage\s+swarm\s+channels$|(?:join|run)\s+swarm(?:\s|$)|(?:post\s+to|read|wait\s+for)\s+swarm\s+board$)/i;

const NATIVE_SWARM_SLASH_COMMAND_PATTERN = /^\/swarm(?:\s|$)/i;

function isNativeAntigravitySwarmToolItem(item: ThreadStructureTurnItem): boolean {
  if (item.type !== "dynamic_tool") return false;
  return [item.toolName, item.title].some(
    (value) =>
      typeof value === "string" && NATIVE_ANTIGRAVITY_SWARM_TOOL_PATTERN.test(value.trim()),
  );
}

export function hasActiveNativeAntigravitySwarm(input: {
  readonly isAntigravityThread: boolean;
  readonly isWorking?: boolean | undefined;
  readonly activeRunId?: RunId | null | undefined;
  readonly subagents?:
    | ReadonlyArray<Pick<OrchestrationV2Subagent, "origin" | "driver" | "status">>
    | undefined;
  readonly visibleTurnItems?: ReadonlyArray<{ readonly item: ThreadStructureTurnItem }> | undefined;
}): boolean {
  if (!input.isAntigravityThread) return false;

  if (
    input.subagents?.some(
      (subagent) =>
        subagent.origin === "provider_native" &&
        subagent.driver === "antigravity" &&
        isOrchestrationV2WorkActive(subagent.status),
    )
  ) {
    return true;
  }

  const items = input.visibleTurnItems;
  if (!items || items.length === 0) return false;

  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]?.item;
    if (!item || !isNativeAntigravitySwarmToolItem(item)) continue;
    if (isOrchestrationV2WorkActive(item.status)) {
      return true;
    }
    if (
      input.isWorking === true &&
      input.activeRunId !== null &&
      input.activeRunId !== undefined &&
      item.runId === input.activeRunId
    ) {
      return true;
    }
  }

  if (input.isWorking === true) {
    const latestUserItem = items.findLast(({ item }) => item.type === "user_message")?.item;
    if (
      latestUserItem?.type === "user_message" &&
      NATIVE_SWARM_SLASH_COMMAND_PATTERN.test(latestUserItem.text.trim()) &&
      (input.activeRunId == null || latestUserItem.runId === input.activeRunId)
    ) {
      return true;
    }
  }

  return false;
}

export function swarmSessionStatusMeta(status: SwarmSessionStatus): SwarmStatusBadgeMeta {
  switch (status) {
    case "active":
      return { variant: "info", label: msg("Active") };
    case "completed":
      return { variant: "success", label: msg("Completed") };
    case "cancelled":
      return { variant: "secondary", label: msg("Cancelled") };
  }
}

export function swarmMemberStatusMeta(status: SwarmMemberStatus): SwarmStatusBadgeMeta {
  switch (status) {
    case "queued":
      return { variant: "secondary", label: msg("Queued") };
    case "working":
      return { variant: "info", label: msg("Working") };
    case "done":
      return { variant: "success", label: msg("Done") };
    case "failed":
      return { variant: "error", label: msg("Failed") };
    case "cancelled":
      return { variant: "warning", label: msg("Cancelled") };
  }
}

export function swarmBoardMessageKindMeta(kind: SwarmBoardMessageKind): SwarmStatusBadgeMeta {
  switch (kind) {
    case "plan":
      return { variant: "info", label: msg("Plan") };
    case "progress":
      return { variant: "secondary", label: msg("Progress") };
    case "finding":
      return { variant: "outline", label: msg("Finding") };
    case "blocker":
      return { variant: "error", label: msg("Blocker") };
    case "done":
      return { variant: "success", label: msg("Done") };
    case "note":
      return { variant: "outline", label: msg("Note") };
  }
}

export function formatSwarmMemberTarget(member: SwarmMember): string {
  const provider =
    member.providerDriver ?? (member.providerInstanceId ? String(member.providerInstanceId) : null);
  const model = member.modelSlug;
  const parts = [provider, model].filter((value): value is string =>
    Boolean(value && value.trim()),
  );
  const base = parts.join(" · ");
  if (!member.authMethod) {
    return base || String(member.roleName);
  }
  return base ? `${base} (${member.authMethod})` : member.authMethod;
}

export function basenameWorktreePath(worktreePath: string | null): string | null {
  if (!worktreePath) return null;
  const trimmed = worktreePath.replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const segments = trimmed.split(/[\\/]/);
  return segments[segments.length - 1] ?? trimmed;
}
