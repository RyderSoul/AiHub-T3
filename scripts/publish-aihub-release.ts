#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Release script computes SHA256SUMS and invokes build/gh CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  cliArchiveFileName,
  desktopUpdateChannelOf,
  parseChecksums,
  updateFeedFileName,
} from "@t3tools/shared/cliRelease";
import { parseSemver } from "@t3tools/shared/semver";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  buildIosAppSourceDocument,
  parseGitHubReleasesJson,
  serializeIosAppSourceDocument,
} from "./lib/ios-app-source.ts";
import { releasePackageFiles } from "./lib/tagged-source-version.ts";
import { updateReleasePackageVersions } from "./update-release-package-versions.ts";

export type ReleasePlatform = "mac" | "linux";
export type ReleaseArch = "arm64" | "x64";

const ReleasePlatformSchema = Schema.Literals(["mac", "linux"]);
const ReleaseArchSchema = Schema.Literals(["arm64", "x64"]);

class PublishAiHubReleaseError extends Schema.TaggedError<PublishAiHubReleaseError>()(
  "PublishAiHubReleaseError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isPublishAiHubReleaseError = Schema.is(PublishAiHubReleaseError);

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");

function toPublishError(detail: string, cause?: unknown): PublishAiHubReleaseError {
  if (isPublishAiHubReleaseError(cause)) return cause;
  const suffix =
    cause instanceof Error ? `: ${cause.message}` : cause !== undefined ? `: ${String(cause)}` : "";
  return new PublishAiHubReleaseError({
    detail: `${detail}${suffix}`,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function readDesktopBaseVersion(): string {
  const pkgRaw = NodeFS.readFileSync(
    NodePath.join(REPO_ROOT, "apps/desktop/package.json"),
    "utf-8",
  );
  const parsed = JSON.parse(pkgRaw) as { readonly version?: unknown };
  if (typeof parsed.version !== "string") {
    throw new Error("Missing version in apps/desktop/package.json.");
  }
  const semver = parseSemver(parsed.version);
  if (semver === null) {
    throw new Error(`Invalid base version "${parsed.version}" in apps/desktop/package.json.`);
  }
  return `${semver.major}.${semver.minor}.${semver.patch}`;
}

export function computeNextAiHubVersion(
  baseVersion: string,
  existingTagNames: ReadonlyArray<string>,
): string {
  const base = parseSemver(baseVersion);
  if (base === null) {
    throw new Error(`Unable to parse desktop base version "${baseVersion}".`);
  }
  // Bump patch above upstream base so SemVer treats X.Y.(Z+1)-aihub.N as newer than X.Y.Z.
  const targetPrefix = `${base.major}.${base.minor}.${base.patch + 1}-aihub.`;
  let maxBuild = 0;
  for (const tagName of existingTagNames) {
    const normalized = tagName.trim().replace(/^v/i, "");
    if (!normalized.startsWith(targetPrefix)) continue;
    const suffix = Number.parseInt(normalized.slice(targetPrefix.length), 10);
    if (Number.isInteger(suffix) && suffix > maxBuild) {
      maxBuild = suffix;
    }
  }
  return `${targetPrefix}${maxBuild + 1}`;
}

function nextAiHubVersion(repo: string): string {
  const baseVersion = readDesktopBaseVersion();
  const res = NodeChildProcess.spawnSync(
    "gh",
    ["release", "list", "--repo", repo, "--limit", "100", "--json", "tagName"],
    { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  const existingTags: Array<string> = [];
  if (res.status === 0 && res.stdout.trim().length > 0) {
    const entries = JSON.parse(res.stdout) as ReadonlyArray<{ readonly tagName?: unknown }>;
    for (const entry of entries) {
      if (typeof entry.tagName === "string") {
        existingTags.push(entry.tagName);
      }
    }
  }
  return computeNextAiHubVersion(baseVersion, existingTags);
}

export interface PlatformReleasePlan {
  readonly platform: ReleasePlatform;
  readonly arch: ReleaseArch;
  readonly version: string;
  readonly channel: "latest" | "nightly";
  readonly desktopTarget: "dmg" | "AppImage";
  readonly feedFileName: string;
  readonly cliArchiveName?: string;
  readonly requiredAssets: ReadonlyArray<string>;
  readonly checksumAssets: ReadonlyArray<string>;
}

export function resolvePlatformReleasePlan(input: {
  readonly platform: ReleasePlatform;
  readonly arch: ReleaseArch;
  readonly version: string;
  readonly includeCli: boolean;
}): PlatformReleasePlan {
  const channel = desktopUpdateChannelOf(input.version);
  if (input.platform === "mac") {
    const feedFileName = updateFeedFileName(channel, "darwin", input.arch);
    const zipName = `AiHub-T3-${input.version}-${input.arch}.zip`;
    const dmgName = `AiHub-T3-${input.version}-${input.arch}.dmg`;
    return {
      platform: "mac",
      arch: input.arch,
      version: input.version,
      channel,
      desktopTarget: "dmg",
      feedFileName,
      requiredAssets: [zipName, dmgName, feedFileName],
      checksumAssets: [zipName, dmgName],
    };
  }

  const appImageArch = input.arch === "x64" ? "x86_64" : "arm64";
  const debArch = input.arch === "x64" ? "amd64" : "arm64";
  const appImagePrefix = channel === "nightly" ? "AiHub-T3-Nightly" : "AiHub-T3";
  const appImageName = `${appImagePrefix}-${appImageArch}.AppImage`;
  const debName = `AiHub-T3-${input.version}-${debArch}.deb`;
  const feedFileName = updateFeedFileName(channel, "linux", input.arch);
  const cliArchiveName = input.includeCli
    ? cliArchiveFileName(input.version, input.arch === "x64" ? "linux-x64" : "linux-arm64")
    : undefined;

  return {
    platform: "linux",
    arch: input.arch,
    version: input.version,
    channel,
    desktopTarget: "AppImage",
    feedFileName,
    ...(cliArchiveName !== undefined ? { cliArchiveName } : {}),
    requiredAssets: [
      appImageName,
      debName,
      feedFileName,
      ...(cliArchiveName !== undefined ? [cliArchiveName] : []),
    ],
    checksumAssets: [
      appImageName,
      debName,
      ...(cliArchiveName !== undefined ? [cliArchiveName] : []),
    ],
  };
}

export function isChecksummedAsset(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return (
    lower.endsWith(".zip") ||
    lower.endsWith(".dmg") ||
    lower.endsWith(".appimage") ||
    lower.endsWith(".deb") ||
    lower.endsWith(".tar.gz") ||
    lower.endsWith(".ipa") ||
    lower.endsWith(".apk")
  );
}

export function isPublishableReleaseAsset(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower === "sha256sums" || lower === "builder-debug.yml") {
    return false;
  }
  return isChecksummedAsset(fileName) || lower.endsWith(".yml") || lower.endsWith(".blockmap");
}

export function mergeChecksums(
  existingText: string | null,
  updates: ReadonlyMap<string, string>,
): string {
  const merged = new Map<string, string>(existingText ? parseChecksums(existingText) : []);
  for (const [fileName, sha256] of updates) {
    merged.set(fileName, sha256.toLowerCase());
  }
  const sortedNames = [...merged.keys()].toSorted((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `${sortedNames.map((name) => `${merged.get(name)!}  ${name}`).join("\n")}\n`;
}

function runOrFail(
  command: string,
  args: ReadonlyArray<string>,
  envOverrides: Readonly<Record<string, string>> = {},
): Effect.Effect<void, PublishAiHubReleaseError> {
  return Effect.try({
    try: () => {
      const result = NodeChildProcess.spawnSync(command, args, {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: {
          ...process.env,
          ...envOverrides,
        },
      });
      if (result.status !== 0) {
        throw new Error(
          `Command failed (${result.status ?? "signal"}): ${command} ${args.join(" ")}`,
        );
      }
    },
    catch: (cause) => toPublishError(`Failed running ${command}`, cause),
  });
}

async function computeSha256(filePath: string): Promise<string> {
  const bytes = await NodeFSP.readFile(filePath);
  return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function resolveRustTarget(platform: ReleasePlatform, arch: ReleaseArch): string {
  if (platform === "linux") {
    return arch === "arm64" ? "aarch64-unknown-linux-gnu" : "x86_64-unknown-linux-gnu";
  }
  return arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
}

const resolveVersionString = Effect.fn("publishAiHubRelease.resolveVersionString")(function* (
  explicitVersion: Option.Option<string>,
  repo: string,
) {
  const resolvedVersion = yield* Effect.try({
    try: () =>
      Option.getOrElse(explicitVersion, () => nextAiHubVersion(repo))
        .trim()
        .replace(/^v/i, ""),
    catch: (cause) => toPublishError("Failed to resolve release version", cause),
  });
  if (parseSemver(resolvedVersion) === null) {
    return yield* new PublishAiHubReleaseError({
      detail: `Invalid release --build-version "${resolvedVersion}".`,
    });
  }
  return resolvedVersion;
});

const withAlignedReleaseVersions = Effect.fn("publishAiHubRelease.withAlignedReleaseVersions")(
  function* <A, E, R>(version: string, effect: Effect.Effect<A, E, R>) {
    const originals = yield* Effect.forEach(
      releasePackageFiles,
      (relativePath) =>
        Effect.tryPromise({
          try: async () => {
            const filePath = NodePath.join(REPO_ROOT, relativePath);
            return {
              filePath,
              contents: await NodeFSP.readFile(filePath, "utf-8"),
            };
          },
          catch: (cause) => toPublishError("Failed to read release package manifests", cause),
        }),
      { concurrency: 4 },
    );

    return yield* updateReleasePackageVersions(version, { rootDir: REPO_ROOT }).pipe(
      Effect.mapError((cause) => toPublishError("Failed to align release package versions", cause)),
      Effect.andThen(effect),
      Effect.ensuring(
        Effect.promise(async () => {
          for (const original of originals) {
            await NodeFSP.writeFile(original.filePath, original.contents, "utf-8").catch(
              () => undefined,
            );
          }
        }),
      ),
    );
  },
);

const buildLinuxCliArchive = Effect.fn("publishAiHubRelease.buildLinuxCliArchive")(
  function* (input: {
    readonly arch: ReleaseArch;
    readonly version: string;
    readonly channel: "latest" | "nightly";
    readonly outputDir: string;
    readonly smokeTestCli: boolean;
  }) {
    const rustTarget = resolveRustTarget("linux", input.arch);
    const resourceKey = `linux-${input.arch}`;
    const binaryPath = NodePath.join(
      REPO_ROOT,
      "native/resource-monitor/target",
      rustTarget,
      "release/t3-resource-monitor",
    );
    const reuseResourceMonitor = yield* Config.Boolean(
      "T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR",
    ).pipe(
      Config.withDefault(false),
      Effect.orElseSucceed(() => false),
    );

    if (!reuseResourceMonitor || !NodeFS.existsSync(binaryPath)) {
      yield* Console.log(`[release:aihub] Building native resource-monitor (${rustTarget})...`);
      yield* runOrFail("cargo", [
        "build",
        "--locked",
        "--release",
        "--manifest-path",
        "native/resource-monitor/Cargo.toml",
        "--target",
        rustTarget,
      ]);
    }

    const brand = input.channel === "nightly" ? "nightly" : "production";
    yield* runOrFail("node", [
      "scripts/apply-web-brand-assets.ts",
      brand,
      "apps/server/dist/client",
    ]);

    yield* Console.log(`[release:aihub] Building standalone Linux CLI (${input.arch})...`);
    yield* runOrFail("node", ["apps/server/scripts/cli.ts", "build-exe", "--verbose"], {
      T3CODE_TELEMETRY_CHANNEL: "dev",
    });

    const tempMonitorRoot = yield* Effect.tryPromise({
      try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "aihub-cli-monitor-")),
      catch: (cause) =>
        toPublishError("Failed to create temp directory for CLI resource monitor", cause),
    });

    yield* Effect.tryPromise({
      try: async () => {
        const stagedDir = NodePath.join(tempMonitorRoot, resourceKey);
        await NodeFSP.mkdir(stagedDir, { recursive: true });
        await NodeFSP.copyFile(binaryPath, NodePath.join(stagedDir, "t3-resource-monitor"));
        await NodeFSP.chmod(NodePath.join(stagedDir, "t3-resource-monitor"), 0o755);
      },
      catch: (cause) => toPublishError("Failed to stage resource-monitor for CLI archive", cause),
    }).pipe(
      Effect.andThen(
        runOrFail("node", [
          "scripts/build-cli-archive.ts",
          "--platform",
          "linux",
          "--arch",
          input.arch,
          "--version",
          input.version,
          "--resource-monitor-dir",
          tempMonitorRoot,
          "--output-dir",
          input.outputDir,
        ]),
      ),
      Effect.andThen(
        input.smokeTestCli
          ? runOrFail("node", [
              "scripts/smoke-cli-archive.ts",
              "--archive",
              NodePath.join(
                input.outputDir,
                cliArchiveFileName(
                  input.version,
                  input.arch === "x64" ? "linux-x64" : "linux-arm64",
                ),
              ),
              "--expect-version",
              input.version,
            ])
          : Effect.void,
      ),
      Effect.ensuring(
        Effect.promise(() =>
          NodeFSP.rm(tempMonitorRoot, { recursive: true, force: true }).catch(() => undefined),
        ),
      ),
    );
  },
);

const publishStagedRelease = Effect.fn("publishAiHubRelease.publishStagedRelease")(
  function* (input: {
    readonly repo: string;
    readonly version: string;
    readonly assetsDir: string;
    readonly dryRun: boolean;
  }) {
    const assetsDir = NodePath.resolve(REPO_ROOT, input.assetsDir);
    const tagName = `v${input.version}`;

    const entries = yield* Effect.tryPromise({
      try: async () => {
        const names = await NodeFSP.readdir(assetsDir);
        const files: Array<string> = [];
        for (const name of names) {
          if (!isPublishableReleaseAsset(name)) continue;
          const fullPath = NodePath.join(assetsDir, name);
          const stat = await NodeFSP.stat(fullPath);
          if (stat.isFile()) files.push(name);
        }
        return files.toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0));
      },
      catch: (cause) => toPublishError(`Failed reading release assets in ${assetsDir}`, cause),
    });

    if (entries.length === 0) {
      return yield* new PublishAiHubReleaseError({
        detail: `No publishable release assets found in ${assetsDir}.`,
      });
    }

    const checksumUpdates = yield* Effect.tryPromise({
      try: async () => {
        const map = new Map<string, string>();
        for (const name of entries) {
          if (!isChecksummedAsset(name)) continue;
          map.set(name, await computeSha256(NodePath.join(assetsDir, name)));
        }
        return map;
      },
      catch: (cause) => toPublishError("Failed to compute SHA256SUMS", cause),
    });

    if (input.dryRun) {
      yield* Console.log("[release:aihub] publish dry-run");
      yield* Console.log(`  tag:       ${tagName}`);
      yield* Console.log(`  repo:      ${input.repo}`);
      yield* Console.log(`  assetsDir: ${assetsDir}`);
      yield* Console.log(`  assets:    ${entries.join(", ")}`);
      return;
    }

    const existingReleaseCheck = NodeChildProcess.spawnSync(
      "gh",
      ["release", "view", tagName, "--repo", input.repo, "--json", "tagName"],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const releaseExists = existingReleaseCheck.status === 0;

    let existingChecksums: string | null = null;
    if (releaseExists) {
      const tmpDir = yield* Effect.tryPromise({
        try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "aihub-existing-sums-")),
        catch: (cause) =>
          toPublishError("Failed creating temp directory for existing SHA256SUMS", cause),
      });
      const downloadedSumsPath = NodePath.join(tmpDir, "SHA256SUMS");
      const dl = NodeChildProcess.spawnSync(
        "gh",
        [
          "release",
          "download",
          tagName,
          "--repo",
          input.repo,
          "--pattern",
          "SHA256SUMS",
          "--output",
          downloadedSumsPath,
        ],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      if (dl.status === 0 && NodeFS.existsSync(downloadedSumsPath)) {
        existingChecksums = NodeFS.readFileSync(downloadedSumsPath, "utf-8");
      }
      yield* Effect.promise(() =>
        NodeFSP.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined),
      );
    }

    const checksumsPath = NodePath.join(assetsDir, "SHA256SUMS");
    yield* Effect.tryPromise({
      try: () =>
        NodeFSP.writeFile(
          checksumsPath,
          mergeChecksums(existingChecksums, checksumUpdates),
          "utf-8",
        ),
      catch: (cause) => toPublishError("Failed writing SHA256SUMS", cause),
    });

    const uploadPaths = [...entries.map((name) => NodePath.join(assetsDir, name)), checksumsPath];

    if (releaseExists) {
      yield* Console.log(
        `[release:aihub] Updating existing GitHub Release ${tagName} in ${input.repo}...`,
      );
      yield* runOrFail("gh", [
        "release",
        "upload",
        tagName,
        ...uploadPaths,
        "--repo",
        input.repo,
        "--clobber",
      ]);
    } else {
      yield* Console.log(
        `[release:aihub] Publishing GitHub Release ${tagName} to ${input.repo}...`,
      );
      yield* runOrFail("gh", [
        "release",
        "create",
        tagName,
        ...uploadPaths,
        "--repo",
        input.repo,
        "--title",
        `AiHub-T3 ${tagName}`,
        "--generate-notes",
      ]);
    }

    yield* Console.log(
      `[release:aihub] Published https://github.com/${input.repo}/releases/tag/${tagName}`,
    );
  },
);

const updateIosAppSource = Effect.fn("publishAiHubRelease.updateIosAppSource")(function* (input: {
  readonly repo: string;
  readonly currentTag: Option.Option<string>;
  readonly currentBuildNumber: Option.Option<string>;
  readonly outputPath: Option.Option<string>;
  readonly pushBranch: Option.Option<string>;
  readonly uploadToRelease: boolean;
  readonly dryRun: boolean;
}) {
  const releasesJson = yield* Effect.try({
    try: () => {
      const res = NodeChildProcess.spawnSync(
        "gh",
        ["api", `repos/${input.repo}/releases?per_page=30`],
        { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      if (res.status !== 0) {
        throw new Error(res.stderr?.trim() || `gh api exited with ${String(res.status)}`);
      }
      return parseGitHubReleasesJson(res.stdout);
    },
    catch: (cause) => toPublishError("Failed listing GitHub releases for iOS app source", cause),
  });

  const branchName = Option.getOrElse(input.pushBranch, () => "ios-repo");
  const currentTag = Option.getOrUndefined(input.currentTag);
  const currentBuildNumber = Option.getOrUndefined(input.currentBuildNumber);
  const fallbackDate = DateTime.formatIso(yield* DateTime.now);
  const doc = buildIosAppSourceDocument({
    repo: input.repo,
    releases: releasesJson,
    ...(currentTag !== undefined ? { currentTag } : {}),
    ...(currentBuildNumber !== undefined ? { currentBuildNumber } : {}),
    sourceBranch: branchName,
    fallbackDate,
  });

  if (doc === null) {
    yield* Console.log(
      `[release:aihub] Skipping iOS app source update: no published release in ${input.repo} has an .ipa asset yet.`,
    );
    return;
  }

  const serialized = serializeIosAppSourceDocument(doc);
  if (input.dryRun) {
    yield* Console.log(serialized);
    return;
  }

  const tempDir = yield* Effect.tryPromise({
    try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "aihub-ios-source-")),
    catch: (cause) => toPublishError("Failed creating temp directory for iOS app source", cause),
  });

  yield* Effect.ensuring(
    Effect.gen(function* () {
      const targetPath = Option.match(input.outputPath, {
        onNone: () => NodePath.join(tempDir, "appsource.json"),
        onSome: (explicit) => NodePath.resolve(REPO_ROOT, explicit),
      });
      yield* Effect.tryPromise({
        try: async () => {
          await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
          await NodeFSP.writeFile(targetPath, serialized, "utf-8");
        },
        catch: (cause) => toPublishError(`Failed writing ${targetPath}`, cause),
      });

      if (input.uploadToRelease && currentTag !== undefined) {
        yield* Console.log(
          `[release:aihub] Uploading appsource.json to release ${currentTag} in ${input.repo}...`,
        );
        yield* runOrFail("gh", [
          "release",
          "upload",
          currentTag,
          targetPath,
          "--repo",
          input.repo,
          "--clobber",
        ]);
      }

      if (Option.isSome(input.pushBranch)) {
        const repoDir = NodePath.join(tempDir, "repo");
        const remoteUrl = `https://github.com/${input.repo}.git`;
        yield* Effect.tryPromise({
          try: async () => {
            await NodeFSP.mkdir(repoDir, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(repoDir, "appsource.json"), serialized, "utf-8");
          },
          catch: (cause) => toPublishError("Failed staging ios-repo branch directory", cause),
        });
        const runGit = (args: ReadonlyArray<string>) =>
          Effect.try({
            try: () => {
              const res = NodeChildProcess.spawnSync("git", args, {
                cwd: repoDir,
                stdio: "inherit",
                env: {
                  ...process.env,
                  GIT_TERMINAL_PROMPT: "0",
                },
              });
              if (res.status !== 0) {
                throw new Error(`git ${args.join(" ")} failed (${res.status ?? "signal"})`);
              }
            },
            catch: (cause) => toPublishError("Failed publishing ios-repo branch", cause),
          });
        yield* runGit(["init", "-b", branchName]);
        yield* runGit(["config", "user.name", "github-actions[bot]"]);
        yield* runGit([
          "config",
          "user.email",
          "41898282+github-actions[bot]@users.noreply.github.com",
        ]);
        yield* runGit(["add", "appsource.json"]);
        const latestVersion = doc.apps[0]?.version ?? "latest";
        yield* runGit([
          "commit",
          "-m",
          `chore(ios-source): update appsource.json (${currentTag ?? latestVersion})`,
        ]);
        const ghTokenOption = Option.orElse(
          yield* Config.Redacted("GH_TOKEN").pipe(
            Config.option,
            Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
          ),
          () => Option.none<Redacted.Redacted<string>>(),
        );
        const githubTokenOption = yield* Config.Redacted("GITHUB_TOKEN").pipe(
          Config.option,
          Effect.orElseSucceed(() => Option.none<Redacted.Redacted<string>>()),
        );
        const hasGitHubToken = Option.match(
          Option.orElse(ghTokenOption, () => githubTokenOption),
          {
            onNone: () => false,
            onSome: (token) => Redacted.value(token).trim().length > 0,
          },
        );
        const pushArgs = hasGitHubToken
          ? [
              "-c",
              "credential.helper=!f() { echo username=x-access-token; echo password=${GH_TOKEN:-$GITHUB_TOKEN}; }; f",
              "push",
              "--force",
              remoteUrl,
              `HEAD:refs/heads/${branchName}`,
            ]
          : ["push", "--force", remoteUrl, `HEAD:refs/heads/${branchName}`];
        yield* runGit(pushArgs);
        yield* Console.log(
          `[release:aihub] Published iOS app source at https://raw.githubusercontent.com/${input.repo}/${branchName}/appsource.json`,
        );
      }
    }),
    Effect.promise(() =>
      NodeFSP.rm(tempDir, { recursive: true, force: true }).catch(() => undefined),
    ),
  );
});

const runBuildAndMaybePublish = Effect.fn("publishAiHubRelease.runBuildAndMaybePublish")(
  function* (input: {
    readonly buildVersion: Option.Option<string>;
    readonly repo: string;
    readonly platform: ReleasePlatform;
    readonly arch: ReleaseArch;
    readonly includeCli: boolean;
    readonly skipBuild: boolean;
    readonly stageOnly: boolean;
    readonly smokeTestCli: boolean;
    readonly outputDir: string;
    readonly dryRun: boolean;
  }) {
    const resolvedVersion = yield* resolveVersionString(input.buildVersion, input.repo);
    const plan = resolvePlatformReleasePlan({
      platform: input.platform,
      arch: input.arch,
      version: resolvedVersion,
      includeCli: input.includeCli,
    });

    const outputDir = NodePath.resolve(REPO_ROOT, input.outputDir);
    const tagName = `v${resolvedVersion}`;

    if (input.dryRun) {
      yield* Console.log("[release:aihub] dry-run");
      yield* Console.log(`  version:    ${resolvedVersion} (channel: ${plan.channel})`);
      yield* Console.log(`  repo:       ${input.repo}`);
      yield* Console.log(`  platform:   ${plan.platform}/${plan.arch}`);
      yield* Console.log(`  includeCli: ${String(input.includeCli)}`);
      yield* Console.log(`  stageOnly:  ${String(input.stageOnly)}`);
      yield* Console.log(`  outputDir:  ${outputDir}`);
      yield* Console.log(
        `  build:      T3CODE_DESKTOP_UPDATE_REPOSITORY=${input.repo}${plan.platform === "mac" ? " T3CODE_SKIP_RESOURCE_MONITOR=true" : ""} node scripts/build-desktop-artifact.ts --platform ${plan.platform} --target ${plan.desktopTarget} --arch ${plan.arch} --build-version ${resolvedVersion} --output-dir ${outputDir}`,
      );
      if (plan.cliArchiveName !== undefined) {
        yield* Console.log(
          `  cli:        node apps/server/scripts/cli.ts build-exe && node scripts/build-cli-archive.ts --platform linux --arch ${plan.arch} --version ${resolvedVersion} --output-dir ${outputDir}`,
        );
      }
      yield* Console.log(
        `  assets:     ${plan.requiredAssets.join(", ")}${input.stageOnly ? " (stage-only)" : ` + SHA256SUMS -> ${tagName}`}`,
      );
      return;
    }

    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.rm(outputDir, { recursive: true, force: true });
        await NodeFSP.mkdir(outputDir, { recursive: true });
      },
      catch: (cause) => toPublishError(`Failed to prepare ${outputDir}`, cause),
    });

    yield* Console.log(
      `[release:aihub] Building AiHub-T3 ${resolvedVersion} (${plan.platform}/${plan.arch})...`,
    );

    if (plan.platform === "linux" && input.includeCli) {
      yield* withAlignedReleaseVersions(
        resolvedVersion,
        Effect.gen(function* () {
          if (!input.skipBuild) {
            yield* runOrFail("vp", ["run", "build:desktop"], { APP_VERSION: resolvedVersion });
          }
          yield* buildLinuxCliArchive({
            arch: plan.arch,
            version: resolvedVersion,
            channel: plan.channel,
            outputDir,
            smokeTestCli: input.smokeTestCli,
          });
          yield* runOrFail(
            "node",
            [
              "scripts/build-desktop-artifact.ts",
              "--platform",
              "linux",
              "--target",
              plan.desktopTarget,
              "--arch",
              plan.arch,
              "--build-version",
              resolvedVersion,
              "--skip-build",
              "--output-dir",
              outputDir,
            ],
            {
              T3CODE_DESKTOP_UPDATE_REPOSITORY: input.repo,
              T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR: "true",
            },
          );
        }),
      );
    } else {
      const buildArgs = [
        "scripts/build-desktop-artifact.ts",
        "--platform",
        plan.platform,
        "--target",
        plan.desktopTarget,
        "--arch",
        plan.arch,
        "--build-version",
        resolvedVersion,
        ...(input.skipBuild ? ["--skip-build"] : []),
        "--output-dir",
        outputDir,
      ];
      const envOverrides: Record<string, string> = {
        T3CODE_DESKTOP_UPDATE_REPOSITORY: input.repo,
        ...(plan.platform === "mac" ? { T3CODE_SKIP_RESOURCE_MONITOR: "true" } : {}),
      };
      yield* runOrFail("node", buildArgs, envOverrides);
    }

    // Strip electron-builder's config dump so it is never uploaded to GitHub Releases.
    yield* Effect.tryPromise({
      try: () => NodeFSP.rm(NodePath.join(outputDir, "builder-debug.yml"), { force: true }),
      catch: (cause) => toPublishError("Failed removing builder-debug.yml", cause),
    });

    for (const requiredName of plan.requiredAssets) {
      const requiredPath = NodePath.join(outputDir, requiredName);
      if (!NodeFS.existsSync(requiredPath)) {
        return yield* new PublishAiHubReleaseError({
          detail: `Expected release artifact was not produced: ${requiredPath}`,
        });
      }
    }

    if (input.stageOnly) {
      const checksumUpdates = yield* Effect.tryPromise({
        try: async () => {
          const map = new Map<string, string>();
          for (const name of plan.checksumAssets) {
            map.set(name, await computeSha256(NodePath.join(outputDir, name)));
          }
          return map;
        },
        catch: (cause) => toPublishError("Failed computing staged SHA256SUMS", cause),
      });
      yield* Effect.tryPromise({
        try: () =>
          NodeFSP.writeFile(
            NodePath.join(outputDir, "SHA256SUMS"),
            mergeChecksums(null, checksumUpdates),
            "utf-8",
          ),
        catch: (cause) => toPublishError("Failed writing staged SHA256SUMS", cause),
      });
      yield* Console.log(
        `[release:aihub] Staged ${plan.platform}/${plan.arch} release assets in ${outputDir}`,
      );
      return;
    }

    yield* publishStagedRelease({
      repo: input.repo,
      version: resolvedVersion,
      assetsDir: outputDir,
      dryRun: false,
    });
  },
);

function detectHostReleasePlatform(hostPlatform: NodeJS.Platform): ReleasePlatform | null {
  if (hostPlatform === "darwin") return "mac";
  if (hostPlatform === "linux") return "linux";
  return null;
}

const resolveVersionSubcommand = Command.make(
  "resolve-version",
  {
    buildVersion: Flag.String("build-version").pipe(
      Flag.withDescription("Explicit SemVer version (defaults to next X.Y.(Z+1)-aihub.N)."),
      Flag.optional,
    ),
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target GitHub repository (<owner>/<repo>)."),
      Flag.withDefault("RyderSoul/AiHub-T3"),
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Append version and tag outputs to GITHUB_OUTPUT."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const version = yield* resolveVersionString(input.buildVersion, input.repo);
      const tag = `v${version}`;
      if (input.githubOutput) {
        const outputPath = Option.getOrUndefined(
          yield* Config.String("GITHUB_OUTPUT").pipe(
            Config.option,
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
        )?.trim();
        if (!outputPath) {
          return yield* new PublishAiHubReleaseError({
            detail: "GITHUB_OUTPUT is not set.",
          });
        }
        yield* Effect.tryPromise({
          try: () => NodeFSP.appendFile(outputPath, `version=${version}\ntag=${tag}\n`, "utf-8"),
          catch: (cause) => toPublishError(`Failed writing ${outputPath}`, cause),
        });
      }
      yield* Console.log(version);
    }),
).pipe(Command.withDescription("Resolve the next AiHub-T3 SemVer release version."));

const publishSubcommand = Command.make(
  "publish",
  {
    buildVersion: Flag.String("build-version").pipe(
      Flag.withDescription("SemVer version of the staged release."),
    ),
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target GitHub repository (<owner>/<repo>)."),
      Flag.withDefault("RyderSoul/AiHub-T3"),
    ),
    assetsDir: Flag.String("assets-dir").pipe(
      Flag.withDescription("Directory containing staged release artifacts from all platforms."),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print assets to publish without calling gh."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const version = yield* resolveVersionString(Option.some(input.buildVersion), input.repo);
      yield* publishStagedRelease({
        repo: input.repo,
        version,
        assetsDir: input.assetsDir,
        dryRun: input.dryRun,
      });
    }),
).pipe(
  Command.withDescription(
    "Generate/merge unified SHA256SUMS and publish staged assets to GitHub Releases.",
  ),
);

const updateIosSourceSubcommand = Command.make(
  "update-ios-source",
  {
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target GitHub repository (<owner>/<repo>)."),
      Flag.withDefault("RyderSoul/AiHub-T3"),
    ),
    currentTag: Flag.String("release-tag").pipe(
      Flag.withDescription("Release tag currently being published (e.g. v0.1.16-aihub.1)."),
      Flag.optional,
    ),
    currentBuildNumber: Flag.String("build-number").pipe(
      Flag.withDescription("Numeric build number embedded in the current iOS IPA."),
      Flag.optional,
    ),
    outputPath: Flag.String("output").pipe(
      Flag.withDescription("Optional local file path to write appsource.json."),
      Flag.optional,
    ),
    pushBranch: Flag.String("push-branch").pipe(
      Flag.withDescription("Optional branch name to force-push appsource.json to (e.g. ios-repo)."),
      Flag.optional,
    ),
    uploadToRelease: Flag.Boolean("upload-to-release").pipe(
      Flag.withDescription("Also upload appsource.json to the specified --release-tag."),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Print generated appsource.json without writing or pushing."),
      Flag.withDefault(false),
    ),
  },
  (input) => updateIosAppSource(input),
).pipe(
  Command.withDescription(
    "Generate and publish an AltStore / AllSign compatible appsource.json for iOS IPA releases.",
  ),
);

const publishAiHubReleaseCommand = Command.make(
  "publish-aihub-release",
  {
    buildVersion: Flag.String("build-version").pipe(
      Flag.withDescription("Explicit SemVer version (defaults to next X.Y.(Z+1)-aihub.N)."),
      Flag.optional,
    ),
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target GitHub repository (<owner>/<repo>)."),
      Flag.withDefault("RyderSoul/AiHub-T3"),
    ),
    platform: Flag.Literals("platform", ReleasePlatformSchema.literals).pipe(
      Flag.withDescription("Target platform (mac or linux; defaults to host platform)."),
      Flag.optional,
    ),
    arch: Flag.Literals("arch", ReleaseArchSchema.literals).pipe(
      Flag.withDescription("Target architecture (arm64 or x64; defaults to host architecture)."),
      Flag.optional,
    ),
    skipCli: Flag.Boolean("skip-cli").pipe(
      Flag.withDescription("Skip building the standalone Linux CLI archive."),
      Flag.withDefault(false),
    ),
    skipBuild: Flag.Boolean("skip-build").pipe(
      Flag.withDescription("Reuse pre-built desktop/server/web dist bundles."),
      Flag.withDefault(false),
    ),
    stageOnly: Flag.Boolean("stage-only").pipe(
      Flag.withDescription("Build and stage artifacts locally without uploading to GitHub."),
      Flag.withDefault(false),
    ),
    skipCliSmoke: Flag.Boolean("skip-cli-smoke").pipe(
      Flag.withDescription("Skip running smoke-cli-archive.ts on the built Linux CLI archive."),
      Flag.withDefault(false),
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Output directory for built release assets."),
      Flag.withDefault("release/aihub"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription(
        "Compute version and print release commands without building or uploading.",
      ),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      const hostPlatform = yield* HostProcess.Platform;
      const hostArch = yield* HostProcess.Architecture;
      const detectedPlatform = detectHostReleasePlatform(hostPlatform);
      const platform = Option.getOrUndefined(input.platform) ?? detectedPlatform;
      if (platform === null) {
        return yield* new PublishAiHubReleaseError({
          detail: `Unsupported host platform "${hostPlatform}". Pass --platform mac or --platform linux.`,
        });
      }
      const arch: ReleaseArch = Option.getOrElse(input.arch, () =>
        hostArch === "x64" ? "x64" : "arm64",
      );
      const includeCli = platform === "linux" && !input.skipCli;
      yield* runBuildAndMaybePublish({
        ...input,
        platform,
        arch,
        includeCli,
        smokeTestCli: !input.skipCliSmoke,
      });
    }),
).pipe(
  Command.withDescription(
    "Build unsigned macOS/Linux desktop installers and Linux CLI archives, and publish to GitHub Releases.",
  ),
  Command.withSubcommands([resolveVersionSubcommand, publishSubcommand, updateIosSourceSubcommand]),
);

if (import.meta.main) {
  Command.run(publishAiHubReleaseCommand, { version: "0.2.0" }).pipe(
    Effect.catch((error) =>
      Console.error(`[release:aihub] ${error.message}`).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
