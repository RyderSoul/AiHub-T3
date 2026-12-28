import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_BARK_SERVER_URL,
  DEFAULT_MIN_TURN_DURATION_SEC,
  MAX_MIN_TURN_DURATION_SEC,
  NotificationConfig,
  type NotificationConfigInput,
  NotificationTestResult,
} from "@t3tools/contracts/notification";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { fetchEnvironmentJson } from "../../state/environment-http";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

const decodeNotificationConfig = Schema.decodeUnknownSync(Schema.toCodecJson(NotificationConfig));
const decodeNotificationTestResult = Schema.decodeUnknownSync(
  Schema.toCodecJson(NotificationTestResult),
);

interface DraftState {
  readonly enabled: boolean;
  readonly barkEnabled: boolean;
  readonly barkServerUrl: string;
  readonly barkDeviceKey: string;
  readonly clearBarkDeviceKey: boolean;
  readonly webhookEnabled: boolean;
  readonly webhookUrl: string;
  readonly webhookSecret: string;
  readonly clearWebhookSecret: boolean;
  readonly notifyOnApproval: boolean;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnError: boolean;
  readonly minTurnDurationSec: string;
}

function configToDraft(config: NotificationConfig): DraftState {
  return {
    enabled: config.enabled,
    barkEnabled: config.barkEnabled,
    barkServerUrl: config.barkServerUrl || DEFAULT_BARK_SERVER_URL,
    barkDeviceKey: "",
    clearBarkDeviceKey: false,
    webhookEnabled: config.webhookEnabled,
    webhookUrl: config.webhookUrl,
    webhookSecret: "",
    clearWebhookSecret: false,
    notifyOnApproval: config.notifyOnApproval,
    notifyOnCompletion: config.notifyOnCompletion,
    notifyOnError: config.notifyOnError,
    minTurnDurationSec: String(config.minTurnDurationSec),
  };
}

function parseDurationInput(raw: string): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MIN_TURN_DURATION_SEC;
  return Math.min(MAX_MIN_TURN_DURATION_SEC, parsed);
}

export function RemotePushNotificationsSection({
  targets,
}: {
  readonly targets: ReadonlyArray<SettingsTarget>;
}) {
  if (targets.length === 0) {
    return (
      <Text className="px-1 text-base text-foreground-muted">
        <T>Connect an environment to configure Bark and Webhook push notifications.</T>
      </Text>
    );
  }
  return (
    <View className="gap-6">
      {targets.map((target) => (
        <EnvironmentNotificationEditor
          key={target.environmentId}
          environmentId={target.environmentId}
          environmentLabel={target.label}
        />
      ))}
    </View>
  );
}

function EnvironmentNotificationEditor({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [loadedEnvironmentId, setLoadedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [config, setConfig] = useState<NotificationConfig | null>(null);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const loading = loadedEnvironmentId !== environmentId;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads notification config from the remote environment HTTP API
  useEffect(() => {
    const controller = new AbortController();
    void fetchEnvironmentJson({
      environmentId,
      method: "GET",
      path: "/api/notifications/config",
      signal: controller.signal,
      decode: decodeNotificationConfig,
    }).then(
      (loaded) => {
        if (controller.signal.aborted) return;
        setConfig(loaded);
        setDraft(configToDraft(loaded));
        setError(null);
        setLoadedEnvironmentId(environmentId);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setConfig(null);
        setDraft(null);
        setError(
          cause instanceof Error ? cause.message : m(msg("Could not load notification settings.")),
        );
        setLoadedEnvironmentId(environmentId);
      },
    );
    return () => controller.abort();
  }, [environmentId, m]);

  async function handleSave() {
    if (!draft || saving || !canWrite) return;
    setSaving(true);
    setError(null);
    setStatusMessage(null);
    const payload: NotificationConfigInput = {
      enabled: draft.enabled,
      barkEnabled: draft.barkEnabled,
      barkServerUrl: draft.barkServerUrl.trim() || DEFAULT_BARK_SERVER_URL,
      ...(draft.barkDeviceKey.trim().length > 0
        ? { barkDeviceKey: draft.barkDeviceKey.trim() }
        : draft.clearBarkDeviceKey
          ? { clearBarkDeviceKey: true }
          : {}),
      webhookEnabled: draft.webhookEnabled,
      webhookUrl: draft.webhookUrl.trim(),
      ...(draft.webhookSecret.trim().length > 0
        ? { webhookSecret: draft.webhookSecret.trim() }
        : draft.clearWebhookSecret
          ? { clearWebhookSecret: true }
          : {}),
      notifyOnApproval: draft.notifyOnApproval,
      notifyOnCompletion: draft.notifyOnCompletion,
      notifyOnError: draft.notifyOnError,
      minTurnDurationSec: parseDurationInput(draft.minTurnDurationSec),
    };
    const outcome = await fetchEnvironmentJson({
      environmentId,
      method: "PUT",
      path: "/api/notifications/config",
      body: payload,
      decode: decodeNotificationConfig,
    }).then(
      (saved) => ({ ok: true as const, saved }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    setSaving(false);
    if (!outcome.ok) {
      setError(
        outcome.cause instanceof Error
          ? outcome.cause.message
          : gt`Could not save notification settings.`,
      );
      return;
    }
    setConfig(outcome.saved);
    setDraft(configToDraft(outcome.saved));
    setStatusMessage(gt`Notification settings saved.`);
  }

  async function handleTest() {
    if (testing || !canWrite) return;
    setTesting(true);
    setError(null);
    setStatusMessage(null);
    const outcome = await fetchEnvironmentJson({
      environmentId,
      method: "POST",
      path: "/api/notifications/test",
      decode: decodeNotificationTestResult,
    }).then(
      (result) => ({ ok: true as const, result }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    setTesting(false);
    if (!outcome.ok) {
      setError(
        outcome.cause instanceof Error
          ? outcome.cause.message
          : gt`Could not send test notification.`,
      );
      return;
    }
    if (outcome.result.ok) {
      const channels = outcome.result.deliveredChannels.join(", ");
      setStatusMessage(
        channels ? gt`Test notification delivered via ${{ channels }}.` : outcome.result.message,
      );
    } else {
      setError(outcome.result.message);
    }
  }

  return (
    <View className="gap-4">
      <SettingsSection title={environmentLabel}>
        {loading ? (
          <View className="flex-row items-center gap-3 p-4">
            <AppActivityIndicator size="small" />
            <Text className="text-sm text-foreground-muted">
              <T>Loading notification settings…</T>
            </Text>
          </View>
        ) : !draft || !config ? (
          <View className="gap-2 p-4">
            <Text className="text-sm text-danger-foreground">
              {error ?? gt`Notification API unavailable on this server.`}
            </Text>
          </View>
        ) : (
          <>
            <SettingsSwitchRow
              icon="bell.badge"
              label={gt`Enable remote push`}
              subtitle={gt`Send Bark or Webhook alerts from this host without cloud relays.`}
              disabled={!canWrite || saving}
              value={draft.enabled}
              onValueChange={(enabled) => setDraft({ ...draft, enabled })}
            />
            <SettingsSwitchRow
              icon="exclamationmark.shield"
              label={gt`Approval requested`}
              disabled={!canWrite || saving || !draft.enabled}
              value={draft.notifyOnApproval}
              onValueChange={(notifyOnApproval) => setDraft({ ...draft, notifyOnApproval })}
            />
            <SettingsSwitchRow
              icon="checkmark.circle"
              label={gt`Turn completed`}
              disabled={!canWrite || saving || !draft.enabled}
              value={draft.notifyOnCompletion}
              onValueChange={(notifyOnCompletion) => setDraft({ ...draft, notifyOnCompletion })}
            />
            <SettingsSwitchRow
              icon="exclamationmark.triangle"
              label={gt`Session error`}
              disabled={!canWrite || saving || !draft.enabled}
              value={draft.notifyOnError}
              onValueChange={(notifyOnError) => setDraft({ ...draft, notifyOnError })}
            />
            <View className="gap-1.5 border-t border-border-subtle px-4 py-3">
              <Text className="text-sm font-t3-medium text-foreground">
                <T>Min turn duration (seconds)</T>
              </Text>
              <AppTextInput
                className="rounded-xl border border-input-border bg-input px-3 py-2 text-base text-foreground"
                keyboardType="number-pad"
                editable={canWrite && !saving && draft.enabled}
                value={draft.minTurnDurationSec}
                onChangeText={(minTurnDurationSec) => setDraft({ ...draft, minTurnDurationSec })}
              />
            </View>
          </>
        )}
      </SettingsSection>

      {draft && config ? (
        <>
          <SettingsSection title={gt`Bark`}>
            <SettingsSwitchRow
              icon="bell.badge"
              label={gt`Enable Bark push`}
              subtitle={gt`Push directly to the Bark iOS app (ideal for sideloaded builds).`}
              disabled={!canWrite || saving || !draft.enabled}
              value={draft.barkEnabled}
              onValueChange={(barkEnabled) => setDraft({ ...draft, barkEnabled })}
            />
            <View className="gap-3 border-t border-border-subtle px-4 py-3">
              <View className="gap-1">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  <T>Bark server URL</T>
                </Text>
                <AppTextInput
                  className="rounded-xl border border-input-border bg-input px-3 py-2 text-base text-foreground"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder={DEFAULT_BARK_SERVER_URL}
                  editable={canWrite && !saving && draft.enabled && draft.barkEnabled}
                  value={draft.barkServerUrl}
                  onChangeText={(barkServerUrl) => setDraft({ ...draft, barkServerUrl })}
                />
              </View>
              <View className="gap-1">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  <T>Bark device key</T>
                </Text>
                <AppTextInput
                  className="rounded-xl border border-input-border bg-input px-3 py-2 text-base text-foreground"
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                  placeholder={
                    config.hasBarkDeviceKey && !draft.clearBarkDeviceKey
                      ? gt`Saved (${{ mask: config.barkDeviceKeyMask }}). Enter a new key to replace.`
                      : gt`Enter Bark device key`
                  }
                  editable={canWrite && !saving && draft.enabled && draft.barkEnabled}
                  value={draft.barkDeviceKey}
                  onChangeText={(barkDeviceKey) =>
                    setDraft({ ...draft, barkDeviceKey, clearBarkDeviceKey: false })
                  }
                />
                {config.hasBarkDeviceKey && !draft.clearBarkDeviceKey ? (
                  <Button
                    label={gt`Clear saved Bark key`}
                    tone="text"
                    disabled={!canWrite || saving}
                    onPress={() =>
                      setDraft({ ...draft, barkDeviceKey: "", clearBarkDeviceKey: true })
                    }
                  />
                ) : null}
              </View>
            </View>
          </SettingsSection>

          <SettingsSection title={gt`Webhook`}>
            <SettingsSwitchRow
              icon="arrow.up.right.circle"
              label={gt`Enable Webhook`}
              subtitle={gt`POST JSON event payloads signed with HMAC-SHA256.`}
              disabled={!canWrite || saving || !draft.enabled}
              value={draft.webhookEnabled}
              onValueChange={(webhookEnabled) => setDraft({ ...draft, webhookEnabled })}
            />
            <View className="gap-3 border-t border-border-subtle px-4 py-3">
              <View className="gap-1">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  <T>Webhook URL</T>
                </Text>
                <AppTextInput
                  className="rounded-xl border border-input-border bg-input px-3 py-2 text-base text-foreground"
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  placeholder="https://example.com/hooks/aihub"
                  editable={canWrite && !saving && draft.enabled && draft.webhookEnabled}
                  value={draft.webhookUrl}
                  onChangeText={(webhookUrl) => setDraft({ ...draft, webhookUrl })}
                />
              </View>
              <View className="gap-1">
                <Text className="text-xs font-t3-medium text-foreground-muted">
                  <T>Signing secret (optional)</T>
                </Text>
                <AppTextInput
                  className="rounded-xl border border-input-border bg-input px-3 py-2 text-base text-foreground"
                  autoCapitalize="none"
                  autoCorrect={false}
                  secureTextEntry
                  placeholder={
                    config.hasWebhookSecret && !draft.clearWebhookSecret
                      ? gt`Saved (${{ mask: config.webhookSecretMask }}). Enter a new secret to replace.`
                      : gt`HMAC signing secret`
                  }
                  editable={canWrite && !saving && draft.enabled && draft.webhookEnabled}
                  value={draft.webhookSecret}
                  onChangeText={(webhookSecret) =>
                    setDraft({ ...draft, webhookSecret, clearWebhookSecret: false })
                  }
                />
                {config.hasWebhookSecret && !draft.clearWebhookSecret ? (
                  <Button
                    label={gt`Clear saved Webhook secret`}
                    tone="text"
                    disabled={!canWrite || saving}
                    onPress={() =>
                      setDraft({ ...draft, webhookSecret: "", clearWebhookSecret: true })
                    }
                  />
                ) : null}
              </View>
            </View>
          </SettingsSection>

          {!canWrite ? (
            <Text className="px-1 text-xs text-foreground-muted">
              <T>This connection does not have permission to edit notification settings.</T>
            </Text>
          ) : null}
          {error ? <Text className="px-1 text-sm text-danger-foreground">{error}</Text> : null}
          {statusMessage ? (
            <Text className="px-1 text-sm text-adaptive-emerald-600-400">{statusMessage}</Text>
          ) : null}

          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={saving ? gt`Saving…` : gt`Save`}
                tone="primary"
                fullWidth
                disabled={!canWrite || saving || testing}
                onPress={() => void handleSave()}
              />
            </View>
            <View className="flex-1">
              <Button
                label={testing ? gt`Sending…` : gt`Send test`}
                tone="secondary"
                fullWidth
                disabled={!canWrite || saving || testing}
                onPress={() => void handleTest()}
              />
            </View>
          </View>
        </>
      ) : null}
    </View>
  );
}
