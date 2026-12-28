import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProviderInstanceEnabled,
  type AntigravityAuthMethod,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { T, useGT, Var } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";

interface FallbackInstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly instance: ProviderInstanceConfig;
}

const VALID_ANTIGRAVITY_AUTH_METHODS = new Set<AntigravityAuthMethod>([
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

function readAntigravityConfig(config: unknown): {
  readonly authMethod: AntigravityAuthMethod;
  readonly allowPersonalOAuthFanout: boolean;
} {
  const record =
    typeof config === "object" && config !== null ? (config as Record<string, unknown>) : null;
  const rawMethod = record?.authMethod;
  const authMethod =
    typeof rawMethod === "string" &&
    VALID_ANTIGRAVITY_AUTH_METHODS.has(rawMethod as AntigravityAuthMethod)
      ? (rawMethod as AntigravityAuthMethod)
      : "oauth-personal";
  const allowPersonalOAuthFanout = record?.allowPersonalOAuthFanout !== false;
  return { authMethod, allowPersonalOAuthFanout };
}

function moveItem(
  chain: ReadonlyArray<ProviderInstanceId>,
  index: number,
  offset: number,
): ReadonlyArray<ProviderInstanceId> {
  const target = index + offset;
  if (index < 0 || index >= chain.length || target < 0 || target >= chain.length || offset === 0) {
    return chain;
  }
  const next = [...chain];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function ProviderFallbackAndSafetySection(props: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const environmentId: EnvironmentId = props.environment.environmentId;
  const settings = props.environment.serverConfig.settings;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "mobile:provider-fallback-settings",
    reportFailure: true,
  });

  const providerLabelById = new Map(
    props.providers.map((provider) => [
      provider.instanceId,
      provider.displayName?.trim() || String(provider.driver),
    ]),
  );
  const instances: FallbackInstanceEntry[] = Object.entries(settings.providerInstances).map(
    ([rawId, instance]) => {
      const instanceId = rawId as ProviderInstanceId;
      return {
        instanceId,
        label: instance.displayName?.trim() || providerLabelById.get(instanceId) || rawId,
        instance,
      };
    },
  );

  const [selectedSourceId, setSelectedSourceId] = useState<ProviderInstanceId | null>(null);
  const source =
    instances.find((entry) => entry.instanceId === selectedSourceId) ?? instances[0] ?? null;
  const chain = source === null ? [] : (settings.providerFallbackChains[source.instanceId] ?? []);
  const availableTargets = instances.filter(
    (entry) =>
      entry.instanceId !== source?.instanceId &&
      !chain.includes(entry.instanceId) &&
      resolveProviderInstanceEnabled(entry.instance),
  );

  const antigravityInstances = instances.filter(
    (entry) => String(entry.instance.driver) === "antigravity",
  );

  const applyPatch = (patch: ServerSettingsPatch) => {
    if (!canWriteSettings) return;
    void updateSettings({ environmentId, input: { patch } });
  };

  const updateChain = (nextChain: ReadonlyArray<ProviderInstanceId>) => {
    if (source === null) return;
    applyPatch({
      providerFallbackChains: {
        ...settings.providerFallbackChains,
        [source.instanceId]: nextChain,
      },
    });
  };

  const labelFor = (id: ProviderInstanceId) =>
    instances.find((entry) => entry.instanceId === id)?.label ?? id;

  return (
    <View className="gap-4">
      {instances.length >= 2 ? (
        <SettingsSection title={gt`Quota fallback · ${{ environment: props.environment.label }}`}>
          <SettingsSwitchRow
            icon="arrow.left.arrow.right"
            label={gt`Switch providers when quota runs out`}
            subtitle={gt`Retries on quota or rate limits using the fallback order below.`}
            disabled={!canWriteSettings}
            value={settings.providerFallbackEnabled}
            onValueChange={(providerFallbackEnabled) => applyPatch({ providerFallbackEnabled })}
          />
          {source ? (
            <View className="gap-3 border-t border-border-subtle p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm font-t3-medium text-foreground">
                  <T>Source provider</T>
                </Text>
                <Menu
                  accessibilityLabel={gt`Select source provider`}
                  actions={instances.map((entry) => ({
                    id: entry.instanceId,
                    title: entry.label,
                    state:
                      entry.instanceId === source.instanceId ? ("on" as const) : ("off" as const),
                  }))}
                  onPressAction={({ nativeEvent }) => {
                    setSelectedSourceId(nativeEvent.event as ProviderInstanceId);
                  }}
                >
                  <ControlPill
                    variant="pill"
                    accessibilityLabel={gt`Source provider ${{ label: source.label }}`}
                    label={source.label}
                  />
                </Menu>
              </View>

              {chain.length === 0 ? (
                <Text className="text-xs text-foreground-muted">
                  <T>No fallback providers configured for this instance yet.</T>
                </Text>
              ) : (
                <View className="gap-2">
                  {chain.map((targetId, index) => (
                    <View
                      key={targetId}
                      className="flex-row items-center gap-2 rounded-xl bg-subtle/60 px-3 py-2"
                    >
                      <Text className="text-xs font-t3-bold tabular-nums text-foreground-muted">
                        {index + 1}.
                      </Text>
                      <Text className="min-w-0 flex-1 text-sm text-foreground" numberOfLines={1}>
                        {labelFor(targetId)}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Move up`}
                        disabled={!canWriteSettings || index === 0}
                        onPress={() => updateChain(moveItem(chain, index, -1))}
                        className="p-1.5 active:opacity-60 disabled:opacity-30"
                      >
                        <SymbolView
                          name="arrow.up"
                          size={13}
                          tintColorClassName="accent-icon"
                          type="monochrome"
                        />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Move down`}
                        disabled={!canWriteSettings || index === chain.length - 1}
                        onPress={() => updateChain(moveItem(chain, index, 1))}
                        className="p-1.5 active:opacity-60 disabled:opacity-30"
                      >
                        <SymbolView
                          name="arrow.down"
                          size={13}
                          tintColorClassName="accent-icon"
                          type="monochrome"
                        />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Remove fallback`}
                        disabled={!canWriteSettings}
                        onPress={() =>
                          updateChain(chain.filter((candidate) => candidate !== targetId))
                        }
                        className="p-1.5 active:opacity-60 disabled:opacity-30"
                      >
                        <SymbolView
                          name="xmark"
                          size={13}
                          tintColorClassName="accent-danger-foreground"
                          type="monochrome"
                        />
                      </Pressable>
                    </View>
                  ))}
                </View>
              )}

              {availableTargets.length > 0 && canWriteSettings ? (
                <View className="items-start">
                  <Menu
                    accessibilityLabel={gt`Add fallback provider`}
                    actions={availableTargets.map((entry) => ({
                      id: entry.instanceId,
                      title: entry.label,
                    }))}
                    onPressAction={({ nativeEvent }) => {
                      const nextId = nativeEvent.event as ProviderInstanceId;
                      if (!chain.includes(nextId)) {
                        updateChain([...chain, nextId]);
                      }
                    }}
                  >
                    <ControlPill
                      variant="pill"
                      accessibilityLabel={gt`Add fallback provider`}
                      icon="plus"
                      label={gt`Add fallback`}
                    />
                  </Menu>
                </View>
              ) : null}
            </View>
          ) : null}
        </SettingsSection>
      ) : null}

      {antigravityInstances.map(({ instanceId, label, instance }) => {
        const { authMethod, allowPersonalOAuthFanout: allowFanout } = readAntigravityConfig(
          instance.config,
        );
        const isPersonalOAuth = authMethod === "oauth-personal";
        const baseConfig =
          typeof instance.config === "object" && instance.config !== null
            ? (instance.config as Record<string, unknown>)
            : {};
        return (
          <SettingsSection key={instanceId} title={gt`Antigravity safety · ${{ label }}`}>
            <View className="gap-1.5 p-4">
              <Text className="text-sm font-t3-medium text-foreground">
                {isPersonalOAuth && !allowFanout ? (
                  <T>Local concurrency limit active</T>
                ) : isPersonalOAuth ? (
                  <T>Official Antigravity OAuth session</T>
                ) : (
                  <T>Multi-agent delegation ready</T>
                )}
              </Text>
              <Text className="text-xs leading-relaxed text-foreground-muted">
                {isPersonalOAuth && !allowFanout ? (
                  <T>
                    Local concurrency cap is enabled to preserve 5h/weekly quota. Interactive chat
                    and native /swarm stay available; turn on fan-out below to allow delegate_task
                    and /xswarm workers.
                  </T>
                ) : isPersonalOAuth ? (
                  <T>
                    Personal Google OAuth runs via the official CLI harness. Keep tokens in the
                    official CLI and turn off the toggle below anytime to cap multi-agent fan-out.
                  </T>
                ) : (
                  <T>
                    This instance uses <Var>{authMethod}</Var> with separate billing or enterprise
                    quotas.
                  </T>
                )}
              </Text>
            </View>
            {isPersonalOAuth ? (
              <SettingsSwitchRow
                icon="person.2"
                label={gt`Allow personal OAuth multi-agent fan-out`}
                subtitle={gt`Enables delegate_task and cross-model /xswarm workers on this account.`}
                disabled={!canWriteSettings}
                value={allowFanout}
                onValueChange={(nextAllow) =>
                  applyPatch({
                    providerInstances: {
                      ...settings.providerInstances,
                      [instanceId]: {
                        ...instance,
                        config: {
                          ...baseConfig,
                          allowPersonalOAuthFanout: nextAllow,
                        },
                      },
                    },
                  })
                }
              />
            ) : null}
          </SettingsSection>
        );
      })}
    </View>
  );
}
