import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/**
 * Upstream repository star prompt is permanently disabled in this fork.
 */
export function startGitHubStarPromptSync(): () => void {
  return () => {};
}

export async function recordPromptSent(_environmentId: EnvironmentId): Promise<void> {}
