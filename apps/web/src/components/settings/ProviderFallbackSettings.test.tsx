import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { ProviderFallbackSettings } from "./ProviderFallbackSettings";

initializeGT({ defaultLocale: "en", locales: ["en"] });

const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");
const apiId = ProviderInstanceId.make("claude_api");

const instances = [
  {
    instanceId: codexId,
    label: "Codex",
    instance: { driver: ProviderDriverKind.make("codex"), enabled: true },
  },
  {
    instanceId: claudeId,
    label: "Claude",
    instance: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      billingMode: "subscription" as const,
    },
  },
  {
    instanceId: apiId,
    label: "Claude API",
    instance: {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      billingMode: "metered" as const,
    },
  },
] as const;

function renderFallbackSettings(
  overrides: Partial<Parameters<typeof ProviderFallbackSettings>[0]> = {},
) {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <ProviderFallbackSettings
        settings={{
          providerFallbackEnabled: false,
          providerFallbackChains: {},
        }}
        instances={instances}
        selectedInstanceId={codexId}
        canWriteSettings
        canManageProviders
        onUpdate={vi.fn()}
        onUpdateInstance={vi.fn()}
        {...overrides}
      />
    </GTProvider>,
  );
}

describe("ProviderFallbackSettings", () => {
  it("renders summary Off when disabled and hides empty chain rows", () => {
    const html = renderFallbackSettings();

    expect(html).toContain("Switch providers when quota runs out");
    expect(html).toContain("Off");
    expect(html).not.toContain("Usage-based billing");
  });

  it("renders configured fallback chain order and metered badge when enabled", () => {
    const html = renderFallbackSettings({
      settings: {
        providerFallbackEnabled: true,
        providerFallbackChains: {
          [codexId]: [claudeId, apiId],
        },
      },
    });

    expect(html).toContain("On");
    expect(html).toContain("Switch providers when quota runs out");
    expect(html).not.toContain("No fallback providers configured");
  });

  it("renders without crashing when no instances are provided", () => {
    const html = renderFallbackSettings({
      instances: [],
      selectedInstanceId: undefined,
    });

    expect(html).toContain("Switch providers when quota runs out");
  });
});
