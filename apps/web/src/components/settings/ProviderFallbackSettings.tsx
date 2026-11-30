import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import {
  availableFallbackInstances,
  buildProviderFallbackChainsPatch,
  moveFallbackItem,
  resolveFallbackSourceInstance,
  type ProviderFallbackInstanceEntry,
} from "./ProviderFallbackSettings.logic";
import { SettingsRow } from "./settingsLayout";

export function ProviderFallbackSettings({
  settings,
  instances,
  selectedInstanceId,
  canWriteSettings,
  canManageProviders,
  onUpdate,
  onUpdateInstance,
}: {
  readonly settings: Pick<ServerSettings, "providerFallbackEnabled" | "providerFallbackChains">;
  readonly instances: ReadonlyArray<ProviderFallbackInstanceEntry>;
  readonly selectedInstanceId?: ProviderInstanceId | undefined;
  readonly canWriteSettings: boolean;
  readonly canManageProviders: boolean;
  readonly onUpdate: (patch: ServerSettingsPatch) => void;
  readonly onUpdateInstance: (id: ProviderInstanceId, instance: ProviderInstanceConfig) => void;
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<ProviderInstanceId | null>(null);
  const source = resolveFallbackSourceInstance(instances, selected, selectedInstanceId);
  const chain =
    source === undefined ? [] : (settings.providerFallbackChains[source.instanceId] ?? []);
  const label = (id: ProviderInstanceId) =>
    instances.find((instance) => instance.instanceId === id)?.label ?? id;
  const updateChain = (next: ReadonlyArray<ProviderInstanceId>) => {
    if (source === undefined) return;
    onUpdate({
      providerFallbackChains: buildProviderFallbackChainsPatch(
        settings.providerFallbackChains,
        source.instanceId,
        next,
      ),
    });
  };
  const available = availableFallbackInstances(instances, source?.instanceId, chain);
  const move = (index: number, offset: number) => {
    updateChain(moveFallbackItem(chain, index, offset));
  };
  return (
    <FoldedSettingsSection
      id="provider-fallback"
      title={gt("Switch providers when quota runs out")}
      summary={
        settings.providerFallbackEnabled
          ? gt("On", { $context: "provider fallback is turned on" })
          : gt("Off", { $context: "provider fallback is turned off" })
      }
      control={
        <Switch
          aria-label={gt("Switch providers when quota runs out")}
          checked={settings.providerFallbackEnabled}
          disabled={!canWriteSettings}
          onCheckedChange={(providerFallbackEnabled) => onUpdate({ providerFallbackEnabled })}
        />
      }
    >
      <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
        <T>
          Retries the current message only on quota or rate limits, then stays on the new provider.
          The handoff uses existing history, subject to context limits.
        </T>
      </p>
      {source ? (
        <>
          <SettingsRow
            title={gt("Current provider")}
            description={gt(
              "Set a fallback order for each provider. If the same model is unavailable, use the fallback provider’s default.",
            )}
            control={
              <Select
                value={source.instanceId}
                items={instances.map(({ instanceId, label: instanceLabel, instance }) => ({
                  value: instanceId,
                  label:
                    instance.billingMode === "metered"
                      ? gt("{label} · Usage-based billing", { label: instanceLabel })
                      : instanceLabel,
                }))}
                onValueChange={setSelected}
              >
                <SelectTrigger aria-label={gt("Source for fallback providers")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {instances.map(({ instanceId, label: instanceLabel, instance }) => (
                    <SelectItem key={instanceId} value={instanceId}>
                      {instance.billingMode === "metered"
                        ? gt("{label} · Usage-based billing", { label: instanceLabel })
                        : instanceLabel}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            title={gt("Usage-based billing")}
            description={gt(
              "Mark {label} as a paid API to show billing information when choosing a fallback.",
              { label: source.label },
            )}
            control={
              <Switch
                aria-label={gt("{label} usage-based billing", { label: source.label })}
                checked={source.instance.billingMode === "metered"}
                disabled={!canManageProviders}
                onCheckedChange={(metered) =>
                  onUpdateInstance(source.instanceId, {
                    ...source.instance,
                    billingMode: metered ? "metered" : "subscription",
                  })
                }
              />
            }
          />
          {chain.map((id, index) => (
            <SettingsRow
              key={id}
              title={
                <span className="inline-flex items-center gap-2">
                  <span className="text-muted-foreground">{index + 1}.</span> {label(id)}
                  {instances.find((instance) => instance.instanceId === id)?.instance
                    .billingMode === "metered" ? (
                    <Badge variant="warning" size="sm">
                      {gt("Usage-based billing")}
                    </Badge>
                  ) : null}
                </span>
              }
              control={
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt("Move {label} up", { label: label(id) })}
                    disabled={!canWriteSettings || index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon />
                  </Button>
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt("Move {label} down", { label: label(id) })}
                    disabled={!canWriteSettings || index === chain.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon />
                  </Button>
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt("Remove {label}", { label: label(id) })}
                    disabled={!canWriteSettings}
                    onClick={() => updateChain(chain.filter((_, i) => i !== index))}
                  >
                    <XIcon />
                  </Button>
                </div>
              }
            />
          ))}
          <SettingsRow
            title={
              chain.length === 0
                ? gt("No fallback providers configured")
                : gt("Add fallback provider")
            }
            description={gt(
              "Tries each provider once per turn in order. If all fail, the original error is kept.",
            )}
            control={
              <Select<ProviderInstanceId>
                value={null}
                items={available.map(({ instanceId, label: instanceLabel, instance }) => ({
                  value: instanceId,
                  label:
                    instance.billingMode === "metered"
                      ? gt("{label} · Usage-based billing", { label: instanceLabel })
                      : instanceLabel,
                }))}
                disabled={!canWriteSettings || available.length === 0}
                onValueChange={(id) => {
                  if (id !== null) updateChain([...chain, id]);
                }}
              >
                <SelectTrigger aria-label={gt("Add fallback provider")}>
                  <SelectValue placeholder={gt("Select fallback provider")} />
                </SelectTrigger>
                <SelectPopup>
                  {available.map(({ instanceId, label: instanceLabel, instance }) => (
                    <SelectItem key={instanceId} value={instanceId}>
                      {instance.billingMode === "metered"
                        ? gt("{label} · Usage-based billing", { label: instanceLabel })
                        : instanceLabel}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </>
      ) : null}
    </FoldedSettingsSection>
  );
}
