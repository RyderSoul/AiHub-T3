#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- Release script computes SHA256SUMS and invokes build/gh CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { parseSemver } from "@t3tools/shared/semver";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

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

function nextAiHubVersion(repo: string): string {
  const base = parseSemver(readDesktopBaseVersion());
  if (base === null) {
    throw new Error("Unable to parse desktop base version.");
  }
  // Bump patch above upstream base so SemVer treats X.Y.(Z+1)-aihub.N as newer than X.Y.Z.
  const targetPrefix = `${base.major}.${base.minor}.${base.patch + 1}-aihub.`;
  const res = NodeChildProcess.spawnSync(
    "gh",
    ["release", "list", "--repo", repo, "--limit", "100", "--json", "tagName"],
    { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );

  let maxBuild = 0;
  if (res.status === 0 && res.stdout.trim().length > 0) {
    const entries = JSON.parse(res.stdout) as ReadonlyArray<{ readonly tagName?: unknown }>;
    for (const entry of entries) {
      if (typeof entry.tagName !== "string") continue;
      const normalized = entry.tagName.trim().replace(/^v/i, "");
      if (!normalized.startsWith(targetPrefix)) continue;
      const suffix = Number.parseInt(normalized.slice(targetPrefix.length), 10);
      if (Number.isInteger(suffix) && suffix > maxBuild) {
        maxBuild = suffix;
      }
    }
  }
  return `${targetPrefix}${maxBuild + 1}`;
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

const runPublish = Effect.fn("publishAiHubRelease.runPublish")(function* (input: {
  readonly buildVersion: Option.Option<string>;
  readonly repo: string;
  readonly arch: string;
  readonly outputDir: string;
  readonly dryRun: boolean;
}) {
  if (input.arch !== "arm64" && input.arch !== "x64") {
    return yield* new PublishAiHubReleaseError({
      detail: `Unsupported --arch "${input.arch}". Expected arm64 or x64.`,
    });
  }
  const resolvedVersion = yield* Effect.try({
    try: () =>
      Option.getOrElse(input.buildVersion, () => nextAiHubVersion(input.repo))
        .trim()
        .replace(/^v/i, ""),
    catch: (cause) => toPublishError("Failed to resolve release version", cause),
  });
  if (parseSemver(resolvedVersion) === null) {
    return yield* new PublishAiHubReleaseError({
      detail: `Invalid release --build-version "${resolvedVersion}".`,
    });
  }

  const outputDir = NodePath.resolve(REPO_ROOT, input.outputDir);
  const channel = desktopUpdateChannelOf(resolvedVersion);
  const feedFileName = `${channel}-mac.yml`;
  const zipName = `AiHub-T3-${resolvedVersion}-${input.arch}.zip`;
  const dmgName = `AiHub-T3-${resolvedVersion}-${input.arch}.dmg`;
  const tagName = `v${resolvedVersion}`;

  if (input.dryRun) {
    yield* Console.log("[release:aihub] dry-run");
    yield* Console.log(`  version:   ${resolvedVersion} (channel: ${channel})`);
    yield* Console.log(`  repo:      ${input.repo}`);
    yield* Console.log(`  arch:      ${input.arch}`);
    yield* Console.log(`  outputDir: ${outputDir}`);
    yield* Console.log(
      `  build:     T3CODE_DESKTOP_UPDATE_REPOSITORY=${input.repo} T3CODE_SKIP_RESOURCE_MONITOR=true node scripts/build-desktop-artifact.ts --platform mac --target dmg --arch ${input.arch} --build-version ${resolvedVersion} --output-dir ${outputDir}`,
    );
    yield* Console.log(
      `  publish:   gh release create ${tagName} ${zipName} ${dmgName} ${feedFileName} SHA256SUMS --repo ${input.repo}`,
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

  yield* Console.log(`[release:aihub] Building AiHub-T3 ${resolvedVersion} (${input.arch})...`);
  yield* runOrFail(
    "node",
    [
      "scripts/build-desktop-artifact.ts",
      "--platform",
      "mac",
      "--target",
      "dmg",
      "--arch",
      input.arch,
      "--build-version",
      resolvedVersion,
      "--output-dir",
      outputDir,
    ],
    {
      T3CODE_DESKTOP_UPDATE_REPOSITORY: input.repo,
      T3CODE_SKIP_RESOURCE_MONITOR: "true",
    },
  );

  const zipPath = NodePath.join(outputDir, zipName);
  const dmgPath = NodePath.join(outputDir, dmgName);
  const feedPath = NodePath.join(outputDir, feedFileName);
  for (const required of [zipPath, dmgPath, feedPath]) {
    if (!NodeFS.existsSync(required)) {
      return yield* new PublishAiHubReleaseError({
        detail: `Expected release artifact was not produced: ${required}`,
      });
    }
  }

  const checksumsPath = NodePath.join(outputDir, "SHA256SUMS");
  yield* Effect.tryPromise({
    try: async () => {
      const checksumLines = [
        `${await computeSha256(zipPath)}  ${zipName}`,
        `${await computeSha256(dmgPath)}  ${dmgName}`,
      ];
      await NodeFSP.writeFile(checksumsPath, `${checksumLines.join("\n")}\n`, "utf-8");
    },
    catch: (cause) => toPublishError("Failed to compute SHA256SUMS", cause),
  });

  yield* Console.log(`[release:aihub] Publishing GitHub Release ${tagName} to ${input.repo}...`);
  yield* runOrFail("gh", [
    "release",
    "create",
    tagName,
    zipPath,
    dmgPath,
    feedPath,
    checksumsPath,
    "--repo",
    input.repo,
    "--title",
    `AiHub-T3 ${tagName}`,
    "--generate-notes",
  ]);
  yield* Console.log(
    `[release:aihub] Published https://github.com/${input.repo}/releases/tag/${tagName}`,
  );
});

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
    arch: Flag.String("arch").pipe(
      Flag.withDescription("macOS architecture (arm64 or x64)."),
      Flag.optional,
    ),
    outputDir: Flag.String("output-dir").pipe(
      Flag.withDescription("Output directory for built macOS release assets."),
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
      const hostArch = yield* HostProcess.Architecture;
      const arch = Option.getOrElse(input.arch, () => (hostArch === "x64" ? "x64" : "arm64"));
      yield* runPublish({ ...input, arch });
    }).pipe(
      Effect.catch((error) =>
        Console.error(`[release:aihub] ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
      ),
    ),
).pipe(Command.withDescription("Build unsigned macOS zip/dmg and publish to GitHub Releases."));

if (import.meta.main) {
  Command.run(publishAiHubReleaseCommand, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
