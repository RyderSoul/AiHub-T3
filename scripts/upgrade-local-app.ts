#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Local app upgrader invokes @electron/asar, codesign, and osascript.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";

interface AsarModule {
  readonly extractAll: (archivePath: string, dest: string) => void;
  readonly listPackage: (archivePath: string) => ReadonlyArray<string>;
  readonly createPackageWithOptions: (
    src: string,
    dest: string,
    options: {
      readonly dot?: boolean;
      readonly unpack?: string;
      readonly unpackDir?: string;
    },
  ) => Promise<NodeJS.WritableStream>;
}

class UpgradeLocalAppError extends Schema.TaggedError<UpgradeLocalAppError>()(
  "UpgradeLocalAppError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isUpgradeLocalAppError = Schema.is(UpgradeLocalAppError);

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const DEFAULT_MAC_LOCAL_SIGN_IDENTITY = "AiHub-T3 Local Signer";

function resolveMacSignIdentity(explicitIdentity: Option.Option<string>): string {
  if (Option.isSome(explicitIdentity)) {
    const trimmed = explicitIdentity.value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  const res = runCommand("security", ["find-identity", "-v", "-p", "codesigning"]);
  if (res.status === 0 && res.stdout.includes(`"${DEFAULT_MAC_LOCAL_SIGN_IDENTITY}"`)) {
    return DEFAULT_MAC_LOCAL_SIGN_IDENTITY;
  }
  return "-";
}

function toUpgradeError(detail: string, cause?: unknown): UpgradeLocalAppError {
  if (isUpgradeLocalAppError(cause)) return cause;
  const suffix =
    cause instanceof Error ? `: ${cause.message}` : cause !== undefined ? `: ${String(cause)}` : "";
  return new UpgradeLocalAppError({
    detail: `${detail}${suffix}`,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function resolveAsarModule(): AsarModule {
  const desktopRequire = NodeModule.createRequire(
    NodePath.join(REPO_ROOT, "apps/desktop/package.json"),
  );
  const electronBuilderPath = desktopRequire.resolve("electron-builder");
  const appBuilderLibPath =
    NodeModule.createRequire(electronBuilderPath).resolve("app-builder-lib");
  return NodeModule.createRequire(appBuilderLibPath)("@electron/asar") as AsarModule;
}

function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly stdio?: "inherit" | "pipe" } = {},
): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    stdio: options.stdio === "inherit" ? "inherit" : ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

function runCommandOrFail(
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly stdio?: "inherit" | "pipe" } = {},
): Effect.Effect<string, UpgradeLocalAppError> {
  return Effect.try({
    try: () => {
      const result = runCommand(command, args, options);
      if (result.status !== 0) {
        throw new Error(
          `Command failed (${result.status ?? "signal"}): ${command} ${args.join(" ")}${result.stderr ? `\n${result.stderr.trim()}` : ""}`,
        );
      }
      return result.stdout;
    },
    catch: (cause) => toUpgradeError(`Failed running ${command}`, cause),
  });
}

async function collectUnpackedPackageDirs(unpackedRoot: string): Promise<ReadonlyArray<string>> {
  const nodeModulesDir = NodePath.join(unpackedRoot, "node_modules");
  if (!NodeFS.existsSync(nodeModulesDir)) return [];

  const dirs: Array<string> = [];
  const topEntries = await NodeFSP.readdir(nodeModulesDir, { withFileTypes: true });
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith("@")) {
      const scopedEntries = await NodeFSP.readdir(NodePath.join(nodeModulesDir, entry.name), {
        withFileTypes: true,
      });
      for (const scoped of scopedEntries) {
        if (scoped.isDirectory()) {
          dirs.push(`node_modules/${entry.name}/${scoped.name}`);
        }
      }
    } else {
      dirs.push(`node_modules/${entry.name}`);
    }
  }
  return dirs.toSorted();
}

export function readRequiredServerRuntimeExternals(repoRoot = REPO_ROOT): ReadonlyArray<string> {
  const pkgPath = NodePath.join(repoRoot, "apps/server/package.json");
  const parsed = JSON.parse(NodeFS.readFileSync(pkgPath, "utf-8")) as {
    readonly dependencies?: Readonly<Record<string, string>>;
  };
  return Object.keys(selectCliRuntimeExternalDependencies(parsed.dependencies ?? {})).toSorted();
}

export function findMissingAsarRuntimeExternals(
  requiredPackages: ReadonlyArray<string>,
  asarEntries: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const normalizedEntries = asarEntries.map((entry) =>
    entry.replace(/\\/g, "/").replace(/^\/+/, ""),
  );
  return requiredPackages.filter((pkg) => {
    const prefix = `node_modules/${pkg}/`;
    const exact = `node_modules/${pkg}`;
    return !normalizedEntries.some((entry) => entry === exact || entry.startsWith(prefix));
  });
}

function readBundleIdentifier(infoPlistPath: string): string {
  const res = runCommand("/usr/libexec/PlistBuddy", [
    "-c",
    "Print :CFBundleIdentifier",
    infoPlistPath,
  ]);
  const trimmed = res.stdout.trim();
  return res.status === 0 && trimmed.length > 0 ? trimmed : "com.t3tools.t3code";
}

function isAppRunning(appPath: string): boolean {
  const macOsPrefix = `${NodePath.resolve(appPath)}/Contents/MacOS/`;
  const res = runCommand("ps", ["-ax", "-o", "comm="]);
  if (res.status !== 0) return false;
  return res.stdout.split(/\r?\n/).some((line) => line.trim().startsWith(macOsPrefix));
}

const waitForAppExit = Effect.fn("upgradeLocalApp.waitForAppExit")(function* (
  appPath: string,
  timeoutMs = 15_000,
) {
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
  while ((yield* Clock.currentTimeMillis) < deadline) {
    if (!isAppRunning(appPath)) return true;
    yield* Effect.sleep("250 millis");
  }
  return !isAppRunning(appPath);
});

function formatAppUpdateYml(repoSlug: string): Effect.Effect<string, UpgradeLocalAppError> {
  const parts = repoSlug.trim().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return Effect.fail(
      new UpgradeLocalAppError({
        detail: `Invalid --repo value "${repoSlug}". Expected "<owner>/<repo>".`,
      }),
    );
  }
  return Effect.succeed(
    `provider: github\nowner: ${parts[0]}\nrepo: ${parts[1]}\nreleaseType: release\n`,
  );
}

const runUpgrade = Effect.fn("upgradeLocalApp.runUpgrade")(function* (input: {
  readonly app: string;
  readonly repo: string;
  readonly signIdentity: Option.Option<string>;
  readonly skipBuild: boolean;
  readonly noRelaunch: boolean;
  readonly dryRun: boolean;
}) {
  const appPath = NodePath.resolve(input.app);
  if (appPath.startsWith("/Volumes/")) {
    return yield* new UpgradeLocalAppError({
      detail: `Refusing to modify mounted disk image bundle: ${appPath}`,
    });
  }

  const resourcesDir = NodePath.join(appPath, "Contents", "Resources");
  const infoPlistPath = NodePath.join(appPath, "Contents", "Info.plist");
  const asarPath = NodePath.join(resourcesDir, "app.asar");
  const unpackedPath = `${asarPath}.unpacked`;
  const appUpdateYmlPath = NodePath.join(resourcesDir, "app-update.yml");

  if (!NodeFS.existsSync(infoPlistPath) || !NodeFS.existsSync(asarPath)) {
    return yield* new UpgradeLocalAppError({
      detail: `Target macOS app bundle not found or missing app.asar: ${appPath}`,
    });
  }

  const asar = yield* Effect.try({
    try: () => resolveAsarModule(),
    catch: (cause) => toUpgradeError("Unable to load @electron/asar", cause),
  });
  const missingRuntimeExternals = yield* Effect.try({
    try: () =>
      findMissingAsarRuntimeExternals(
        readRequiredServerRuntimeExternals(REPO_ROOT),
        asar.listPackage(asarPath),
      ),
    catch: (cause) => toUpgradeError("Failed to inspect installed app.asar dependencies", cause),
  });
  const bundleId = readBundleIdentifier(infoPlistPath);
  const unpackedDirs = yield* Effect.tryPromise({
    try: () => collectUnpackedPackageDirs(unpackedPath),
    catch: (cause) => toUpgradeError("Failed to inspect app.asar.unpacked", cause),
  });
  const appUpdateYml = yield* formatAppUpdateYml(input.repo);
  const signIdentity = resolveMacSignIdentity(input.signIdentity);
  const vpBin = NodePath.join(REPO_ROOT, "node_modules/.bin/vp");

  if (input.dryRun) {
    yield* Console.log("[upgrade:local] dry-run");
    yield* Console.log(`  app:          ${appPath} (${bundleId})`);
    yield* Console.log(`  repo feed:    ${input.repo}`);
    yield* Console.log(`  signIdentity: ${signIdentity}`);
    yield* Console.log(
      `  build:        ${input.skipBuild ? "skipped (--skip-build)" : `${vpBin} run build:desktop`}`,
    );
    yield* Console.log(
      `  unpackedDirs: ${unpackedDirs.length} native package directories preserved`,
    );
    if (missingRuntimeExternals.length > 0) {
      yield* Console.log(
        `  warning:      missing runtime externals in installed app.asar (${missingRuntimeExternals.join(", ")}); full reinstall required`,
      );
    }
    yield* Console.log(`  relaunch:     ${input.noRelaunch ? "no (--no-relaunch)" : "yes"}`);
    return;
  }

  if (missingRuntimeExternals.length > 0) {
    return yield* new UpgradeLocalAppError({
      detail: `Installed app bundle is missing runtime external package(s) required by this workspace: ${missingRuntimeExternals.join(", ")}. An in-place dist swap cannot add native/external node_modules; install a full build via GitHub Release or scripts/build-desktop-artifact.ts instead.`,
    });
  }

  if (!input.skipBuild) {
    yield* Console.log("[upgrade:local] Building desktop, server, and web bundles...");
    yield* runCommandOrFail(vpBin, ["run", "build:desktop"], { stdio: "inherit" });
  }

  const builtDesktopDist = NodePath.join(REPO_ROOT, "apps/desktop/dist-electron");
  const builtServerDist = NodePath.join(REPO_ROOT, "apps/server/dist");
  if (!NodeFS.existsSync(builtDesktopDist) || !NodeFS.existsSync(builtServerDist)) {
    return yield* new UpgradeLocalAppError({
      detail:
        "Missing built dist artifacts. Run without --skip-build to build apps/desktop and apps/server.",
    });
  }

  const stagingDir = yield* Effect.tryPromise({
    try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "aihub-local-upgrade-")),
    catch: (cause) => toUpgradeError("Failed to create staging directory", cause),
  });
  const extractedDir = NodePath.join(stagingDir, "app");
  const stagedAsarPath = NodePath.join(stagingDir, "app.asar");
  const stagedUnpackedPath = `${stagedAsarPath}.unpacked`;

  yield* Effect.gen(function* () {
    yield* Console.log("[upgrade:local] Extracting installed app.asar...");
    yield* Effect.tryPromise({
      try: async () => {
        asar.extractAll(asarPath, extractedDir);
        const targetDesktopDist = NodePath.join(extractedDir, "apps/desktop/dist-electron");
        const targetServerDist = NodePath.join(extractedDir, "apps/server/dist");
        await NodeFSP.rm(targetDesktopDist, { recursive: true, force: true });
        await NodeFSP.rm(targetServerDist, { recursive: true, force: true });
        await NodeFSP.cp(builtDesktopDist, targetDesktopDist, { recursive: true });
        await NodeFSP.cp(builtServerDist, targetServerDist, { recursive: true });
      },
      catch: (cause) => toUpgradeError("Failed to stage updated dist artifacts", cause),
    });

    const unpackDirPattern =
      unpackedDirs.length === 0
        ? undefined
        : unpackedDirs.length === 1
          ? unpackedDirs[0]
          : `{${unpackedDirs.join(",")}}`;

    yield* Console.log("[upgrade:local] Repacking app.asar...");
    yield* Effect.tryPromise({
      try: () =>
        asar.createPackageWithOptions(extractedDir, stagedAsarPath, {
          dot: true,
          unpack:
            "{*.node,*.dylib,*.so,*.so.*,**/apps/server/dist/client/assets/*.{otf,ttf,woff,woff2,glb}}",
          ...(unpackDirPattern !== undefined ? { unpackDir: unpackDirPattern } : {}),
        }),
      catch: (cause) => toUpgradeError("Failed to repack app.asar", cause),
    });

    if (isAppRunning(appPath)) {
      yield* Console.log(`[upgrade:local] Asking ${bundleId} to quit gracefully...`);
      runCommand("osascript", ["-e", `tell application id "${bundleId}" to quit`]);
      const exited = yield* waitForAppExit(appPath, 15_000);
      if (!exited) {
        return yield* new UpgradeLocalAppError({
          detail: `${appPath} did not exit within 15s. Quit it manually and rerun with --skip-build.`,
        });
      }
    }

    yield* Effect.tryPromise({
      try: async () => {
        const backupAsarPath = `${asarPath}.bak`;
        const backupUnpackedPath = `${unpackedPath}.bak`;
        await NodeFSP.rm(backupAsarPath, { force: true });
        await NodeFSP.rm(backupUnpackedPath, { recursive: true, force: true });

        try {
          await NodeFSP.rename(asarPath, backupAsarPath);
          if (NodeFS.existsSync(unpackedPath)) {
            await NodeFSP.rename(unpackedPath, backupUnpackedPath);
          }
          await NodeFSP.cp(stagedAsarPath, asarPath);
          if (NodeFS.existsSync(stagedUnpackedPath)) {
            await NodeFSP.cp(stagedUnpackedPath, unpackedPath, { recursive: true });
          }
          await NodeFSP.writeFile(appUpdateYmlPath, appUpdateYml, "utf-8");
          await NodeFSP.rm(backupAsarPath, { force: true });
          await NodeFSP.rm(backupUnpackedPath, { recursive: true, force: true });
        } catch (swapError) {
          await NodeFSP.rm(asarPath, { force: true }).catch(() => undefined);
          await NodeFSP.rm(unpackedPath, { recursive: true, force: true }).catch(() => undefined);
          if (NodeFS.existsSync(backupAsarPath)) {
            await NodeFSP.rename(backupAsarPath, asarPath).catch(() => undefined);
          }
          if (NodeFS.existsSync(backupUnpackedPath)) {
            await NodeFSP.rename(backupUnpackedPath, unpackedPath).catch(() => undefined);
          }
          throw swapError;
        }
      },
      catch: (cause) => toUpgradeError("Failed to replace app.asar bundle", cause),
    });

    yield* Console.log(
      signIdentity === "-"
        ? "[upgrade:local] Applying ad-hoc signature and clearing quarantine..."
        : `[upgrade:local] Signing with "${signIdentity}" and clearing quarantine...`,
    );
    yield* runCommandOrFail("codesign", ["--force", "--deep", "--sign", signIdentity, appPath]);
    runCommand("xattr", ["-dr", "com.apple.quarantine", appPath]);

    if (!input.noRelaunch) {
      yield* Console.log(`[upgrade:local] Relaunching ${appPath}...`);
      yield* runCommandOrFail("open", [appPath]);
    }
    yield* Console.log("[upgrade:local] Done.");
  }).pipe(
    Effect.ensuring(
      Effect.promise(() =>
        NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined),
      ),
    ),
  );
});

const upgradeLocalCommand = Command.make(
  "upgrade-local-app",
  {
    app: Flag.String("app").pipe(
      Flag.withDescription("Path to installed AiHub-T3.app bundle."),
      Flag.withDefault("/Applications/AiHub-T3.app"),
    ),
    repo: Flag.String("repo").pipe(
      Flag.withDescription("GitHub repository (<owner>/<repo>) written to app-update.yml."),
      Flag.withDefault("RyderSoul/AiHub-T3"),
    ),
    signIdentity: Flag.String("sign-identity").pipe(
      Flag.withDescription(
        "macOS codesign identity (auto-detects local AiHub-T3 signer, falls back to ad-hoc '-').",
      ),
      Flag.optional,
    ),
    skipBuild: Flag.Boolean("skip-build").pipe(
      Flag.withDescription("Reuse existing dist-electron and server dist outputs."),
      Flag.withDefault(false),
    ),
    noRelaunch: Flag.Boolean("no-relaunch").pipe(
      Flag.withDescription("Do not launch the app after updating it."),
      Flag.withDefault(false),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Validate bundle and print plan without modifying files."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    runUpgrade(input).pipe(
      Effect.catch((error) =>
        Console.error(`[upgrade:local] ${error.message}`).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        ),
      ),
    ),
).pipe(Command.withDescription("Incrementally upgrade local AiHub-T3.app JS bundles."));

if (import.meta.main) {
  Command.run(upgradeLocalCommand, { version: "0.1.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
