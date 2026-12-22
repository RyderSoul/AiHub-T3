// oxlint-disable effecttsgo/node-builtin-import -- Self-updater spawns detached macOS/Linux swap helpers and streams release archives.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  desktopUpdateChannelOf,
  parseChecksums,
  updateFeedFileName,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";

import type {
  ElectronUpdater,
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterFeedUrl,
  ElectronUpdaterQuitAndInstallError,
} from "./ElectronUpdater.ts";

export type LinuxUpdatePackageType = "appimage" | "deb";

export interface ParsedUpdateYamlFile {
  readonly url?: string;
  readonly sha512?: string;
}

export interface ParsedUpdateYaml {
  readonly provider?: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly url?: string;
  readonly channel?: string;
  readonly version?: string;
  readonly path?: string;
  readonly sha512?: string;
  readonly releaseDate?: string;
  readonly files: ReadonlyArray<ParsedUpdateYamlFile>;
}

export interface GitHubReleaseAsset {
  readonly name: string;
  readonly browser_download_url: string;
}

export interface GitHubReleaseRecord {
  readonly tag_name: string;
  readonly name?: string | null;
  readonly body?: string | null;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly published_at?: string | null;
  readonly assets: ReadonlyArray<GitHubReleaseAsset>;
}

export interface SelectedGitHubReleaseAssets {
  readonly asset: GitHubReleaseAsset;
  readonly zipAsset: GitHubReleaseAsset;
  readonly feedYamlAsset?: GitHubReleaseAsset;
  readonly checksumsAsset?: GitHubReleaseAsset;
}

export interface PickedGitHubRelease {
  readonly version: string;
  readonly releaseName: string;
  readonly releaseNotes: unknown;
  readonly releaseDate?: string;
  readonly assets: SelectedGitHubReleaseAssets;
}

interface PendingRelease {
  readonly version: string;
  readonly fileName: string;
  readonly downloadUrl: string;
  readonly releaseName: string;
  readonly releaseNotes: unknown;
  readonly releaseDate?: string;
  readonly expectedSha256?: string;
  readonly expectedSha512?: string;
}

interface DownloadedArchive {
  readonly version: string;
  readonly archivePath: string;
}

export interface AiHubUpdaterErrorFactories {
  readonly makeCheckError: (
    channel: string | null,
    cause: unknown,
  ) => ElectronUpdaterCheckForUpdatesError;
  readonly makeDownloadError: (
    channel: string | null,
    cause: unknown,
  ) => ElectronUpdaterDownloadUpdateError;
  readonly makeQuitError: (options: {
    readonly channel: string | null;
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
    readonly cause: unknown;
  }) => ElectronUpdaterQuitAndInstallError;
}

export interface GitHubReleaseAtomEntry {
  readonly tagName: string;
  readonly version: string;
  readonly title?: string;
  readonly updatedAt?: string;
  readonly contentHtml?: string;
}

export interface AiHubSelfUpdaterDeps {
  readonly currentVersion: string;
  readonly platform: NodeJS.Platform;
  readonly processArch: string;
  readonly runningUnderArm64Translation: boolean;
  readonly execPath: string;
  readonly appUpdateYmlPath: string;
  readonly updatesDir: string;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly extractZip: (archivePath: string, destinationDir: string) => Promise<void>;
  readonly spawnHelper: (scriptPath: string) => void;
  readonly exitApp: (code: number) => void;
  readonly errors: AiHubUpdaterErrorFactories;
  readonly currentPid?: number;
  readonly openCommand?: ReadonlyArray<string>;
  readonly macSignIdentity?: string | null;
  readonly appImagePath?: string | null;
  readonly linuxPackageType?: LinuxUpdatePackageType | null;
  readonly installDeb?: (debPath: string) => Promise<void>;
  readonly relaunchApp?: () => void;
}

const DEFAULT_MAC_LOCAL_SIGN_IDENTITY = "AiHub-T3 Local Signer";

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseSimpleUpdateYaml(raw: string): ParsedUpdateYaml {
  const scalars: Record<string, string> = {};
  const files: Array<{ url?: string; sha512?: string }> = [];
  let inFiles = false;
  let currentFile: { url?: string; sha512?: string } | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    const isIndented = /^\s/.test(rawLine);
    if (inFiles && isIndented) {
      const listMatch = /^-\s+([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      if (listMatch?.[1] !== undefined) {
        currentFile = {};
        files.push(currentFile);
        const key = listMatch[1];
        const value = unquoteYamlScalar(listMatch[2] ?? "");
        if (key === "url" && value.length > 0) currentFile.url = value;
        if (key === "sha512" && value.length > 0) currentFile.sha512 = value;
        continue;
      }
      const propMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
      if (propMatch?.[1] !== undefined && currentFile !== null) {
        const key = propMatch[1];
        const value = unquoteYamlScalar(propMatch[2] ?? "");
        if (key === "url" && value.length > 0) currentFile.url = value;
        if (key === "sha512" && value.length > 0) currentFile.sha512 = value;
      }
      continue;
    }

    inFiles = false;
    currentFile = null;

    if (!isIndented && trimmed === "files:") {
      inFiles = true;
      continue;
    }

    const topMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(trimmed);
    if (topMatch?.[1] !== undefined) {
      const value = unquoteYamlScalar(topMatch[2] ?? "");
      if (value.length > 0) {
        scalars[topMatch[1]] = value;
      }
    }
  }

  return {
    ...(scalars["provider"] !== undefined ? { provider: scalars["provider"] } : {}),
    ...(scalars["owner"] !== undefined ? { owner: scalars["owner"] } : {}),
    ...(scalars["repo"] !== undefined ? { repo: scalars["repo"] } : {}),
    ...(scalars["url"] !== undefined ? { url: scalars["url"] } : {}),
    ...(scalars["channel"] !== undefined ? { channel: scalars["channel"] } : {}),
    ...(scalars["version"] !== undefined ? { version: scalars["version"] } : {}),
    ...(scalars["path"] !== undefined ? { path: scalars["path"] } : {}),
    ...(scalars["sha512"] !== undefined ? { sha512: scalars["sha512"] } : {}),
    ...(scalars["releaseDate"] !== undefined ? { releaseDate: scalars["releaseDate"] } : {}),
    files,
  };
}

export function resolveMacAppBundlePath(execPath: string): string | null {
  let current = NodePath.posix.normalize(execPath);
  let outermostApp: string | null = null;
  while (current.length > 1) {
    if (current.endsWith(".app")) {
      outermostApp = current;
    }
    const parent = NodePath.posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return outermostApp;
}

function isWrongArchAsset(nameLower: string, targetArch: string): boolean {
  if (targetArch === "arm64") {
    return (
      nameLower.includes("-x64.") ||
      nameLower.includes("-x86_64.") ||
      nameLower.includes("-amd64.") ||
      nameLower.includes("_amd64.") ||
      nameLower.includes("-x64-") ||
      nameLower.includes("-x86_64-") ||
      nameLower.includes("-amd64-")
    );
  }
  if (targetArch === "x64") {
    return (
      nameLower.includes("-arm64.") ||
      nameLower.includes("_arm64.") ||
      nameLower.includes("-aarch64.") ||
      nameLower.includes("_aarch64.") ||
      nameLower.includes("-arm64-") ||
      nameLower.includes("-aarch64-")
    );
  }
  return false;
}

function matchesTargetArch(nameLower: string, targetArch: string, ext: string): boolean {
  const archTokens =
    targetArch === "arm64"
      ? ["arm64", "aarch64"]
      : targetArch === "x64"
        ? ["x64", "x86_64", "amd64"]
        : [targetArch];
  return archTokens.some(
    (token) =>
      nameLower.endsWith(`-${token}${ext}`) ||
      nameLower.endsWith(`_${token}${ext}`) ||
      nameLower.includes(`-${token}-`) ||
      nameLower.includes(`_${token}_`),
  );
}

type UpdateAssetKind = "mac-zip" | "linux-appimage" | "linux-deb";

function resolveUpdateAssetKind(
  platform: NodeJS.Platform,
  linuxPackageType?: LinuxUpdatePackageType | null,
): UpdateAssetKind | null {
  if (platform === "darwin") return "mac-zip";
  if (platform === "linux") {
    if (linuxPackageType === "deb") return "linux-deb";
    return "linux-appimage";
  }
  return null;
}

function assetExtensionForKind(kind: UpdateAssetKind): string {
  switch (kind) {
    case "mac-zip":
      return ".zip";
    case "linux-appimage":
      return ".appimage";
    case "linux-deb":
      return ".deb";
  }
}

function assetLabelForKind(kind: UpdateAssetKind): string {
  switch (kind) {
    case "mac-zip":
      return "macOS .zip";
    case "linux-appimage":
      return "Linux .AppImage";
    case "linux-deb":
      return "Linux .deb";
  }
}

function selectGitHubReleaseAsset(
  assets: ReadonlyArray<GitHubReleaseAsset>,
  version: string,
  targetArch: string,
  channel: "latest" | "nightly" = desktopUpdateChannelOf(version),
  platform: NodeJS.Platform = "darwin",
  linuxPackageType?: LinuxUpdatePackageType | null,
): SelectedGitHubReleaseAssets | null {
  const assetKind = resolveUpdateAssetKind(platform, linuxPackageType);
  if (assetKind === null) return null;

  const ext = assetExtensionForKind(assetKind);
  const matchingExtAssets = assets.filter((asset) => asset.name.toLowerCase().endsWith(ext));
  if (matchingExtAssets.length === 0) return null;

  const archLower = targetArch.toLowerCase();
  const versionLower = version.toLowerCase();
  const expectedExact =
    assetKind === "mac-zip"
      ? `aihub-t3-${versionLower}-${archLower}.zip`
      : assetKind === "linux-appimage"
        ? `${channel === "nightly" ? "aihub-t3-nightly" : "aihub-t3"}-${archLower === "x64" ? "x86_64" : archLower}.appimage`
        : `aihub-t3-${versionLower}-${archLower === "x64" ? "amd64" : archLower}.deb`;

  const selectedAsset =
    matchingExtAssets.find((asset) => asset.name.toLowerCase() === expectedExact) ??
    matchingExtAssets.find((asset) => {
      const lower = asset.name.toLowerCase();
      return (
        matchesTargetArch(lower, archLower, ext) ||
        (assetKind === "mac-zip" && lower.endsWith(`-${archLower}-mac.zip`))
      );
    }) ??
    matchingExtAssets.find((asset) => {
      const lower = asset.name.toLowerCase();
      return (
        (assetKind === "mac-zip" &&
          (lower.includes(`-${archLower}`) || lower.includes("-universal"))) ||
        !isWrongArchAsset(lower, archLower)
      );
    });

  if (selectedAsset === undefined) return null;

  const expectedYamlName = updateFeedFileName(channel, platform, targetArch).toLowerCase();
  const feedYamlAsset = assets.find((asset) => asset.name.toLowerCase() === expectedYamlName);
  const checksumsAsset = assets.find((asset) => asset.name === "SHA256SUMS");

  return {
    asset: selectedAsset,
    zipAsset: selectedAsset,
    ...(feedYamlAsset !== undefined ? { feedYamlAsset } : {}),
    ...(checksumsAsset !== undefined ? { checksumsAsset } : {}),
  };
}

export function pickLatestGitHubRelease(
  releases: ReadonlyArray<GitHubReleaseRecord>,
  options: {
    readonly currentVersion: string;
    readonly channel: "latest" | "nightly";
    readonly allowPrerelease: boolean;
    readonly allowDowngrade: boolean;
    readonly targetArch: string;
    readonly platform?: NodeJS.Platform;
    readonly linuxPackageType?: LinuxUpdatePackageType | null;
  },
): PickedGitHubRelease | null {
  const candidates: Array<PickedGitHubRelease> = [];
  const platform = options.platform ?? "darwin";

  for (const release of releases) {
    if (release.draft) continue;
    if (!options.allowPrerelease && release.prerelease) continue;

    const version = release.tag_name.trim().replace(/^v/i, "");
    if (parseSemver(version) === null) continue;
    if (desktopUpdateChannelOf(version) !== options.channel) continue;

    const selectedAssets = selectGitHubReleaseAsset(
      release.assets,
      version,
      options.targetArch,
      options.channel,
      platform,
      options.linuxPackageType,
    );
    if (selectedAssets === null) continue;

    const trimmedBody = release.body?.trim();
    const releaseName = release.name?.trim() || release.tag_name.trim();
    candidates.push({
      version,
      releaseName,
      releaseNotes:
        trimmedBody && trimmedBody.length > 0 ? [{ version, note: trimmedBody }] : undefined,
      ...(release.published_at ? { releaseDate: release.published_at } : {}),
      assets: selectedAssets,
    });
  }

  if (candidates.length === 0) return null;

  candidates.sort((left, right) => compareSemverVersions(right.version, left.version));
  const best = candidates[0];
  if (best === undefined) return null;

  const cmp = compareSemverVersions(best.version, options.currentVersion);
  if (cmp > 0 || (options.allowDowngrade && best.version !== options.currentVersion)) {
    return best;
  }
  return null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildMacSwapHelperScript(input: {
  readonly oldPid: number;
  readonly stagedAppPath: string;
  readonly targetAppPath: string;
  readonly backupAppPath: string;
  readonly stagingRoot: string;
  readonly openCommand?: ReadonlyArray<string>;
  readonly signIdentity?: string | null;
}): string {
  const launchCmd = (
    input.openCommand && input.openCommand.length > 0 ? input.openCommand : ["open", "-n"]
  )
    .map(shellQuote)
    .join(" ");

  return [
    "#!/bin/sh",
    "set -u",
    `OLD_PID=${Math.trunc(input.oldPid)}`,
    `STAGED_APP=${shellQuote(input.stagedAppPath)}`,
    `TARGET_APP=${shellQuote(input.targetAppPath)}`,
    `BACKUP_APP=${shellQuote(input.backupAppPath)}`,
    `STAGING_ROOT=${shellQuote(input.stagingRoot)}`,
    `SIGN_IDENTITY=${shellQuote(input.signIdentity ?? "")}`,
    "",
    "i=0",
    'while [ "$i" -lt 300 ]; do',
    '  if ! kill -0 "$OLD_PID" 2>/dev/null; then',
    "    break",
    "  fi",
    "  sleep 0.1",
    "  i=$((i + 1))",
    "done",
    "",
    'if kill -0 "$OLD_PID" 2>/dev/null; then',
    "  exit 1",
    "fi",
    "",
    'xattr -dr com.apple.quarantine "$STAGED_APP" 2>/dev/null || true',
    'if [ -n "$SIGN_IDENTITY" ] && security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\\"$SIGN_IDENTITY\\""; then',
    '  if ! codesign --force --deep --sign "$SIGN_IDENTITY" "$STAGED_APP" 2>/dev/null; then',
    '    codesign --force --deep --sign - "$STAGED_APP" 2>/dev/null || true',
    "  fi",
    "fi",
    "",
    'rm -rf "$BACKUP_APP"',
    'if [ -e "$TARGET_APP" ]; then',
    '  if ! mv "$TARGET_APP" "$BACKUP_APP"; then',
    "    exit 1",
    "  fi",
    "fi",
    "",
    'if ! mv "$STAGED_APP" "$TARGET_APP"; then',
    '  if [ -e "$BACKUP_APP" ]; then',
    '    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
    "  fi",
    "  exit 1",
    "fi",
    "",
    'xattr -dr com.apple.quarantine "$TARGET_APP" 2>/dev/null || true',
    "",
    `if ! ${launchCmd} "$TARGET_APP"; then`,
    '  rm -rf "$TARGET_APP"',
    '  if [ -e "$BACKUP_APP" ]; then',
    '    mv "$BACKUP_APP" "$TARGET_APP" 2>/dev/null || true',
    `    ${launchCmd} "$TARGET_APP" 2>/dev/null || true`,
    "  fi",
    "  exit 1",
    "fi",
    "",
    'rm -rf "$BACKUP_APP" "$STAGING_ROOT"',
    "",
  ].join("\n");
}

function buildLinuxAppImageSwapHelperScript(input: {
  readonly oldPid: number;
  readonly stagedAppImagePath: string;
  readonly targetAppImagePath: string;
  readonly backupAppImagePath: string;
  readonly stagingRoot: string;
  readonly openCommand?: ReadonlyArray<string>;
}): string {
  const customLaunch =
    input.openCommand && input.openCommand.length > 0
      ? `${input.openCommand.map(shellQuote).join(" ")} "$TARGET_APPIMAGE"`
      : null;

  return [
    "#!/bin/sh",
    "set -u",
    `OLD_PID=${Math.trunc(input.oldPid)}`,
    `STAGED_APPIMAGE=${shellQuote(input.stagedAppImagePath)}`,
    `TARGET_APPIMAGE=${shellQuote(input.targetAppImagePath)}`,
    `NEW_APPIMAGE=${shellQuote(`${input.targetAppImagePath}.new`)}`,
    `BACKUP_APPIMAGE=${shellQuote(input.backupAppImagePath)}`,
    `STAGING_ROOT=${shellQuote(input.stagingRoot)}`,
    "",
    "i=0",
    'while [ "$i" -lt 300 ]; do',
    '  if ! kill -0 "$OLD_PID" 2>/dev/null; then',
    "    break",
    "  fi",
    "  sleep 0.1",
    "  i=$((i + 1))",
    "done",
    "",
    'if kill -0 "$OLD_PID" 2>/dev/null; then',
    "  exit 1",
    "fi",
    "",
    'rm -f "$NEW_APPIMAGE" "$BACKUP_APPIMAGE"',
    'if ! cp -f "$STAGED_APPIMAGE" "$NEW_APPIMAGE"; then',
    '  rm -f "$NEW_APPIMAGE"',
    "  exit 1",
    "fi",
    'if ! chmod 0755 "$NEW_APPIMAGE"; then',
    '  rm -f "$NEW_APPIMAGE"',
    "  exit 1",
    "fi",
    "",
    'if [ -e "$TARGET_APPIMAGE" ]; then',
    '  if ! mv -f "$TARGET_APPIMAGE" "$BACKUP_APPIMAGE"; then',
    '    rm -f "$NEW_APPIMAGE"',
    "    exit 1",
    "  fi",
    "fi",
    "",
    'if ! mv -f "$NEW_APPIMAGE" "$TARGET_APPIMAGE"; then',
    '  rm -f "$NEW_APPIMAGE"',
    '  if [ -e "$BACKUP_APPIMAGE" ]; then',
    '    mv -f "$BACKUP_APPIMAGE" "$TARGET_APPIMAGE" 2>/dev/null || true',
    "  fi",
    "  exit 1",
    "fi",
    "",
    'rm -f "$BACKUP_APPIMAGE"',
    'rm -rf "$STAGING_ROOT"',
    "",
    "unset APPIMAGE APPDIR ARGV0 OWD",
    "export APPIMAGE_SILENT_INSTALL=1",
    "",
    ...(customLaunch !== null
      ? [`exec ${customLaunch}`]
      : [
          // Close inherited fds > 2 so the relaunched AppImage cannot pin the old FUSE mount.
          "if [ -d /proc/self/fd ] && command -v bash >/dev/null 2>&1; then",
          `  exec bash -p -c 'for fd in /proc/self/fd/*; do fd=\${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"' "$TARGET_APPIMAGE" "$TARGET_APPIMAGE"`,
          "fi",
          'exec "$TARGET_APPIMAGE"',
        ]),
    "",
  ].join("\n");
}

function selectAssetEntryFromFeed(
  feed: ParsedUpdateYaml,
  targetArch: string,
  platform: NodeJS.Platform = "darwin",
  linuxPackageType?: LinuxUpdatePackageType | null,
): { readonly url: string; readonly sha512?: string } | null {
  const assetKind = resolveUpdateAssetKind(platform, linuxPackageType);
  if (assetKind === null) return null;

  const ext = assetExtensionForKind(assetKind);
  const archLower = targetArch.toLowerCase();
  const candidateFiles = feed.files.filter(
    (entry): entry is { readonly url: string; readonly sha512?: string } =>
      typeof entry.url === "string" && entry.url.toLowerCase().endsWith(ext),
  );
  const matched =
    candidateFiles.find((entry) => matchesTargetArch(entry.url.toLowerCase(), archLower, ext)) ??
    (assetKind === "mac-zip"
      ? candidateFiles.find((entry) => entry.url.toLowerCase().includes("-universal"))
      : undefined) ??
    candidateFiles.find((entry) => !isWrongArchAsset(entry.url.toLowerCase(), archLower));

  if (matched !== undefined) return matched;
  if (typeof feed.path === "string" && feed.path.toLowerCase().endsWith(ext)) {
    return {
      url: feed.path,
      ...(feed.sha512 !== undefined ? { sha512: feed.sha512 } : {}),
    };
  }
  if (typeof feed.url === "string" && feed.url.toLowerCase().endsWith(ext)) {
    return {
      url: feed.url,
      ...(feed.sha512 !== undefined ? { sha512: feed.sha512 } : {}),
    };
  }
  return null;
}

function resolveFeedSha512(
  parsedFeed: ParsedUpdateYaml,
  matchedEntry: { readonly url: string; readonly sha512?: string } | null,
): string | undefined {
  if (matchedEntry === null) return undefined;
  if (matchedEntry.sha512 !== undefined) return matchedEntry.sha512;
  if (
    typeof parsedFeed.path === "string" &&
    parsedFeed.path.toLowerCase() === matchedEntry.url.toLowerCase()
  ) {
    return parsedFeed.sha512;
  }
  return undefined;
}

function resolveFeedTarget(
  override: ElectronUpdaterFeedUrl | null,
  appUpdateYaml: ParsedUpdateYaml | null,
):
  | { readonly kind: "github"; readonly owner: string; readonly repo: string }
  | { readonly kind: "generic"; readonly url: string }
  | null {
  if (override !== null) {
    if (typeof override === "string") {
      return { kind: "generic", url: override };
    }
    if (typeof override === "object" && override !== null) {
      const candidate = override as {
        readonly provider?: unknown;
        readonly owner?: unknown;
        readonly repo?: unknown;
        readonly url?: unknown;
      };
      if (
        candidate.provider === "github" &&
        typeof candidate.owner === "string" &&
        typeof candidate.repo === "string"
      ) {
        return { kind: "github", owner: candidate.owner, repo: candidate.repo };
      }
      if (typeof candidate.url === "string") {
        return { kind: "generic", url: candidate.url };
      }
    }
  }

  if (appUpdateYaml !== null) {
    if (
      appUpdateYaml.provider === "github" &&
      appUpdateYaml.owner !== undefined &&
      appUpdateYaml.repo !== undefined
    ) {
      return { kind: "github", owner: appUpdateYaml.owner, repo: appUpdateYaml.repo };
    }
    if (appUpdateYaml.url !== undefined) {
      return { kind: "generic", url: appUpdateYaml.url };
    }
  }
  return null;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export function parseGitHubReleasesAtom(xml: string): ReadonlyArray<GitHubReleaseAtomEntry> {
  const entries: Array<GitHubReleaseAtomEntry> = [];
  const entryRegex = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  for (const match of xml.matchAll(entryRegex)) {
    const block = match[1];
    if (block === undefined) continue;
    const tagMatch = /href="[^"]*\/releases\/tag\/([^"/?#]+)"/i.exec(block);
    if (tagMatch?.[1] === undefined) continue;

    let tagName: string;
    try {
      tagName = decodeURIComponent(decodeXmlEntities(tagMatch[1])).trim();
    } catch {
      tagName = decodeXmlEntities(tagMatch[1]).trim();
    }
    const version = tagName.replace(/^v/i, "");
    if (parseSemver(version) === null) continue;

    const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(block);
    const updatedMatch = /<updated\b[^>]*>([\s\S]*?)<\/updated>/i.exec(block);
    const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(block);
    const title = titleMatch?.[1] ? decodeXmlEntities(titleMatch[1]).trim() : undefined;
    const updatedAt = updatedMatch?.[1] ? decodeXmlEntities(updatedMatch[1]).trim() : undefined;
    const contentHtml = contentMatch?.[1] ? decodeXmlEntities(contentMatch[1]).trim() : undefined;

    entries.push({
      tagName,
      version,
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
      ...(contentHtml ? { contentHtml } : {}),
    });
  }
  return entries;
}

function isGitHubReleaseArray(value: unknown): value is ReadonlyArray<GitHubReleaseRecord> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { readonly tag_name?: unknown }).tag_name === "string" &&
        Array.isArray((item as { readonly assets?: unknown }).assets),
    )
  );
}

async function findSingleAppBundle(directory: string): Promise<string> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  const appBundles = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"));
  if (appBundles.length !== 1 || appBundles[0] === undefined) {
    throw new Error(
      `Expected exactly one .app bundle in extracted update, found ${appBundles.length}.`,
    );
  }
  const appPath = NodePath.join(directory, appBundles[0].name);
  await NodeFSP.access(NodePath.join(appPath, "Contents", "Info.plist"));
  return appPath;
}

export function makeAiHubSelfUpdater(deps: AiHubSelfUpdaterDeps): ElectronUpdater["Service"] {
  let feedOverride: ElectronUpdaterFeedUrl | null = null;
  let channel: "latest" | "nightly" = "latest";
  let allowPrerelease = false;
  let allowDowngradeState = false;
  let pendingRelease: PendingRelease | null = null;
  let downloadedArchive: DownloadedArchive | null = null;
  const listeners = new Map<string, Set<(...args: Array<unknown>) => void>>();

  const emit = (eventName: string, ...args: ReadonlyArray<unknown>) => {
    const bucket = listeners.get(eventName);
    if (bucket === undefined) return;
    for (const listener of Array.from(bucket)) {
      listener(...args);
    }
  };

  const resolveArch = (): string =>
    deps.platform === "darwin" &&
    (deps.processArch === "arm64" || deps.runningUnderArm64Translation)
      ? "arm64"
      : deps.processArch;

  const fetchText = async (url: string, accept = "text/plain"): Promise<string> => {
    const response = await deps.fetch(url, {
      headers: {
        "User-Agent": `AiHub-T3/${deps.currentVersion}`,
        Accept: accept,
      },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    return await response.text();
  };

  const performCheck = async (): Promise<void> => {
    emit("checking-for-update");
    pendingRelease = null;

    let appUpdateYaml: ParsedUpdateYaml | null = null;
    if (feedOverride === null) {
      const raw = await NodeFSP.readFile(deps.appUpdateYmlPath, "utf-8").catch(() => null);
      if (raw !== null) {
        appUpdateYaml = parseSimpleUpdateYaml(raw);
      }
    }

    const feedTarget = resolveFeedTarget(feedOverride, appUpdateYaml);
    if (feedTarget === null) {
      throw new Error("Automatic updates are not available because no update feed is configured.");
    }

    const targetArch = resolveArch();
    const linuxPackageType: LinuxUpdatePackageType | null =
      deps.platform === "linux"
        ? deps.linuxPackageType === "deb" || deps.linuxPackageType === "appimage"
          ? deps.linuxPackageType
          : deps.appImagePath && deps.appImagePath.trim().length > 0
            ? "appimage"
            : null
        : null;
    const assetKind = resolveUpdateAssetKind(deps.platform, linuxPackageType);
    if (deps.platform === "linux" && linuxPackageType === null) {
      throw new Error("Automatic updates on Linux require the AppImage or the .deb package.");
    }
    if (assetKind === null) {
      throw new Error(`Automatic updates are not supported on ${deps.platform}.`);
    }
    const assetLabel = assetLabelForKind(assetKind);

    if (feedTarget.kind === "github") {
      const repoWebBase = `https://github.com/${encodeURIComponent(feedTarget.owner)}/${encodeURIComponent(feedTarget.repo)}`;
      const feedFile = updateFeedFileName(channel, deps.platform, targetArch);

      const resolveFromGitHubWebFeed = async (): Promise<
        | { readonly kind: "not-available" }
        | { readonly kind: "available"; readonly release: PendingRelease }
      > => {
        const buildPendingFromFeed = async (
          parsedFeed: ParsedUpdateYaml,
          atomEntry?: GitHubReleaseAtomEntry,
        ): Promise<
          | { readonly kind: "not-available" }
          | { readonly kind: "available"; readonly release: PendingRelease }
        > => {
          const offeredVersion = parsedFeed.version?.trim().replace(/^v/i, "");
          if (!offeredVersion || parseSemver(offeredVersion) === null) {
            throw new Error(`Update feed ${feedFile} did not declare a valid version.`);
          }
          const assetEntry = selectAssetEntryFromFeed(
            parsedFeed,
            targetArch,
            deps.platform,
            linuxPackageType,
          );
          if (assetEntry === null) {
            throw new Error(`Update feed ${feedFile} did not include a ${assetLabel} asset.`);
          }

          const matchesChannel = desktopUpdateChannelOf(offeredVersion) === channel;
          const cmp = compareSemverVersions(offeredVersion, deps.currentVersion);
          const shouldOffer =
            matchesChannel &&
            (cmp > 0 || (allowDowngradeState && offeredVersion !== deps.currentVersion));
          if (!shouldOffer) {
            return { kind: "not-available" };
          }

          let matchedAtom = atomEntry;
          if (matchedAtom === undefined) {
            const atomXml = await fetchText(
              `${repoWebBase}/releases.atom`,
              "application/atom+xml, application/xml, text/xml",
            ).catch(() => null);
            if (atomXml !== null) {
              matchedAtom = parseGitHubReleasesAtom(atomXml).find(
                (entry) => entry.version === offeredVersion,
              );
            }
          }

          const tagName = matchedAtom?.tagName ?? `v${offeredVersion}`;
          const tagBaseUrl = `${repoWebBase}/releases/download/${encodeURIComponent(tagName)}`;
          const downloadUrl = /^https?:\/\//i.test(assetEntry.url)
            ? assetEntry.url
            : `${tagBaseUrl}/${encodeURIComponent(assetEntry.url.replace(/^\/+/, ""))}`;
          const fileName = NodePath.posix.basename(new URL(downloadUrl).pathname) || assetEntry.url;

          let expectedSha256: string | undefined;
          const checksumsText = await fetchText(`${tagBaseUrl}/SHA256SUMS`).catch(() => null);
          if (checksumsText !== null) {
            expectedSha256 = parseChecksums(checksumsText).get(fileName);
          }

          const expectedSha512 = resolveFeedSha512(parsedFeed, assetEntry);
          const releaseDate = parsedFeed.releaseDate ?? matchedAtom?.updatedAt;
          const releaseNotes = matchedAtom?.contentHtml
            ? [{ version: offeredVersion, note: matchedAtom.contentHtml }]
            : undefined;

          return {
            kind: "available",
            release: {
              version: offeredVersion,
              fileName,
              downloadUrl,
              releaseName: matchedAtom?.title ?? `AiHub-T3 ${tagName}`,
              releaseNotes,
              ...(releaseDate !== undefined ? { releaseDate } : {}),
              ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
              ...(expectedSha512 !== undefined ? { expectedSha512 } : {}),
            },
          };
        };

        // Prefer github.com release feeds over api.github.com to avoid the 60 req/hr unauthenticated IP rate limit.
        if (channel === "latest" && !allowPrerelease) {
          const feedText = await fetchText(
            `${repoWebBase}/releases/latest/download/${encodeURIComponent(feedFile)}`,
          );
          return await buildPendingFromFeed(parseSimpleUpdateYaml(feedText));
        }

        const atomXml = await fetchText(
          `${repoWebBase}/releases.atom`,
          "application/atom+xml, application/xml, text/xml",
        );
        const candidates = parseGitHubReleasesAtom(atomXml)
          .filter((entry) => desktopUpdateChannelOf(entry.version) === channel)
          .toSorted((left, right) => compareSemverVersions(right.version, left.version))
          .slice(0, 3);

        let lastError: unknown = new Error(
          `No ${channel} release entries found in ${repoWebBase}/releases.atom.`,
        );
        for (const entry of candidates) {
          try {
            const feedText = await fetchText(
              `${repoWebBase}/releases/download/${encodeURIComponent(entry.tagName)}/${encodeURIComponent(feedFile)}`,
            );
            return await buildPendingFromFeed(parseSimpleUpdateYaml(feedText), entry);
          } catch (error) {
            lastError = error;
          }
        }
        throw lastError;
      };

      let webError: unknown = null;
      try {
        const webResult = await resolveFromGitHubWebFeed();
        if (webResult.kind === "not-available") {
          emit("update-not-available");
          return;
        }
        pendingRelease = webResult.release;
        emit("update-available", {
          version: webResult.release.version,
          releaseName: webResult.release.releaseName,
          ...(webResult.release.releaseNotes !== undefined
            ? { releaseNotes: webResult.release.releaseNotes }
            : {}),
          ...(webResult.release.releaseDate !== undefined
            ? { releaseDate: webResult.release.releaseDate }
            : {}),
        });
        return;
      } catch (error) {
        webError = error;
      }

      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(feedTarget.owner)}/${encodeURIComponent(feedTarget.repo)}/releases?per_page=20`;
      let rawJson: string;
      try {
        rawJson = await fetchText(apiUrl, "application/vnd.github+json");
      } catch (apiError) {
        if (
          webError instanceof Error &&
          !webError.message.startsWith("HTTP 404") &&
          apiError instanceof Error &&
          apiError.message.startsWith("HTTP 403")
        ) {
          throw webError;
        }
        throw apiError;
      }
      const parsed: unknown = JSON.parse(rawJson);
      if (!isGitHubReleaseArray(parsed)) {
        throw new Error("Unexpected GitHub releases response shape.");
      }

      const picked = pickLatestGitHubRelease(parsed, {
        currentVersion: deps.currentVersion,
        channel,
        allowPrerelease,
        allowDowngrade: allowDowngradeState,
        targetArch,
        platform: deps.platform,
        linuxPackageType,
      });
      if (picked === null) {
        emit("update-not-available");
        return;
      }

      let expectedSha256: string | undefined;
      let expectedSha512: string | undefined;

      if (picked.assets.checksumsAsset !== undefined) {
        const checksumsText = await fetchText(
          picked.assets.checksumsAsset.browser_download_url,
        ).catch(() => null);
        if (checksumsText !== null) {
          expectedSha256 = parseChecksums(checksumsText).get(picked.assets.asset.name);
        }
      }
      if (picked.assets.feedYamlAsset !== undefined) {
        const feedText = await fetchText(picked.assets.feedYamlAsset.browser_download_url).catch(
          () => null,
        );
        if (feedText !== null) {
          const parsedFeed = parseSimpleUpdateYaml(feedText);
          const matchedEntry = selectAssetEntryFromFeed(
            parsedFeed,
            targetArch,
            deps.platform,
            linuxPackageType,
          );
          expectedSha512 = resolveFeedSha512(parsedFeed, matchedEntry);
        }
      }

      pendingRelease = {
        version: picked.version,
        fileName: picked.assets.asset.name,
        downloadUrl: picked.assets.asset.browser_download_url,
        releaseName: picked.releaseName,
        releaseNotes: picked.releaseNotes,
        ...(picked.releaseDate !== undefined ? { releaseDate: picked.releaseDate } : {}),
        ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
        ...(expectedSha512 !== undefined ? { expectedSha512 } : {}),
      };

      emit("update-available", {
        version: picked.version,
        releaseName: picked.releaseName,
        ...(picked.releaseNotes !== undefined ? { releaseNotes: picked.releaseNotes } : {}),
        ...(picked.releaseDate !== undefined ? { releaseDate: picked.releaseDate } : {}),
      });
      return;
    }

    const baseUrl = feedTarget.url.replace(/\/+$/, "");
    const feedFile = updateFeedFileName(channel, deps.platform, targetArch);
    const feedText = await fetchText(`${baseUrl}/${feedFile}`);
    const parsedFeed = parseSimpleUpdateYaml(feedText);
    const offeredVersion = parsedFeed.version?.trim().replace(/^v/i, "");
    if (!offeredVersion || parseSemver(offeredVersion) === null) {
      throw new Error(`Update feed ${feedFile} did not declare a valid version.`);
    }

    const matchesChannel = desktopUpdateChannelOf(offeredVersion) === channel;
    const cmp = compareSemverVersions(offeredVersion, deps.currentVersion);
    const shouldOffer =
      matchesChannel &&
      (cmp > 0 || (allowDowngradeState && offeredVersion !== deps.currentVersion));
    if (!shouldOffer) {
      emit("update-not-available");
      return;
    }

    const assetEntry = selectAssetEntryFromFeed(
      parsedFeed,
      targetArch,
      deps.platform,
      linuxPackageType,
    );
    if (assetEntry === null) {
      throw new Error(`Update feed ${feedFile} did not include a ${assetLabel} asset.`);
    }

    const downloadUrl = /^https?:\/\//i.test(assetEntry.url)
      ? assetEntry.url
      : `${baseUrl}/${assetEntry.url.replace(/^\/+/, "")}`;
    const fileName = NodePath.posix.basename(new URL(downloadUrl).pathname) || assetEntry.url;
    const expectedSha512 = resolveFeedSha512(parsedFeed, assetEntry);

    pendingRelease = {
      version: offeredVersion,
      fileName,
      downloadUrl,
      releaseName: `AiHub-T3 v${offeredVersion}`,
      releaseNotes: undefined,
      ...(parsedFeed.releaseDate !== undefined ? { releaseDate: parsedFeed.releaseDate } : {}),
      ...(expectedSha512 !== undefined ? { expectedSha512 } : {}),
    };

    emit("update-available", {
      version: offeredVersion,
      releaseName: pendingRelease.releaseName,
      ...(parsedFeed.releaseDate !== undefined ? { releaseDate: parsedFeed.releaseDate } : {}),
    });
  };

  const performDownload = async (): Promise<void> => {
    const release = pendingRelease;
    if (release === null) {
      throw new Error("No pending update has been resolved. Check for updates first.");
    }

    const versionDir = NodePath.join(deps.updatesDir, release.version);
    await NodeFSP.mkdir(versionDir, { recursive: true });
    const archivePath = NodePath.join(versionDir, release.fileName);
    const partPath = `${archivePath}.part-${NodeCrypto.randomUUID()}`;

    try {
      const response = await deps.fetch(release.downloadUrl, {
        headers: {
          "User-Agent": `AiHub-T3/${deps.currentVersion}`,
        },
      });
      if (!response.ok) {
        throw new Error(
          `Failed to download update: HTTP ${response.status} ${response.statusText}`,
        );
      }

      const contentLengthHeader = response.headers.get("content-length");
      const totalBytes =
        contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader)
          ? Number.parseInt(contentLengthHeader, 10)
          : null;

      const sha256Hash = NodeCrypto.createHash("sha256");
      const sha512Hash = NodeCrypto.createHash("sha512");
      let downloadedBytes = 0;
      let lastReportedPercent = -1;

      const emitProgress = (percent: number) => {
        const rounded = Math.max(0, Math.min(100, Math.floor(percent)));
        if (rounded !== lastReportedPercent) {
          lastReportedPercent = rounded;
          emit("download-progress", { percent: rounded });
        }
      };

      const handle = await NodeFSP.open(partPath, "w");
      try {
        if (response.body !== null) {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.byteLength === 0) continue;
            sha256Hash.update(value);
            sha512Hash.update(value);
            await handle.write(value);
            downloadedBytes += value.byteLength;
            if (totalBytes !== null && totalBytes > 0) {
              emitProgress((downloadedBytes / totalBytes) * 100);
            }
          }
        } else {
          const bytes = new Uint8Array(await response.arrayBuffer());
          sha256Hash.update(bytes);
          sha512Hash.update(bytes);
          await handle.write(bytes);
          emitProgress(100);
        }
      } finally {
        await handle.close();
      }

      const actualSha256 = sha256Hash.digest("hex").toLowerCase();
      const actualSha512 = sha512Hash.digest("base64");

      if (release.expectedSha256 !== undefined && actualSha256 !== release.expectedSha256) {
        throw new Error(
          `SHA-256 mismatch for ${release.fileName}: expected ${release.expectedSha256}, got ${actualSha256}.`,
        );
      }
      if (release.expectedSha512 !== undefined && actualSha512 !== release.expectedSha512) {
        throw new Error(`SHA-512 checksum mismatch for ${release.fileName}.`);
      }

      await NodeFSP.rename(partPath, archivePath);
      downloadedArchive = { version: release.version, archivePath };
      emitProgress(100);
      emit("update-downloaded", {
        version: release.version,
        downloadedFile: archivePath,
        releaseName: release.releaseName,
        ...(release.releaseNotes !== undefined ? { releaseNotes: release.releaseNotes } : {}),
        ...(release.releaseDate !== undefined ? { releaseDate: release.releaseDate } : {}),
      });
    } catch (error) {
      await NodeFSP.rm(partPath, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const performQuitAndInstall = async (): Promise<void> => {
    const downloaded = downloadedArchive;
    if (downloaded === null) {
      throw new Error("No downloaded update archive is ready to install.");
    }

    if (deps.platform === "linux") {
      const linuxPackageType: LinuxUpdatePackageType | null =
        deps.linuxPackageType === "deb" || deps.linuxPackageType === "appimage"
          ? deps.linuxPackageType
          : deps.appImagePath && deps.appImagePath.trim().length > 0
            ? "appimage"
            : null;

      if (linuxPackageType === "deb") {
        await NodeFSP.access(downloaded.archivePath, NodeFS.constants.R_OK);
        await (deps.installDeb ?? installDebPackage)(downloaded.archivePath);
        deps.relaunchApp?.();
        deps.exitApp(0);
        return;
      }

      if (linuxPackageType === "appimage") {
        const rawAppImagePath = deps.appImagePath?.trim();
        if (!rawAppImagePath) {
          throw new Error("Cannot locate the running AppImage path (APPIMAGE is unset).");
        }
        await NodeFSP.access(downloaded.archivePath, NodeFS.constants.R_OK);
        const targetAppImagePath = await NodeFSP.realpath(rawAppImagePath).catch(
          () => rawAppImagePath,
        );
        const targetParent = NodePath.dirname(targetAppImagePath);
        await NodeFSP.access(targetParent, NodeFS.constants.W_OK);

        const stagingRoot = NodePath.join(deps.updatesDir, `staging-${NodeCrypto.randomUUID()}`);
        await NodeFSP.mkdir(stagingRoot, { recursive: true });
        try {
          const backupAppImagePath = `${targetAppImagePath}.bak`;
          const scriptPath = NodePath.join(stagingRoot, "swap.sh");
          const scriptContent = buildLinuxAppImageSwapHelperScript({
            oldPid: deps.currentPid ?? process.pid,
            stagedAppImagePath: downloaded.archivePath,
            targetAppImagePath,
            backupAppImagePath,
            stagingRoot,
            ...(deps.openCommand !== undefined ? { openCommand: deps.openCommand } : {}),
          });
          await NodeFSP.writeFile(scriptPath, scriptContent, { encoding: "utf-8", mode: 0o755 });
          deps.spawnHelper(scriptPath);
          deps.exitApp(0);
          return;
        } catch (error) {
          await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      }

      throw new Error("Automatic updates on Linux require the AppImage or the .deb package.");
    }

    if (deps.platform !== "darwin") {
      throw new Error(
        `In-app self-update is only supported on macOS and Linux (got ${deps.platform}).`,
      );
    }

    const targetAppPath = resolveMacAppBundlePath(deps.execPath);
    if (targetAppPath === null) {
      throw new Error("Cannot locate the running .app bundle for in-place replacement.");
    }
    if (targetAppPath.startsWith("/Volumes/")) {
      throw new Error(
        "Move AiHub-T3.app out of the mounted disk image into Applications before installing updates.",
      );
    }

    const targetParent = NodePath.dirname(targetAppPath);
    await NodeFSP.access(targetParent, NodeFS.constants.W_OK);

    const stagingRoot = NodePath.join(deps.updatesDir, `staging-${NodeCrypto.randomUUID()}`);
    const extractDir = NodePath.join(stagingRoot, "extract");
    await NodeFSP.mkdir(extractDir, { recursive: true });

    try {
      await deps.extractZip(downloaded.archivePath, extractDir);
      const stagedAppPath = await findSingleAppBundle(extractDir);
      const backupAppPath = `${targetAppPath}.bak`;
      const scriptPath = NodePath.join(stagingRoot, "swap.sh");
      const scriptContent = buildMacSwapHelperScript({
        oldPid: deps.currentPid ?? process.pid,
        stagedAppPath,
        targetAppPath,
        backupAppPath,
        stagingRoot,
        signIdentity:
          deps.macSignIdentity === undefined
            ? DEFAULT_MAC_LOCAL_SIGN_IDENTITY
            : deps.macSignIdentity,
        ...(deps.openCommand !== undefined ? { openCommand: deps.openCommand } : {}),
      });
      await NodeFSP.writeFile(scriptPath, scriptContent, { encoding: "utf-8", mode: 0o755 });
      deps.spawnHelper(scriptPath);
      deps.exitApp(0);
    } catch (error) {
      await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };

  return {
    setFeedURL: (options) =>
      Effect.sync(() => {
        feedOverride = options;
      }),
    setAutoDownload: () => Effect.void,
    setAutoInstallOnAppQuit: () => Effect.void,
    setChannel: (nextChannel) =>
      Effect.sync(() => {
        channel = nextChannel === "nightly" ? "nightly" : "latest";
      }),
    setAllowPrerelease: (value) =>
      Effect.sync(() => {
        allowPrerelease = value;
      }),
    allowDowngrade: Effect.sync(() => allowDowngradeState),
    setAllowDowngrade: (value) =>
      Effect.sync(() => {
        allowDowngradeState = value;
      }),
    setFullChangelog: () => Effect.void,
    setDisableDifferentialDownload: () => Effect.void,
    checkForUpdates: (_manualInstall) =>
      Effect.tryPromise({
        try: () => performCheck(),
        catch: (cause) => deps.errors.makeCheckError(channel, cause),
      }),
    downloadUpdate: Effect.tryPromise({
      try: () => performDownload(),
      catch: (cause) => deps.errors.makeDownloadError(channel, cause),
    }),
    prepareInstall: Effect.void,
    quitAndInstall: Effect.fn("AiHubSelfUpdater.quitAndInstall")(function* ({
      isSilent,
      isForceRunAfter,
    }) {
      return yield* Effect.tryPromise({
        try: () => performQuitAndInstall(),
        catch: (cause) =>
          deps.errors.makeQuitError({
            channel,
            isSilent,
            isForceRunAfter,
            cause,
          }),
      });
    }),
    on: Effect.fn("AiHubSelfUpdater.on")(function* (eventName, listener) {
      const untyped = listener as unknown as (...args: Array<unknown>) => void;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          let bucket = listeners.get(eventName);
          if (bucket === undefined) {
            bucket = new Set();
            listeners.set(eventName, bucket);
          }
          bucket.add(untyped);
        }),
        () =>
          Effect.sync(() => {
            const bucket = listeners.get(eventName);
            if (bucket !== undefined) {
              bucket.delete(untyped);
              if (bucket.size === 0) listeners.delete(eventName);
            }
          }),
      );
    }),
  };
}

export function runDittoExtract(archivePath: string, destinationDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("ditto", ["-xk", archivePath, destinationDir], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`ditto exited with code ${code}: ${stderr.trim()}`));
      }
    });
  });
}

export function spawnDetachedShellScript(scriptPath: string): void {
  const child = NodeChildProcess.spawn("/bin/sh", [scriptPath], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

export function readLinuxPackageType(
  packageTypePath: string,
  appImagePath: string | null,
): LinuxUpdatePackageType | null {
  try {
    const raw = NodeFS.readFileSync(packageTypePath, "utf-8").trim();
    if (raw === "deb") return "deb";
  } catch {
    // Non-.deb installs do not ship a package-type marker.
  }
  return appImagePath && appImagePath.trim().length > 0 ? "appimage" : null;
}

function findExecutableOnPath(command: string, pathEnv: string): string | null {
  for (const dir of pathEnv.split(NodePath.delimiter)) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, command);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export function installDebPackage(
  debPath: string,
  options?: {
    readonly pathEnv?: string;
    readonly isRoot?: boolean;
  },
): Promise<void> {
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? "";
  const dpkgPath = findExecutableOnPath("dpkg", pathEnv);
  const aptGetPath = dpkgPath === null ? findExecutableOnPath("apt-get", pathEnv) : null;
  if (dpkgPath === null && aptGetPath === null) {
    return Promise.reject(
      new Error("Neither dpkg nor apt-get was found. Cannot install .deb package."),
    );
  }

  const installerBin = dpkgPath ?? aptGetPath!;
  const installerArgs =
    dpkgPath !== null ? ["-i", debPath] : ["install", "-y", "--allow-downgrades", debPath];
  const isRoot =
    options?.isRoot ?? (typeof process.getuid === "function" && process.getuid() === 0);

  let command = installerBin;
  let args: ReadonlyArray<string> = installerArgs;
  if (!isRoot) {
    const pkexecPath = findExecutableOnPath("pkexec", pathEnv);
    if (pkexecPath !== null) {
      command = pkexecPath;
      args = ["--disable-internal-agent", installerBin, ...installerArgs];
    } else {
      const sudoPath = findExecutableOnPath("sudo", pathEnv);
      if (sudoPath === null) {
        return Promise.reject(
          new Error("pkexec or passwordless sudo is required to install .deb updates."),
        );
      }
      command = sudoPath;
      args = ["-n", installerBin, ...installerArgs];
    }
  }

  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      env: { ...process.env, PATH: pathEnv },
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        const detail = stderr.trim();
        reject(
          new Error(
            `${NodePath.basename(command)} exited with code ${code ?? "signal"}${detail ? `: ${detail}` : ""}`,
          ),
        );
      }
    });
  });
}
