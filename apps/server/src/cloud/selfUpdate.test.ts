import { describe, expect, it } from "@effect/vitest";

import { resolveServerSelfUpdateCapability } from "./selfUpdate.ts";

describe("ServerSelfUpdate (disabled in AiHub-T3)", () => {
  it("reports no automatic server self-update capability", () => {
    expect(
      resolveServerSelfUpdateCapability({
        desktopManaged: false,
        launcherManaged: true,
      }),
    ).toBeNull();
    expect(
      resolveServerSelfUpdateCapability({
        desktopManaged: true,
        launcherManaged: true,
      }),
    ).toBeNull();
  });
});
