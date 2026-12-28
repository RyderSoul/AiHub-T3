import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled, type ServerSettings } from "@t3tools/contracts/settings";

export interface ProviderFallbackInstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly instance: ProviderInstanceConfig;
}

export function resolveFallbackSourceInstance(
  instances: ReadonlyArray<ProviderFallbackInstanceEntry>,
  selected: ProviderInstanceId | null,
  selectedInstanceId?: ProviderInstanceId | undefined,
): ProviderFallbackInstanceEntry | undefined {
  return (
    instances.find((instance) => instance.instanceId === selected) ??
    instances.find((instance) => instance.instanceId === selectedInstanceId) ??
    instances[0]
  );
}

export function availableFallbackInstances(
  instances: ReadonlyArray<ProviderFallbackInstanceEntry>,
  sourceId: ProviderInstanceId | undefined,
  chain: ReadonlyArray<ProviderInstanceId>,
): ReadonlyArray<ProviderFallbackInstanceEntry> {
  return instances.filter(
    ({ instanceId, instance }) =>
      instanceId !== sourceId &&
      !chain.includes(instanceId) &&
      resolveProviderInstanceEnabled(instance),
  );
}

export function moveFallbackItem(
  chain: ReadonlyArray<ProviderInstanceId>,
  index: number,
  offset: number,
): ReadonlyArray<ProviderInstanceId> {
  const targetIndex = index + offset;
  if (
    index < 0 ||
    index >= chain.length ||
    targetIndex < 0 ||
    targetIndex >= chain.length ||
    offset === 0
  ) {
    return chain;
  }
  const next = [...chain];
  [next[index], next[targetIndex]] = [next[targetIndex]!, next[index]!];
  return next;
}

export function buildProviderFallbackChainsPatch(
  existingChains: ServerSettings["providerFallbackChains"],
  sourceId: ProviderInstanceId,
  nextChain: ReadonlyArray<ProviderInstanceId>,
): ServerSettings["providerFallbackChains"] {
  return {
    ...existingChains,
    [sourceId]: nextChain,
  };
}
