import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  EnvironmentId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { SwarmBoardMessage, SwarmSession, SwarmSnapshot } from "@t3tools/contracts/swarm";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { hardPurgeThreadRows } from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SwarmHttp from "./http.ts";
import * as SwarmBoardStore from "./SwarmBoardStore.ts";
import * as SwarmService from "./SwarmService.ts";

const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(SwarmSession));
const decodeMessage = Schema.decodeUnknownSync(Schema.toCodecJson(SwarmBoardMessage));
const decodeSnapshotOrNull = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NullOr(SwarmSnapshot)),
);

const ENV_ID = EnvironmentId.make("environment-local");
const PROJECT_ID = ProjectId.make("project-swarm");
const COORD_THREAD_ID = ThreadId.make("thread-coord-1");
const CHILD_THREAD_1 = ThreadId.make("thread-worker-codex");
const CHILD_THREAD_2 = ThreadId.make("thread-worker-claude");
const CHILD_THREAD_3 = ThreadId.make("thread-worker-gemini-apikey");
const CHILD_THREAD_4 = ThreadId.make("thread-worker-gemini-personal");
const CHILD_THREAD_5 = ThreadId.make("thread-worker-gemini-inherited");

const storeAndServiceLayer = SwarmService.layer.pipe(
  Layer.provideMerge(SwarmBoardStore.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layer),
);

function makeThreadShell(input: {
  readonly id: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly worktreePath?: string | null;
}) {
  const epoch = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  return {
    id: input.id,
    projectId: PROJECT_ID,
    title: `Thread ${input.id}`,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: input.worktreePath ?? null,
    createdBy: "user" as const,
    creationSource: "web" as const,
    activeProviderThreadId: null,
    lineage: { rootThreadId: input.id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: null,
    activeRunId: RunId.make("run:swarm-test"),
    status: "running" as const,
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: epoch,
    updatedAt: epoch,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeProvider(input: {
  readonly id: string;
  readonly driver: "codex" | "claudeAgent" | "antigravity";
  readonly model: string;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.id),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.id,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    supportsConversationRollback: true,
  };
}

describe("Cross-Model Swarm backend", () => {
  it.effect(
    "persists sessions, upserts members, tracks incremental board messages, and syncs live subagent rows",
    () =>
      Effect.gen(function* () {
        const swarm = yield* SwarmService.SwarmService;
        const sql = yield* SqlClient.SqlClient;

        const session = yield* swarm.ensureSessionForThread({
          projectId: PROJECT_ID,
          coordinatorThreadId: COORD_THREAD_ID,
          title: "Verify Cross-Model Swarm",
          goal: "Ship clean-room orchestration",
        });
        expect(session.status).toBe("active");

        // Re-calling ensureSessionForThread with no new goal reuses the active session cleanly.
        const reEnsured = yield* swarm.ensureSessionForThread({
          coordinatorThreadId: COORD_THREAD_ID,
        });
        expect(reEnsured.id).toBe(session.id);
        expect(reEnsured.goal).toBe("Ship clean-room orchestration");

        const taskId = NodeId.make("node-worker-1");
        yield* swarm.addOrUpdateMember({
          swarmId: session.id,
          roleName: "reviewer",
          taskId,
          childThreadId: CHILD_THREAD_1,
          providerDriver: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSlug: "gpt-5.4",
          isolationMode: "worktree",
          status: "working",
        });

        const msg1 = yield* swarm.postMessage(session.id, {
          authorRole: "coordinator",
          authorThreadId: COORD_THREAD_ID,
          kind: "plan",
          targetRole: "reviewer",
          body: "Inspect SQLite schema and HTTP auth.",
        });
        const msg2 = yield* swarm.postMessage(session.id, {
          authorRole: "reviewer",
          authorThreadId: CHILD_THREAD_1,
          kind: "finding",
          targetRole: "coordinator",
          body: "All routes check AuthOrchestrationOperateScope.",
        });
        expect(msg1.seq).toBe(1);
        expect(msg2.seq).toBe(2);

        const incremental = yield* swarm.readBoard(session.id, { afterSeq: 1 });
        expect(incremental?.messages.map((entry) => entry.seq)).toEqual([2]);

        // Insert live subagent & child thread worktree rows and verify syncLiveMembers updates member state.
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${CHILD_THREAD_1}, ${PROJECT_ID}, 'Worker', 'codex', 'full-access', 'default',
          NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:02:00.000Z', NULL, NULL,
          ${JSON.stringify({ id: CHILD_THREAD_1, worktreePath: "/tmp/wt/reviewer-codex" })}
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
          child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json
        ) VALUES (
          ${taskId}, ${COORD_THREAD_ID}, NULL, ${taskId}, 'codex', NULL,
          ${CHILD_THREAD_1}, 'app', 'completed', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:03:00.000Z', '2026-01-01T00:03:00.000Z',
          ${JSON.stringify({ result: "Verified routes cleanly." })}
        )
      `;

        const synced = yield* swarm.getByThread(COORD_THREAD_ID);
        expect(synced?.members[0]).toMatchObject({
          roleName: "reviewer",
          status: "done",
          worktreePath: "/tmp/wt/reviewer-codex",
          summary: "Verified routes cleanly.",
        });

        const byMember = yield* swarm.findByMemberThread(CHILD_THREAD_1);
        expect(byMember?.session.id).toBe(session.id);

        const completed = yield* swarm.updateStatus(session.id, "completed");
        expect(completed?.status).toBe("completed");
        expect((yield* swarm.listByProject(PROJECT_ID)).length).toBe(1);
      }).pipe(Effect.provide(storeAndServiceLayer)),
  );

  it.effect("enforces auth scopes and supports full HTTP /api/swarm/* round-trip", () =>
    Effect.gen(function* () {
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
          if (authHeader === "Bearer read-operate") {
            return Effect.succeed({
              sessionId: AuthSessionId.make("sess-rw"),
              subject: "operator",
              method: "bearer-access-token" as const,
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            });
          }
          return Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError());
        },
      });

      yield* Effect.gen(function* () {
        yield* Layer.build(
          HttpRouter.serve(SwarmHttp.layer, {
            disableLogger: true,
            disableListenLog: true,
          }),
        );
        const httpClient = yield* HttpClient.HttpClient;

        const unauth = yield* httpClient.get(`/api/swarm/by-thread/${COORD_THREAD_ID}`);
        expect(unauth.status).toBe(401);

        const initialRead = yield* httpClient.get(`/api/swarm/by-thread/${COORD_THREAD_ID}`, {
          headers: { authorization: "Bearer read-only" },
        });
        expect(initialRead.status).toBe(200);
        expect(decodeSnapshotOrNull(yield* initialRead.json)).toBeNull();

        const forbiddenCreate = yield* httpClient.post("/api/swarm/sessions", {
          headers: { authorization: "Bearer read-only" },
          body: HttpBody.jsonUnsafe({
            projectId: PROJECT_ID,
            coordinatorThreadId: COORD_THREAD_ID,
            goal: "HTTP test",
          }),
        });
        expect(forbiddenCreate.status).toBe(403);

        const createdRes = yield* httpClient.post("/api/swarm/sessions", {
          headers: { authorization: "Bearer read-operate" },
          body: HttpBody.jsonUnsafe({
            projectId: PROJECT_ID,
            coordinatorThreadId: COORD_THREAD_ID,
            title: "HTTP Swarm",
            goal: "Coordinate over HTTP",
          }),
        });
        expect(createdRes.status).toBe(200);
        const createdSession = decodeSession(yield* createdRes.json);
        expect(createdSession.title).toBe("HTTP Swarm");

        const msgRes = yield* httpClient.post(`/api/swarm/${createdSession.id}/messages`, {
          headers: { authorization: "Bearer read-operate" },
          body: HttpBody.jsonUnsafe({
            authorRole: "user",
            kind: "note",
            targetRole: "verifier",
            body: "Prioritize regression tests.",
          }),
        });
        expect(msgRes.status).toBe(200);
        const postedMsg = decodeMessage(yield* msgRes.json);
        expect(postedMsg.seq).toBe(1);
        expect(postedMsg.targetRole).toBe("verifier");

        const patchRes = yield* httpClient.patch(`/api/swarm/${createdSession.id}/status`, {
          headers: { authorization: "Bearer read-operate" },
          body: HttpBody.jsonUnsafe({ status: "completed" }),
        });
        expect(patchRes.status).toBe(200);
        const patchedSession = decodeSession(yield* patchRes.json);
        expect(patchedSession.status).toBe("completed");

        const fullSnapRes = yield* httpClient.get(`/api/swarm/by-thread/${COORD_THREAD_ID}`, {
          headers: { authorization: "Bearer read-only" },
        });
        expect(fullSnapRes.status).toBe(200);
        const snapshot = decodeSnapshotOrNull(yield* fullSnapRes.json);
        expect(snapshot?.session.status).toBe("completed");
        expect(snapshot?.messages).toHaveLength(1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeHttpServer.layerTest,
            NodeServices.layer,
            authLayer,
            storeAndServiceLayer,
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "allows default oauth-personal Antigravity workers while blocking capped allowPersonalOAuthFanout=false workers",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const delegatedCalls: Array<{
            readonly task: string;
            readonly isolation: string | undefined;
            readonly instanceId: ProviderInstanceId;
            readonly model: string | null;
          }> = [];
          let workerIndex = 0;

          const mockClient = McpSchema.McpServerClient.of({
            clientId: 1,
            clientCapabilities: {},
            clientInfo: { name: "t3-internal-test", version: "1.0.0" },
            protocolVersion: "2025-06-18",
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "t3-internal-test", version: "1.0.0" },
            },
            getClient: Effect.die("unused"),
          });

          const coordInvocation: McpInvocationContext.McpInvocationScope = {
            environmentId: ENV_ID,
            requestNamespace: "coord-ns",
            thread: {
              threadId: COORD_THREAD_ID,
              providerSessionId: "coord-session",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
          };

          const personalInvocation: McpInvocationContext.McpInvocationScope = {
            ...coordInvocation,
            thread: {
              threadId: ThreadId.make("thread-personal-coord"),
              providerSessionId: "personal-session",
              providerInstanceId: ProviderInstanceId.make("antigravity"),
            },
          };

          const cappedInvocation: McpInvocationContext.McpInvocationScope = {
            ...coordInvocation,
            thread: {
              threadId: ThreadId.make("thread-capped-coord"),
              providerSessionId: "capped-session",
              providerInstanceId: ProviderInstanceId.make("antigravity-capped"),
            },
          };

          const shells = new Map<ThreadId, ReturnType<typeof makeThreadShell>>([
            [
              COORD_THREAD_ID,
              makeThreadShell({
                id: COORD_THREAD_ID,
                instanceId: ProviderInstanceId.make("codex"),
              }),
            ],
            [
              ThreadId.make("thread-personal-coord"),
              makeThreadShell({
                id: ThreadId.make("thread-personal-coord"),
                instanceId: ProviderInstanceId.make("antigravity"),
              }),
            ],
            [
              ThreadId.make("thread-capped-coord"),
              makeThreadShell({
                id: ThreadId.make("thread-capped-coord"),
                instanceId: ProviderInstanceId.make("antigravity-capped"),
              }),
            ],
            [
              CHILD_THREAD_1,
              makeThreadShell({
                id: CHILD_THREAD_1,
                instanceId: ProviderInstanceId.make("codex"),
                worktreePath: "/repo/.worktrees/swarm-codex",
              }),
            ],
            [
              CHILD_THREAD_2,
              makeThreadShell({
                id: CHILD_THREAD_2,
                instanceId: ProviderInstanceId.make("claude"),
                worktreePath: "/repo/.worktrees/swarm-claude",
              }),
            ],
            [
              CHILD_THREAD_3,
              makeThreadShell({
                id: CHILD_THREAD_3,
                instanceId: ProviderInstanceId.make("antigravity-api"),
                worktreePath: "/repo/.worktrees/swarm-gemini",
              }),
            ],
            [
              CHILD_THREAD_4,
              makeThreadShell({
                id: CHILD_THREAD_4,
                instanceId: ProviderInstanceId.make("antigravity"),
                worktreePath: "/repo/.worktrees/swarm-gemini-personal",
              }),
            ],
            [
              CHILD_THREAD_5,
              makeThreadShell({
                id: CHILD_THREAD_5,
                instanceId: ProviderInstanceId.make("antigravity"),
                worktreePath: "/repo/.worktrees/swarm-gemini-inherited",
              }),
            ],
          ]);

          const mockLayer = Layer.mergeAll(
            storeAndServiceLayer,
            ServerSettings.layerTest({
              providerInstances: {
                codex: { driver: "codex", enabled: true, config: {} },
                claude: { driver: "claudeAgent", enabled: true, config: {} },
                antigravity: {
                  driver: "antigravity",
                  enabled: true,
                  config: { authMethod: "oauth-personal" },
                },
                "antigravity-api": {
                  driver: "antigravity",
                  enabled: true,
                  config: { authMethod: "gemini-api-key" },
                },
                "antigravity-capped": {
                  driver: "antigravity",
                  enabled: true,
                  config: { authMethod: "oauth-personal", allowPersonalOAuthFanout: false },
                },
              },
            } as never),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                makeProvider({ id: "codex", driver: "codex", model: "gpt-5.4" }),
                makeProvider({ id: "claude", driver: "claudeAgent", model: "claude-sonnet-4-5" }),
                makeProvider({ id: "antigravity", driver: "antigravity", model: "gemini-3-pro" }),
                makeProvider({
                  id: "antigravity-api",
                  driver: "antigravity",
                  model: "gemini-3-pro",
                }),
                makeProvider({
                  id: "antigravity-capped",
                  driver: "antigravity",
                  model: "gemini-3-pro",
                }),
              ]),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) => Effect.succeed(shells.get(threadId) ?? null),
            }),
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
              delegateTask: (_scope, input) =>
                Effect.sync(() => {
                  workerIndex += 1;
                  const childIds = [
                    CHILD_THREAD_1,
                    CHILD_THREAD_2,
                    CHILD_THREAD_3,
                    CHILD_THREAD_4,
                    CHILD_THREAD_5,
                  ] as const;
                  const childThreadId = childIds[workerIndex - 1] ?? CHILD_THREAD_1;
                  const instanceId =
                    input.target?.providerInstanceId ?? ProviderInstanceId.make("antigravity");
                  const model = input.target?.model ?? null;
                  delegatedCalls.push({
                    task: input.task,
                    isolation: input.isolation,
                    instanceId,
                    model,
                  });
                  return {
                    taskId: NodeId.make(`node-${workerIndex}`),
                    childThreadId,
                    childRunId: RunId.make(`run-${workerIndex}`),
                    childNodeId: NodeId.make(`node-${workerIndex}`),
                    status: "running" as const,
                    workState: "working" as const,
                    hasPendingChildRuns: false,
                    latestTerminalRunId: null,
                    latestTerminalStatus: null,
                    latestTerminalSummary: null,
                    latestTerminalResultContextTransferId: null,
                    providerInstanceId: instanceId,
                    model,
                    summary: "Started worker",
                    resultContextTransferId: null,
                    hasPendingQuestion: false,
                    pendingApproval: null,
                    waitTimedOut: false,
                  };
                }),
            }),
          );

          const mcpLayer = McpHttpServer.layerSwarmToolkitRegistration.pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(mockLayer),
          );

          yield* Effect.gen(function* () {
            const mcpServer = yield* McpServer.McpServer;

            const call = (
              scope: McpInvocationContext.McpInvocationScope,
              name: string,
              args: Record<string, unknown>,
            ) =>
              mcpServer
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                  Effect.provideService(McpSchema.McpServerClient, mockClient),
                );

            // 1. Targeting capped oauth-personal (allowPersonalOAuthFanout: false) explicitly must fail before delegateTask is called.
            const blockedExplicit = yield* call(coordInvocation, "swarm_spawn_worker", {
              roleName: "blocked-personal",
              task: "Should fail",
              target: { providerInstanceId: "antigravity-capped" },
            });
            expect(blockedExplicit.isError).toBe(true);
            expect(JSON.stringify(blockedExplicit)).toContain("oauth-personal");
            expect(JSON.stringify(blockedExplicit)).toContain("quota-preservation setting");
            expect(JSON.stringify(blockedExplicit)).toContain(
              "Allow personal OAuth multi-agent fan-out",
            );
            expect(delegatedCalls).toHaveLength(0);

            // 2. Inheriting capped oauth-personal when target is omitted must also fail safely.
            const blockedInherited = yield* call(cappedInvocation, "swarm_spawn_worker", {
              roleName: "blocked-inherited",
              task: "Should fail",
            });
            expect(blockedInherited.isError).toBe(true);
            expect(JSON.stringify(blockedInherited)).toContain("oauth-personal");
            expect(delegatedCalls).toHaveLength(0);

            // 3. Codex, Claude, API-key Antigravity, and default oauth-personal Antigravity succeed.
            const codexSpawn = yield* call(coordInvocation, "swarm_spawn_worker", {
              roleName: "codex-impl",
              task: "Implement migration 121.",
              target: { providerInstanceId: "codex", model: "gpt-5.4" },
            });
            expect(codexSpawn.isError).toBe(false);

            const claudeSpawn = yield* call(coordInvocation, "swarm_spawn_worker", {
              roleName: "claude-review",
              task: "Review security invariants.",
              target: { providerInstanceId: "claude", model: "claude-sonnet-4-5" },
            });
            expect(claudeSpawn.isError).toBe(false);

            const geminiSpawn = yield* call(coordInvocation, "swarm_spawn_worker", {
              roleName: "gemini-verify",
              task: "Verify end-to-end assertions.",
              target: { providerInstanceId: "antigravity-api", model: "gemini-3-pro" },
            });
            expect(geminiSpawn.isError).toBe(false);

            const defaultPersonalSpawn = yield* call(coordInvocation, "swarm_spawn_worker", {
              roleName: "gemini-personal-default",
              task: "Run default oauth-personal worker.",
              target: { providerInstanceId: "antigravity", model: "gemini-3-pro" },
            });
            expect(defaultPersonalSpawn.isError).toBe(false);

            expect(delegatedCalls).toHaveLength(4);
            expect(delegatedCalls.every((entry) => entry.isolation === "worktree")).toBe(true);
            expect(delegatedCalls[0]?.task).toContain("[Swarm Worker Instructions]");
            expect(delegatedCalls[0]?.task).toContain("roleName: codex-impl");

            // 4. Child worker thread auto-resolves its swarm without specifying swarmId.
            const childInvocation: McpInvocationContext.McpInvocationScope = {
              ...coordInvocation,
              thread: {
                threadId: CHILD_THREAD_2,
                providerSessionId: "claude-child",
                providerInstanceId: ProviderInstanceId.make("claude"),
              },
            };
            const posted = yield* call(childInvocation, "swarm_board_post", {
              kind: "finding",
              targetRole: "coordinator",
              body: "Default oauth-personal workers dispatched alongside Codex and Claude.",
            });
            expect(posted.isError).toBe(false);

            const board = yield* call(childInvocation, "swarm_board_read", {});
            expect(board.isError).toBe(false);
            const snap = board.structuredContent as SwarmSnapshot;
            expect(snap.members).toHaveLength(4);
            expect(snap.members.map((m) => m.worktreePath)).toEqual([
              "/repo/.worktrees/swarm-codex",
              "/repo/.worktrees/swarm-claude",
              "/repo/.worktrees/swarm-gemini",
              "/repo/.worktrees/swarm-gemini-personal",
            ]);
            expect(snap.members[2]?.authMethod).toBe("gemini-api-key");
            expect(snap.members[3]?.authMethod).toBe("oauth-personal");
            expect(snap.messages).toHaveLength(1);
            expect(snap.messages[0]?.authorRole).toBe("claude-review");

            // 5. Inheriting default oauth-personal when target is omitted also succeeds.
            const inheritedPersonalSpawn = yield* call(personalInvocation, "swarm_spawn_worker", {
              roleName: "gemini-personal-inherited",
              task: "Run inherited default oauth-personal worker.",
            });
            expect(inheritedPersonalSpawn.isError).toBe(false);
            expect(delegatedCalls).toHaveLength(5);

            const personalBoard = yield* call(personalInvocation, "swarm_board_read", {});
            expect(personalBoard.isError).toBe(false);
            const personalSnap = personalBoard.structuredContent as SwarmSnapshot;
            expect(personalSnap.members).toHaveLength(1);
            expect(personalSnap.members[0]?.roleName).toBe("gemini-personal-inherited");
            expect(personalSnap.members[0]?.authMethod).toBe("oauth-personal");
            expect(personalSnap.members[0]?.worktreePath).toBe(
              "/repo/.worktrees/swarm-gemini-inherited",
            );
          }).pipe(Effect.provide(mcpLayer));
        }),
      ),
  );

  it.effect(
    "hardPurgeThreadRows leaves strictly 0 rows across swarm tables after thread deletion",
    () =>
      Effect.gen(function* () {
        const swarm = yield* SwarmService.SwarmService;
        const sql = yield* SqlClient.SqlClient;

        const session = yield* swarm.ensureSessionForThread({
          projectId: PROJECT_ID,
          coordinatorThreadId: COORD_THREAD_ID,
          goal: "Test hard purge",
        });
        yield* swarm.addOrUpdateMember({
          swarmId: session.id,
          roleName: "worker-one",
          childThreadId: CHILD_THREAD_1,
          status: "working",
        });
        yield* swarm.addOrUpdateMember({
          swarmId: session.id,
          roleName: "worker-two",
          childThreadId: CHILD_THREAD_2,
          status: "working",
        });
        yield* swarm.postMessage(session.id, {
          authorRole: "coordinator",
          authorThreadId: COORD_THREAD_ID,
          kind: "plan",
          body: "Coordinator plan",
        });
        yield* swarm.postMessage(session.id, {
          authorRole: "worker-one",
          authorThreadId: CHILD_THREAD_1,
          kind: "progress",
          body: "Child 1 progress",
        });

        // Purging a child thread removes only that member and its authored messages.
        yield* hardPurgeThreadRows(sql, CHILD_THREAD_1, { requireDeletedTombstone: false });
        const afterChildPurge = yield* swarm.getByThread(COORD_THREAD_ID);
        expect(afterChildPurge?.members.map((m) => m.roleName)).toEqual(["worker-two"]);
        expect(afterChildPurge?.messages.map((m) => m.authorRole)).toEqual(["coordinator"]);

        // Purging the coordinator thread cleans up every remaining row across all 3 swarm tables.
        yield* hardPurgeThreadRows(sql, COORD_THREAD_ID, { requireDeletedTombstone: false });
        for (const table of ["swarm_sessions", "swarm_members", "swarm_board_messages"] as const) {
          const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM ${sql.literal(table)}
        `;
          expect(rows[0]?.count, table).toBe(0);
        }
        assert.isNull(yield* swarm.getById(session.id));
      }).pipe(Effect.provide(storeAndServiceLayer)),
  );
});
