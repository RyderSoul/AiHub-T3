import { SessionPermissions } from "./SessionPermissions";
import {
  ActivityIcon,
  CheckIcon,
  ChevronRightIcon,
  ChevronsLeftRightEllipsisIcon,
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  RouteIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import {
  connectionRoutes,
  hasSavedBearerRoute,
  connectionErrorText,
  connectionStatusText,
  environmentMcpUrl,
  localEnvironmentMcpUrl,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { mSource, msg, T, useGT, useMessages, plural, part } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { EnvironmentIconMenu } from "./EnvironmentIconPicker";
import { EnvironmentRoutesList } from "./EnvironmentRoutesList";
import { RenameEnvironmentDialog } from "./RenameEnvironmentDialog";
import {
  ConnectionDiagnosisPanel,
  ConnectionDiagnosisSummary,
  useConnectionDiagnosis,
} from "./ConnectionDiagnosisDetails";
import { usePreparedConnection } from "~/state/session";
import { EnvironmentRow, environmentTransportLabel } from "./EnvironmentRow";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Alert, AlertDescription } from "../ui/alert";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
} from "~/versionSkew";
import { usePrimaryCloudLinkState } from "~/cloud/cloudLinkState";
import { t3ConnectMcpUrl } from "@t3tools/client-runtime/t3-connect-state";
import { environmentCatalog } from "~/connection/catalog";
import { updateBearerConnection as updateBearerConnectionAtom } from "~/connection/onboarding";
import { isLoopbackHostname } from "~/environments/primary/target";
import {
  type EnvironmentPresentation,
  probeEnvironmentHealthState,
  useEnvironmentHealthProbe,
} from "~/state/environments";
import { APP_VERSION } from "~/branding";
import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "~/state/server";
import {
  OutdatedServerUpdateAction,
  ServerUpdateAction,
  ServerUpdateProgress,
} from "../ServerUpdateAction";

type SavedBackendListRowProps = {
  environment: EnvironmentPresentation;
  removingEnvironmentId: EnvironmentId | null;
  isActiveHost?: boolean;
  onSetActive?: (environmentId: EnvironmentId) => void;
  onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  onSetPinned: (environmentId: EnvironmentId, pinned: boolean) => void;
  onRemove: (environment: EnvironmentPresentation) => void;
  onAddRoute: (environment: EnvironmentPresentation) => void;
  onEdit?: (environment: EnvironmentPresentation) => void;
  /** The map's details open on a machine's routes; the list keeps them folded. */
  initialRoutesOpen?: boolean;
};

export function savedBackendStatus(
  environment: EnvironmentPresentation,
  resolve: MessageResolver = mSource,
): {
  readonly text: string;
  readonly tone: "muted" | "error";
} {
  if (!environment.entry.enabled && environment.connection.phase !== "unsupported")
    return { text: resolve(msg({ context: "environment switched off" })`Off`), tone: "muted" };
  const { connection } = environment;
  const error = connectionErrorText(connection, resolve);
  switch (connection.phase) {
    case "connected":
      return { text: resolve(msg("Connected")), tone: "muted" };
    case "connecting":
      return { text: resolve(msg("Connecting")), tone: "muted" };
    case "reconnecting":
      if (connection.awaitingApproval) {
        return { text: error ?? resolve(msg("Waiting for approval")), tone: "muted" };
      }
      return {
        text: error ? resolve(msg`Reconnecting: ${{ error }}`) : resolve(msg("Reconnecting")),
        tone: "error",
      };
    case "unsupported":
      return { text: resolve(msg("Client not supported")), tone: "muted" };
    case "error":
      return {
        text: error
          ? resolve(msg`Connection failed: ${{ error }}`)
          : resolve(msg("Connection failed")),
        tone: "error",
      };
    case "offline":
      return { text: resolve(msg("Offline")), tone: "muted" };
    case "available":
      return { text: resolve(msg("Not connected")), tone: "muted" };
  }
}

function useCopyMcpUrl() {
  const messages = useMessages();
  const gt = useGT();
  return useCopyToClipboard<{ url: string }>({
    target: {
      target: "MCP URL",
      unavailableMessage: msg("Clipboard API is unavailable while copying MCP URL."),
      failureMessage: msg("Failed to copy MCP URL to the clipboard."),
    },
    onCopy: ({ url }) => {
      toastManager.add({
        type: "success",
        title: gt`MCP URL copied`,
        description: gt`Add it to an agent, e.g. claude mcp add --transport http t3 ${{ url }}`,
      });
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy MCP URL`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });
}

export function SavedBackendListRow({
  environment,
  removingEnvironmentId,
  isActiveHost = false,
  onSetActive,
  onSetEnabled,
  onSetPinned,
  onRemove,
  onAddRoute,
  onEdit,
  initialRoutesOpen = false,
}: SavedBackendListRowProps) {
  const messages = useMessages();
  const gt = useGT();
  const [routesOpen, setRoutesOpen] = useState(initialRoutesOpen);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [diagnosisOpen, setDiagnosisOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const environmentId = environment.environmentId;
  const unsupported = environment.connection.phase === "unsupported";
  const blocked = unsupported && !hasSavedBearerRoute(environment.entry);
  const enabled = environment.entry.enabled && !unsupported;
  const isConnected = environment.connection.phase === "connected";
  const isRemoving = removingEnvironmentId === environmentId;
  const errorTraceId = environment.connection.traceId;
  const { copyToClipboard: copyTraceIdToClipboard } = useCopyToClipboard<{ traceId: string }>({
    target: {
      target: "trace ID",
      unavailableMessage: msg("Clipboard API is unavailable while copying trace ID."),
      failureMessage: msg("Failed to copy trace ID to the clipboard."),
    },
    onError: (error) => {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy trace ID`,
          description: thrownErrorMessage(error, messages),
        }),
      );
    },
  });
  const copyTraceId = (traceId: string) => {
    copyTraceIdToClipboard(traceId, { traceId });
  };
  const { copyToClipboard: copyMcpUrl } = useCopyMcpUrl();
  const versionMismatch = resolveServerConfigVersionMismatch(environment.serverConfig, messages);
  const serverUpdateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const resumingServerUpdate =
    serverUpdateState.status === "running" && serverUpdateState.stage === "resuming";
  const status = savedBackendStatus(environment, messages);
  const serverVersion = environment.serverConfig?.environment.serverVersion ?? null;
  const retryNow = useAtomCommand(environmentCatalog.retryNow);
  const {
    diagnosis: currentDiagnosis,
    state: connectionState,
    relayOnly,
  } = useConnectionDiagnosis(environment);
  const diagnosis = resumingServerUpdate ? null : currentDiagnosis;
  const prepared = usePreparedConnection(environmentId);
  const connectedTarget = isConnected && prepared._tag === "Some" ? prepared.value.target : null;
  const activeHttpBaseUrl = prepared._tag === "Some" ? prepared.value.httpBaseUrl : undefined;
  const probe = useEnvironmentHealthProbe(environmentId);
  const isProbing = probe?.status === "probing";
  const canEditDirectHost = onEdit !== undefined && hasSavedBearerRoute(environment.entry);
  const mcpUrl = environmentMcpUrl({
    entry: environment.entry,
    connectedTarget,
  });
  const machineKind = resolveEnvironmentMachineKind(environment.serverConfig);
  const routeCount = connectionRoutes(environment.entry).length;
  const subtitleText = [
    environmentTransportLabel(environment, connectedTarget, messages),
    // The headline below names the failure in full.
    diagnosis ? null : resumingServerUpdate ? gt`Restarting` : status.text,
    enabled && versionMismatch ? serverVersion : null,
  ]
    .filter((value): value is string => value !== null)
    .join(" · ");

  const showUpdateAction =
    enabled &&
    isConnected &&
    versionMismatch !== null &&
    (serverUpdateState.status === "idle" || serverUpdateState.status === "failed");

  const statusTooltip = `${
    unsupported
      ? (connectionErrorText(environment.connection, messages) ??
        connectionStatusText(environment.connection, messages))
      : enabled
        ? connectionStatusText(environment.connection, messages)
        : gt`Switched off`
  }${
    versionMismatch
      ? `\n${gt`Update available: ${{ serverVersion: versionMismatch.serverVersion }} → ${{ clientVersion: versionMismatch.clientVersion }}`}`
      : ""
  }`;

  return (
    <EnvironmentRow
      kind={machineKind}
      label={environment.label}
      dimmed={!enabled}
      subtitle={
        <span className="flex min-w-0 items-center gap-1">
          <Tooltip>
            {/* The status can change while the tooltip is open, and base-ui only
                re-measures the popup when the trigger's payload changes. */}
            <TooltipTrigger
              payload={statusTooltip}
              render={
                <span
                  className={cn(
                    "min-w-0 truncate",
                    enabled &&
                      status.tone === "error" &&
                      !resumingServerUpdate &&
                      !diagnosis &&
                      "text-destructive",
                  )}
                />
              }
            >
              {subtitleText}
            </TooltipTrigger>
            <TooltipPopup side="top" className="whitespace-pre-wrap">
              {statusTooltip}
            </TooltipPopup>
          </Tooltip>
          {isActiveHost ? (
            <>
              <span aria-hidden className="shrink-0">
                ·
              </span>
              <Badge size="sm" variant="secondary" className="shrink-0">
                {gt`Active`}
              </Badge>
            </>
          ) : null}
          {probe?.status === "probing" ? (
            <>
              <span aria-hidden className="shrink-0">
                ·
              </span>
              <span className="shrink-0 text-muted-foreground">{gt`Checking…`}</span>
            </>
          ) : probe?.status === "ready" ? (
            <>
              <span aria-hidden className="shrink-0">
                ·
              </span>
              <Tooltip>
                <TooltipTrigger
                  payload={
                    probe.reachable
                      ? probe.environmentMismatch
                        ? gt`Responded with a different environment ID (${{ ms: probe.rttMs }} ms)`
                        : gt`Reachable (${{ ms: probe.rttMs }} ms RTT)`
                      : (probe.error ?? gt`Health probe failed`)
                  }
                  render={
                    <span
                      className={cn(
                        "shrink-0 tabular-nums",
                        probe.reachable
                          ? probe.environmentMismatch
                            ? "text-warning"
                            : "text-success"
                          : "text-destructive",
                      )}
                    />
                  }
                >
                  {probe.reachable
                    ? probe.environmentMismatch
                      ? gt`ID mismatch · ${{ ms: probe.rttMs }} ms`
                      : gt`${{ ms: probe.rttMs }} ms`
                    : gt`Unreachable`}
                </TooltipTrigger>
                <TooltipPopup side="top">
                  {probe.reachable
                    ? probe.environmentMismatch
                      ? gt`Responded with a different environment ID (${{ ms: probe.rttMs }} ms)`
                      : gt`Reachable (${{ ms: probe.rttMs }} ms RTT)`
                    : (probe.error ?? gt`Health probe failed`)}
                </TooltipPopup>
              </Tooltip>
            </>
          ) : null}
          <span aria-hidden className="shrink-0">
            ·
          </span>
          <button
            type="button"
            aria-expanded={routesOpen}
            onClick={() => setRoutesOpen((open) => !open)}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {routeCount === 1
              ? gt`Routes`
              : gt`${plural(
                  { count: routeCount },
                  {
                    one: part`${{ count: routeCount }} route`,
                    other: part`${{ count: routeCount }} routes`,
                  },
                )}`}
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                routesOpen && "rotate-90",
              )}
            />
          </button>
          <span aria-hidden className="shrink-0">
            ·
          </span>
          <button
            type="button"
            aria-expanded={permissionsOpen}
            aria-controls={`remote-permissions-${environmentId}`}
            onClick={() => setPermissionsOpen((open) => !open)}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <T>Permissions</T>
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                permissionsOpen && "rotate-90",
              )}
            />
          </button>
        </span>
      }
      below={
        <>
          {diagnosis ? (
            <ConnectionDiagnosisSummary
              diagnosis={diagnosis}
              retryAt={connectionState.phase === "backoff" ? connectionState.retryAt : null}
              attempt={connectionState.attempt}
              expanded={diagnosisOpen}
              onToggle={() => setDiagnosisOpen((open) => !open)}
            />
          ) : null}
          {serverUpdateState.status !== "idle" ? (
            <div className="mt-1 max-w-md">
              <ServerUpdateProgress state={serverUpdateState} />
            </div>
          ) : null}
        </>
      }
      detail={
        <>
          {diagnosis && diagnosisOpen ? (
            <ConnectionDiagnosisPanel
              hostLabel={environment.label}
              diagnosis={diagnosis}
              onRetry={() => void retryNow(environmentId)}
              reloadsToRetry={environment.connection.signInMissing === true}
              onAddRoute={relayOnly ? () => onAddRoute(environment) : null}
            />
          ) : null}
          {routesOpen && (
            <EnvironmentRoutesList
              environment={environment}
              onAddRoute={() => onAddRoute(environment)}
            />
          )}
          {permissionsOpen && (
            <div
              id={`remote-permissions-${environmentId}`}
              className="mt-2 border-t border-border/50"
            >
              <SessionPermissions
                environmentId={environmentId}
                connected={isConnected}
                routeContext
              />
            </div>
          )}
        </>
      }
    >
      {unsupported &&
      environment.entry.serverUpdateRequired === true &&
      serverUpdateState.status !== "running" ? (
        <OutdatedServerUpdateAction
          environmentId={environmentId}
          serverLabel={gt({
            context: "names a T3 server inside sentences such as {serverLabel} updated",
          })`${{ label: environment.label }} server`}
          fromVersion={undefined}
          targetVersion={APP_VERSION}
          switchedOn={environment.entry.enabled}
          label={serverUpdateState.status === "failed" ? gt`Retry update` : gt`Update`}
        />
      ) : null}
      {showUpdateAction ? (
        <ServerUpdateAction
          environmentId={environmentId}
          serverLabel={gt({
            context: "names a T3 server inside sentences such as {serverLabel} updated",
          })`${{ label: environment.label }} server`}
          selfUpdate={resolveServerSelfUpdateCapability(environment.serverConfig)}
          installation={environment.serverConfig?.environment.capabilities.serverInstallation}
          desktopAppUpdate={supportsDesktopAppUpdate(environment.serverConfig)}
          targetVersion={versionMismatch.clientVersion}
          label={serverUpdateState.status === "failed" ? gt`Retry update` : gt`Update`}
          appearance="icon"
        />
      ) : null}
      <span className="group/pin inline-flex">
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              disabled={isRemoving}
              aria-pressed={environment.pinned}
              aria-label={
                environment.pinned
                  ? gt`Unpin ${{ label: environment.label }}`
                  : gt`Pin ${{ label: environment.label }}`
              }
              onClick={() => onSetPinned(environmentId, !environment.pinned)}
            />
          }
          label={
            environment.pinned
              ? gt({ context: "verb, unpin an environment" })`Unpin`
              : gt({ context: "verb, pin an environment" })`Pin`
          }
        >
          {environment.pinned ? (
            <>
              <PinIcon className="size-3.5 fill-current text-foreground group-hover/pin:hidden" />
              <PinOffIcon className="hidden size-3.5 group-hover/pin:block" />
            </>
          ) : (
            <PinIcon className="size-3.5 text-muted-foreground/55 group-hover/env-row:text-muted-foreground group-hover/pin:text-foreground" />
          )}
        </SharedTooltipTrigger>
      </span>
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            disabled={isProbing || isRemoving}
            aria-label={gt`Check connection for ${{ label: environment.label }}`}
            onClick={() => void probeEnvironmentHealthState(environmentId, activeHttpBaseUrl)}
          />
        }
        label={isProbing ? gt`Checking connection…` : gt`Check connection & latency`}
      >
        <ActivityIcon className={cn("size-3.5", isProbing && "animate-pulse")} />
      </SharedTooltipTrigger>
      <SharedTooltipTrigger
        render={
          <Switch
            size="sm"
            checked={enabled}
            disabled={isRemoving || blocked}
            aria-label={
              enabled
                ? gt`Switch off ${{ label: environment.label }}`
                : gt`Switch on ${{ label: environment.label }}`
            }
            onCheckedChange={(checked) => onSetEnabled(environmentId, checked)}
          />
        }
        label={blocked ? gt`Client not supported` : enabled ? gt`Switch off` : gt`Switch on`}
      />
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              disabled={isRemoving}
              aria-label={gt`More actions for ${{ label: environment.label }}`}
            />
          }
        >
          <EllipsisIcon className="size-3.5" />
        </MenuTrigger>
        <MenuPopup align="end">
          {onSetActive && !isActiveHost && enabled ? (
            <MenuItem onClick={() => onSetActive(environmentId)}>
              <CheckIcon />
              <T>Set as active host</T>
            </MenuItem>
          ) : null}
          {canEditDirectHost ? (
            <MenuItem onClick={() => onEdit(environment)}>
              <PencilIcon />
              <T>Edit host…</T>
            </MenuItem>
          ) : null}
          <MenuItem
            disabled={isProbing}
            onClick={() => void probeEnvironmentHealthState(environmentId, activeHttpBaseUrl)}
          >
            <ActivityIcon />
            {isProbing ? gt`Checking…` : gt`Check connection`}
          </MenuItem>
          <MenuItem onClick={() => onSetPinned(environmentId, !environment.pinned)}>
            {environment.pinned ? <PinOffIcon /> : <PinIcon />}
            {environment.pinned
              ? gt({ context: "verb, unpin an environment" })`Unpin`
              : gt({ context: "verb, pin an environment" })`Pin`}
          </MenuItem>
          <EnvironmentIconMenu
            environmentId={environmentId}
            serverConfig={environment.serverConfig}
          />
          <MenuItem onClick={() => setRenameOpen(true)}>
            <PencilIcon />
            <T>Rename…</T>
          </MenuItem>
          <MenuItem onClick={() => setRoutesOpen((open) => !open)}>
            <RouteIcon />
            {routesOpen ? gt`Hide routes` : gt`Routes`}
          </MenuItem>
          {mcpUrl ? (
            <MenuItem onClick={() => copyMcpUrl(mcpUrl, { url: mcpUrl })}>
              <T>Copy MCP URL</T>
            </MenuItem>
          ) : null}
          {errorTraceId ? (
            <MenuItem onClick={() => copyTraceId(errorTraceId)}>
              <T>Copy trace ID</T>
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem variant="destructive" onClick={() => onRemove(environment)}>
            {isRemoving ? gt`Removing…` : gt`Remove from this device…`}
          </MenuItem>
        </MenuPopup>
      </Menu>
      <RenameEnvironmentDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        target={{
          environmentId,
          label: environment.label,
          serverConfig: isConnected ? environment.serverConfig : null,
        }}
      />
    </EnvironmentRow>
  );
}

/** Copying the host's own MCP address, for hosted agents or agents on this machine. */
export function LocalEnvironmentMcpUrlRow({ entry }: { readonly entry: ConnectionCatalogEntry }) {
  const cloudLink = usePrimaryCloudLinkState();
  const setting = useSearchableSetting();
  const gt = useGT();
  const { copyToClipboard: copyMcpUrl } = useCopyMcpUrl();
  const tunnelMcpUrl = t3ConnectMcpUrl({
    thisMachine: true,
    tunnelHostname: cloudLink.data?.tunnelHostname,
    relayEndpoint: undefined,
  });
  const mcpUrl = tunnelMcpUrl ?? localEnvironmentMcpUrl({ entry });
  if (mcpUrl === null) return null;
  const tunnelAvailable = tunnelMcpUrl !== null;
  const tunnelReachability = tunnelAvailable ? cloudLink.data?.reachability : undefined;
  const loopback = isLoopbackHostname(new URL(mcpUrl).hostname);
  return (
    <SettingsRow
      {...setting("mcp-url")}
      description={
        tunnelReachability?.status === "reachable"
          ? gt`Tunnel connected. Give this URL to a hosted agent, such as ChatGPT: ${{ url: mcpUrl }}`
          : tunnelReachability?.status === "unreachable"
            ? gt`T3 Connect is unreachable right now, so a hosted agent can use this URL after the tunnel recovers: ${{ url: mcpUrl }}`
            : tunnelAvailable
              ? gt`Give this URL to a hosted agent, such as ChatGPT: ${{ url: mcpUrl }}`
              : loopback
                ? gt`Give this URL to an agent running on this machine: ${{ url: mcpUrl }}`
                : gt`Give this URL to an agent that can reach this environment: ${{ url: mcpUrl }}`
      }
      control={
        <Button size="sm" variant="outline" onClick={() => copyMcpUrl(mcpUrl, { url: mcpUrl })}>
          <T>Copy</T>
        </Button>
      }
    />
  );
}

export function EmptyRemoteEnvironments() {
  const gt = useGT();
  return (
    <Empty className="min-h-52">
      <EmptyMedia variant="icon">
        <ChevronsLeftRightEllipsisIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>
          <T>No saved remote environments</T>
        </EmptyTitle>
        <EmptyDescription>
          {gt`Click “Add environment” to pair any remote host directly over Tailscale, LAN, HTTPS, or SSH.`}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

export function findDirectBearerHttpBaseUrl(environment: EnvironmentPresentation): string {
  const route = connectionRoutes(environment.entry).find(
    (candidate) => candidate.target._tag === "BearerConnectionTarget",
  );
  if (!route || Option.isNone(route.profile)) return "";
  return route.profile.value._tag === "BearerConnectionProfile"
    ? route.profile.value.httpBaseUrl
    : "";
}

export function parseEditPairingCredentialInput(raw: string): {
  readonly pairingCode?: string;
  readonly pairingUrl?: string;
} {
  const trimmed = raw.trim();
  if (trimmed === "") return {};
  if (/^(https?|t3code):\/\//i.test(trimmed)) {
    return { pairingUrl: trimmed };
  }
  return { pairingCode: trimmed };
}

function EditDirectEnvironmentForm({
  environment,
  onClose,
  onBusyChange,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onClose: () => void;
  readonly onBusyChange: (busy: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateBearer = useAtomCommand(updateBearerConnectionAtom, { reportFailure: false });
  const [label, setLabel] = useState(environment.label);
  const [httpBaseUrl, setHttpBaseUrl] = useState(() => findDirectBearerHttpBaseUrl(environment));
  const [pairingInput, setPairingInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async () => {
    if (isSaving) return;
    setError(null);
    setIsSaving(true);
    onBusyChange(true);
    const pairingFields = parseEditPairingCredentialInput(pairingInput);
    const result = await updateBearer({
      environmentId: environment.environmentId,
      label,
      httpBaseUrl,
      ...pairingFields,
    });
    setIsSaving(false);
    onBusyChange(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Could not update host.`,
        );
      }
      return;
    }
    onClose();
    toastManager.add({
      type: "success",
      title: gt`Host updated`,
      description: gt`Updated connection settings for ${{ label: label.trim() || environment.label }}.`,
    });
    void probeEnvironmentHealthState(environment.environmentId);
  };

  return (
    <div className="space-y-3">
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>Label</T>
        </span>
        <Input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={gt`My remote workstation`}
          disabled={isSaving}
          spellCheck={false}
        />
      </label>
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>Direct URL</T>
        </span>
        <Input
          value={httpBaseUrl}
          onChange={(event) => setHttpBaseUrl(event.target.value)}
          placeholder="https://mac-studio.tailnet.ts.net"
          disabled={isSaving}
          spellCheck={false}
        />
      </label>
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>Re-pair token or URL (optional)</T>
        </span>
        <Input
          value={pairingInput}
          onChange={(event) => setPairingInput(event.target.value)}
          placeholder={gt`Leave blank to keep existing token`}
          disabled={isSaving}
          spellCheck={false}
        />
      </label>
      {error ? (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="flex items-center justify-end gap-2 pt-2">
        <Button type="button" variant="outline" disabled={isSaving} onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button type="button" disabled={isSaving} onClick={() => void handleSubmit()}>
          {isSaving ? gt`Saving…` : gt`Save changes`}
        </Button>
      </div>
    </div>
  );
}

export function EditDirectEnvironmentDialog({
  environment,
  open,
  onOpenChange,
}: {
  readonly environment: EnvironmentPresentation | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const [isSaving, setIsSaving] = useState(false);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSaving) onOpenChange(nextOpen);
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {environment ? gt`Edit ${{ label: environment.label }}` : gt`Edit direct host`}
          </DialogTitle>
          <DialogDescription>
            {gt`Update the host label, direct Tailscale/LAN/HTTPS URL, or paste a new pairing code or URL to re-pair.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {open && environment ? (
            <EditDirectEnvironmentForm
              key={environment.environmentId}
              environment={environment}
              onClose={() => onOpenChange(false)}
              onBusyChange={setIsSaving}
            />
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
