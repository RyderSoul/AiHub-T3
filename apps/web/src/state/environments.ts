import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentHealthProbeResult,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { Discovery } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";
import { useState } from "react";

import { environmentCatalog } from "../connection/catalog";
import { probeEnvironmentHealth } from "../connection/onboarding";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  environmentPresentations,
  environmentSummaries,
  useEnvironmentPresentation,
} from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { relayEnvironmentDiscovery } from "./relay";
import {
  providerUpdateCandidatesByEnvironmentAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
} from "./server";
import { usePreparedConnection } from "./session";

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
  readonly pinned: boolean;
}

function projectEnvironmentPresentation(
  environmentId: EnvironmentId,
  presentation: BaseEnvironmentPresentation,
): EnvironmentPresentation {
  return {
    ...presentation,
    environmentId,
    label: presentation.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
    pinned: presentation.entry.pinned === true,
  };
}

export function useEnvironments() {
  const isReady = useEnvironmentCatalogReady();
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation),
  );

  return {
    isReady,
    environments,
    presentationById,
  };
}

/** Provider statuses change on every push, so they live apart from the presentations. */
export function useEnvironmentProviders() {
  return useAtomValue(environmentPresentations.providersByEnvironmentAtom);
}

/** Provider statuses across environments, ignoring checkedAt-only refreshes. */
export function useEnvironmentProvidersIgnoringCheckedAt() {
  return useAtomValue(providersByEnvironmentIgnoringCheckedAtAtom);
}

/** One-click provider update targets per environment, ignoring checkedAt-only refreshes. */
export function useProviderUpdateCandidates() {
  return useAtomValue(providerUpdateCandidatesByEnvironmentAtom);
}

export function readEnvironmentProviders(environmentId: EnvironmentId) {
  return appAtomRegistry
    .get(environmentPresentations.providersByEnvironmentAtom)
    .get(environmentId);
}

export function usePrimaryEnvironmentId(): EnvironmentId | null {
  return useAtomValue(primaryEnvironmentIdAtom);
}

export function readPrimaryEnvironmentId(): EnvironmentId | null {
  return appAtomRegistry.get(primaryEnvironmentIdAtom);
}

/** The environment's state now, for handlers that should not re-render on every change. */
export function readEnvironment(environmentId: EnvironmentId): EnvironmentPresentation | null {
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  return presentation ? projectEnvironmentPresentation(environmentId, presentation) : null;
}

export function useEnvironment(
  environmentId: EnvironmentId | null,
): EnvironmentPresentation | null {
  const { presentation } = useEnvironmentPresentation(environmentId);
  return environmentId === null || presentation === null
    ? null
    : projectEnvironmentPresentation(environmentId, presentation);
}

const NO_ENVIRONMENT_CATALOG_ATOM = Atom.make<null>(null);
const NO_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<null>(null);
const NO_CONNECTION_PHASE_ATOM = Atom.make<undefined>(undefined);

/** Whether `environmentId` is in this client's catalog. Unrelated environment changes do not re-render. */
export function useEnvironmentSaved(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_ENVIRONMENT_CATALOG_ATOM : environmentCatalog.catalogValueAtom,
    (catalog) => environmentId !== null && catalog !== null && catalog.entries.has(environmentId),
  );
}

/** The environment's label, or null when this client has no such environment. Connection changes do not re-render. */
export function useEnvironmentLabel(environmentId: EnvironmentId | null): string | null {
  return useAtomValue(
    environmentId === null ? NO_ENVIRONMENT_CATALOG_ATOM : environmentCatalog.catalogValueAtom,
    (catalog) =>
      environmentId === null || catalog === null
        ? null
        : (catalog.entries.get(environmentId)?.target.label ?? null),
  );
}

/** Whether `environmentId` is connected. Unrelated config updates do not re-render. */
export function useEnvironmentConnected(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
    (phase) => phase === "connected",
  );
}

/** Whether `environmentId` is connected and its server config has loaded. Config updates do not re-render. */
export function useEnvironmentConnectedWithConfig(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NO_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
    (presentation) =>
      presentation?.connection.phase === "connected" && presentation.serverConfig !== null,
  );
}

/** The machine kind the environment reports, for its icon. Unrelated config updates do not re-render. */
export function useEnvironmentMachineKind(environmentId: EnvironmentId | null) {
  return useAtomValue(
    environmentId === null
      ? NO_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
    (presentation) => resolveEnvironmentMachineKind(presentation?.serverConfig ?? null),
  );
}

export function usePrimaryEnvironment(): EnvironmentPresentation | null {
  return useEnvironment(usePrimaryEnvironmentId());
}

export function useEnvironmentHttpBaseUrl(environmentId: EnvironmentId | null): string | null {
  const prepared = usePreparedConnection(environmentId);
  return Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
}

export function useRelayEnvironmentDiscovery(): Discovery.RelayEnvironmentDiscoveryState {
  return useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
}

/**
 * The account's T3 Connect machines for a view that keeps one in front of the user. A refresh
 * empties the list until it answers; the machines last seen stay meanwhile.
 */
export function useRetainedRelayEnvironments() {
  const discovery = useRelayEnvironmentDiscovery();
  const [seen, setSeen] = useState(discovery.environments);
  const emptied = discovery.refreshing && discovery.environments.size === 0;
  if (!emptied && seen !== discovery.environments) setSeen(discovery.environments);
  return emptied ? seen : discovery.environments;
}

export function useEnvironmentCatalogReady() {
  return useAtomValue(environmentCatalog.catalogValueAtom, (catalog) => catalog.isReady);
}

export function useEnvironmentIdentities() {
  return useAtomValue(environmentSummaries.identitiesAtom);
}

export function usePullRequestsSupported() {
  return useAtomValue(environmentSummaries.pullRequestsSupportedAtom);
}

export function useIssuesSupported() {
  return useAtomValue(environmentSummaries.issuesSupportedAtom);
}

export function useEnvironmentMachines() {
  return useAtomValue(environmentSummaries.machineByIdAtom);
}

export function useEnvironmentMachine(environmentId: EnvironmentId | null) {
  return useAtomValue(environmentSummaries.machineByIdAtom, (machines) =>
    environmentId === null ? "server" : (machines.get(environmentId) ?? "server"),
  );
}

export function useConnectedEnvironmentIds() {
  return useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
}

const ACTIVE_ENVIRONMENT_STORAGE_KEY = "t3code:active-environment-id";

function readPersistedActiveEnvironmentId(): EnvironmentId | null {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") return null;
    const raw = window.localStorage.getItem(ACTIVE_ENVIRONMENT_STORAGE_KEY)?.trim();
    return raw ? (raw as EnvironmentId) : null;
  } catch {
    return null;
  }
}

function writePersistedActiveEnvironmentId(environmentId: EnvironmentId | null): void {
  try {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
    if (environmentId === null) {
      window.localStorage.removeItem(ACTIVE_ENVIRONMENT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(ACTIVE_ENVIRONMENT_STORAGE_KEY, environmentId);
    }
  } catch {
    // Storage access can fail in restricted browser contexts.
  }
}

export const selectedActiveEnvironmentIdAtom = Atom.make<EnvironmentId | null>(
  readPersistedActiveEnvironmentId(),
).pipe(Atom.keepAlive, Atom.withLabel("web-selected-active-environment-id"));

export function resolveActiveEnvironmentId(input: {
  readonly selectedId: EnvironmentId | null;
  readonly primaryId: EnvironmentId | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connection: { readonly phase: string };
    readonly entry: { readonly enabled: boolean };
  }>;
}): EnvironmentId | null {
  if (
    input.selectedId !== null &&
    input.environments.some(
      (environment) => environment.environmentId === input.selectedId && environment.entry.enabled,
    )
  ) {
    return input.selectedId;
  }
  if (
    input.primaryId !== null &&
    input.environments.some((environment) => environment.environmentId === input.primaryId)
  ) {
    return input.primaryId;
  }
  const connected = input.environments.find(
    (environment) => environment.entry.enabled && environment.connection.phase === "connected",
  );
  if (connected) return connected.environmentId;
  const enabled = input.environments.find((environment) => environment.entry.enabled);
  if (enabled) return enabled.environmentId;
  return input.environments[0]?.environmentId ?? null;
}

export const activeEnvironmentIdAtom = Atom.make((get) => {
  const selectedId = get(selectedActiveEnvironmentIdAtom);
  const primaryId = get(primaryEnvironmentIdAtom);
  const presentations = get(environmentPresentations.presentationsAtom);
  const environments = [...presentations.entries()].map(([environmentId, presentation]) => ({
    environmentId,
    connection: presentation.connection,
    entry: presentation.entry,
  }));
  return resolveActiveEnvironmentId({ selectedId, primaryId, environments });
}).pipe(Atom.withLabel("web-active-environment-id"));

export function setActiveEnvironmentId(environmentId: EnvironmentId | null): void {
  writePersistedActiveEnvironmentId(environmentId);
  appAtomRegistry.set(selectedActiveEnvironmentIdAtom, environmentId);
}

export function readActiveEnvironmentId(): EnvironmentId | null {
  return appAtomRegistry.get(activeEnvironmentIdAtom);
}

export function useActiveEnvironmentId(): EnvironmentId | null {
  return useAtomValue(activeEnvironmentIdAtom);
}

export function useActiveEnvironment(): EnvironmentPresentation | null {
  return useEnvironment(useActiveEnvironmentId());
}

export type EnvironmentHealthProbeState =
  | { readonly status: "probing" }
  | {
      readonly status: "ready";
      readonly reachable: boolean;
      readonly rttMs: number;
      readonly checkedAt: number;
      readonly error: string | null;
      readonly environmentMismatch: boolean;
    };

export const environmentHealthProbesAtom = Atom.make<
  ReadonlyMap<EnvironmentId, EnvironmentHealthProbeState>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("web-environment-health-probes"));

const setHealthProbeEntry = (
  environmentId: EnvironmentId,
  state: EnvironmentHealthProbeState,
): void => {
  appAtomRegistry.update(environmentHealthProbesAtom, (current) => {
    const next = new Map(current);
    next.set(environmentId, state);
    return next;
  });
};

export async function probeEnvironmentHealthState(
  environmentId: EnvironmentId,
  activeHttpBaseUrl?: string | null,
): Promise<EnvironmentHealthProbeResult | null> {
  setHealthProbeEntry(environmentId, { status: "probing" });
  const result = await runAtomCommand(
    appAtomRegistry,
    probeEnvironmentHealth,
    {
      environmentId,
      ...(activeHttpBaseUrl ? { httpBaseUrl: activeHttpBaseUrl } : {}),
    },
    { reportFailure: false },
  );
  if (result._tag !== "Success") {
    const m = await getMessages();
    setHealthProbeEntry(environmentId, {
      status: "ready",
      reachable: false,
      rttMs: 0,
      checkedAt: Date.now(),
      error: m(msg("Probe failed.")),
      environmentMismatch: false,
    });
    return null;
  }
  const probe = result.value;
  setHealthProbeEntry(environmentId, {
    status: "ready",
    reachable: probe.ok,
    rttMs: probe.rttMs,
    checkedAt: Date.now(),
    error: probe.ok ? null : probe.error,
    environmentMismatch: probe.ok ? probe.environmentMismatch : false,
  });
  return probe;
}

export async function probeAllEnvironmentHealthStates(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): Promise<void> {
  await Promise.all(
    environments.map((environment) => probeEnvironmentHealthState(environment.environmentId)),
  );
}

export function useEnvironmentHealthProbes(): ReadonlyMap<
  EnvironmentId,
  EnvironmentHealthProbeState
> {
  return useAtomValue(environmentHealthProbesAtom);
}

export function useEnvironmentHealthProbe(
  environmentId: EnvironmentId | null,
): EnvironmentHealthProbeState | null {
  const probes = useEnvironmentHealthProbes();
  return environmentId === null ? null : (probes.get(environmentId) ?? null);
}
