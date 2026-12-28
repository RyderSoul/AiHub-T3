import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_BARK_SERVER_URL,
  MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
  type NotificationConfig,
} from "@t3tools/contracts/notification";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNotificationUpdateInput,
  draftFromNotificationConfig,
  isNotificationDraftDirty,
  resolveNotificationEndpointUrl,
  validateNotificationDraft,
} from "./RemotePushNotificationSettings.logic";

function sampleConfig(overrides: Partial<NotificationConfig> = {}): NotificationConfig {
  return {
    enabled: true,
    barkEnabled: true,
    barkServerUrl: "https://bark.example.com",
    barkDeviceKeyMask: MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
    hasBarkDeviceKey: true,
    webhookEnabled: false,
    webhookUrl: "",
    webhookSecretMask: "",
    hasWebhookSecret: false,
    notifyOnApproval: true,
    notifyOnCompletion: true,
    notifyOnError: true,
    minTurnDurationSec: 30,
    updatedAt: "2026-11-27T10:00:00.000Z",
    ...overrides,
  };
}

describe("RemotePushNotificationSettings logic", () => {
  it("preserves stored secrets when replacement draft inputs remain blank", () => {
    const saved = sampleConfig({
      webhookEnabled: true,
      webhookUrl: "https://hook.example.com",
      hasWebhookSecret: true,
      webhookSecretMask: MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
    });
    const draft = draftFromNotificationConfig(saved);

    expect(draft.barkDeviceKeyDraft).toBe("");
    expect(draft.webhookSecretDraft).toBe("");
    expect(isNotificationDraftDirty(draft, saved)).toBe(false);

    const payload = buildNotificationUpdateInput({
      ...draft,
      minTurnDurationSecText: "60",
    });
    expect(payload).not.toHaveProperty("barkDeviceKey");
    expect(payload).not.toHaveProperty("clearBarkDeviceKey");
    expect(payload).not.toHaveProperty("webhookSecret");
    expect(payload).not.toHaveProperty("clearWebhookSecret");
    expect(payload.minTurnDurationSec).toBe(60);
  });

  it("emits replacement secrets and clear flags explicitly", () => {
    const saved = sampleConfig();
    const draft = draftFromNotificationConfig(saved);

    const replaced = buildNotificationUpdateInput({
      ...draft,
      barkDeviceKeyDraft: "new-bark-key",
    });
    expect(replaced.barkDeviceKey).toBe("new-bark-key");
    expect(replaced.clearBarkDeviceKey).toBeUndefined();

    const cleared = buildNotificationUpdateInput({
      ...draft,
      clearBarkDeviceKey: true,
    });
    expect(cleared.clearBarkDeviceKey).toBe(true);
    expect(cleared.barkDeviceKey).toBeUndefined();

    const blankBarkUrl = buildNotificationUpdateInput({
      ...draft,
      barkServerUrl: "   ",
    });
    expect(blankBarkUrl.barkServerUrl).toBe(DEFAULT_BARK_SERVER_URL);
  });

  it("validates URLs and duration bounds", () => {
    const base = draftFromNotificationConfig(sampleConfig());
    expect(validateNotificationDraft(base)).toBeNull();

    expect(validateNotificationDraft({ ...base, barkServerUrl: "ftp://bad.example.com" })).toBe(
      "invalid_bark_url",
    );

    expect(validateNotificationDraft({ ...base, webhookEnabled: true, webhookUrl: "" })).toBe(
      "missing_webhook_url",
    );

    expect(
      validateNotificationDraft({ ...base, webhookEnabled: true, webhookUrl: "not-a-url" }),
    ).toBe("invalid_webhook_url");

    expect(validateNotificationDraft({ ...base, minTurnDurationSecText: "-1" })).toBe(
      "invalid_min_duration",
    );
    expect(validateNotificationDraft({ ...base, minTurnDurationSecText: "86401" })).toBe(
      "invalid_min_duration",
    );
    expect(validateNotificationDraft({ ...base, minTurnDurationSecText: "1.5" })).toBe(
      "invalid_min_duration",
    );
  });

  it("resolves HTTP endpoint URLs from bearer target base URL", () => {
    const target = new BearerConnectionTarget({
      environmentId: EnvironmentId.make("remote-1"),
      label: "Remote Host",
      connectionId: "conn-1",
    });
    const url = resolveNotificationEndpointUrl(
      { target, httpBaseUrl: "https://remote.example.com:8443" },
      "/api/notifications/config",
    );
    expect(url).toBe("https://remote.example.com:8443/api/notifications/config");
  });
});
