import type {
  ServerProvider,
  SwarmBoardMessageKind,
  SwarmMember,
  SwarmMemberStatus,
  SwarmSessionStatus,
} from "@t3tools/contracts";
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
 * Detect whether at least one enabled Antigravity instance relies on personal
 * Google OAuth (`oauth-personal`), so the UI can surface the risk-isolation notice
 * and native `agy CLI` quick-launch control.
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
      !configured ||
      (readAntigravityAuthMethod(configured.config) === "oauth-personal" &&
        !readAntigravityAllowPersonalFanout(configured.config))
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
