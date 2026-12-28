import { useAtomValue } from "@effect/atom-react";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_BARK_SERVER_URL,
  MAX_MIN_TURN_DURATION_SEC,
  type NotificationConfig,
  type NotificationTestResult,
} from "@t3tools/contracts/notification";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SecretInput } from "./SecretInput";
import { SettingsRow } from "./settingsLayout";
import {
  NotificationHttpRequestError,
  buildNotificationUpdateInput,
  createDefaultNotificationDraft,
  draftFromNotificationConfig,
  fetchNotificationConfig,
  isNotificationDraftDirty,
  pickNotificationEnvironmentId,
  saveNotificationConfig,
  sendTestNotification,
  validateNotificationDraft,
  type NotificationDraft,
  type NotificationDraftValidationCode,
} from "./RemotePushNotificationSettings.logic";

function validationMessage(
  code: NotificationDraftValidationCode,
  gt: ReturnType<typeof useGT>,
): string {
  switch (code) {
    case "invalid_bark_url":
      return gt`Bark server URL must be a valid http or https URL.`;
    case "missing_webhook_url":
      return gt`Webhook URL is required when webhook delivery is enabled.`;
    case "invalid_webhook_url":
      return gt`Webhook URL must be a valid http or https URL.`;
    case "invalid_min_duration":
      return gt`Minimum turn duration must be a whole number from 0 to 86400 seconds.`;
  }
}

function useNotificationConfigRead(prepared: PreparedConnection | null) {
  const make = (connection: PreparedConnection | null) => ({
    prepared: connection,
    atom: Atom.make(
      connection === null
        ? Effect.succeed<NotificationConfig | null>(null)
        : Effect.tryPromise({
            try: () => fetchNotificationConfig(connection),
            catch: (error) =>
              new NotificationHttpRequestError({
                message: error instanceof Error ? error.message : String(error),
                cause: error,
              }),
          }),
    ),
  });
  const [current, setCurrent] = useState(() => make(prepared));
  if (current.prepared !== prepared) {
    setCurrent(make(prepared));
  }
  return useAtomValue(current.atom);
}

export function RemotePushNotificationSettings() {
  const gt = useGT();
  const barkUrlId = useId();
  const barkKeyId = useId();
  const webhookUrlId = useId();
  const webhookSecretId = useId();
  const minDurationId = useId();

  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedEnvironments = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const targetEnvironmentId = pickNotificationEnvironmentId({
    primaryEnvironmentId,
    selectedEnvironmentId,
    connectedEnvironments,
  });

  const preparedOption = usePreparedConnection(targetEnvironmentId);
  const prepared = Option.getOrNull(preparedOption);
  const canWriteSettings = useEnvironmentScope(targetEnvironmentId, AuthSettingsWriteScope);

  const configResult = useNotificationConfigRead(prepared);
  const fetchedConfig = prepared === null ? null : AsyncResult.getOrElse(configResult, () => null);
  const fetchFailure =
    prepared !== null && AsyncResult.isFailure(configResult)
      ? Cause.squash(configResult.cause)
      : null;

  const [savedState, setSavedState] = useState<{
    readonly prepared: PreparedConnection | null;
    readonly fetchedConfig: NotificationConfig | null;
    readonly config: NotificationConfig | null;
  }>({
    prepared,
    fetchedConfig,
    config: fetchedConfig,
  });
  const [draft, setDraft] = useState<NotificationDraft>(() =>
    fetchedConfig === null
      ? createDefaultNotificationDraft()
      : draftFromNotificationConfig(fetchedConfig),
  );
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<NotificationTestResult | null>(null);

  if (savedState.prepared !== prepared || savedState.fetchedConfig !== fetchedConfig) {
    setSavedState({
      prepared,
      fetchedConfig,
      config: fetchedConfig,
    });
    setDraft(
      fetchedConfig === null
        ? createDefaultNotificationDraft()
        : draftFromNotificationConfig(fetchedConfig),
    );
    setValidationError(null);
    setTestResult(null);
  }

  const loading = prepared !== null && configResult.waiting && savedState.config === null;
  const loadError =
    fetchFailure !== null
      ? (thrownErrorMessage(fetchFailure) ?? gt`Failed to load remote notification settings.`)
      : null;
  const isDirty = isNotificationDraftDirty(draft, savedState.config);
  const controlsDisabled = prepared === null || !canWriteSettings || loading || saving || testing;

  const updateDraft = (updater: (current: NotificationDraft) => NotificationDraft) => {
    setValidationError(null);
    setDraft(updater);
  };

  const handleSave = async () => {
    if (prepared === null || !canWriteSettings) return;
    const code = validateNotificationDraft(draft);
    if (code !== null) {
      setValidationError(validationMessage(code, gt));
      return;
    }

    setSaving(true);
    setValidationError(null);

    try {
      const updated = await saveNotificationConfig(prepared, buildNotificationUpdateInput(draft));
      setSavedState({
        prepared,
        fetchedConfig,
        config: updated,
      });
      setDraft(draftFromNotificationConfig(updated));
      toastManager.add({
        type: "success",
        title: gt`Push notification settings saved`,
      });
    } catch (error: unknown) {
      const message = thrownErrorMessage(error) ?? gt`Failed to save push notification settings.`;
      setValidationError(message);
      toastManager.add({
        type: "error",
        title: gt`Failed to save push notification settings`,
        description: message,
      });
    }
    setSaving(false);
  };

  const handleSendTest = async () => {
    if (prepared === null || !canWriteSettings) return;
    setTesting(true);
    setTestResult(null);

    try {
      const result = await sendTestNotification(prepared);
      setTestResult(result);
      toastManager.add({
        type: result.ok ? "success" : "error",
        title: result.ok ? gt`Test notification sent` : gt`Test notification failed`,
        description: result.message,
      });
    } catch (error: unknown) {
      const message = thrownErrorMessage(error) ?? gt`Failed to send test notification.`;
      const failure: NotificationTestResult = {
        ok: false,
        deliveredChannels: [],
        message,
      };
      setTestResult(failure);
      toastManager.add({
        type: "error",
        title: gt`Test notification failed`,
        description: message,
      });
    }
    setTesting(false);
  };

  const targetEnvironmentLabel =
    connectedEnvironments.find((env) => env.environmentId === targetEnvironmentId)?.label ?? "";

  const statusText =
    prepared === null
      ? gt`Connect an environment to configure remote push notifications.`
      : !canWriteSettings
        ? gt`You do not have permission to modify notification settings on this environment.`
        : loadError !== null
          ? loadError
          : loading
            ? gt`Loading remote notification settings...`
            : null;

  return (
    <SettingsRow
      id="remote-push-notifications"
      title={gt`Remote push notifications`}
      description={
        <T>
          Send push alerts to Bark or an HMAC-signed webhook when an agent needs approval, completes
          a long turn, or hits an error.
        </T>
      }
      status={
        statusText !== null ? (
          <span className={loadError !== null ? "text-destructive" : undefined}>{statusText}</span>
        ) : null
      }
      control={
        <div className="flex items-center gap-3">
          {connectedEnvironments.length > 1 && targetEnvironmentId !== null ? (
            <Select
              value={targetEnvironmentId}
              disabled={loading || saving || testing}
              onValueChange={(value) => {
                if (typeof value === "string" && value.length > 0) {
                  setSelectedEnvironmentId(value as EnvironmentId);
                }
              }}
            >
              <SelectTrigger size="sm" className="w-40" aria-label={gt`Notification environment`}>
                <SelectValue>{targetEnvironmentLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {connectedEnvironments.map((environment) => (
                  <SelectItem key={environment.environmentId} value={environment.environmentId}>
                    {environment.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Switch
            checked={draft.enabled}
            disabled={controlsDisabled}
            aria-label={gt`Enable remote push notifications`}
            onCheckedChange={(checked) =>
              updateDraft((current) => ({ ...current, enabled: checked }))
            }
          />
        </div>
      }
    >
      <div className="mt-2 space-y-4 pb-3">
        <div className="space-y-3 rounded-lg border border-border/60 bg-background/40 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-foreground">
                <T>Bark (iOS push)</T>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>Deliver push notifications through api.day.app or a self-hosted Bark server.</T>
              </p>
            </div>
            <Switch
              checked={draft.barkEnabled}
              disabled={controlsDisabled}
              aria-label={gt`Enable Bark notifications`}
              onCheckedChange={(checked) =>
                updateDraft((current) => ({ ...current, barkEnabled: checked }))
              }
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={barkUrlId}>
                <T>Bark server URL</T>
              </Label>
              <Input
                id={barkUrlId}
                type="url"
                size="sm"
                value={draft.barkServerUrl}
                disabled={controlsDisabled}
                placeholder={DEFAULT_BARK_SERVER_URL}
                aria-label={gt`Bark server URL`}
                onChange={(event) =>
                  updateDraft((current) => ({ ...current, barkServerUrl: event.target.value }))
                }
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={barkKeyId}>
                  <T>Bark device key</T>
                </Label>
                {draft.hasBarkDeviceKey ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>
                      {draft.clearBarkDeviceKey ? (
                        <T>Will clear on save</T>
                      ) : (
                        <T>
                          Saved (<Var>{draft.barkDeviceKeyMask}</Var>)
                        </T>
                      )}
                    </span>
                    <Button
                      variant="ghost"
                      size="micro"
                      disabled={controlsDisabled}
                      onClick={() =>
                        updateDraft((current) => ({
                          ...current,
                          barkDeviceKeyDraft: "",
                          clearBarkDeviceKey: !current.clearBarkDeviceKey,
                        }))
                      }
                    >
                      {draft.clearBarkDeviceKey ? gt`Keep saved` : gt`Clear key`}
                    </Button>
                  </div>
                ) : null}
              </div>
              <SecretInput
                id={barkKeyId}
                size="sm"
                configured={draft.hasBarkDeviceKey && !draft.clearBarkDeviceKey}
                value={draft.barkDeviceKeyDraft}
                disabled={controlsDisabled}
                aria-label={gt`Bark device key`}
                onChange={(event) =>
                  updateDraft((current) => ({
                    ...current,
                    barkDeviceKeyDraft: event.target.value,
                    clearBarkDeviceKey: false,
                  }))
                }
              />
            </div>
          </div>
        </div>

        <div className="space-y-3 rounded-lg border border-border/60 bg-background/40 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-xs font-medium text-foreground">
                <T>Webhook (HTTP POST)</T>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>Send JSON payloads signed with X-AiHub-Signature (HMAC-SHA256).</T>
              </p>
            </div>
            <Switch
              checked={draft.webhookEnabled}
              disabled={controlsDisabled}
              aria-label={gt`Enable webhook notifications`}
              onCheckedChange={(checked) =>
                updateDraft((current) => ({ ...current, webhookEnabled: checked }))
              }
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={webhookUrlId}>
                <T>Webhook URL</T>
              </Label>
              <Input
                id={webhookUrlId}
                type="url"
                size="sm"
                value={draft.webhookUrl}
                disabled={controlsDisabled}
                placeholder={gt`https://example.com/webhook`}
                aria-label={gt`Webhook URL`}
                onChange={(event) =>
                  updateDraft((current) => ({ ...current, webhookUrl: event.target.value }))
                }
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor={webhookSecretId}>
                  <T>Webhook HMAC secret</T>
                </Label>
                {draft.hasWebhookSecret ? (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>
                      {draft.clearWebhookSecret ? (
                        <T>Will clear on save</T>
                      ) : (
                        <T>
                          Saved (<Var>{draft.webhookSecretMask}</Var>)
                        </T>
                      )}
                    </span>
                    <Button
                      variant="ghost"
                      size="micro"
                      disabled={controlsDisabled}
                      onClick={() =>
                        updateDraft((current) => ({
                          ...current,
                          webhookSecretDraft: "",
                          clearWebhookSecret: !current.clearWebhookSecret,
                        }))
                      }
                    >
                      {draft.clearWebhookSecret ? gt`Keep saved` : gt`Clear secret`}
                    </Button>
                  </div>
                ) : null}
              </div>
              <SecretInput
                id={webhookSecretId}
                size="sm"
                configured={draft.hasWebhookSecret && !draft.clearWebhookSecret}
                value={draft.webhookSecretDraft}
                disabled={controlsDisabled}
                aria-label={gt`Webhook HMAC secret`}
                onChange={(event) =>
                  updateDraft((current) => ({
                    ...current,
                    webhookSecretDraft: event.target.value,
                    clearWebhookSecret: false,
                  }))
                }
              />
            </div>
          </div>
        </div>

        <div className="space-y-3 rounded-lg border border-border/60 bg-background/40 p-3">
          <div className="text-xs font-medium text-foreground">
            <T>Events and duration threshold</T>
          </div>
          <div className="grid gap-2.5 sm:grid-cols-3">
            <label className="flex items-center justify-between gap-2 rounded-md border border-border/40 px-2.5 py-2 text-xs">
              <span>
                <T>Approval required</T>
              </span>
              <Switch
                size="sm"
                checked={draft.notifyOnApproval}
                disabled={controlsDisabled}
                aria-label={gt`Notify on approval requests`}
                onCheckedChange={(checked) =>
                  updateDraft((current) => ({ ...current, notifyOnApproval: checked }))
                }
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded-md border border-border/40 px-2.5 py-2 text-xs">
              <span>
                <T>Turn completed</T>
              </span>
              <Switch
                size="sm"
                checked={draft.notifyOnCompletion}
                disabled={controlsDisabled}
                aria-label={gt`Notify on turn completion`}
                onCheckedChange={(checked) =>
                  updateDraft((current) => ({ ...current, notifyOnCompletion: checked }))
                }
              />
            </label>

            <label className="flex items-center justify-between gap-2 rounded-md border border-border/40 px-2.5 py-2 text-xs">
              <span>
                <T>Session error</T>
              </span>
              <Switch
                size="sm"
                checked={draft.notifyOnError}
                disabled={controlsDisabled}
                aria-label={gt`Notify on session errors`}
                onCheckedChange={(checked) =>
                  updateDraft((current) => ({ ...current, notifyOnError: checked }))
                }
              />
            </label>
          </div>

          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-0.5">
              <Label htmlFor={minDurationId}>
                <T>Minimum turn duration (seconds)</T>
              </Label>
              <p className="text-xs text-muted-foreground">
                <T>Skip completion push alerts for turns shorter than this threshold (0-86400).</T>
              </p>
            </div>
            <Input
              id={minDurationId}
              type="number"
              size="sm"
              className="w-28"
              min={0}
              max={MAX_MIN_TURN_DURATION_SEC}
              step={1}
              value={draft.minTurnDurationSecText}
              disabled={controlsDisabled}
              aria-label={gt`Minimum turn duration (seconds)`}
              onChange={(event) =>
                updateDraft((current) => ({
                  ...current,
                  minTurnDurationSecText: event.target.value,
                }))
              }
            />
          </div>
        </div>

        {validationError !== null ? (
          <p role="alert" className="text-xs text-destructive">
            {validationError}
          </p>
        ) : null}

        {testResult !== null ? (
          <p
            role="status"
            className={testResult.ok ? "text-xs text-muted-foreground" : "text-xs text-destructive"}
          >
            {testResult.message}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs text-muted-foreground">
            {isDirty ? <T>Unsaved changes. Save settings before testing new values.</T> : null}
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void handleSendTest()}
            >
              {testing ? gt`Sending test...` : gt`Send test notification`}
            </Button>
            <Button
              variant="default"
              size="sm"
              disabled={controlsDisabled}
              onClick={() => void handleSave()}
            >
              {saving ? gt`Saving...` : gt`Save settings`}
            </Button>
          </div>
        </div>
      </div>
    </SettingsRow>
  );
}
