import { CLI_RELEASES_PAGE_URL } from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";

export const AIHUB_RELEASES_URL = CLI_RELEASES_PAGE_URL;
export const AIHUB_RELEASES_ATOM_URL = `${CLI_RELEASES_PAGE_URL}.atom`;

export interface MobileReleaseCheckResult {
  readonly latestTag: string | null;
  readonly releaseUrl: string;
  readonly hasUpdate: boolean;
}

function normalizeTagToSemver(raw: string): string | null {
  const trimmed = raw.trim().replace(/^v/i, "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(trimmed)) return null;
  return trimmed;
}

function compareAiHubReleaseVersions(candidateRaw: string, currentRaw: string): number {
  const candidate = normalizeTagToSemver(candidateRaw);
  const current = normalizeTagToSemver(currentRaw);
  if (candidate === null || current === null) return 0;

  const aihubPattern = /^(\d+\.\d+\.\d+)-aihub\.(\d+)$/;
  const candidateMatch = candidate.match(aihubPattern);
  const currentMatch = current.match(aihubPattern);
  if (candidateMatch && currentMatch) {
    const baseCmp = compareSemverVersions(candidateMatch[1]!, currentMatch[1]!);
    if (baseCmp !== 0) return baseCmp;
    return Number(candidateMatch[2]) - Number(currentMatch[2]);
  }
  return compareSemverVersions(candidate, current);
}

export function extractAiHubReleaseTagsFromAtom(xml: string): ReadonlyArray<string> {
  const tags: string[] = [];
  for (const match of xml.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g)) {
    const tag = match[1]?.trim();
    if (tag && /^v?\d+\.\d+\.\d+-aihub\.\d+$/.test(tag)) {
      tags.push(tag);
    }
  }
  return tags;
}

export function resolveLatestAiHubRelease(
  tags: ReadonlyArray<string>,
  currentRelease: string | null,
): MobileReleaseCheckResult {
  let latestTag: string | null = null;
  for (const tag of tags) {
    if (latestTag === null || compareAiHubReleaseVersions(tag, latestTag) > 0) {
      latestTag = tag;
    }
  }
  if (latestTag === null) {
    return { latestTag: null, releaseUrl: AIHUB_RELEASES_URL, hasUpdate: false };
  }
  const hasUpdate =
    currentRelease === null ? true : compareAiHubReleaseVersions(latestTag, currentRelease) > 0;
  return {
    latestTag,
    releaseUrl: `${AIHUB_RELEASES_URL}/tag/${encodeURIComponent(latestTag)}`,
    hasUpdate,
  };
}

export async function checkMobileGitHubRelease(
  currentRelease: string | null,
  signal?: AbortSignal,
): Promise<MobileReleaseCheckResult> {
  const response = await fetch(AIHUB_RELEASES_ATOM_URL, {
    ...(signal ? { signal } : {}),
    headers: { Accept: "application/atom+xml" },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const xml = await response.text();
  return resolveLatestAiHubRelease(extractAiHubReleaseTagsFromAtom(xml), currentRelease);
}
