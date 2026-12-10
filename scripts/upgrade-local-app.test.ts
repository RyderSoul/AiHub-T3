import { describe, expect, it } from "vite-plus/test";

import {
  findMissingAsarRuntimeExternals,
  readRequiredServerRuntimeExternals,
} from "./upgrade-local-app.ts";

describe("upgrade-local-app runtime external checks", () => {
  it("reads v0.1.15 server runtime externals from apps/server/package.json", () => {
    const required = readRequiredServerRuntimeExternals();
    expect(required).toContain("koffi");
    expect(required).toContain("@breezystack/lamejs");
    expect(required).toContain("speech-rule-engine");
    expect(required).toContain("node-pty");
  });

  it("reports missing runtime external packages from an older app.asar listing", () => {
    const olderAsarEntries = [
      "/apps/server/dist/index.mjs",
      "/node_modules/node-pty/package.json",
      "/node_modules/playwright-core/package.json",
    ];
    expect(
      findMissingAsarRuntimeExternals(
        ["node-pty", "koffi", "@breezystack/lamejs", "playwright-core"],
        olderAsarEntries,
      ),
    ).toEqual(["koffi", "@breezystack/lamejs"]);
  });

  it("returns empty when all required runtime externals exist in app.asar", () => {
    const entries = [
      "\\node_modules\\koffi\\package.json",
      "/node_modules/@breezystack/lamejs/package.json",
      "node_modules/speech-rule-engine/lib/index.js",
    ];
    expect(
      findMissingAsarRuntimeExternals(
        ["koffi", "@breezystack/lamejs", "speech-rule-engine"],
        entries,
      ),
    ).toEqual([]);
  });
});
