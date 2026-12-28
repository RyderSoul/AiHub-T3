import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { EnvironmentPresentation } from "../../state/environments";

const state = vi.hoisted(() => ({
  activeEnvironmentId: EnvironmentId.make("host-1") as EnvironmentId | null,
  environments: [] as Array<EnvironmentPresentation>,
  connectedEnvironmentIds: [] as Array<EnvironmentId>,
  setActiveEnvironmentId: vi.fn((id: EnvironmentId | null) => {
    state.activeEnvironmentId = id;
  }),
  probeAllEnvironmentHealthStates: vi.fn(async () => undefined),
  probes: new Map<
    EnvironmentId,
    | { readonly status: "probing" }
    | {
        readonly status: "ready";
        readonly reachable: boolean;
        readonly rttMs: number;
        readonly checkedAt: number;
        readonly error: string | null;
        readonly environmentMismatch: boolean;
      }
  >(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({
    isReady: true,
    networkStatus: "online" as const,
    environments: state.environments,
    presentationById: new Map(),
  })) as never,
  useActiveEnvironmentId: (() => state.activeEnvironmentId) as never,
  useActiveEnvironment: (() =>
    state.environments.find((env) => env.environmentId === state.activeEnvironmentId) ??
    null) as never,
  useConnectedEnvironmentIds: (() => state.connectedEnvironmentIds) as never,
  useEnvironmentHealthProbe: ((id: EnvironmentId | null) =>
    id ? (state.probes.get(id) ?? null) : null) as never,
  setActiveEnvironmentId: state.setActiveEnvironmentId as never,
  probeAllEnvironmentHealthStates: state.probeAllEnvironmentHealthStates as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.none()) as never,
}));

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarEnvironmentSwitcher } from "./SidebarEnvironmentSwitcher";

function makeDirectHost(
  index: number,
  phase: "connected" | "error" = "connected",
): EnvironmentPresentation {
  const environmentId = EnvironmentId.make(`host-${index}`);
  const connectionId = `bearer:${environmentId}:https://host-${index}.tailnet.ts.net`;
  const target = new BearerConnectionTarget({
    environmentId,
    label: `Host ${index}`,
    connectionId,
  });
  const profile = Option.some(
    new BearerConnectionProfile({
      connectionId,
      environmentId,
      label: `Host ${index}`,
      httpBaseUrl: `https://host-${index}.tailnet.ts.net/`,
      wsBaseUrl: `wss://host-${index}.tailnet.ts.net/`,
    }),
  );
  const entry: ConnectionCatalogEntry = { target, profile, enabled: true };
  return {
    environmentId,
    label: `Host ${index}`,
    displayUrl: `https://host-${index}.tailnet.ts.net`,
    pinned: false,
    relayManaged: false,
    entry,
    connection: { phase, error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  };
}

describe("SidebarEnvironmentSwitcher", () => {
  it("shows active host, connected count, RTT latency, and switches hosts across 5+ direct nodes", async () => {
    state.environments = [
      makeDirectHost(1, "connected"),
      makeDirectHost(2, "connected"),
      makeDirectHost(3, "connected"),
      makeDirectHost(4, "error"),
      makeDirectHost(5, "connected"),
    ];
    state.connectedEnvironmentIds = [
      EnvironmentId.make("host-1"),
      EnvironmentId.make("host-2"),
      EnvironmentId.make("host-3"),
      EnvironmentId.make("host-5"),
    ];
    state.activeEnvironmentId = EnvironmentId.make("host-1");
    state.probes.set(EnvironmentId.make("host-1"), {
      status: "ready",
      reachable: true,
      rttMs: 11,
      checkedAt: 1_700_000_000_000,
      error: null,
      environmentMismatch: false,
    });
    state.setActiveEnvironmentId.mockClear();
    state.probeAllEnvironmentHealthStates.mockClear();

    await using _screen = await render(
      <SidebarProvider>
        <SidebarEnvironmentSwitcher />
      </SidebarProvider>,
      { router: "/" },
    );

    const trigger = page.getByRole("button", { name: "Switch active host" });
    await expect.element(trigger).toHaveTextContent("Host 1");
    await expect.element(trigger).toHaveTextContent("4/5");
    await expect.element(trigger).toHaveTextContent("11 ms");

    await userEvent.click(trigger);
    await expect.element(page.getByText("Hosts (4/5 online)")).toBeInTheDocument();

    await userEvent.click(page.getByRole("menuitem", { name: /Host 5/ }));
    expect(state.setActiveEnvironmentId).toHaveBeenCalledWith(EnvironmentId.make("host-5"));

    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitem", { name: "Check all latencies" }));
    expect(state.probeAllEnvironmentHealthStates).toHaveBeenCalledTimes(1);
  });
});
