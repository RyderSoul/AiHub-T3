import { describe, expect, it } from "vite-plus/test";

import {
  computeNextAiHubVersion,
  isChecksummedAsset,
  isPublishableReleaseAsset,
  mergeChecksums,
  resolvePlatformReleasePlan,
} from "./publish-aihub-release.ts";

describe("publish-aihub-release helpers", () => {
  it("computes the next X.Y.(Z+1)-aihub.N build version from existing tags", () => {
    expect(computeNextAiHubVersion("0.1.13", [])).toBe("0.1.14-aihub.1");
    expect(
      computeNextAiHubVersion("0.1.13", [
        "v0.1.14-aihub.2",
        "v0.1.14-aihub.7",
        "v0.1.14-aihub.4",
        "v0.1.13",
      ]),
    ).toBe("0.1.14-aihub.8");
  });

  it("plans macOS desktop artifacts for arm64 and x64", () => {
    const plan = resolvePlatformReleasePlan({
      platform: "mac",
      arch: "arm64",
      version: "0.1.14-aihub.8",
      includeCli: false,
    });
    expect(plan).toEqual({
      platform: "mac",
      arch: "arm64",
      version: "0.1.14-aihub.8",
      channel: "latest",
      desktopTarget: "dmg",
      feedFileName: "latest-mac.yml",
      requiredAssets: [
        "AiHub-T3-0.1.14-aihub.8-arm64.zip",
        "AiHub-T3-0.1.14-aihub.8-arm64.dmg",
        "latest-mac.yml",
      ],
      checksumAssets: ["AiHub-T3-0.1.14-aihub.8-arm64.zip", "AiHub-T3-0.1.14-aihub.8-arm64.dmg"],
    });
  });

  it("plans Linux x64 and arm64 desktop + standalone CLI artifacts", () => {
    const linuxX64 = resolvePlatformReleasePlan({
      platform: "linux",
      arch: "x64",
      version: "0.1.14-aihub.8",
      includeCli: true,
    });
    expect(linuxX64).toEqual({
      platform: "linux",
      arch: "x64",
      version: "0.1.14-aihub.8",
      channel: "latest",
      desktopTarget: "AppImage",
      feedFileName: "latest-linux.yml",
      cliArchiveName: "t3-0.1.14-aihub.8-linux-x64.tar.gz",
      requiredAssets: [
        "AiHub-T3-x86_64.AppImage",
        "AiHub-T3-0.1.14-aihub.8-amd64.deb",
        "latest-linux.yml",
        "t3-0.1.14-aihub.8-linux-x64.tar.gz",
      ],
      checksumAssets: [
        "AiHub-T3-x86_64.AppImage",
        "AiHub-T3-0.1.14-aihub.8-amd64.deb",
        "t3-0.1.14-aihub.8-linux-x64.tar.gz",
      ],
    });

    const linuxArm64 = resolvePlatformReleasePlan({
      platform: "linux",
      arch: "arm64",
      version: "0.1.14-aihub.8",
      includeCli: true,
    });
    expect(linuxArm64).toEqual({
      platform: "linux",
      arch: "arm64",
      version: "0.1.14-aihub.8",
      channel: "latest",
      desktopTarget: "AppImage",
      feedFileName: "latest-linux-arm64.yml",
      cliArchiveName: "t3-0.1.14-aihub.8-linux-arm64.tar.gz",
      requiredAssets: [
        "AiHub-T3-arm64.AppImage",
        "AiHub-T3-0.1.14-aihub.8-arm64.deb",
        "latest-linux-arm64.yml",
        "t3-0.1.14-aihub.8-linux-arm64.tar.gz",
      ],
      checksumAssets: [
        "AiHub-T3-arm64.AppImage",
        "AiHub-T3-0.1.14-aihub.8-arm64.deb",
        "t3-0.1.14-aihub.8-linux-arm64.tar.gz",
      ],
    });

    const linuxDesktopOnly = resolvePlatformReleasePlan({
      platform: "linux",
      arch: "x64",
      version: "0.1.14-nightly.20261203.1",
      includeCli: false,
    });
    expect(linuxDesktopOnly.feedFileName).toBe("nightly-linux.yml");
    expect(linuxDesktopOnly.requiredAssets).toEqual([
      "AiHub-T3-Nightly-x86_64.AppImage",
      "AiHub-T3-0.1.14-nightly.20261203.1-amd64.deb",
      "nightly-linux.yml",
    ]);
  });

  it("classifies publishable and checksummed assets while excluding builder-debug.yml", () => {
    expect(isChecksummedAsset("AiHub-T3-x86_64.AppImage")).toBe(true);
    expect(isChecksummedAsset("AiHub-T3-0.1.14-aihub.8-amd64.deb")).toBe(true);
    expect(isChecksummedAsset("t3-0.1.14-aihub.8-linux-x64.tar.gz")).toBe(true);
    expect(isChecksummedAsset("AiHub-T3-0.1.14-aihub.8-arm64.zip")).toBe(true);
    expect(isChecksummedAsset("AiHub-T3-0.1.15-aihub.3-ios-unsigned.ipa")).toBe(true);
    expect(isChecksummedAsset("AiHub-T3-0.1.15-aihub.3-android-arm64-v8a.apk")).toBe(true);
    expect(isChecksummedAsset("latest-linux.yml")).toBe(false);
    expect(isChecksummedAsset("AiHub-T3-x86_64.AppImage.blockmap")).toBe(false);

    expect(isPublishableReleaseAsset("AiHub-T3-0.1.15-aihub.3-ios-unsigned.ipa")).toBe(true);
    expect(isPublishableReleaseAsset("AiHub-T3-0.1.15-aihub.3-android-arm64-v8a.apk")).toBe(true);
    expect(isPublishableReleaseAsset("latest-linux.yml")).toBe(true);
    expect(isPublishableReleaseAsset("latest-linux-arm64.yml")).toBe(true);
    expect(isPublishableReleaseAsset("AiHub-T3-x86_64.AppImage.blockmap")).toBe(true);
    expect(isPublishableReleaseAsset("builder-debug.yml")).toBe(false);
    expect(isPublishableReleaseAsset("SHA256SUMS")).toBe(false);
  });

  it("merges existing SHA256SUMS with newly built platform checksums deterministically", () => {
    const existing = [
      `${"a".repeat(64)}  AiHub-T3-0.1.14-aihub.8-arm64.dmg`,
      `${"b".repeat(64)}  AiHub-T3-0.1.14-aihub.8-arm64.zip`,
      "",
    ].join("\n");
    const updates = new Map<string, string>([
      ["AiHub-T3-x86_64.AppImage", "c".repeat(64)],
      ["AiHub-T3-0.1.14-aihub.8-amd64.deb", "D".repeat(64)],
      ["t3-0.1.14-aihub.8-linux-x64.tar.gz", "e".repeat(64)],
    ]);

    expect(mergeChecksums(existing, updates)).toBe(
      [
        `${"d".repeat(64)}  AiHub-T3-0.1.14-aihub.8-amd64.deb`,
        `${"a".repeat(64)}  AiHub-T3-0.1.14-aihub.8-arm64.dmg`,
        `${"b".repeat(64)}  AiHub-T3-0.1.14-aihub.8-arm64.zip`,
        `${"c".repeat(64)}  AiHub-T3-x86_64.AppImage`,
        `${"e".repeat(64)}  t3-0.1.14-aihub.8-linux-x64.tar.gz`,
        "",
      ].join("\n"),
    );
  });
});
