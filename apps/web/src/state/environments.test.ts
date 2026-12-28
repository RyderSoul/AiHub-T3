import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveActiveEnvironmentId, setActiveEnvironmentId } from "./environments";

const HOST_1 = EnvironmentId.make("host-1");
const HOST_2 = EnvironmentId.make("host-2");
const HOST_3 = EnvironmentId.make("host-3");
const HOST_4 = EnvironmentId.make("host-4");
const HOST_5 = EnvironmentId.make("host-5");

function makeEnv(
  environmentId: EnvironmentId,
  options: { readonly phase?: string; readonly enabled?: boolean } = {},
) {
  return {
    environmentId,
    connection: { phase: options.phase ?? "connected" },
    entry: { enabled: options.enabled ?? true },
  };
}

afterEach(() => {
  setActiveEnvironmentId(null);
  vi.restoreAllMocks();
});

describe("resolveActiveEnvironmentId", () => {
  it("keeps the user-selected enabled host across 5+ direct environments", () => {
    const environments = [
      makeEnv(HOST_1),
      makeEnv(HOST_2),
      makeEnv(HOST_3),
      makeEnv(HOST_4),
      makeEnv(HOST_5),
    ];

    expect(
      resolveActiveEnvironmentId({
        selectedId: HOST_5,
        primaryId: HOST_1,
        environments,
      }),
    ).toBe(HOST_5);
  });

  it("falls back to primary host or first connected host when selection is removed or disabled", () => {
    const environments = [
      makeEnv(HOST_1, { enabled: false, phase: "available" }),
      makeEnv(HOST_2, { enabled: true, phase: "available" }),
      makeEnv(HOST_3, { enabled: true, phase: "connected" }),
    ];

    expect(
      resolveActiveEnvironmentId({
        selectedId: HOST_1,
        primaryId: null,
        environments,
      }),
    ).toBe(HOST_3);

    expect(
      resolveActiveEnvironmentId({
        selectedId: HOST_4,
        primaryId: HOST_2,
        environments,
      }),
    ).toBe(HOST_2);
  });

  it("returns null when no environments are configured", () => {
    expect(
      resolveActiveEnvironmentId({
        selectedId: HOST_1,
        primaryId: null,
        environments: [],
      }),
    ).toBeNull();
  });
});
