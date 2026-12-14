import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => {
    const keys = [
      "APP_VARIANT",
      "T3CODE_IOS_SIGNING_PROFILE",
      "T3CODE_IOS_BUNDLE_ID",
      "T3CODE_ANDROID_PACKAGE",
      "T3CODE_MOBILE_PLATFORM",
      "T3CODE_MOBILE_VERSION",
      "T3CODE_AIHUB_RELEASE_TAG",
    ] as const;
    const env: Record<string, string> = {};
    for (const key of keys) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return env;
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) vi.stubEnv(key, value);
  }
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig({ APP_VARIANT: value })).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.aihub.t3code"],
  ["production", "com.aihub.t3code"],
])(
  "defaults to AiHub-T3 sideload identifiers without upstream telemetry or OTA",
  async (value, identifier) => {
    const config = await loadConfig({ APP_VARIANT: value });
    expect(config.name).toBe("AiHub-T3");
    expect(config.ios?.bundleIdentifier).toBe(identifier);
    expect(config.android?.package).toBe(identifier);
    expect(config.ios?.appleTeamId).toBeUndefined();
    expect(config.ios?.associatedDomains).toBeUndefined();
    expect(config.ios?.entitlements).toBeUndefined();
    expect(config.updates?.enabled).toBe(false);
    expect(config.updates?.url).toBeUndefined();
    expect(config.owner).toBeUndefined();
    expect(config.extra?.relay?.url).toBeNull();
    expect(config.extra?.clerk?.publishableKey).toBeNull();
    expect(config.extra?.observability?.tracesUrl).toBeNull();
    expect(config.extra?.eas?.projectId).toBe("00000000-0000-0000-0000-000000000000");
    expect(config.extra?.eas?.observe?.endpointUrl).toBe("https://observe.invalid");
    expect(config.extra?.iosSigningProfile).toBe("sideload");
    expect(config.plugins).toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
  },
);

it("supports full iOS signing profile with custom bundle ID and widgets", async () => {
  const config = await loadConfig({
    T3CODE_IOS_SIGNING_PROFILE: "full",
    T3CODE_IOS_BUNDLE_ID: "com.example.aihub",
    T3CODE_MOBILE_VERSION: "v0.1.15-aihub.3",
    T3CODE_AIHUB_RELEASE_TAG: "v0.1.15-aihub.3",
  });
  expect(config.ios?.bundleIdentifier).toBe("com.example.aihub");
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    "$(AppIdentifierPrefix)com.example.aihub",
  ]);
  expect(config.version).toBe("0.1.15");
  expect(config.extra?.aihubReleaseTag).toBe("v0.1.15-aihub.3");
  expect(config.plugins).not.toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
});

it("enables widgets plugin for Android builds even with default iOS sideload profile", async () => {
  const config = await loadConfig({
    T3CODE_MOBILE_PLATFORM: "android",
    T3CODE_ANDROID_PACKAGE: "com.example.aihub.android",
  });
  expect(config.android?.package).toBe("com.example.aihub.android");
  expect(
    config.plugins?.some((plugin) => Array.isArray(plugin) && plugin[0] === "expo-widgets"),
  ).toBe(true);
});
