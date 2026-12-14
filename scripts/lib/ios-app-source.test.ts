import { describe, expect, it } from "vite-plus/test";

import { buildIosAppSourceDocument, numericIosVersionFromTag } from "./ios-app-source.ts";

describe("ios-app-source", () => {
  it("extracts numeric iOS short version from AiHub release tags", () => {
    expect(numericIosVersionFromTag("v0.1.16-aihub.1")).toBe("0.1.16");
    expect(numericIosVersionFromTag("0.1.15-aihub.3")).toBe("0.1.15");
    expect(numericIosVersionFromTag("invalid")).toBe("2.5.0");
  });

  it("builds an AltStore / AllSign compatible source document preferring sideload IPAs", () => {
    const doc = buildIosAppSourceDocument({
      repo: "RyderSoul/AiHub-T3",
      currentTag: "v0.1.16-aihub.1",
      currentBuildNumber: "42",
      releases: [
        {
          tag_name: "v0.1.15-aihub.3",
          published_at: "2026-12-14T01:55:24Z",
          body: "Initial mobile release.",
          assets: [
            {
              name: "AiHub-T3-0.1.15-aihub.3-ios-unsigned.ipa",
              browser_download_url:
                "https://github.com/RyderSoul/AiHub-T3/releases/download/v0.1.15-aihub.3/AiHub-T3-0.1.15-aihub.3-ios-unsigned.ipa",
              size: 50_400_630,
              updated_at: "2026-12-14T01:55:24Z",
            },
          ],
        },
        {
          tag_name: "v0.1.16-aihub.1",
          published_at: "2026-12-14T09:30:00Z",
          body: "Synced upstream v0.1.16.",
          assets: [
            {
              name: "AiHub-T3-0.1.16-aihub.1-ios-full-unsigned.ipa",
              browser_download_url:
                "https://github.com/RyderSoul/AiHub-T3/releases/download/v0.1.16-aihub.1/AiHub-T3-0.1.16-aihub.1-ios-full-unsigned.ipa",
              size: 55_000_000,
              updated_at: "2026-12-14T09:30:00Z",
            },
            {
              name: "AiHub-T3-0.1.16-aihub.1-ios-unsigned.ipa",
              browser_download_url:
                "https://github.com/RyderSoul/AiHub-T3/releases/download/v0.1.16-aihub.1/AiHub-T3-0.1.16-aihub.1-ios-unsigned.ipa",
              size: 51_200_000,
              updated_at: "2026-12-14T09:30:00Z",
            },
          ],
        },
        {
          tag_name: "v0.1.14-aihub.8",
          published_at: "2026-12-10T01:00:00Z",
          assets: [
            {
              name: "AiHub-T3-0.1.14-aihub.8-arm64.dmg",
              browser_download_url: "https://example.com/mac.dmg",
              size: 120_000_000,
            },
          ],
        },
      ],
    });

    expect(doc).not.toBeNull();
    expect(doc?.sourceURL).toBe(
      "https://raw.githubusercontent.com/RyderSoul/AiHub-T3/ios-repo/appsource.json",
    );
    expect(doc?.apps).toHaveLength(1);
    const app = doc?.apps[0];
    expect(app?.bundleIdentifier).toBe("com.aihub.t3code");
    expect(app?.version).toBe("0.1.16");
    expect(app?.buildVersion).toBe("42");
    expect(app?.downloadURL).toContain("AiHub-T3-0.1.16-aihub.1-ios-unsigned.ipa");
    expect(app?.size).toBe(51_200_000);
    expect(app?.versions.map((entry) => entry.version)).toEqual(["0.1.16", "0.1.15"]);
  });

  it("returns null when no release has an iOS IPA asset", () => {
    expect(
      buildIosAppSourceDocument({
        repo: "RyderSoul/AiHub-T3",
        releases: [{ tag_name: "v0.1.14-aihub.1", assets: [] }],
      }),
    ).toBeNull();
  });
});
