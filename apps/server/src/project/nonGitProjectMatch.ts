import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const HOME_DIRECTORY_PREFIX_PATTERN = /^(?:\/(?:users|home)|[a-z]:\/users)\/[^/]+(?:(\/.*))?$/i;

export function normalizeNonGitWorkspacePath(workspaceRoot: string): string | null {
  const normalized = normalizeProjectPathForComparison(workspaceRoot);
  if (normalized.length === 0 || normalized.includes("\0")) {
    return null;
  }
  const slashNormalized = normalized.replaceAll("\\", "/");
  const match = HOME_DIRECTORY_PREFIX_PATTERN.exec(slashNormalized);
  if (match) {
    const suffix = match[1]?.replace(/^\/+/, "/");
    return suffix && suffix !== "/" ? `~${suffix}` : "~";
  }
  return slashNormalized;
}

export function normalizeProjectGroupKey(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && !trimmed.includes("\0") ? trimmed : null;
}

export const resolveLocalNonGitCriteria = Effect.fn(
  "nonGitProjectMatch.resolveLocalNonGitCriteria",
)(function* (input: {
  readonly projectFileLoader: T3ProjectFileLoader.T3ProjectFileLoader["Service"] | undefined;
  readonly workspaceRoot: string;
  readonly cachedProjectGroupKey?: string | null | undefined;
}) {
  const loaded =
    input.projectFileLoader === undefined
      ? Option.none()
      : yield* input.projectFileLoader.load(input.workspaceRoot);
  const groupKey = Option.isSome(loaded)
    ? normalizeProjectGroupKey(loaded.value.groupKey)
    : normalizeProjectGroupKey(input.cachedProjectGroupKey);
  const normalizedPath = normalizeNonGitWorkspacePath(input.workspaceRoot);
  return { groupKey, normalizedPath } as const;
});
