import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  type ConnectionCatalogEntry,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  updateBearerConnection: vi.fn(async () => AsyncResult.success(undefined)),
  probeEnvironmentHealthState: vi.fn(async () => ({
    ok: true as const,
    httpBaseUrl: "https://host-1.tailnet.ts.net/",
    rttMs: 18,
    descriptor: {
      environmentId: EnvironmentId.make("host-1"),
      label: "Host 1",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.1",
      orchestrationProtocolVersion: 1,
      capabilities: {},
    },
    environmentMismatch: false,
  })),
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

vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));

vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  updateBearerConnection: mocks.updateBearerConnection as never,
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  usePreparedConnection: (() => Option.none()) as never,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  probeEnvironmentHealthState: mocks.probeEnvironmentHealthState as never,
  useEnvironmentHealthProbe: ((environmentId: EnvironmentId | null) =>
    environmentId ? (mocks.probes.get(environmentId) ?? null) : null) as never,
}));

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import type { EnvironmentPresentation } from "~/state/environments";
import {
  EditDirectEnvironmentDialog,
  SavedBackendListRow,
  findDirectBearerHttpBaseUrl,
  parseEditPairingCredentialInput,
} from "./SavedEnvironmentRows";

function makeDirectEnvironment(index: number): EnvironmentPresentation {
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
  const entry: ConnectionCatalogEntry = {
    target,
    profile,
    enabled: true,
  };
  return {
    environmentId,
    label: `Host ${index}`,
    displayUrl: `https://host-${index}.tailnet.ts.net`,
    pinned: false,
    relayManaged: false,
    entry,
    connection: { phase: "connected", error: null, traceId: null },
    serverConfig: null,
    refusedRouteIds: [],
  };
}

describe("SavedEnvironmentRows helpers", () => {
  it("extracts direct bearer URL and parses optional re-pair inputs", () => {
    const env = makeDirectEnvironment(1);
    expect(findDirectBearerHttpBaseUrl(env)).toBe("https://host-1.tailnet.ts.net/");
    expect(parseEditPairingCredentialInput("   ")).toEqual({});
    expect(parseEditPairingCredentialInput("PAIR-123")).toEqual({ pairingCode: "PAIR-123" });
    expect(parseEditPairingCredentialInput("https://host-1.ts.net/pair#token=abc")).toEqual({
      pairingUrl: "https://host-1.ts.net/pair#token=abc",
    });
  });
});

describe("SavedBackendListRow and EditDirectEnvironmentDialog", () => {
  it("renders 5+ direct hosts with RTT badge, active host switch, ping action, and edit dialog", async () => {
    mocks.probes.clear();
    mocks.probes.set(EnvironmentId.make("host-1"), {
      status: "ready",
      reachable: true,
      rttMs: 14,
      checkedAt: 1_700_000_000_000,
      error: null,
      environmentMismatch: false,
    });
    const onSetActive = vi.fn();
    const onEdit = vi.fn();
    const hosts = Array.from({ length: 5 }, (_, idx) => makeDirectEnvironment(idx + 1));

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <div>
          {hosts.map((host, idx) => (
            <SavedBackendListRow
              key={host.environmentId}
              environment={host}
              isActiveHost={idx === 0}
              onSetActive={onSetActive}
              removingEnvironmentId={null}
              onSetEnabled={() => {}}
              onSetPinned={() => {}}
              onRemove={() => {}}
              onAddRoute={() => {}}
              onEdit={onEdit}
            />
          ))}
        </div>
      </AppAtomRegistryProvider>,
    );

    for (const host of hosts) {
      await expect.element(page.getByText(host.label, { exact: true })).toBeInTheDocument();
    }
    await expect.element(page.getByText("Active", { exact: true })).toBeInTheDocument();
    await expect.element(page.getByText("14 ms", { exact: true })).toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Check connection for Host 1" }));
    expect(mocks.probeEnvironmentHealthState).toHaveBeenCalledWith(
      EnvironmentId.make("host-1"),
      undefined,
    );

    await userEvent.click(page.getByRole("button", { name: "More actions for Host 2" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Set as active host" }));
    expect(onSetActive).toHaveBeenCalledWith(EnvironmentId.make("host-2"));

    await userEvent.click(page.getByRole("button", { name: "More actions for Host 2" }));
    await userEvent.click(page.getByRole("menuitem", { name: /Edit host/ }));
    expect(onEdit).toHaveBeenCalledWith(hosts[1]);
  });

  it("submits updated label, URL, and re-pair token through EditDirectEnvironmentDialog", async () => {
    mocks.updateBearerConnection.mockClear();
    const host = makeDirectEnvironment(3);
    const onOpenChange = vi.fn();

    await using _screen = await render(
      <AppAtomRegistryProvider>
        <EditDirectEnvironmentDialog environment={host} open onOpenChange={onOpenChange} />
      </AppAtomRegistryProvider>,
    );

    const labelInput = page.getByPlaceholder("My remote workstation");
    const urlInput = page.getByPlaceholder("https://mac-studio.tailnet.ts.net");
    const repairInput = page.getByPlaceholder("Leave blank to keep existing token");

    await userEvent.clear(labelInput);
    await userEvent.fill(labelInput, "GPU Node 3");
    await userEvent.clear(urlInput);
    await userEvent.fill(urlInput, "https://gpu-3.tailnet.ts.net");
    await userEvent.fill(repairInput, "NEW-CODE");
    await userEvent.click(page.getByRole("button", { name: "Save changes" }));

    expect(mocks.updateBearerConnection).toHaveBeenCalledWith({
      environmentId: host.environmentId,
      label: "GPU Node 3",
      httpBaseUrl: "https://gpu-3.tailnet.ts.net",
      pairingCode: "NEW-CODE",
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
