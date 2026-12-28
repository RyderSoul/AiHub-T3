import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
  type NotificationConfig,
} from "@t3tools/contracts/notification";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "~/index.css";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { RemotePushNotificationSettings } from "./RemotePushNotificationSettings";

vi.mock(import("../../state/session"), { spy: true });
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => EnvironmentId.make("notify-host"),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    presentationById: new Map(),
    environments: [
      {
        environmentId: EnvironmentId.make("notify-host"),
        label: "Local Host",
        connection: { phase: "connected" },
      } as never,
    ],
  }),
}));

const ENV_ID = EnvironmentId.make("notify-host");

async function withSettingsPanel(
  route: (url: URL, request: RequestInfo | URL, init?: RequestInit) => Promise<Response> | null,
  body: (screen: Awaited<ReturnType<typeof render>>) => Promise<void>,
) {
  const target = new PrimaryConnectionTarget({
    environmentId: ENV_ID,
    label: "Local Host",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = Option.some({
    ...target,
    target,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
  });

  const realFetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request, window.location.href);
    return route(url, request, init) ?? realFetch(request, init);
  });

  await vi.mocked(useEnvironmentScope).withImplementation(
    () => true,
    async () => {
      await vi.mocked(usePreparedConnection).withImplementation(
        () => prepared,
        async () => {
          await using screen = await render(<RemotePushNotificationSettings />);
          await body(screen);
        },
      );
    },
  );
}

it("loads masked config, saves updates without overwriting kept secrets, and triggers synchronous test", async () => {
  const savedWrites: Array<Record<string, unknown>> = [];
  let serverState: NotificationConfig = {
    enabled: false,
    barkEnabled: true,
    barkServerUrl: "https://api.day.app",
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
  };

  await withSettingsPanel(
    (url, request, init) => {
      if (url.pathname === "/api/notifications/config") {
        const method = init?.method ?? (request instanceof Request ? request.method : "GET");
        if (method === "GET") {
          return Promise.resolve(Response.json(serverState));
        }
        if (method === "POST" || method === "PUT") {
          return new Request(request, init).json().then((body) => {
            const payload = body as Record<string, unknown>;
            savedWrites.push(payload);
            serverState = {
              ...serverState,
              enabled: Boolean(payload.enabled),
              barkEnabled: Boolean(payload.barkEnabled),
              barkServerUrl: String(payload.barkServerUrl ?? serverState.barkServerUrl),
              minTurnDurationSec: Number(payload.minTurnDurationSec ?? 30),
              hasBarkDeviceKey: payload.clearBarkDeviceKey
                ? false
                : typeof payload.barkDeviceKey === "string" || serverState.hasBarkDeviceKey,
              barkDeviceKeyMask: payload.clearBarkDeviceKey
                ? ""
                : serverState.hasBarkDeviceKey
                  ? MASKED_NOTIFICATION_SECRET_PLACEHOLDER
                  : "",
            };
            return Response.json(serverState);
          });
        }
      }
      if (url.pathname === "/api/notifications/test") {
        return Promise.resolve(
          Response.json({
            ok: true,
            deliveredChannels: ["bark"],
            message: "Test notification delivered to: bark",
          }),
        );
      }
      return null;
    },
    async (screen) => {
      const masterSwitch = screen.getByRole("switch", {
        name: "Enable remote push notifications",
      });
      await expect.element(masterSwitch).toBeEnabled();
      await expect.element(masterSwitch).not.toBeChecked();
      await expect.element(screen.getByText(/Saved \(••••\)/)).toBeVisible();

      await masterSwitch.click();
      await expect.element(masterSwitch).toBeChecked();

      await screen.getByRole("spinbutton", { name: "Minimum turn duration (seconds)" }).fill("45");
      await screen.getByRole("button", { name: "Save settings" }).click();

      await expect.poll(() => savedWrites.length).toBe(1);
      expect(savedWrites[0]).toMatchObject({
        enabled: true,
        barkEnabled: true,
        minTurnDurationSec: 45,
      });
      expect(savedWrites[0]).not.toHaveProperty("barkDeviceKey");
      expect(savedWrites[0]).not.toHaveProperty("clearBarkDeviceKey");

      await screen.getByRole("button", { name: "Send test notification" }).click();
      await expect
        .element(screen.getByRole("status"))
        .toHaveTextContent("Test notification delivered to: bark");
    },
  );
});

it("validates invalid webhook URLs without saving and handles test failures", async () => {
  const writes: unknown[] = [];

  await withSettingsPanel(
    (url, request, init) => {
      if (url.pathname === "/api/notifications/config") {
        const method = init?.method ?? (request instanceof Request ? request.method : "GET");
        if (method === "GET") {
          return Promise.resolve(
            Response.json({
              enabled: true,
              barkEnabled: false,
              barkServerUrl: "https://api.day.app",
              barkDeviceKeyMask: "",
              hasBarkDeviceKey: false,
              webhookEnabled: false,
              webhookUrl: "",
              webhookSecretMask: "",
              hasWebhookSecret: false,
              notifyOnApproval: true,
              notifyOnCompletion: true,
              notifyOnError: true,
              minTurnDurationSec: 30,
              updatedAt: null,
            }),
          );
        }
        writes.push(true);
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      if (url.pathname === "/api/notifications/test") {
        return Promise.resolve(
          Response.json({
            ok: false,
            deliveredChannels: [],
            message: "No notification channels are enabled and configured.",
          }),
        );
      }
      return null;
    },
    async (screen) => {
      const webhookSwitch = screen.getByRole("switch", { name: "Enable webhook notifications" });
      await expect.element(webhookSwitch).toBeEnabled();
      await webhookSwitch.click();
      await screen.getByRole("button", { name: "Save settings" }).click();

      await expect
        .element(screen.getByRole("alert"))
        .toHaveTextContent("Webhook URL is required when webhook delivery is enabled.");
      expect(writes).toEqual([]);

      await screen.getByRole("button", { name: "Send test notification" }).click();
      await expect
        .element(screen.getByRole("status"))
        .toHaveTextContent("No notification channels are enabled and configured.");
    },
  );
});
