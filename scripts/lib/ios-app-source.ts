export interface GitHubReleaseAssetSummary {
  readonly name: string;
  readonly browser_download_url: string;
  readonly size: number;
  readonly updated_at?: string;
}

export interface GitHubReleaseSummary {
  readonly tag_name: string;
  readonly name?: string | null;
  readonly body?: string | null;
  readonly draft?: boolean;
  readonly published_at?: string | null;
  readonly created_at?: string | null;
  readonly assets?: ReadonlyArray<GitHubReleaseAssetSummary>;
}

export interface IosAppSourceVersionEntry {
  readonly version: string;
  readonly buildVersion: string;
  readonly date: string;
  readonly localizedDescription: string;
  readonly downloadURL: string;
  readonly size: number;
}

export interface IosAppSourceAppEntry {
  readonly name: string;
  readonly bundleIdentifier: string;
  readonly developerName: string;
  readonly subtitle: string;
  readonly localizedDescription: string;
  readonly iconURL: string;
  readonly tintColor: string;
  readonly version: string;
  readonly buildVersion: string;
  readonly versionDate: string;
  readonly versionDescription: string;
  readonly downloadURL: string;
  readonly size: number;
  readonly versions: ReadonlyArray<IosAppSourceVersionEntry>;
}

export interface IosAppSourceDocument {
  readonly name: string;
  readonly identifier: string;
  readonly subtitle: string;
  readonly description: string;
  readonly iconURL: string;
  readonly website: string;
  readonly sourceURL: string;
  readonly apps: ReadonlyArray<IosAppSourceAppEntry>;
  readonly news: ReadonlyArray<never>;
}

const SIDELOAD_IPA_SUFFIX = "-ios-unsigned.ipa";
const FULL_IPA_SUFFIX = "-ios-full-unsigned.ipa";
const MAX_VERSION_DESCRIPTION_LENGTH = 800;

export function numericIosVersionFromTag(tagName: string): string {
  const candidate = tagName.trim().replace(/^v/i, "");
  const match = candidate.match(/^(\d+\.\d+\.\d+)/);
  return match?.[1] ?? "2.5.0";
}

function fallbackBuildVersionFromTag(tagName: string): string {
  const match = tagName.trim().match(/-aihub\.(\d+)$/i);
  return match?.[1] ?? "1";
}

function formatReleaseDescription(tagName: string, body: string | null | undefined): string {
  const trimmedBody = (body ?? "").trim();
  const prefix = `AiHub-T3 ${tagName}`;
  if (trimmedBody.length === 0) {
    return prefix;
  }
  const combined = trimmedBody.startsWith(prefix) ? trimmedBody : `${prefix}\n\n${trimmedBody}`;
  if (combined.length <= MAX_VERSION_DESCRIPTION_LENGTH) {
    return combined;
  }
  return `${combined.slice(0, MAX_VERSION_DESCRIPTION_LENGTH - 1).trimEnd()}…`;
}

function selectPreferredIosAsset(
  assets: ReadonlyArray<GitHubReleaseAssetSummary> | undefined,
): GitHubReleaseAssetSummary | null {
  if (!assets || assets.length === 0) return null;
  const sideload = assets.find((asset) => asset.name.toLowerCase().endsWith(SIDELOAD_IPA_SUFFIX));
  if (sideload) return sideload;
  const full = assets.find((asset) => asset.name.toLowerCase().endsWith(FULL_IPA_SUFFIX));
  if (full) return full;
  return assets.find((asset) => asset.name.toLowerCase().endsWith(".ipa")) ?? null;
}

export function buildIosAppSourceDocument(input: {
  readonly repo: string;
  readonly releases: ReadonlyArray<GitHubReleaseSummary>;
  readonly currentTag?: string;
  readonly currentBuildNumber?: string;
  readonly sourceBranch?: string;
  readonly fallbackDate?: string;
}): IosAppSourceDocument | null {
  const sourceBranch = input.sourceBranch ?? "ios-repo";
  const owner = input.repo.split("/")[0] || "RyderSoul";
  const iconURL = `https://raw.githubusercontent.com/${input.repo}/main/assets/prod/black-ios-1024.png`;
  const website = `https://github.com/${input.repo}`;
  const sourceURL = `https://raw.githubusercontent.com/${input.repo}/${sourceBranch}/appsource.json`;

  const versions: Array<IosAppSourceVersionEntry> = [];
  for (const release of input.releases) {
    if (release.draft) continue;
    const ipaAsset = selectPreferredIosAsset(release.assets);
    if (!ipaAsset) continue;
    const isCurrent =
      input.currentTag !== undefined &&
      release.tag_name.trim() === input.currentTag.trim() &&
      input.currentBuildNumber !== undefined &&
      /^\d+$/.test(input.currentBuildNumber.trim());
    const date =
      ipaAsset.updated_at ??
      release.published_at ??
      release.created_at ??
      input.fallbackDate ??
      "1970-01-01T00:00:00.000Z";
    versions.push({
      version: numericIosVersionFromTag(release.tag_name),
      buildVersion: isCurrent
        ? input.currentBuildNumber!.trim()
        : fallbackBuildVersionFromTag(release.tag_name),
      date,
      localizedDescription: formatReleaseDescription(release.tag_name, release.body),
      downloadURL: ipaAsset.browser_download_url,
      size: ipaAsset.size,
    });
  }

  versions.sort((left, right) => right.date.localeCompare(left.date));
  const latest = versions[0];
  if (!latest) return null;

  return {
    name: "AiHub-T3",
    identifier: "com.aihub.t3code.source",
    subtitle: "AiHub-T3 iOS Releases",
    description: `Self-signable unsigned iOS IPA feed for AiHub-T3 (${input.repo}).`,
    iconURL,
    website,
    sourceURL,
    apps: [
      {
        name: "AiHub-T3",
        bundleIdentifier: "com.aihub.t3code",
        developerName: owner,
        subtitle: "Remote coding agent client",
        localizedDescription:
          "Local-first multi-host coding agent client for iOS (AiHub-T3 fork). Sign with your own certificate using the same com.aihub.t3code bundle ID to upgrade in place.",
        iconURL,
        tintColor: "#111111",
        version: latest.version,
        buildVersion: latest.buildVersion,
        versionDate: latest.date,
        versionDescription: latest.localizedDescription,
        downloadURL: latest.downloadURL,
        size: latest.size,
        versions,
      },
    ],
    news: [],
  };
}

export function parseGitHubReleasesJson(raw: string): ReadonlyArray<GitHubReleaseSummary> {
  return JSON.parse(raw) as ReadonlyArray<GitHubReleaseSummary>;
}

export function serializeIosAppSourceDocument(doc: IosAppSourceDocument): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
