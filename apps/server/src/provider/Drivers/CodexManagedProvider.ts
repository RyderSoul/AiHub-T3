import { TextGenerationError } from "@t3tools/contracts/git";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { CodexSettings } from "@t3tools/contracts/settings";
import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { chatGptModels } from "../CodexChatGptModels.ts";
import { makeCodexManagedRuntime } from "../CodexManagedRuntime.ts";
import { type CodexExecutable } from "../CodexInstallation.ts";
import { ProviderDriverError } from "../Errors.ts";
import { makeLazyProviderAdapter } from "@t3tools/provider-core/server/lazyAdapter";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  codexViewedIdlePolicy,
  CodexProviderCapabilities,
  enabledSkillNames,
} from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  probeCodexSkillsForCwd,
} from "../CodexProvider.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  type ProviderDriverCreateInput,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { codexContinuationIdentity } from "./CodexHomeLayout.ts";
import {
  makeCodexMaintenanceResolver,
  makeCodexManagedMaintenanceCapabilities,
  makeCodexManagedUpdateAction,
  withCodexNativeLatestVersion,
} from "./CodexMaintenance.ts";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import * as HttpClient from "effect/http/HttpClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
const DRIVER = ProviderDriverKind.make("codex");
const manualMaintenance = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER,
  packageName: null,
});

export const makeManagedCodexProvider = Effect.fn("makeManagedCodexProvider")(function* (
  input: ProviderDriverCreateInput<CodexSettings>,
) {
  const { instanceId, enabled, displayName, accentColor, config } = input;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* ProviderHost.ProviderHost;
  const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
  const providerScope = yield* Scope.Scope;
  const instanceEnv = yield* mergeProviderInstanceEnvironment(input.environment);
  const maintenanceEnv = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(input.environment, yield* HostProcess.Environment),
  );
  const runtime = yield* makeCodexManagedRuntime({
    instanceId,
    enabled,
    config,
    environment: instanceEnv,
  });
  const continuationIdentity = codexContinuationIdentity(runtime.homeLayout);
  const stamp = withInstanceIdentity({
    instanceId,
    driverKind: DRIVER,
    displayName,
    accentColor,
    continuationGroupKey: continuationIdentity.continuationKey,
  });
  const installation = runtime.installation;
  const updateChecksEnabled = host.settings.get.pipe(
    Effect.map((current) => current.enableProviderUpdateChecks),
    Effect.orElseSucceed(() => true),
  );
  const updateManagedRuntime = makeCodexManagedUpdateAction(runtime.installation);
  // Only a managed install moves to the release the installation offers; a local Codex stays manual.
  const managedMaintenance = (state: ProviderInstallState): ProviderMaintenanceCapabilities =>
    state.source === "managed" && state.installedVersion != null
      ? {
          ...manualMaintenance,
          latestVersion: state.version,
          managedUpdate: { lockKey: `${DRIVER}-managed`, run: updateManagedRuntime },
        }
      : state.source === "local" && state.executablePath
        ? { ...manualMaintenance, installPath: state.executablePath }
        : manualMaintenance;
  const withVersionAdvisory =
    (executable: CodexExecutable) =>
    (snapshot: ServerProvider): Effect.Effect<ServerProvider> =>
      Effect.gen(function* () {
        if (executable.source !== "managed" || !(yield* updateChecksEnabled)) return snapshot;
        const state = yield* installation.state;
        if (state.installedVersion !== executable.version || state.version === null)
          return snapshot;
        return {
          ...snapshot,
          versionAdvisory: createProviderVersionAdvisory({
            driver: DRIVER,
            currentVersion: state.installedVersion,
            latestVersion: state.version,
            checkedAt: snapshot.checkedAt,
            maintenanceCapabilities: managedMaintenance(state),
          }),
        };
      });
  const setup = { canAuthenticate: true, canInstall: true };
  const runtimePaths = {
    homePath: runtime.homeLayout.sharedHomePath,
    shadowHomePath: runtime.homeLayout.mode === "authOverlay" ? runtime.homePath : null,
  };
  const pending = makePendingCodexProvider({ ...config, enabled, customModels: [] }).pipe(
    Effect.map((draft) =>
      stamp({
        ...draft,
        auth: { ...draft.auth, subscriptionSharing: true },
        models: [],
        setup,
        runtimePaths,
        slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
      }),
    ),
  );
  const check = Effect.gen(function* () {
    const base = yield* pending;
    if (!enabled) return base;
    const executable = yield* runtime.installation.resolve().pipe(Effect.option);
    if (Option.isNone(executable))
      return {
        ...base,
        installed: false,
        models: [],
        message: "Set up Codex to get started.",
        auth: { status: "unauthenticated" as const },
      };
    if (executable.value.source === "managed" && (yield* updateChecksEnabled))
      yield* Effect.forkIn(installation.checkForUpdate, providerScope);
    const advise = withVersionAdvisory(executable.value);
    const saved = yield* runtime.auth.read.pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(saved) && !saved.value.scopes.includes("chatgpt.tokens.use.direct"))
      return yield* advise({
        ...base,
        installed: true,
        version: executable.value.version,
        models: [],
        message:
          "Signed in with ChatGPT, but token sharing is disabled. Sign in again and enable token sharing, or use another provider.",
        auth: {
          status: "unauthenticated" as const,
          label: "ChatGPT",
          ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
        },
      });
    if (Option.isNone(saved))
      return yield* advise({
        ...base,
        installed: true,
        version: executable.value.version,
        models: [],
        message: "Sign in with ChatGPT to use Codex.",
        auth: { status: "unauthenticated" as const },
      });
    const usageLimits = {
      checkedAt: base.checkedAt,
      windows: [],
      unavailable: {
        reason: "unsupported" as const,
        message:
          "T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
      },
      externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/#settings/Usage" },
    };
    const managedAuth = {
      subscriptionSharing: true,
      profileId: saved.value.clientId,
      status: "authenticated" as const,
      type: "chatgpt",
      label: "ChatGPT",
      ...(saved.value.email?.trim() ? { email: saved.value.email.trim() } : {}),
    };
    return yield* runtime.auth.controller.withAccess!(runtime.resolve).pipe(
      Effect.flatMap((effective) =>
        Effect.gen(function* () {
          const draft = yield* checkCodexProviderStatus(
            effective.config,
            undefined,
            effective.environment,
            managedAuth,
          ).pipe(Effect.provideService(Scope.Scope, providerScope));
          const credentials = yield* runtime.auth.access;
          // Another server can replace the saved profile while the native probe runs.
          // Never send that account's token with the launch profile's catalog labels.
          if (
            (yield* runtime.auth.profileKey(credentials)) !== effective.revision ||
            (yield* runtime.auth.profileKey(saved.value)) !== effective.revision
          )
            return yield* new ProviderSetupError({
              instanceId,
              operation: "models",
              detail: "The ChatGPT connection changed while checking Codex. Retry.",
            });
          const models = yield* chatGptModels(credentials.accessToken, draft.models).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
          );
          return { ...draft, models };
        }),
      ),
      Effect.map((draft) =>
        stamp({
          ...draft,
          auth: managedAuth,
          version: draft.version ?? executable.value.version,
          usageLimits,
          models: draft.models.map((model) => ({
            ...model,
            ...(model.capabilities
              ? {
                  capabilities: {
                    ...model.capabilities,
                    optionDescriptors: (model.capabilities.optionDescriptors ?? []).filter(
                      (option) => option.id !== "serviceTier",
                    ),
                  },
                }
              : {}),
          })),
          setup,
          runtimePaths,
          ...(draft.slashCommands
            ? {
                slashCommands: draft.slashCommands.filter((command) => command.name !== "feedback"),
              }
            : {}),
        }),
      ),
      Effect.catch(() =>
        runtime.auth.read.pipe(
          Effect.orElseSucceed(() => Option.none()),
          Effect.map((current) => ({
            ...base,
            installed: true,
            version: executable.value.version,
            models: [],
            auth: {
              status:
                Option.isSome(current) && current.value.scopes.includes("chatgpt.tokens.use.direct")
                  ? ("authenticated" as const)
                  : ("unauthenticated" as const),
              label: "ChatGPT",
              ...(Option.isSome(current) &&
              current.value.scopes.includes("chatgpt.tokens.use.direct")
                ? { subscriptionSharing: true, profileId: current.value.clientId }
                : {}),
              ...(Option.isSome(current) && current.value.email?.trim()
                ? { email: current.value.email.trim() }
                : {}),
            },
            ...(Option.isSome(current) && current.value.scopes.includes("chatgpt.tokens.use.direct")
              ? { usageLimits }
              : {}),
            message: "Could not check Codex right now. Retry, or reconnect in provider settings.",
          })),
        ),
      ),
      Effect.scoped,
      Effect.flatMap(advise),
    );
  }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const resolveMaintenance = Effect.fn("CodexManagedProvider.resolveMaintenance")(
    function* (options?: {
      readonly fresh?: boolean;
    }): Effect.fn.Return<ProviderMaintenanceCapabilities> {
      const resolved = enabled
        ? yield* runtime.installation.resolve().pipe(Effect.option)
        : Option.none();
      if (Option.isSome(resolved) && resolved.value.source === "local") {
        return yield* resolveProviderMaintenanceCapabilitiesEffect(
          makeCodexMaintenanceResolver(runtime.homeLayout.sharedHomePath),
          {
            binaryPath: resolved.value.executablePath,
            env: maintenanceEnv,
            npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
          },
        ).pipe(
          Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, http)),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      }
      const installState = yield* runtime.installation.state;
      return makeCodexManagedMaintenanceCapabilities({
        state: installState,
        installation: runtime.installation,
        run: updateManagedRuntime,
        ...(options?.fresh ? { fresh: true } : {}),
      });
    },
  );

  const snapshot = yield* makeManagedServerProvider({
    resolveMaintenance,
    getSettings: host.settings.get,
    streamSettings: host.settings.changes,
    haveSettingsChanged: (previous, next) =>
      previous.enableProviderUpdateChecks !== next.enableProviderUpdateChecks,
    initialSnapshot: () => pending,
    checkProvider: check,
    awaitEnrichmentOnRefresh: true,
    enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
      resolveMaintenance().pipe(
        Effect.flatMap((maintenanceCapabilities) =>
          enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
            enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
          }),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
      ),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderDriverError({
          driver: DRIVER,
          instanceId,
          detail: "Could not prepare managed Codex.",
          cause,
        }),
    ),
  );
  yield* runtime.auth.controller.subscribe("managed-codex-snapshot").pipe(
    Stream.filter((state) => ["idle", "succeeded", "failed", "cancelled"].includes(state.phase)),
    // Sign-out interrupts in-flight probes; keep listening for its subsequent idle refresh.
    Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkScoped,
  );
  // An update lookup or a finished update changes what is offered or installed.
  yield* installation.changes.pipe(
    Stream.changesWith(
      (previous, next) =>
        previous.version === next.version && previous.installedVersion === next.installedVersion,
    ),
    Stream.drop(1),
    Stream.runForEach(() => snapshot.refresh.pipe(Effect.ignoreCause({ log: true }))),
    Effect.forkScoped,
  );
  const resolveRuntime = runtime.auth.controller.withAccess!(runtime.resolve);
  // Launch settings bind the refresh command to the signed-in profile. The registry
  // already wraps openSession in withAccess, so resolve without re-entering it.
  const models = snapshot.getSnapshot.pipe(Effect.map((value) => value.models));
  const skillNamesByCwd = new Map<string, ReadonlySet<string>>();
  const orchestrationAdapter = yield* makeLazyProviderAdapter({
    instanceId,
    driver: DRIVER,
    checksVersionAtHandshake: false,
    requiresInstallationWhileRunning: true,
    viewedIdlePolicy: codexViewedIdlePolicy,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    hasNeedsOwnTurn: true,
    loadModule: () => import("../../orchestration-v2/Adapters/CodexAdapter.ts"),
    create: ({ createCodexAdapter }) =>
      createCodexAdapter(input, {
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        models,
        resolveRuntime: runtime.resolve,
        skillNamesByCwd,
      }),
  });
  const nativeGeneration = yield* makeCodexTextGeneration(
    config,
    undefined,
    snapshot.getSnapshot,
    resolveRuntime,
  );
  const protect = <A>(operation: string, effect: Effect.Effect<A, TextGenerationError>) =>
    runtime.auth.controller.withAccess!(effect).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "detail" in cause ? cause.detail : "Codex text generation failed.",
          }),
      ),
    );
  const textGeneration: ProviderInstance["textGeneration"] = {
    generateCommitMessage: (value) =>
      protect("generateCommitMessage", nativeGeneration.generateCommitMessage(value)),
    generatePrContent: (value) =>
      protect("generatePrContent", nativeGeneration.generatePrContent(value)),
    generateBranchName: (value) =>
      protect("generateBranchName", nativeGeneration.generateBranchName(value)),
    generateThreadTitle: (value) =>
      protect("generateThreadTitle", nativeGeneration.generateThreadTitle(value)),
    generateReviewGuide: (value) =>
      protect("generateReviewGuide", nativeGeneration.generateReviewGuide(value)),
    generateTranscriptionPostProcessing: (value) =>
      protect(
        "generateTranscriptionPostProcessing",
        nativeGeneration.generateTranscriptionPostProcessing(value),
      ),
  };
  return {
    instanceId,
    driverKind: DRIVER,
    continuationIdentity,
    displayName,
    accentColor,
    enabled,
    snapshot,
    orchestrationAdapter,
    textGeneration,
    investigatesCheckout: true,
    auth: runtime.auth.controller,
    snapshotForCwd: (cwd: string) =>
      enabled
        ? resolveRuntime.pipe(
            Effect.matchEffect({
              // Signed-out snapshots have an empty inventory; a signed-in runtime failure must fail the scan.
              onFailure: (cause) =>
                snapshot.getSnapshot.pipe(
                  Effect.filterOrFail(
                    (machine) => machine.auth.status === "unauthenticated",
                    () => cause,
                  ),
                ),
              onSuccess: (effective) =>
                probeCodexSkillsForCwd({
                  binaryPath: effective.config.binaryPath,
                  homePath: effective.config.homePath,
                  launchArgs: effective.config.launchArgs,
                  cwd,
                  environment: effective.environment,
                }).pipe(
                  Effect.tap((skills) =>
                    Effect.sync(() => skillNamesByCwd.set(cwd, enabledSkillNames(skills))),
                  ),
                  Effect.zipWith(snapshot.getSnapshot, (skills, draft) => ({ ...draft, skills })),
                ),
            }),
            Effect.scoped,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            // Fail instead of returning machine inventory, which the registry would publish as workspace inventory.
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          )
        : snapshot.getSnapshot,
  } satisfies ProviderInstance;
});
