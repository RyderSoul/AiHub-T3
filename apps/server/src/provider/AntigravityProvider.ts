import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type AntigravitySettings,
  type ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@t3tools/provider-acp/server/sessionConfig";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type ThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined) {
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

function selectOptionValues(config: ThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: ThinkingConfig | null | undefined,
  next: ThinkingConfig | null,
): ThinkingConfig | null | undefined {
  if (existing === undefined) return undefined;
  if (next === null) return null;
  if (existing === null) return undefined;
  return selectOptionValues(next).includes(existing.currentValue)
    ? { ...next, currentValue: existing.currentValue }
    : next;
}

function sessionModelSlug(setup: SessionSetupResult): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  return config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
  options?: {
    readonly defaultModel?: string | undefined;
    readonly authoritative?: boolean;
  },
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const authoritative = options?.authoritative ?? true;
  const defaultModel =
    options?.defaultModel !== undefined
      ? entries.some((entry) => entry.value === options.defaultModel)
        ? options.defaultModel
        : currentValue
      : authoritative
        ? currentValue
        : undefined;
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      authoritative && entry.value === currentValue
        ? (currentThinking ?? null)
        : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        isCustom: false,
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        // Levels differ per model; an unobserved model reports none so the registry keeps its cached ones.
        capabilities: thinkingCapabilities(observed),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isMissingInstallation(
  error: EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility,
): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
}

export class AntigravityProbeIncompatibility extends Schema.TaggedError<AntigravityProbeIncompatibility>()(
  "AntigravityProbeIncompatibility",
  { version: Schema.String, detail: Schema.String },
) {}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse & { readonly invalidatedVersion?: string },
    EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly checkUsageLimits?: Effect.Effect<ServerProvider["usageLimits"]>;
  readonly invalidateUsageCache?: Effect.Effect<void>;
  readonly maintenanceCapabilities?: ProviderMaintenanceCapabilities;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
  /** Last saved values, because the health check does not run a PATH agy and observes neither. */
  readonly rememberedMetadata?: Pick<ServerProvider, "version" | "slashCommands">;
}

function omitUsageLimits(draft: ServerProviderDraft): ServerProviderDraft {
  const { usageLimits: _usageLimits, ...rest } = draft;
  return rest;
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

/**
 * True during an explicit `refreshUsage` call so drivers can distinguish explicit
 * quota requests from background/health-check refreshes of unverified PATH binaries.
 */
export const ExplicitUsageLimitsRefresh = Context.Reference<boolean>(
  "t3/provider/AntigravityProvider/ExplicitUsageLimitsRefresh",
  { defaultValue: () => false },
);

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const host = yield* ProviderHost.ProviderHost;
  const serviceScope = yield* Effect.scope;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        reportsContextWindow: true,
        supportedRuntimeModes: options.rememberedRuntimeModes ?? RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      slashCommands: options.rememberedMetadata?.slashCommands ?? [],
      probe: {
        installed: false,
        version: options.rememberedMetadata?.version ?? null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in T3 Code settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
  });
  // Skills from the registry's last scan of each folder. A folder without them stays pending so it is scanned.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  // Commands of folders whose draft entry a skill scan dropped, so later scans still report them.
  const workspaceCommands = new Map<string, ServerProvider["slashCommands"]>();
  const thinkingLevels = new Map<string, ThinkingConfig | null>();
  let defaultModelSlug: string | undefined;
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
    authoritative: boolean,
  ) => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type !== "select" || !model.currentValue) return;
    const next = antigravityThinkingConfig(configOptions) ?? null;
    if (authoritative) {
      thinkingLevels.set(model.currentValue, next);
      return;
    }
    const merged = mergeLiveThinkingConfig(thinkingLevels.get(model.currentValue), next);
    if (merged !== undefined) {
      thinkingLevels.set(model.currentValue, merged);
    }
  };
  const rememberRuntimeModes = Effect.fn("AntigravityProvider.rememberRuntimeModes")(function* (
    previous: ReadonlyArray<RuntimeMode> | undefined,
    next: ReadonlyArray<RuntimeMode>,
  ) {
    if (options.rememberRuntimeModes && previous?.join() !== next.join()) {
      yield* options.rememberRuntimeModes(next);
    }
  });
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => options.stampIdentity(state.draft)),
  );
  const snapshotChangesPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ServerProvider>(),
    PubSub.shutdown,
  );
  const publishSemaphore = yield* Semaphore.make(1);
  let lastPublishedSnapshot: ServerProvider | undefined;
  const syncPublishedSnapshot = publishSemaphore.withPermits(1)(
    getSnapshot.pipe(
      Effect.flatMap((stamped) => {
        if (lastPublishedSnapshot !== undefined && Equal.equals(lastPublishedSnapshot, stamped)) {
          return Effect.void;
        }
        lastPublishedSnapshot = stamped;
        return PubSub.publish(snapshotChangesPubSub, stamped);
      }),
    ),
  );

  const checkProvider = Effect.fn("checkAntigravityProvider")(
    function* (): Effect.fn.Return<ServerProvider> {
      if (!settings.enabled) return yield* getSnapshot;
      const before = yield* SubscriptionRef.get(metadata);
      const timeoutMs = resolveProviderProbeTimeoutMs(
        "antigravity",
        HEALTH_CHECK_TIMEOUT_MS,
        options.environment,
      );
      const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
      const initialized =
        Result.isSuccess(result) && Option.isSome(result.success)
          ? result.success.value
          : undefined;
      const failure = Result.isFailure(result) ? result.failure : undefined;
      const incompatible =
        failure?._tag === "AntigravityProbeIncompatibility" ? failure : undefined;
      const version = incompatible?.version ?? initialized?.agentInfo?.version;
      const missingInstallation = failure !== undefined && isMissingInstallation(failure);
      const detail = failure?._tag === "ProviderSetupError" ? failure.detail : incompatible?.detail;
      const errorMessage =
        initialized !== undefined
          ? undefined
          : detail !== undefined
            ? detail.trim() || "Antigravity could not complete its local health check."
            : missingInstallation
              ? "Antigravity ACP runtime is not installed or its executable could not be found."
              : failure
                ? "Antigravity could not complete its local health check."
                : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
      const supportsTextGeneration =
        initialized !== undefined ? yield* options.supportsTextGeneration : false;
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      const applyCheck = (state: AntigravityProviderState) => {
        if (state.authRevision !== before.authRevision) return state;
        const { message: _previousMessage, ...draft } = state.draft;
        const baseDraft = missingInstallation ? omitUsageLimits(draft) : draft;
        const previousVersion =
          initialized?.invalidatedVersion === baseDraft.version ? null : baseDraft.version;
        const authenticated = baseDraft.auth.status === "authenticated";
        const message =
          errorMessage ??
          (authenticated
            ? undefined
            : baseDraft.auth.status === "unauthenticated"
              ? signInMessage
              : authUncheckedMessage);
        return {
          ...state,
          draft: {
            ...baseDraft,
            installed: !missingInstallation,
            // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
            version: version === "unknown" ? previousVersion : version || previousVersion,
            status: errorMessage ? "error" : authenticated ? "ready" : "warning",
            checkedAt: updatedAt,
            ...(missingInstallation
              ? {
                  models: [],
                  slashCommands: [],
                  skills: [],
                  workspaceSnapshots: [],
                  supportsTextGeneration: false,
                }
              : {}),
            ...(initialized !== undefined
              ? {
                  supportsTextGeneration:
                    supportsTextGeneration && baseDraft.auth.status !== "unauthenticated",
                }
              : {}),
            ...(message ? { message } : {}),
          },
        } satisfies AntigravityProviderState;
      };
      // This state is published as it changes, so a failure the managed provider discards stays out.
      const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
      const [next, updated] = yield* SubscriptionRef.modifySome(
        metadata,
        (
          state,
        ): readonly [
          readonly [AntigravityProviderState, boolean],
          Option.Option<AntigravityProviderState>,
        ] => {
          const checked = applyCheck(state);
          const stored = deferFailure && state.draft.status === "ready" ? state : checked;
          if (stored === state) {
            return [[checked, false], Option.none()];
          }
          return [[checked, true], Option.some(stored)];
        },
      );
      if (updated) {
        yield* syncPublishedSnapshot;
      }
      if (
        initialized !== undefined &&
        !missingInstallation &&
        next.draft.auth.status !== "unauthenticated"
      ) {
        yield* scheduleBackgroundUsageRefresh;
      }
      return yield* options.stampIdentity(next.draft);
    },
  );

  const refreshUsageLimits = Effect.fn("AntigravityProvider.refreshUsageLimits")(
    function* (): Effect.fn.Return<void> {
      if (!settings.enabled || options.checkUsageLimits === undefined) {
        return;
      }
      const before = yield* SubscriptionRef.get(metadata);
      if (
        !before.draft.installed ||
        before.draft.status === "error" ||
        before.draft.auth.status === "unauthenticated"
      ) {
        return;
      }
      const probed = yield* options.checkUsageLimits.pipe(Effect.orElseSucceed(() => undefined));
      const [updated, nextUsageLimits] = yield* SubscriptionRef.modifySome(
        metadata,
        (
          state,
        ): readonly [
          readonly [boolean, ServerProvider["usageLimits"]],
          Option.Option<AntigravityProviderState>,
        ] => {
          if (
            state.authRevision !== before.authRevision &&
            state.draft.auth.status === "unauthenticated"
          ) {
            return [[false, undefined], Option.none()];
          }
          const nextLimits = resolveUsageLimitsAfterProbe({
            published: state.draft.usageLimits,
            probed,
          });
          if (Equal.equals(state.draft.usageLimits, nextLimits)) {
            return [[false, nextLimits], Option.none()];
          }
          const baseDraft = omitUsageLimits(state.draft);
          const nextDraft =
            nextLimits === undefined ? baseDraft : { ...baseDraft, usageLimits: nextLimits };
          return [[true, nextLimits], Option.some({ ...state, draft: nextDraft })];
        },
      );
      if (
        nextUsageLimits !== undefined &&
        nextUsageLimits.unavailable === undefined &&
        nextUsageLimits.windows.length > 0
      ) {
        yield* managed.applyUsageLimits({
          checkedAt: nextUsageLimits.checkedAt,
          windows: nextUsageLimits.windows,
          complete: true,
        });
      }
      if (updated) {
        yield* syncPublishedSnapshot;
      }
    },
  );

  const scheduleBackgroundUsageRefresh: Effect.Effect<void> = Effect.gen(function* () {
    if (!settings.enabled || options.checkUsageLimits === undefined) return;
    const snapshot = yield* getSnapshot;
    const [genericDemand, instanceDemand] = yield* Effect.all([
      host.shouldRunBackgroundWork({ type: "provider-status" }),
      host.shouldRunBackgroundWork({ type: "provider-status", instanceId: snapshot.instanceId }),
    ]);
    if (!genericDemand && !instanceDemand) return;
    yield* refreshUsageLimits().pipe(
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(serviceScope),
    );
  });

  const maintenanceCapabilities =
    options.maintenanceCapabilities ??
    makeManualOnlyProviderMaintenanceCapabilities({
      provider: ProviderDriverKind.make("antigravity"),
      packageName: null,
    });
  const managed: ManagedServerProvider = yield* makeManagedServerProvider({
    resolveMaintenance: () => Effect.succeed(maintenanceCapabilities),
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    ...(options.checkUsageLimits
      ? {
          checkUsageLimits: refreshUsageLimits().pipe(
            Effect.andThen(getSnapshot),
            Effect.map((snapshot) => snapshot.usageLimits),
          ),
        }
      : {}),
    ...(options.invalidateUsageCache ? { invalidateUsageCache: options.invalidateUsageCache } : {}),
  });

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean },
  ) {
    if (!settings.enabled) return;
    const authoritative = session?.resumed !== true;
    if (authoritative) {
      const modelSlug = sessionModelSlug(started.sessionSetupResult);
      if (modelSlug) defaultModelSlug = modelSlug;
    }
    observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
    const before = yield* SubscriptionRef.get(metadata);
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const supportedRuntimeModes = antigravityRuntimeModes(started.sessionSetupResult);
    const [previousModes, updated] = yield* SubscriptionRef.modifySome(
      metadata,
      (
        state,
      ): readonly [
        readonly [ReadonlyArray<RuntimeMode> | undefined, boolean],
        Option.Option<AntigravityProviderState>,
      ] => {
        if (
          state.authRevision !== before.authRevision &&
          state.draft.auth.status === "unauthenticated"
        ) {
          return [[supportedRuntimeModes, false], Option.none()];
        }
        const { message: _previousMessage, ...draft } = state.draft;
        const workspaces = draft.workspaceSnapshots ?? [];
        const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
        const skills = cwd ? discoveredSkills.get(cwd) : undefined;
        const next = {
          authRevision: state.authRevision + 1,
          draft: {
            ...draft,
            installed: true,
            status: "ready",
            version: started.initializeResult.agentInfo?.version || draft.version,
            auth: {
              status: "authenticated",
              type: options.auth?.type ?? "oauth-personal",
              label: options.auth?.label ?? "Google account",
            },
            checkedAt: updatedAt,
            models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
              defaultModel: defaultModelSlug,
              authoritative,
            }),
            supportedRuntimeModes,
            supportsTextGeneration,
            ...(cwd
              ? {
                  workspaceSnapshots: [
                    ...workspaces.filter((entry) => entry.cwd !== cwd),
                    {
                      cwd,
                      checkedAt: updatedAt,
                      slashCommands:
                        workspace?.slashCommands ??
                        workspaceCommands.get(cwd) ??
                        draft.slashCommands,
                      skills: skills ?? workspace?.skills ?? [],
                      ...(skills ? {} : { slashCommandsPending: true }),
                    },
                  ].slice(-MAX_WORKSPACE_SNAPSHOTS),
                }
              : {}),
          },
        } satisfies AntigravityProviderState;
        return [[draft.supportedRuntimeModes, true], Option.some(next)];
      },
    );
    if (updated) {
      yield* syncPublishedSnapshot;
    }
    yield* rememberRuntimeModes(previousModes, supportedRuntimeModes);
    yield* scheduleBackgroundUsageRefresh;
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    observeThinkingLevels(configOptions, authoritative);
    const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
      defaultModel: defaultModelSlug,
      authoritative,
    });
    const updated = yield* SubscriptionRef.modifySome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated" || Equal.equals(state.draft.models, models)) {
        return [false, Option.none()];
      }
      return [true, Option.some({ ...state, draft: { ...state.draft, models } })];
    });
    if (updated) {
      yield* syncPublishedSnapshot;
    }
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const skills = cwd ? discoveredSkills.get(cwd) : undefined;
    const updated = yield* SubscriptionRef.modifySome(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") {
        return [false, Option.none()];
      }
      return [
        true,
        Option.some({
          ...state,
          draft: {
            ...state.draft,
            slashCommands,
            ...(cwd
              ? {
                  workspaceSnapshots: [
                    ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                    {
                      cwd,
                      checkedAt: updatedAt,
                      slashCommands,
                      skills:
                        skills ??
                        state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)
                          ?.skills ??
                        [],
                      ...(skills ? {} : { slashCommandsPending: true }),
                    },
                  ].slice(-MAX_WORKSPACE_SNAPSHOTS),
                }
              : {}),
          },
        }),
      ];
    });
    if (updated) {
      yield* syncPublishedSnapshot;
    }
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    if (!settings.enabled) return;
    yield* options.invalidateUsageCache ?? Effect.void;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => [
      state.draft.supportedRuntimeModes,
      {
        authRevision: state.authRevision + 1,
        draft: {
          ...omitUsageLimits(state.draft),
          auth: {
            status: "unauthenticated",
            ...(usesCredentials ? options.auth : {}),
          },
          status: "warning",
          message: signInMessage,
          checkedAt: updatedAt,
          models: [],
          slashCommands: [],
          skills: [],
          workspaceSnapshots: [],
          supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
          supportsTextGeneration: false,
        },
      } satisfies AntigravityProviderState,
    ]);
    yield* rememberRuntimeModes(previousModes, RUNTIME_MODES_WITHOUT_AUTO);
    discoveredSkills.clear();
    workspaceCommands.clear();
    thinkingLevels.clear();
    defaultModelSlug = undefined;
    yield* syncPublishedSnapshot;
  });

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    const snapshot = yield* getSnapshot;
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (skills) {
      discoveredSkills.set(cwd, skills);
      if (workspace) workspaceCommands.set(cwd, workspace.slashCommands);
      // The registry keeps the folder it scans. Changing the entry mid-scan would discard the scan.
      const updated = yield* SubscriptionRef.modifySome(metadata, (state) =>
        state.draft.workspaceSnapshots?.some((entry) => entry.cwd === cwd)
          ? [
              true,
              Option.some({
                ...state,
                draft: {
                  ...state.draft,
                  workspaceSnapshots: state.draft.workspaceSnapshots.filter(
                    (entry) => entry.cwd !== cwd,
                  ),
                },
              }),
            ]
          : [false, Option.none()],
      );
      if (updated) {
        yield* syncPublishedSnapshot;
      }
    }
    const resolvedSkills = skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [];
    const slashCommands = workspace?.slashCommands ?? workspaceCommands.get(cwd);
    return slashCommands
      ? { ...snapshot, slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      getSnapshot,
      streamChanges: Stream.fromPubSub(snapshotChangesPubSub),
      refresh: managed.refresh.pipe(
        Effect.andThen(
          options.checkUsageLimits
            ? (options.invalidateUsageCache ?? Effect.void).pipe(
                Effect.andThen(refreshUsageLimits()),
                Effect.andThen(getSnapshot),
              )
            : getSnapshot,
        ),
      ),
      ...(options.checkUsageLimits
        ? {
            refreshUsage: (options.invalidateUsageCache ?? Effect.void).pipe(
              Effect.andThen(refreshUsageLimits()),
              Effect.provideService(ExplicitUsageLimitsRefresh, true),
            ),
          }
        : {}),
    },
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    onTurnCompleted: scheduleBackgroundUsageRefresh,
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    snapshotForCwd,
  };
});
