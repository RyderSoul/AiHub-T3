import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  availableFallbackInstances,
  buildProviderFallbackChainsPatch,
  moveFallbackItem,
  resolveFallbackSourceInstance,
  type ProviderFallbackInstanceEntry,
} from "./ProviderFallbackSettings.logic";

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const disabledId = ProviderInstanceId.make("antigravity_disabled");
const customId = ProviderInstanceId.make("codex_work");

const instances: ReadonlyArray<ProviderFallbackInstanceEntry> = [
  {
    instanceId: codexId,
    label: "Codex",
    instance: { driver: ProviderDriverKind.make("codex"), enabled: true },
  },
  {
    instanceId: claudeId,
    label: "Claude",
    instance: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
  },
  {
    instanceId: disabledId,
    label: "Antigravity (off)",
    instance: { driver: ProviderDriverKind.make("antigravity"), enabled: false },
  },
  {
    instanceId: customId,
    label: "Codex Work",
    instance: { driver: ProviderDriverKind.make("codex"), enabled: true },
  },
];

describe("ProviderFallbackSettings logic", () => {
  it("resolves selected source, then selectedInstanceId, then first instance", () => {
    expect(resolveFallbackSourceInstance(instances, customId, claudeId)?.instanceId).toBe(customId);
    expect(resolveFallbackSourceInstance(instances, null, claudeId)?.instanceId).toBe(claudeId);
    expect(resolveFallbackSourceInstance(instances, null, undefined)?.instanceId).toBe(codexId);
    expect(resolveFallbackSourceInstance([], customId, claudeId)).toBeUndefined();
  });

  it("filters available fallback targets to enabled instances not already in the chain", () => {
    expect(
      availableFallbackInstances(instances, codexId, [claudeId]).map((item) => item.instanceId),
    ).toEqual([customId]);
    expect(
      availableFallbackInstances(instances, codexId, []).map((item) => item.instanceId),
    ).toEqual([claudeId, customId]);
  });

  it("moves fallback chain entries cleanly and preserves bounds", () => {
    const chain = [claudeId, customId];
    expect(moveFallbackItem(chain, 1, -1)).toEqual([customId, claudeId]);
    expect(moveFallbackItem(chain, 0, 1)).toEqual([customId, claudeId]);
    expect(moveFallbackItem(chain, 0, -1)).toEqual(chain);
    expect(moveFallbackItem(chain, 1, 1)).toEqual(chain);
  });

  it("builds immutable providerFallbackChains patches per source", () => {
    const existing = { [claudeId]: [codexId] };
    expect(buildProviderFallbackChainsPatch(existing, codexId, [claudeId, customId])).toEqual({
      [claudeId]: [codexId],
      [codexId]: [claudeId, customId],
    });
  });
});
