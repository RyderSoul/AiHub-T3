import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  type EnvironmentHealthProbeResult,
  hasSavedBearerRoute,
  hostFreezeNotice,
} from "@t3tools/client-runtime/connection";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { m as resolveMessage } from "../../i18n/messages";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { Button } from "../../components/ui/Button";
import { IconButton } from "../../components/ui/IconButton";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { ConnectionDiagnosisDetails, useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { ConnectionFormField } from "./ConnectionFormField";
import { ConnectionStatusDot } from "./ConnectionStatusDot";
import { environmentStatusText } from "./environmentStatusText";
import { parsePairingUrl } from "./pairing";
import type { MessageResolver } from "../../i18n/messages";

function connectionStatusLabel(
  environment: ConnectedEnvironmentSummary,
  resolve: MessageResolver,
): string | null {
  if (!environment.isEnabled && environment.connectionState !== "unsupported") {
    return resolve(msg({ context: "environment is switched off" })`Off`);
  }
  return environmentStatusText(
    {
      phase: environment.connectionState,
      error: environment.connectionError,
      ...(environment.i18nConnectionError === undefined
        ? {}
        : { i18nError: environment.i18nConnectionError }),
      traceId: environment.connectionErrorTraceId,
    },
    resolve,
  );
}

export function ConnectionEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly expanded: boolean;
  readonly opensDetails?: boolean;
  readonly onToggle: () => void;
  readonly onReconnect: (environmentId: EnvironmentId) => void;
  readonly onRemove: (environmentId: EnvironmentId) => void;
  readonly onSetEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onSetPinned?: (environmentId: EnvironmentId, pinned: boolean) => void;
  readonly onProbe?: (
    environmentId: EnvironmentId,
    httpBaseUrl?: string,
  ) => Promise<AtomCommandResult<EnvironmentHealthProbeResult, unknown>>;
  readonly draftUrl?: string | undefined;
  readonly onDraftUrlChange?: (environmentId: EnvironmentId, url: string | undefined) => void;
  readonly onUpdate: (
    environmentId: EnvironmentId,
    updates: {
      readonly displayUrl: string;
      readonly label?: string;
      readonly pairingCode?: string;
      readonly pairingUrl?: string;
    },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [localUrl, setLocalUrl] = useState(props.environment.displayUrl);
  const [labelInput, setLabelInput] = useState(props.environment.environmentLabel);
  const [repairInput, setRepairInput] = useState("");
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<EnvironmentHealthProbeResult | null>(null);
  const url = props.draftUrl ?? localUrl;
  const setUrl = (nextUrl: string) => {
    setLocalUrl(nextUrl);
    props.onDraftUrlChange?.(props.environment.environmentId, nextUrl);
  };
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.environment.environmentId),
  );
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const { diagnosis, state: connectionState } = useConnectionDiagnosis(
    props.environment.environmentId,
    presentation,
  );
  const enabled = props.environment.isEnabled && !unsupported;
  const statusLabel = connectionStatusLabel(props.environment, m);
  const statusTraceId = enabled ? props.environment.connectionErrorTraceId : null;
  const hasConnectionFailure = enabled && props.environment.connectionError !== null;
  const freeze = enabled
    ? hostFreezeNotice(props.environment.environmentLabel, serverConfig?.lastEventLoopStall, m)
    : null;
  const isRetrying =
    enabled &&
    (props.environment.connectionState === "connecting" ||
      props.environment.connectionState === "reconnecting");

  const handleProbe = async () => {
    if (!props.onProbe || probing) return;
    setProbing(true);
    const trimmedUrl = url.trim();
    const result = await props.onProbe(
      props.environment.environmentId,
      trimmedUrl.length > 0 ? trimmedUrl : undefined,
    );
    setProbing(false);
    if (AsyncResult.isSuccess(result)) {
      setProbeResult(result.value);
      return;
    }
    const cause = Cause.squash(result.cause);
    setProbeResult({
      ok: false,
      httpBaseUrl: trimmedUrl || props.environment.displayUrl,
      rttMs: 0,
      error:
        cause instanceof Error
          ? (errorDisplayMessage(cause, resolveMessage) ?? cause.message)
          : gt`Probe failed.`,
    });
  };

  const handleSave = async () => {
    const trimmedUrl = url.trim();
    const trimmedLabel = labelInput.trim();
    const trimmedRepair = repairInput.trim();
    let pairingCode: string | undefined;
    let pairingUrl: string | undefined;
    let resolvedDisplayUrl = trimmedUrl;
    if (trimmedRepair.length > 0) {
      const parsed = parsePairingUrl(trimmedRepair);
      if (parsed.host && parsed.code) {
        pairingUrl = trimmedRepair;
        if (!resolvedDisplayUrl) resolvedDisplayUrl = parsed.host;
      } else {
        pairingCode = trimmedRepair;
      }
    }
    const result = await props.onUpdate(props.environment.environmentId, {
      displayUrl: resolvedDisplayUrl,
      ...(trimmedLabel.length > 0 ? { label: trimmedLabel } : {}),
      ...(pairingCode !== undefined ? { pairingCode } : {}),
      ...(pairingUrl !== undefined ? { pairingUrl } : {}),
    });
    if (AsyncResult.isSuccess(result)) {
      setLocalUrl(resolvedDisplayUrl);
      setRepairInput("");
      props.onDraftUrlChange?.(props.environment.environmentId, undefined);
      props.onToggle();
      return;
    }
    const error = Cause.squash(result.cause);
    Dialog.alert(
      gt`Could not update environment`,
      error instanceof Error
        ? (errorDisplayMessage(error, resolveMessage) ?? error.message)
        : gt`The environment could not be updated.`,
    );
  };

  const toggleLabel = props.opensDetails
    ? gt`Manage ${{ environment: props.environment.environmentLabel }}`
    : props.expanded
      ? gt`Collapse details for ${{ environment: props.environment.environmentLabel }}`
      : gt`Expand details for ${{ environment: props.environment.environmentLabel }}`;

  return (
    <View className="bg-grouped-card">
      <View className="flex-row items-center gap-3 px-4 py-3.5">
        <Pressable
          className="min-w-0 flex-1 gap-0.5 active:opacity-70"
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          onPress={props.onToggle}
        >
          <View className="flex-row items-center gap-1.5">
            <ConnectionStatusDot
              state={enabled || unsupported ? props.environment.connectionState : "available"}
              pulse={isRetrying}
              size={8}
            />
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(serverConfig)}
              size={14}
              tintColorClassName="accent-foreground-muted"
            />
            <Text
              className="min-w-0 flex-shrink text-base font-t3-bold leading-snug text-foreground"
              numberOfLines={1}
            >
              {props.environment.environmentLabel}
            </Text>
          </View>
          {!props.environment.isRelayManaged && props.environment.displayUrl.trim() ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {props.environment.displayUrl}
            </Text>
          ) : null}
          {diagnosis ? (
            <>
              <Text className="text-xs text-danger-foreground">{diagnosis.headline}</Text>
              {connectionState.attempt > 0 ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`Retrying · attempt ${{ attempt: connectionState.attempt }}`}
                </Text>
              ) : null}
            </>
          ) : statusLabel ? (
            <Text
              className={cn(
                "text-xs",
                hasConnectionFailure ? "text-danger-foreground" : "text-foreground-muted",
              )}
              numberOfLines={props.expanded ? undefined : 1}
              selectable={props.expanded}
            >
              {statusLabel}
              {statusTraceId ? (
                <ConnectionTraceId
                  traceId={statusTraceId}
                  tone={hasConnectionFailure ? "danger" : "muted"}
                  activation="longPress"
                />
              ) : null}
            </Text>
          ) : null}
          {freeze ? (
            <Text
              className="text-xs text-warning-foreground"
              numberOfLines={props.expanded ? undefined : 1}
            >
              {`${freeze.title}. ${freeze.description}`}
            </Text>
          ) : null}
          {probeResult ? (
            <Text
              className={cn(
                "text-xs tabular-nums",
                probeResult.ok ? "text-adaptive-emerald-600-400" : "text-danger-foreground",
              )}
              numberOfLines={props.expanded ? undefined : 1}
            >
              {probeResult.ok
                ? probeResult.environmentMismatch
                  ? gt`Reachable · ${{ rtt: probeResult.rttMs }} ms (different host)`
                  : gt`Reachable · ${{ rtt: probeResult.rttMs }} ms`
                : gt`Probe failed: ${{ error: probeResult.error }}`}
            </Text>
          ) : null}
        </Pressable>

        {props.onProbe && !props.environment.isRelayManaged ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Ping ${{ environment: props.environment.environmentLabel }}`}
            disabled={probing}
            onPress={() => {
              void handleProbe();
            }}
            className="min-h-10 min-w-10 items-center justify-center rounded-xl active:opacity-65 disabled:opacity-40"
          >
            {probing ? (
              <AppActivityIndicator size="small" />
            ) : (
              <SymbolView
                name="wifi"
                size={15}
                tintColorClassName={
                  probeResult?.ok
                    ? "accent-emerald-500"
                    : probeResult && !probeResult.ok
                      ? "accent-danger-foreground"
                      : "accent-icon-subtle"
                }
                type="monochrome"
              />
            )}
          </Pressable>
        ) : null}

        {props.onSetPinned ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              props.environment.isPinned
                ? gt`Unpin ${{ environment: props.environment.environmentLabel }}`
                : gt`Pin ${{ environment: props.environment.environmentLabel }}`
            }
            accessibilityState={{ selected: props.environment.isPinned }}
            onPress={() =>
              props.onSetPinned?.(props.environment.environmentId, !props.environment.isPinned)
            }
            className="min-h-10 min-w-10 items-center justify-center rounded-xl active:opacity-65"
          >
            <SymbolView
              name="pin"
              size={15}
              tintColorClassName={
                props.environment.isPinned ? "accent-foreground" : "accent-icon-subtle"
              }
              type="monochrome"
              style={{ opacity: props.environment.isPinned ? 1 : 0.45 }}
            />
          </Pressable>
        ) : null}

        {props.opensDetails ? <View className="h-6 w-px bg-border-subtle" /> : null}
        <ThemedSwitch
          accessibilityLabel={gt`Enable ${{ environment: props.environment.environmentLabel }}`}
          style={{ alignSelf: "center" }}
          disabled={unsupported && !canRetry}
          onValueChange={(next) => props.onSetEnabled(props.environment.environmentId, next)}
          value={enabled}
        />
        {!props.opensDetails ? (
          <Pressable
            accessible={false}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={props.onToggle}
            style={{
              minWidth: 44,
              minHeight: 44,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <SymbolView
              name="chevron.down"
              size={12}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
              style={{ transform: [{ rotate: props.expanded ? "180deg" : "0deg" }] }}
            />
          </Pressable>
        ) : null}
      </View>

      {/* Opens in place without a resize or fade: those animations held the details back for
          about half a second on slower Android phones. */}
      {props.expanded ? (
        <View className="gap-3 px-4 pb-4">
          {diagnosis ? (
            <ConnectionDiagnosisDetails
              hostLabel={props.environment.environmentLabel}
              diagnosis={diagnosis}
            />
          ) : null}
          {props.environment.isRelayManaged ? (
            <Text className="text-sm text-foreground-muted">
              {gt`Managed by ${{ product: "T3 Connect" }}. Tunnel details update automatically.`}
            </Text>
          ) : (
            <View className="gap-2.5">
              <ConnectionFormField
                label={gt`Label`}
                autoCapitalize="words"
                autoCorrect={false}
                placeholder={gt`Mac Studio / Home VPS`}
                value={labelInput}
                onChangeText={setLabelInput}
              />
              <ConnectionFormField
                label="URL"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="192.168.1.100:3773"
                value={url}
                onChangeText={setUrl}
              />
              <ConnectionFormField
                label={gt`Re-pair code or URL (optional)`}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={gt`Paste pairing code or full pairing URL`}
                value={repairInput}
                onChangeText={setRepairInput}
              />
            </View>
          )}

          {Platform.OS === "android" ? (
            <View className="flex-row items-center justify-end gap-2">
              {props.environment.isRelayManaged ? null : (
                <View className="flex-1">
                  <Button
                    label={gt`Save`}
                    tone="primary"
                    fullWidth
                    onPress={() => {
                      void handleSave();
                    }}
                  />
                </View>
              )}
              <IconButton
                accessibilityLabel={gt`Reconnect environment`}
                icon="arrow.clockwise"
                variant="tonal"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              />
              <IconButton
                accessibilityLabel={gt`Remove environment`}
                icon="trash"
                variant="danger"
                onPress={() => props.onRemove(props.environment.environmentId)}
              />
            </View>
          ) : (
            <View className="flex-row justify-end gap-2">
              {props.environment.isRelayManaged ? null : (
                <Pressable
                  className="min-h-[42px] flex-1 flex-row items-center justify-center gap-1.5 rounded-[14px] bg-primary px-3.5 py-2.5 active:opacity-70"
                  onPress={handleSave}
                >
                  <SymbolView
                    name="checkmark"
                    size={13}
                    tintColorClassName="accent-primary-foreground"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-bold tracking-[0.8px] uppercase text-primary-foreground">
                    <T>Save</T>
                  </Text>
                </Pressable>
              )}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Reconnect environment`}
                accessibilityState={{ disabled: !enabled }}
                className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-input-border bg-input active:opacity-70 disabled:opacity-40"
                disabled={!enabled}
                onPress={() => props.onReconnect(props.environment.environmentId)}
              >
                <SymbolView
                  name="arrow.clockwise"
                  size={14}
                  tintColorClassName="accent-icon-subtle"
                  type="monochrome"
                />
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove environment`}
                className="h-[42px] w-[42px] items-center justify-center rounded-[14px] border border-danger-border bg-danger active:opacity-70"
                onPress={() => props.onRemove(props.environment.environmentId)}
              >
                <SymbolView
                  name="trash"
                  size={14}
                  tintColorClassName="accent-danger-foreground"
                  type="monochrome"
                />
              </Pressable>
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
