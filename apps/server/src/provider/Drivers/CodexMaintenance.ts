import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ProviderMaintenanceManagedAction } from "@t3tools/provider-core/server/maintenance";
import {
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  type ProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as CodexInstallation from "../CodexInstallation.ts";

const DRIVER_KIND = ProviderDriverKind.make("codex");
const CODEX_STANDALONE_HOME_PATTERN = /^(.*)\/packages\/standalone\//is;
// `codex update` installs this channel's release, which can lag npm's latest tag.
const CODEX_NATIVE_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CodexNativeRelease = Schema.Struct({ tag_name: Schema.String });
const INSTALLING_PHASES = new Set(["downloading", "extracting", "verifying"]);

function codexStandaloneHome(commandPath: string): string | null {
  // Slash replacement preserves indices; Unicode lowercasing can change the path length.
  const match = CODEX_STANDALONE_HOME_PATTERN.exec(commandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  const home = match[1]!;
  // Keep root separators: `C:` is drive-relative, and an empty home is not `/`.
  const isRoot = home === "" || /^[a-z]:$/i.test(home);
  return commandPath.slice(0, home.length + (isRoot ? 1 : 0));
}

// Standalone updates locate their install through CODEX_HOME. Account and auth-overlay
// homes can share an executable, so only the updater uses the executable's owning home.
export function makeCodexMaintenanceResolver(
  sharedHomePath: string,
): ProviderMaintenanceCapabilitiesResolver {
  const resolver = makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => codexStandaloneHome(commandPath) !== null,
      requiresCommandPath: true,
      env: (context) => ({
        CODEX_HOME:
          codexStandaloneHome(context.realCommandPath) ??
          codexStandaloneHome(context.resolvedCommandPath) ??
          sharedHomePath,
      }),
    },
  });
  // A managed account can reuse this PATH launcher without offering an update command.
  return {
    resolve: (context) =>
      resolver
        .resolve(context)
        .pipe(
          Effect.map((capabilities) =>
            context && capabilities.update
              ? { ...capabilities, installPath: context.resolvedCommandPath }
              : capabilities,
          ),
        ),
  };
}

export function withCodexNativeLatestVersion(
  capabilities: ProviderMaintenanceCapabilities,
  http: HttpClient.HttpClient,
): ProviderMaintenanceCapabilities {
  if (capabilities.update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: CODEX_NATIVE_CHANNEL,
    lookupLatestVersion: http.get(CODEX_NATIVE_CHANNEL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(CodexNativeRelease)),
      Effect.map((release) => /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] ?? null),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  };
}

const isInsideManagedDirectory = Effect.fn("CodexMaintenance.isInsideManagedDirectory")(function* (
  commandPath: string,
  managedDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const realCommand = yield* fileSystem
    .realPath(commandPath)
    .pipe(Effect.orElseSucceed(() => path.resolve(commandPath)));
  const realManaged = yield* fileSystem
    .realPath(managedDirectory)
    .pipe(Effect.orElseSucceed(() => path.resolve(managedDirectory)));
  const normalizedCommand = normalizeCommandPath(realCommand);
  const normalizedManaged = normalizeCommandPath(realManaged).replace(/\/+$/, "");
  return normalizedManaged.length > 0 && normalizedCommand.startsWith(`${normalizedManaged}/`);
});

/**
 * When an existing-CLI Codex instance points into T3 Code's versioned managed directory,
 * surface a specific explanation instead of blaming an external installer.
 */
export const withCodexManagedDirectoryAdvisory = Effect.fn(
  "CodexMaintenance.withCodexManagedDirectoryAdvisory",
)(function* (input: {
  readonly capabilities: ProviderMaintenanceCapabilities;
  readonly installation: CodexInstallation.CodexInstallation["Service"];
  readonly usesCustomBinaryPath: boolean;
  readonly fresh?: boolean;
}) {
  const { capabilities, installation, usesCustomBinaryPath } = input;
  if (capabilities.update !== null || capabilities.managedUpdate !== undefined) {
    return capabilities;
  }
  const installPath = capabilities.installPath;
  if (!installPath) return capabilities;
  if (!(yield* isInsideManagedDirectory(installPath, installation.managedDirectory))) {
    return capabilities;
  }
  const managedLookup = (
    input.fresh ? installation.refreshForUpdate : installation.checkForUpdate
  ).pipe(
    Effect.andThen(installation.state),
    Effect.map((next) => next.version),
    Effect.orElseSucceed(() => null),
  );
  return {
    ...capabilities,
    lookupLatestVersion: capabilities.lookupLatestVersion
      ? capabilities.lookupLatestVersion.pipe(
          Effect.filterOrElse(
            (version) => version !== null,
            () => managedLookup,
          ),
        )
      : managedLookup,
    manualMessage: (latestVersion: string) =>
      usesCustomBinaryPath
        ? `Version ${latestVersion} is out. Binary path points to T3 Code's versioned managed Codex runtime (${installPath}). Clear Binary path to use a system Codex CLI, or switch to managed mode.`
        : `Version ${latestVersion} is out. codex on PATH resolves to T3 Code's versioned managed Codex runtime (${installPath}). Remove that PATH entry or symlink, or install Codex with npm, Homebrew, or OpenAI's installer.`,
  } satisfies ProviderMaintenanceCapabilities;
});

export function makeCodexManagedUpdateAction(
  installation: CodexInstallation.CodexInstallation["Service"],
): ProviderMaintenanceManagedAction["run"] {
  return Effect.fn("CodexMaintenance.updateManagedRuntime")(function* (onProgress) {
    yield* installation.refreshForUpdate;
    const started = yield* installation.start;
    // Download progress repeats one state many times, so each phase reports once.
    const finished = yield* installation.changes.pipe(
      Stream.takeUntil(
        (state) => state.operationId !== started.operationId || !INSTALLING_PHASES.has(state.phase),
      ),
      Stream.changesWith(
        (previous, next) => previous.phase === next.phase && previous.message === next.message,
      ),
      Stream.tap((state) =>
        state.message !== null && INSTALLING_PHASES.has(state.phase)
          ? onProgress(state.message)
          : Effect.void,
      ),
      Stream.runLast,
      Effect.map(Option.getOrElse(() => started)),
    );
    if (finished.phase !== "succeeded") {
      return yield* new CodexInstallation.CodexInstallationError({
        operation: "update",
        detail: finished.message ?? "Could not update the managed Codex runtime.",
      });
    }
  });
}

export function makeCodexManagedMaintenanceCapabilities(input: {
  readonly state: ProviderInstallState;
  readonly installation: CodexInstallation.CodexInstallation["Service"];
  readonly run: ProviderMaintenanceManagedAction["run"];
  readonly fresh?: boolean;
}): ProviderMaintenanceCapabilities {
  if (input.state.source !== "managed" || input.state.installedVersion === null) {
    return { provider: DRIVER_KIND, packageName: null, update: null };
  }
  return {
    provider: DRIVER_KIND,
    packageName: null,
    update: null,
    latestVersion: input.state.version,
    latestVersionCacheKey: `${DRIVER_KIND}-managed`,
    lookupLatestVersion: (input.fresh
      ? input.installation.refreshForUpdate
      : input.installation.checkForUpdate
    ).pipe(
      Effect.andThen(input.installation.state),
      Effect.map((next) => next.version),
      Effect.orElseSucceed(() => input.state.version),
    ),
    managedUpdate: { lockKey: `${DRIVER_KIND}-managed`, run: input.run },
  };
}
