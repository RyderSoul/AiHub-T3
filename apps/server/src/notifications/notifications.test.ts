/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- Local mock HTTP push server and raw HTTP auth checks use node:http, node:crypto, and fetch. */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_BARK_SERVER_URL,
  MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
  NOTIFICATION_GROUP,
  NotificationConfig,
  NotificationTestResult,
} from "@t3tools/contracts/notification";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import type * as NetAddress from "effect/net/NetAddress";
import * as SqlClient from "effect/sql/SqlClient";
import { describe } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type {
  ProjectionRecordField,
  ProjectionRecords,
} from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NotificationHttp from "./http.ts";
import * as NotificationDispatcher from "./NotificationDispatcher.ts";
import * as NotificationService from "./NotificationService.ts";
import * as NotificationStore from "./NotificationStore.ts";

interface RecordedMockRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: NodeHttp.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly json: Record<string, unknown> | null;
}

interface MockChannelResponse {
  readonly status: number;
  readonly body: unknown;
}

interface MockPushServer {
  readonly baseUrl: string;
  readonly barkBaseUrl: string;
  readonly webhookUrl: string;
  readonly requests: RecordedMockRequest[];
  readonly setBarkResponse: (next: MockChannelResponse) => void;
  readonly setWebhookResponse: (next: MockChannelResponse) => void;
  readonly close: () => Promise<void>;
}

async function startMockPushServer(): Promise<MockPushServer> {
  const requests: RecordedMockRequest[] = [];
  let barkResponse: MockChannelResponse = { status: 200, body: { code: 200, message: "success" } };
  let webhookResponse: MockChannelResponse = { status: 200, body: { ok: true } };

  const server = NodeHttp.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        json = null;
      }
      const reqPath = req.url ?? "/";
      requests.push({
        method: req.method ?? "GET",
        path: reqPath,
        headers: req.headers,
        rawBody,
        json,
      });

      const target = reqPath.startsWith("/bark/") ? barkResponse : webhookResponse;
      res.statusCode = target.status;
      res.setHeader("content-type", "application/json");
      res.end(typeof target.body === "string" ? target.body : JSON.stringify(target.body));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Expected TCP address on mock HTTP server.");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    barkBaseUrl: `${baseUrl}/bark`,
    webhookUrl: `${baseUrl}/webhook`,
    requests,
    setBarkResponse: (next) => {
      barkResponse = next;
    },
    setWebhookResponse: (next) => {
      webhookResponse = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

const acquireMockPushServer = Effect.acquireRelease(
  Effect.promise(() => startMockPushServer()),
  (mock) => Effect.promise(() => mock.close()),
);

const ENV_ID = EnvironmentId.make("env-notify-1");
const THREAD_ID = ThreadId.make("thread-notify-1");
const PROJECT_ID = ProjectId.make("project-notify-1");
const PROVIDER_INSTANCE_ID = ProviderInstanceId.make("codex");
const NOW_ISO = "2026-11-27T10:00:00.000Z";

function makeShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Refactor notification pipeline",
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW_ISO),
    updatedAt: DateTime.makeUnsafe(NOW_ISO),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function makeRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  return {
    id: RunId.make("run-1"),
    threadId: THREAD_ID,
    ordinal: 1,
    providerInstanceId: PROVIDER_INSTANCE_ID,
    modelSelection: { instanceId: PROVIDER_INSTANCE_ID, model: "gpt-5" },
    providerThreadId: null,
    userMessageId: MessageId.make("msg-1"),
    rootNodeId: NodeId.make("node-1"),
    activeAttemptId: null,
    status: "running",
    requestedAt: DateTime.makeUnsafe(NOW_ISO),
    startedAt: DateTime.makeUnsafe(NOW_ISO),
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

describe("NotificationStore and migration 120", () => {
  it.effect(
    "applies migration 120 defaults, masks secrets, preserves/clears secrets, and validates input",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* NotificationStore.NotificationStore;

        const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notification_config'
      `;
        expect(tables).toHaveLength(1);

        const initial = yield* store.getConfig;
        expect(initial).toEqual({
          enabled: false,
          barkEnabled: false,
          barkServerUrl: DEFAULT_BARK_SERVER_URL,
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
        });

        const saved = yield* store.updateConfig({
          enabled: true,
          barkEnabled: true,
          barkServerUrl: "https://bark.example.com/",
          barkDeviceKey: "bark-secret-key-999",
          webhookEnabled: true,
          webhookUrl: "https://hook.example.com/events",
          webhookSecret: "hmac-secret-888",
          notifyOnApproval: true,
          notifyOnCompletion: false,
          notifyOnError: true,
          minTurnDurationSec: 120,
        });

        expect(saved.barkServerUrl).toBe("https://bark.example.com");
        expect(saved.hasBarkDeviceKey).toBe(true);
        expect(saved.barkDeviceKeyMask).toBe(MASKED_NOTIFICATION_SECRET_PLACEHOLDER);
        expect(saved.hasWebhookSecret).toBe(true);
        expect(saved.webhookSecretMask).toBe(MASKED_NOTIFICATION_SECRET_PLACEHOLDER);
        expect(JSON.stringify(saved)).not.toContain("bark-secret-key-999");
        expect(JSON.stringify(saved)).not.toContain("hmac-secret-888");
        expect(saved.updatedAt).not.toBeNull();

        // Partial update omitting secrets or sending the masked placeholder preserves existing secrets.
        const partial = yield* store.updateConfig({
          minTurnDurationSec: 45,
          barkDeviceKey: MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
        });
        expect(partial.minTurnDurationSec).toBe(45);
        expect(partial.hasBarkDeviceKey).toBe(true);
        expect(partial.hasWebhookSecret).toBe(true);

        const runtimeAfterPartial = yield* store.getRuntime;
        expect(runtimeAfterPartial.barkDeviceKey).toBe("bark-secret-key-999");
        expect(runtimeAfterPartial.webhookSecret).toBe("hmac-secret-888");

        // Explicit clear booleans clear individual secrets.
        const afterClearBark = yield* store.updateConfig({ clearBarkDeviceKey: true });
        expect(afterClearBark.hasBarkDeviceKey).toBe(false);
        expect(afterClearBark.barkDeviceKeyMask).toBe("");
        expect(afterClearBark.hasWebhookSecret).toBe(true);

        const afterClearWebhook = yield* store.updateConfig({ clearWebhookSecret: true });
        expect(afterClearWebhook.hasWebhookSecret).toBe(false);
        expect(afterClearWebhook.webhookSecretMask).toBe("");

        // Validation checks.
        const invalidBarkUrl = yield* store
          .updateConfig({ barkServerUrl: "ftp://invalid.example.com" })
          .pipe(Effect.flip);
        expect(invalidBarkUrl._tag).toBe("NotificationValidationError");

        const missingWebhookUrl = yield* store
          .updateConfig({ webhookEnabled: true, webhookUrl: "" })
          .pipe(Effect.flip);
        expect(missingWebhookUrl._tag).toBe("NotificationValidationError");

        const invalidDuration = yield* store
          .updateConfig({ minTurnDurationSec: 86_401 })
          .pipe(Effect.flip);
        expect(invalidDuration._tag).toBe("NotificationValidationError");
      }).pipe(
        Effect.provide(
          NotificationStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
        ),
      ),
  );
});

describe("NotificationDispatcher", () => {
  it.live("sends Bark + HMAC-SHA256 Webhook on sendTest and checks Bark code semantics", () =>
    Effect.gen(function* () {
      const mock = yield* acquireMockPushServer;
      const layer = NotificationDispatcher.layer.pipe(
        Layer.provideMerge(NotificationStore.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(FetchHttpClient.layer),
      );

      yield* Effect.gen(function* () {
        const store = yield* NotificationStore.NotificationStore;
        const dispatcher = yield* NotificationDispatcher.NotificationDispatcher;

        // Unconfigured state returns ok: false cleanly without throwing.
        const emptyResult = yield* dispatcher.sendTest();
        expect(emptyResult.ok).toBe(false);
        expect(emptyResult.deliveredChannels).toEqual([]);

        yield* store.updateConfig({
          enabled: false,
          barkEnabled: true,
          barkServerUrl: mock.barkBaseUrl,
          barkDeviceKey: "bark-device-xyz",
          webhookEnabled: true,
          webhookUrl: mock.webhookUrl,
          webhookSecret: "webhook-hmac-secret",
        });

        // Bark code 0 also counts as success.
        mock.setBarkResponse({ status: 200, body: { code: 0, message: "ok" } });
        const okResult = yield* dispatcher.sendTest();
        expect(okResult.ok).toBe(true);
        expect(okResult.deliveredChannels).toEqual(["bark", "webhook"]);
        expect(mock.requests).toHaveLength(2);

        const barkReq = mock.requests.find((entry) => entry.path === "/bark/push");
        expect(barkReq?.method).toBe("POST");
        expect(barkReq?.json).toMatchObject({
          device_key: "bark-device-xyz",
          title: "AiHub-T3: Test Notification",
          group: NOTIFICATION_GROUP,
          sound: "bell",
          url: "aihub-t3://",
        });

        const webhookReq = mock.requests.find((entry) => entry.path === "/webhook");
        expect(webhookReq?.method).toBe("POST");
        expect(webhookReq?.headers["x-aihub-event"]).toBe("notification.test");
        const expectedMac = `sha256=${NodeCrypto.createHmac("sha256", "webhook-hmac-secret").update(webhookReq!.rawBody).digest("hex")}`;
        expect(webhookReq?.headers["x-aihub-signature"]).toBe(expectedMac);
        expect(webhookReq?.json).toMatchObject({
          event: "notification.test",
          group: NOTIFICATION_GROUP,
          thread_id: "",
          turn_id: "",
          details: { test: true },
        });

        // Bark returning HTTP 200 with non-0/non-200 JSON code is reported as partial failure.
        mock.setBarkResponse({
          status: 200,
          body: { code: 400, message: "cannot find device key" },
        });
        const barkFailResult = yield* dispatcher.sendTest();
        expect(barkFailResult.ok).toBe(false);
        expect(barkFailResult.deliveredChannels).toEqual(["webhook"]);
        expect(barkFailResult.message).toContain("bark code 400: cannot find device key");
      }).pipe(Effect.scoped, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.live("dispatches async approval, completion, and error sounds with optional HMAC", () =>
    Effect.gen(function* () {
      const mock = yield* acquireMockPushServer;
      const layer = NotificationDispatcher.layer.pipe(
        Layer.provideMerge(NotificationStore.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(FetchHttpClient.layer),
      );

      yield* Effect.gen(function* () {
        const store = yield* NotificationStore.NotificationStore;
        const dispatcher = yield* NotificationDispatcher.NotificationDispatcher;

        yield* store.updateConfig({
          enabled: true,
          barkEnabled: true,
          barkServerUrl: mock.barkBaseUrl,
          barkDeviceKey: "bark-async-key",
          webhookEnabled: true,
          webhookUrl: mock.webhookUrl,
          webhookSecret: "",
          minTurnDurationSec: 20,
        });

        yield* dispatcher.notifyApprovalRequested({
          environmentId: ENV_ID,
          threadId: THREAD_ID,
          threadTitle: "Feature Branch",
          turnId: "turn-9",
          requestId: "req-1",
          requestKind: "command_execution_approval",
          summary: "Run pnpm test",
        });
        yield* dispatcher.notifyTurnCompleted({
          environmentId: ENV_ID,
          threadId: THREAD_ID,
          threadTitle: "Feature Branch",
          turnId: "turn-9",
          durationMs: 25_000,
        });
        yield* dispatcher.notifySessionError({
          environmentId: ENV_ID,
          threadId: THREAD_ID,
          threadTitle: "Feature Branch",
          turnId: "turn-9",
          errorMessage: "Provider process crashed",
        });

        yield* dispatcher.drain;

        const barkRequests = mock.requests.filter((entry) => entry.path === "/bark/push");
        const webhookRequests = mock.requests.filter((entry) => entry.path === "/webhook");
        expect(barkRequests).toHaveLength(3);
        expect(webhookRequests).toHaveLength(3);

        expect(barkRequests.map((entry) => entry.json?.sound).toSorted()).toEqual([
          "alarm",
          "bell",
          "minuet",
        ]);
        for (const req of barkRequests) {
          expect(req.json?.url).toBe(`aihub-t3://threads/${ENV_ID}/${THREAD_ID}`);
        }
        for (const req of webhookRequests) {
          expect(req.headers["x-aihub-signature"]).toBeUndefined();
          expect(req.json?.url).toBe(`aihub-t3://threads/${ENV_ID}/${THREAD_ID}`);
        }
      }).pipe(Effect.scoped, Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});

describe("NotificationService event subscription", () => {
  it.live("subscribes to local V2 domain events with dedupe and minTurnDurationSec gating", () =>
    Effect.gen(function* () {
      const mock = yield* acquireMockPushServer;
      const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const shell = makeShell({ id: THREAD_ID, title: "Deploy Helper" });

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- NotificationService unit test drives synthetic domain events directly from a Queue.
      const mockThreads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: <K extends ProjectionRecordField>(
          _threadId: ThreadId,
          _fields: readonly K[],
        ) =>
          Effect.succeed({
            thread: shell,
            messages: [],
            nodes: [
              {
                id: NodeId.make("node-1"),
                threadId: THREAD_ID,
                runId: RunId.make("run-1"),
                parentNodeId: null,
                ordinal: 1,
                kind: "provider_turn",
                status: "running",
                createdAt: DateTime.makeUnsafe(NOW_ISO),
                updatedAt: DateTime.makeUnsafe(NOW_ISO),
              },
            ],
            runs: [],
            runAttempts: [],
            providerTurns: [],
            turnItems: [
              {
                id: "item-req-1" as never,
                nodeId: NodeId.make("node-1"),
                type: "approval_request",
                requestId: RuntimeRequestId.make("req-approval-1"),
                requestKind: "command",
                status: "pending",
                title: "Command Approval",
                prompt: "Allow rm -rf dist?",
                createdAt: DateTime.makeUnsafe(NOW_ISO),
              } as never,
            ],
            runtimeRequests: [],
            checkpoints: [],
            providerSessions: [],
            backgroundTasks: [],
          } as unknown as ProjectionRecords<K>),
        streamDomainEvents: Stream.fromQueue(eventQueue),
      });

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- NotificationService unit test supplies a deterministic environment ID.
      const mockEnvironment = Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(ENV_ID),
      });

      const infraLayer = Layer.mergeAll(mockThreads, mockEnvironment, NotificationStore.layer).pipe(
        Layer.provideMerge(SqlitePersistence.layerMemory),
      );

      const dispatcherLayer = NotificationDispatcher.layer.pipe(
        Layer.provideMerge(infraLayer),
        Layer.provide(FetchHttpClient.layer),
      );

      const serviceLayer = NotificationService.layer.pipe(Layer.provideMerge(dispatcherLayer));

      yield* Effect.gen(function* () {
        const store = yield* NotificationStore.NotificationStore;
        const service = yield* NotificationService.NotificationService;

        yield* store.updateConfig({
          enabled: true,
          barkEnabled: false,
          webhookEnabled: true,
          webhookUrl: mock.webhookUrl,
          webhookSecret: "service-hmac",
          notifyOnApproval: true,
          notifyOnCompletion: true,
          notifyOnError: true,
          minTurnDurationSec: 30,
        });

        const approvalEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("evt-1"),
          threadId: THREAD_ID,
          runId: RunId.make("run-1"),
          nodeId: NodeId.make("node-1"),
          occurredAt: DateTime.makeUnsafe(NOW_ISO),
          type: "runtime-request.updated",
          payload: {
            id: RuntimeRequestId.make("req-approval-1"),
            nodeId: NodeId.make("node-1"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: DateTime.makeUnsafe(NOW_ISO),
            resolvedAt: null,
          },
        };
        yield* service.handleEvent(approvalEvent);
        // Duplicate request id should be deduplicated.
        yield* service.handleEvent(approvalEvent);

        // Short run (10s < 30s) should NOT notify.
        yield* service.handleEvent({
          id: EventId.make("evt-2"),
          threadId: THREAD_ID,
          runId: RunId.make("run-short"),
          occurredAt: DateTime.makeUnsafe("2026-11-27T10:00:10.000Z"),
          type: "run.updated",
          payload: makeRun({
            id: RunId.make("run-short"),
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-11-27T10:00:00.000Z"),
            completedAt: DateTime.makeUnsafe("2026-11-27T10:00:10.000Z"),
          }),
        });

        // Cancelled run should NOT notify.
        yield* service.handleEvent({
          id: EventId.make("evt-3"),
          threadId: THREAD_ID,
          runId: RunId.make("run-cancelled"),
          occurredAt: DateTime.makeUnsafe("2026-11-27T10:02:00.000Z"),
          type: "run.updated",
          payload: makeRun({
            id: RunId.make("run-cancelled"),
            status: "cancelled",
            startedAt: DateTime.makeUnsafe("2026-11-27T10:00:00.000Z"),
            completedAt: DateTime.makeUnsafe("2026-11-27T10:02:00.000Z"),
          }),
        });

        // Long run (45s >= 30s) should notify.
        yield* service.handleEvent({
          id: EventId.make("evt-4"),
          threadId: THREAD_ID,
          runId: RunId.make("run-long"),
          occurredAt: DateTime.makeUnsafe("2026-11-27T10:00:45.000Z"),
          type: "run.updated",
          payload: makeRun({
            id: RunId.make("run-long"),
            status: "completed",
            startedAt: DateTime.makeUnsafe("2026-11-27T10:00:00.000Z"),
            completedAt: DateTime.makeUnsafe("2026-11-27T10:00:45.000Z"),
          }),
        });

        // Failed run dispatches session.error.
        yield* service.handleEvent({
          id: EventId.make("evt-5"),
          threadId: THREAD_ID,
          runId: RunId.make("run-fail"),
          occurredAt: DateTime.makeUnsafe("2026-11-27T10:03:00.000Z"),
          type: "run.updated",
          payload: makeRun({
            id: RunId.make("run-fail"),
            status: "failed",
          }),
        });

        yield* service.drain;

        expect(mock.requests).toHaveLength(3);
        expect(mock.requests.map((req) => req.json?.event)).toEqual([
          "approval.requested",
          "turn.completed",
          "session.error",
        ]);
        expect(mock.requests[0]?.json?.body).toContain("Allow rm -rf dist?");
        expect(mock.requests[1]?.json).toMatchObject({
          turn_id: "run-long",
          details: { duration_ms: 45_000, stop_reason: "completed" },
        });
      }).pipe(Effect.scoped, Effect.provide(serviceLayer));
    }).pipe(Effect.scoped),
  );
});

describe("notifications HTTP API", () => {
  const decodeConfig = Schema.decodeUnknownSync(NotificationConfig);
  const decodeTestResult = Schema.decodeUnknownSync(NotificationTestResult);

  it.live("enforces auth scopes and serves GET/PUT/POST config plus POST test", () =>
    Effect.gen(function* () {
      const mock = yield* acquireMockPushServer;
      const storeAndDispatcherLayer = NotificationDispatcher.layer.pipe(
        Layer.provideMerge(NotificationStore.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(FetchHttpClient.layer),
      );

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- HTTP route scope test injects read-only and read-write bearer sessions directly.
      const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
        authenticateHttpRequest: (request) => {
          const authHeader = request.headers.authorization;
          if (authHeader === "Bearer read-only") {
            return Effect.succeed({
              sessionId: AuthSessionId.make("sess-ro"),
              subject: "viewer",
              method: "bearer-access-token" as const,
              scopes: [AuthOrchestrationReadScope],
            });
          }
          if (authHeader === "Bearer read-write") {
            return Effect.succeed({
              sessionId: AuthSessionId.make("sess-rw"),
              subject: "admin",
              method: "bearer-access-token" as const,
              scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
            });
          }
          return Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError());
        },
      });

      yield* Effect.gen(function* () {
        yield* Layer.build(
          HttpRouter.serve(NotificationHttp.layer, {
            disableLogger: true,
            disableListenLog: true,
          }),
        );
        const server = yield* HttpServer.HttpServer;
        const address = server.address as NetAddress.InetAddress;
        const host = address._tag === "InetAddressV6" ? "[::1]" : "127.0.0.1";
        const baseUrl = `http://${host}:${address.port}`;

        const unauth = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_CONFIG_PATH}`),
        );
        expect(unauth.status).toBe(401);

        const readRes = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_CONFIG_PATH}`, {
            headers: { authorization: "Bearer read-only" },
          }),
        );
        expect(readRes.status).toBe(200);
        const initial = decodeConfig(yield* Effect.promise(() => readRes.json()));
        expect(initial.enabled).toBe(false);

        // Read-only cannot write config or trigger test.
        const forbiddenWrite = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_CONFIG_PATH}`, {
            method: "PUT",
            headers: {
              authorization: "Bearer read-only",
              "content-type": "application/json",
            },
            body: JSON.stringify({ enabled: true }),
          }),
        );
        expect(forbiddenWrite.status).toBe(403);

        const forbiddenTest = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_TEST_PATH}`, {
            method: "POST",
            headers: { authorization: "Bearer read-only" },
          }),
        );
        expect(forbiddenTest.status).toBe(403);

        // Write via PUT returns masked secrets.
        const putRes = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_CONFIG_PATH}`, {
            method: "PUT",
            headers: {
              authorization: "Bearer read-write",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              enabled: true,
              barkEnabled: true,
              barkServerUrl: mock.barkBaseUrl,
              barkDeviceKey: "http-bark-key",
              webhookEnabled: true,
              webhookUrl: mock.webhookUrl,
              webhookSecret: "http-webhook-secret",
            }),
          }),
        );
        expect(putRes.status).toBe(200);
        const updated = decodeConfig(yield* Effect.promise(() => putRes.json()));
        expect(updated.hasBarkDeviceKey).toBe(true);
        expect(updated.barkDeviceKeyMask).toBe(MASKED_NOTIFICATION_SECRET_PLACEHOLDER);
        expect(updated.hasWebhookSecret).toBe(true);

        // POST alias works cleanly as well and validates bad URLs.
        const badPostRes = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_CONFIG_PATH}`, {
            method: "POST",
            headers: {
              authorization: "Bearer read-write",
              "content-type": "application/json",
            },
            body: JSON.stringify({ barkServerUrl: "notaurl" }),
          }),
        );
        expect(badPostRes.status).toBe(400);

        const testRes = yield* Effect.promise(() =>
          fetch(`${baseUrl}${NotificationHttp.NOTIFICATIONS_TEST_PATH}`, {
            method: "POST",
            headers: { authorization: "Bearer read-write" },
          }),
        );
        expect(testRes.status).toBe(200);
        const testBody = decodeTestResult(yield* Effect.promise(() => testRes.json()));
        expect(testBody.ok).toBe(true);
        expect(testBody.deliveredChannels).toEqual(["bark", "webhook"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeHttpServer.layerTest,
            NodeServices.layer,
            authLayer,
            storeAndDispatcherLayer,
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );
});
