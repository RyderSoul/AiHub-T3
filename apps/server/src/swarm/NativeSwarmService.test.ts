import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { NativeSwarmSnapshot } from "@t3tools/contracts/swarm";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import * as SwarmHttp from "./http.ts";
import * as NativeSwarmService from "./NativeSwarmService.ts";
import * as SwarmBoardStore from "./SwarmBoardStore.ts";
import * as SwarmService from "./SwarmService.ts";

const INSTANCE_ID = ProviderInstanceId.make("antigravity");
const COORD_THREAD_ID = ThreadId.make("thread-native-coord");
const WORKER_A_THREAD_ID = ThreadId.make("thread-native-worker-a");
const WORKER_B_THREAD_ID = ThreadId.make("thread-native-worker-b");
const NESTED_HELPER_THREAD_ID = ThreadId.make("thread-native-helper");
const UNKNOWN_THREAD_ID = ThreadId.make("thread-native-missing");

const ROOT_SESSION_OLD = "11111111-1111-4000-8000-111111111111";
const ROOT_SESSION_NEW = "22222222-2222-4000-8000-222222222222";
const CHILD_CONV_A = "aaaa1111-1111-4000-8000-111111111111";

const decodeNativeSnapshotOrNull = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NullOr(NativeSwarmSnapshot)),
);

const EPOCH = DateTime.makeUnsafe("2026-12-01T04:00:00.000Z");

class MockThreadNotFoundError extends Schema.TaggedError<MockThreadNotFoundError>()(
  "MockThreadNotFoundError",
  { threadId: ThreadId },
) {}

const writeSwarmFiles = Effect.fn("writeSwarmFiles")(function* (input: {
  readonly profile: string;
  readonly rootSessionId: string;
  readonly swarmId: string;
  readonly title: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const swarmDir = path.join(
    input.profile,
    "antigravity-acp",
    "brain",
    input.rootSessionId,
    ".system_generated",
    "swarm",
  );
  yield* fs.makeDirectory(swarmDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(swarmDir, "swarm.json"),
    JSON.stringify({
      swarm_id: input.swarmId,
      backend: "antigravity",
      created_at: "2026-12-01T04:00:00.000Z",
    }),
  );
  yield* fs.writeFileString(
    path.join(swarmDir, "plan.json"),
    JSON.stringify({
      goal: { title: input.title, line: "Coordinate workers" },
      tasks: {
        alpha: "Build reader",
        beta: "Write tests",
      },
      threads: [{ id: "t-1", title: "Core", goal: "Ship backend", tasks: ["alpha", "beta"] }],
    }),
  );
  yield* fs.writeFileString(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: input.title,
      members: {
        coordinator: {
          conversation_id: input.rootSessionId,
          role: "coordinator",
          wake_mode: "mentions",
        },
        alpha: {
          conversation_id: CHILD_CONV_A,
          role: "worker",
          applied_model: "gemini-2.5-pro",
          workspace_mode: "share",
        },
        beta: {
          role: "worker",
          wake_mode: "mentions",
        },
      },
    }),
  );
  yield* fs.writeFileString(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({
        seq: 1,
        agent: "coordinator",
        text: "@alpha @beta begin",
        time: "2026-12-01 12:00:00",
        kind: "brief",
      }),
      JSON.stringify({
        seq: 2,
        agent: "beta",
        text: "Tests ready",
        time: "2026-12-01 12:01:00",
      }),
    ].join("\n") + "\n",
  );
});

const makeThreadRecordsMap = (input: {
  readonly activeProviderThreadId: string | null;
  readonly includeSwarmSessionOnNew?: boolean;
}) => {
  const newSession =
    input.includeSwarmSessionOnNew === false
      ? "33333333-3333-4000-8000-333333333333"
      : ROOT_SESSION_NEW;
  return new Map<ThreadId, Record<string, unknown>>([
    [
      COORD_THREAD_ID,
      {
        thread: {
          id: COORD_THREAD_ID,
          creationSource: "web",
          activeProviderThreadId: input.activeProviderThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: COORD_THREAD_ID,
          },
          deletedAt: null,
        },
        providerThreads: [
          {
            id: "pt-codex",
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            appThreadId: COORD_THREAD_ID,
            ownerNodeId: null,
            nativeThreadRef: { driver: "codex", nativeId: "codex-session", strength: "strong" },
            lastRunOrdinal: 1,
            updatedAt: EPOCH,
          },
          {
            id: "pt-agy-old",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: INSTANCE_ID,
            appThreadId: COORD_THREAD_ID,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: "antigravity",
              nativeId: ROOT_SESSION_OLD,
              strength: "strong",
            },
            lastRunOrdinal: 2,
            updatedAt: EPOCH,
          },
          {
            id: "pt-agy-new",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: INSTANCE_ID,
            appThreadId: COORD_THREAD_ID,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: "antigravity",
              nativeId: newSession,
              strength: "strong",
            },
            lastRunOrdinal: 3,
            updatedAt: DateTime.makeUnsafe("2026-12-01T04:05:00.000Z"),
          },
          {
            // Child providerThread returned in parent projection must not be picked as coordinator rootSessionId.
            id: "pt-child-a",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: INSTANCE_ID,
            appThreadId: WORKER_A_THREAD_ID,
            ownerNodeId: "node-alpha",
            nativeThreadRef: {
              driver: "antigravity",
              nativeId: CHILD_CONV_A,
              strength: "strong",
            },
            lastRunOrdinal: 1,
            updatedAt: DateTime.makeUnsafe("2026-12-01T04:06:00.000Z"),
          },
        ],
        runs: [
          {
            id: "run-1",
            ordinal: 1,
            providerInstanceId: INSTANCE_ID,
            providerThreadId: "pt-agy-old",
            activeAttemptId: "attempt-1",
          },
          {
            id: "run-2",
            ordinal: 2,
            providerInstanceId: INSTANCE_ID,
            providerThreadId: "pt-agy-new",
            activeAttemptId: "attempt-2",
          },
        ],
        attempts: [
          {
            id: "attempt-1",
            runId: "run-1",
            attemptOrdinal: 1,
            providerInstanceId: INSTANCE_ID,
            providerThreadId: "pt-agy-old",
            nativeThreadId: ROOT_SESSION_OLD,
          },
          {
            id: "attempt-2",
            runId: "run-2",
            attemptOrdinal: 1,
            providerInstanceId: INSTANCE_ID,
            providerThreadId: "pt-agy-new",
            nativeThreadId: newSession,
          },
        ],
        subagents: [
          {
            id: "subagent-alpha",
            threadId: COORD_THREAD_ID,
            origin: "provider_native",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: INSTANCE_ID,
            providerThreadId: null,
            childThreadId: WORKER_A_THREAD_ID,
            title: "@alpha",
            status: "running",
            updatedAt: EPOCH,
          },
          {
            id: "subagent-beta",
            threadId: COORD_THREAD_ID,
            origin: "provider_native",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: INSTANCE_ID,
            providerThreadId: null,
            childThreadId: WORKER_B_THREAD_ID,
            title: "Swarm Worker (beta)",
            status: "waiting",
            updatedAt: EPOCH,
          },
        ],
      },
    ],
    [
      WORKER_A_THREAD_ID,
      {
        thread: {
          id: WORKER_A_THREAD_ID,
          creationSource: "provider",
          activeProviderThreadId: "pt-child-a-own",
          lineage: {
            parentThreadId: COORD_THREAD_ID,
            relationshipToParent: "subagent",
            rootThreadId: COORD_THREAD_ID,
          },
          deletedAt: null,
        },
        providerThreads: [
          {
            id: "pt-child-a-own",
            driver: ProviderDriverKind.make("antigravity"),
            providerInstanceId: INSTANCE_ID,
            appThreadId: WORKER_A_THREAD_ID,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: "antigravity",
              nativeId: CHILD_CONV_A,
              strength: "strong",
            },
            updatedAt: EPOCH,
          },
        ],
      },
    ],
    [
      WORKER_B_THREAD_ID,
      {
        thread: {
          id: WORKER_B_THREAD_ID,
          creationSource: "provider",
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: COORD_THREAD_ID,
            relationshipToParent: "subagent",
            rootThreadId: COORD_THREAD_ID,
          },
          deletedAt: null,
        },
        providerThreads: [],
      },
    ],
    [
      NESTED_HELPER_THREAD_ID,
      {
        thread: {
          id: NESTED_HELPER_THREAD_ID,
          creationSource: "provider",
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: WORKER_A_THREAD_ID,
            relationshipToParent: "subagent",
            rootThreadId: COORD_THREAD_ID,
          },
          deletedAt: null,
        },
        providerThreads: [],
      },
    ],
  ]);
};

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(process.cwd(), { prefix: "native-swarm-service-" }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
)("NativeSwarmService", (it) => {
  it.effect(
    "resolves coordinator and child threads, maps conversation/role childThreadIds, and prefers active/newest sessions",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, INSTANCE_ID);
        yield* writeSwarmFiles({
          profile,
          rootSessionId: ROOT_SESSION_OLD,
          swarmId: "swarm-old",
          title: "Old Swarm",
        });
        yield* writeSwarmFiles({
          profile,
          rootSessionId: ROOT_SESSION_NEW,
          swarmId: "swarm-new",
          title: "Active Swarm",
        });

        const recordsMap = makeThreadRecordsMap({ activeProviderThreadId: "pt-agy-new" });
        const serviceLayer = NativeSwarmService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) => {
                const found = recordsMap.get(threadId);
                return found === undefined
                  ? Effect.fail(new MockThreadNotFoundError({ threadId }) as never)
                  : Effect.succeed(found as never);
              },
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* NativeSwarmService.NativeSwarmService;

          // Coordinator thread picks the active/newest session.
          const fromCoord = yield* service.getByThread(COORD_THREAD_ID);
          expect(fromCoord?.swarmId).toBe("swarm-new");
          expect(fromCoord?.coordinatorThreadId).toBe(COORD_THREAD_ID);
          expect(fromCoord?.members.find((m) => m.name === "alpha")?.childThreadId).toBe(
            WORKER_A_THREAD_ID,
          );
          expect(fromCoord?.members.find((m) => m.name === "beta")?.childThreadId).toBe(
            WORKER_B_THREAD_ID,
          );

          // Worker child thread walks up to coordinator swarm.
          const fromWorker = yield* service.getByThread(WORKER_B_THREAD_ID);
          expect(fromWorker).toEqual(fromCoord);

          // Nested helper subagent walks up all provider_native subagent ancestors to coordinator.
          const fromNested = yield* service.getByThread(NESTED_HELPER_THREAD_ID);
          expect(fromNested).toEqual(fromCoord);

          // Missing thread returns null cleanly instead of failing.
          expect(yield* service.getByThread(UNKNOWN_THREAD_ID)).toBeNull();
        }).pipe(Effect.provide(serviceLayer));

        // If newest session has no swarm directory on disk, falls back to older run/attempt session.
        const fallbackRecordsMap = makeThreadRecordsMap({
          activeProviderThreadId: "pt-agy-new",
          includeSwarmSessionOnNew: false,
        });
        const fallbackLayer = NativeSwarmService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) => {
                const found = fallbackRecordsMap.get(threadId);
                return found === undefined
                  ? Effect.fail(new MockThreadNotFoundError({ threadId }) as never)
                  : Effect.succeed(found as never);
              },
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* NativeSwarmService.NativeSwarmService;
          const fallback = yield* service.getByThread(COORD_THREAD_ID);
          expect(fallback?.swarmId).toBe("swarm-old");
        }).pipe(Effect.provide(fallbackLayer));
      }),
  );

  it.effect(
    "serves GET /api/swarm/native/by-thread/:threadId with auth scope enforcement and null fallback",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const { profile } = yield* resolveAntigravityInstanceDirectories(stateDir, INSTANCE_ID);
        yield* writeSwarmFiles({
          profile,
          rootSessionId: ROOT_SESSION_NEW,
          swarmId: "swarm-http",
          title: "HTTP Native Swarm",
        });

        const recordsMap = makeThreadRecordsMap({ activeProviderThreadId: "pt-agy-new" });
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
            if (authHeader === "Bearer operate-only") {
              return Effect.succeed({
                sessionId: AuthSessionId.make("sess-op"),
                subject: "operator",
                method: "bearer-access-token" as const,
                scopes: [AuthOrchestrationOperateScope],
              });
            }
            return Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError());
          },
        });

        const nativeLayer = NativeSwarmService.layer.pipe(
          Layer.provide(
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: (threadId) => {
                const found = recordsMap.get(threadId);
                return found === undefined
                  ? Effect.fail(new MockThreadNotFoundError({ threadId }) as never)
                  : Effect.succeed(found as never);
              },
            }),
          ),
        );

        yield* Effect.gen(function* () {
          yield* Layer.build(
            HttpRouter.serve(SwarmHttp.layer, {
              disableLogger: true,
              disableListenLog: true,
            }),
          );
          const httpClient = yield* HttpClient.HttpClient;

          const unauth = yield* httpClient.get(`/api/swarm/native/by-thread/${COORD_THREAD_ID}`);
          expect(unauth.status).toBe(401);

          const forbidden = yield* httpClient.get(
            `/api/swarm/native/by-thread/${COORD_THREAD_ID}`,
            { headers: { authorization: "Bearer operate-only" } },
          );
          expect(forbidden.status).toBe(403);

          const fromCoordRes = yield* httpClient.get(
            `/api/swarm/native/by-thread/${COORD_THREAD_ID}`,
            { headers: { authorization: "Bearer read-only" } },
          );
          expect(fromCoordRes.status).toBe(200);
          const fromCoord = decodeNativeSnapshotOrNull(yield* fromCoordRes.json);
          expect(fromCoord?.swarmId).toBe("swarm-http");
          expect(fromCoord?.title).toBe("HTTP Native Swarm");
          expect(fromCoord?.members.map((m) => m.name)).toEqual(["coordinator", "alpha", "beta"]);

          const fromWorkerRes = yield* httpClient.get(
            `/api/swarm/native/by-thread/${WORKER_A_THREAD_ID}`,
            { headers: { authorization: "Bearer read-only" } },
          );
          expect(fromWorkerRes.status).toBe(200);
          expect(decodeNativeSnapshotOrNull(yield* fromWorkerRes.json)).toStrictEqual(fromCoord);

          const missingRes = yield* httpClient.get(
            `/api/swarm/native/by-thread/${UNKNOWN_THREAD_ID}`,
            { headers: { authorization: "Bearer read-only" } },
          );
          expect(missingRes.status).toBe(200);
          expect(decodeNativeSnapshotOrNull(yield* missingRes.json)).toBeNull();
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              authLayer,
              nativeLayer,
              Layer.mock(SwarmService.SwarmService)({}),
              Layer.mock(SwarmBoardStore.SwarmBoardStore)({}),
            ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
          ),
        );

        // When NativeSwarmService is absent from the layer, the route returns 200 null cleanly.
        yield* Effect.gen(function* () {
          yield* Layer.build(
            HttpRouter.serve(SwarmHttp.layer, {
              disableLogger: true,
              disableListenLog: true,
            }),
          );
          const httpClient = yield* HttpClient.HttpClient;
          const noServiceRes = yield* httpClient.get(
            `/api/swarm/native/by-thread/${COORD_THREAD_ID}`,
            { headers: { authorization: "Bearer read-only" } },
          );
          expect(noServiceRes.status).toBe(200);
          expect(decodeNativeSnapshotOrNull(yield* noServiceRes.json)).toBeNull();
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              NodeHttpServer.layerTest,
              authLayer,
              Layer.mock(SwarmService.SwarmService)({}),
              Layer.mock(SwarmBoardStore.SwarmBoardStore)({}),
            ),
          ),
        );
      }),
  );
});
