import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsContract } from "@t3tools/contracts/settings";
import type { SwarmSnapshot } from "@t3tools/contracts/swarm";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SwarmService from "../../../swarm/SwarmService.ts";
import {
  ANTIGRAVITY_PERSONAL_SWARM_ERROR,
  isPersonalAntigravityInstance,
  isRestrictedPersonalAntigravityProvider,
  resolveAntigravityAuthMethod,
} from "../../antigravityGuard.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { SwarmToolkit } from "./tools.ts";

function mcpFailure(code: OrchestratorMcpFailure["code"], message: string): OrchestratorMcpFailure {
  return new OrchestratorMcpFailure({ code, message });
}

const resolveSwarmSnapshotForCaller = Effect.fn("SwarmToolkit.resolveSwarmSnapshotForCaller")(
  function* (
    swarm: SwarmService.SwarmServiceShape,
    scope: McpInvocationContext.McpThreadInvocationScope,
    explicitSwarmId?: string,
  ): Effect.fn.Return<SwarmSnapshot, OrchestratorMcpFailure> {
    const callerThreadId = scope.thread.threadId;
    if (explicitSwarmId !== undefined) {
      const snap = yield* swarm
        .getById(explicitSwarmId)
        .pipe(Effect.mapError((error) => mcpFailure("orchestration_error", error.message)));
      if (snap === null) {
        return yield* mcpFailure("invalid_request", `Swarm ${explicitSwarmId} was not found.`);
      }
      const isParticipant =
        snap.session.coordinatorThreadId === callerThreadId ||
        snap.members.some((member) => member.childThreadId === callerThreadId);
      if (!isParticipant) {
        return yield* mcpFailure(
          "capability_denied",
          `Thread ${callerThreadId} is not a participant in swarm ${explicitSwarmId}.`,
        );
      }
      return snap;
    }

    const byCoordinator = yield* swarm
      .getByThread(callerThreadId)
      .pipe(Effect.mapError((error) => mcpFailure("orchestration_error", error.message)));
    if (byCoordinator !== null) return byCoordinator;

    const byMember = yield* swarm
      .findByMemberThread(callerThreadId)
      .pipe(Effect.mapError((error) => mcpFailure("orchestration_error", error.message)));
    if (byMember !== null) return byMember;

    return yield* mcpFailure(
      "invalid_request",
      `No swarm session is associated with thread ${callerThreadId}.`,
    );
  },
);

function resolveGuardProviderCandidate(input: {
  readonly requestedInstanceId: ServerProvider["instanceId"] | undefined;
  readonly requestedDriver: ServerProvider["driver"] | undefined;
  readonly inheritedInstanceId: ServerProvider["instanceId"];
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<ServerSettingsContract, "providerInstances">;
}): {
  readonly instanceId: ServerProvider["instanceId"];
  readonly driver: ServerProvider["driver"] | undefined;
  readonly provider: ServerProvider | undefined;
} {
  if (input.requestedInstanceId !== undefined) {
    const provider = input.providers.find(
      (candidate) => candidate.instanceId === input.requestedInstanceId,
    );
    return {
      instanceId: input.requestedInstanceId,
      driver: input.requestedDriver ?? provider?.driver,
      provider,
    };
  }

  if (input.requestedDriver !== undefined) {
    const candidates = input.providers.filter(
      (candidate) => candidate.driver === input.requestedDriver && candidate.enabled,
    );
    const inherited = candidates.find(
      (candidate) => candidate.instanceId === input.inheritedInstanceId,
    );
    const nonPersonal = candidates.find(
      (candidate) => !isRestrictedPersonalAntigravityProvider(candidate, input.settings),
    );
    const picked = inherited ?? nonPersonal ?? candidates[0];
    if (picked !== undefined) {
      return {
        instanceId: picked.instanceId,
        driver: picked.driver,
        provider: picked,
      };
    }
    const configuredEntry = Object.entries(input.settings.providerInstances ?? {}).find(
      ([, cfg]) => cfg.driver === input.requestedDriver && cfg.enabled !== false,
    );
    if (configuredEntry !== undefined) {
      return {
        instanceId: configuredEntry[0] as ServerProvider["instanceId"],
        driver: input.requestedDriver,
        provider: undefined,
      };
    }
    return {
      instanceId: input.inheritedInstanceId,
      driver: input.requestedDriver,
      provider: undefined,
    };
  }

  const inheritedProvider = input.providers.find(
    (candidate) => candidate.instanceId === input.inheritedInstanceId,
  );
  return {
    instanceId: input.inheritedInstanceId,
    driver: inheritedProvider?.driver,
    provider: inheritedProvider,
  };
}

function mapTaskStatusToMemberStatus(
  status: string,
): "queued" | "working" | "done" | "failed" | "cancelled" {
  switch (status) {
    case "queued":
      return "queued";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
    default:
      return "working";
  }
}

const handlers = {
  swarm_board_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "swarm_board_read");
      const swarm = yield* SwarmService.SwarmService;
      const snapshot = yield* resolveSwarmSnapshotForCaller(swarm, threadScope, input.swarmId);
      const result = yield* swarm
        .readBoard(
          snapshot.session.id,
          input.afterSeq === undefined ? undefined : { afterSeq: input.afterSeq },
        )
        .pipe(Effect.mapError((error) => mcpFailure("orchestration_error", error.message)));
      return result ?? snapshot;
    }),
  ),
  swarm_board_post: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "swarm_board_post");
      const swarm = yield* SwarmService.SwarmService;
      const snapshot = yield* resolveSwarmSnapshotForCaller(swarm, threadScope, input.swarmId);
      const callerMember = snapshot.members.find(
        (member) => member.childThreadId === threadScope.thread.threadId,
      );
      const authorRole =
        input.authorRole ??
        callerMember?.roleName ??
        (snapshot.session.coordinatorThreadId === threadScope.thread.threadId
          ? "coordinator"
          : "worker");
      return yield* swarm
        .postMessage(snapshot.session.id, {
          authorRole,
          authorThreadId: threadScope.thread.threadId,
          kind: input.kind,
          ...(input.targetRole === undefined ? {} : { targetRole: input.targetRole }),
          body: input.body,
        })
        .pipe(
          Effect.mapError((error) =>
            mcpFailure(
              error._tag === "SwarmValidationError" || error._tag === "SwarmNotFoundError"
                ? "invalid_request"
                : "orchestration_error",
              error.message,
            ),
          ),
        );
    }),
  ),
  swarm_spawn_worker: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!scope.capabilities.has("orchestration")) {
        return yield* mcpFailure(
          "capability_denied",
          "This MCP credential does not grant orchestration capabilities.",
        );
      }
      const threadScope = yield* McpInvocationContext.requireThreadScope(
        scope,
        "swarm_spawn_worker",
      );
      const swarm = yield* SwarmService.SwarmService;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const orchestratorMcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
      const serverSettings = yield* ServerSettings.ServerSettingsService;

      const callerShell = yield* threadManagement
        .getThreadShell(threadScope.thread.threadId)
        .pipe(Effect.mapError(OrchestratorMcpService.threadManagementFailure));
      if (callerShell === null || callerShell.deletedAt !== null) {
        return yield* mcpFailure(
          "thread_not_found",
          `Thread ${threadScope.thread.threadId} was not found.`,
        );
      }

      const [providers, settings] = yield* Effect.all([
        providerRegistry.getProviders.pipe(
          Effect.mapError(() => mcpFailure("orchestration_error", "Unable to list providers.")),
        ),
        serverSettings.getSettings.pipe(
          Effect.mapError(() => mcpFailure("orchestration_error", "Unable to read settings.")),
        ),
      ]);

      if (input.target?.environmentId === undefined) {
        const candidate = resolveGuardProviderCandidate({
          requestedInstanceId: input.target?.providerInstanceId,
          requestedDriver: input.target?.driverKind,
          inheritedInstanceId: callerShell.modelSelection.instanceId,
          providers,
          settings,
        });
        if (
          isPersonalAntigravityInstance(candidate.instanceId, candidate.driver, providers, settings)
        ) {
          return yield* mcpFailure("invalid_request", ANTIGRAVITY_PERSONAL_SWARM_ERROR);
        }
      }

      const session =
        input.swarmId !== undefined
          ? (yield* resolveSwarmSnapshotForCaller(swarm, threadScope, input.swarmId)).session
          : yield* swarm.findByMemberThread(threadScope.thread.threadId).pipe(
              Effect.mapError((error) => mcpFailure("orchestration_error", error.message)),
              Effect.flatMap((memberSnap) =>
                memberSnap !== null
                  ? Effect.succeed(memberSnap.session)
                  : swarm
                      .ensureSessionForThread({
                        coordinatorThreadId: threadScope.thread.threadId,
                        projectId: callerShell.projectId,
                        ...(input.goal === undefined ? {} : { goal: input.goal }),
                      })
                      .pipe(
                        Effect.mapError((error) =>
                          mcpFailure("orchestration_error", error.message),
                        ),
                      ),
              ),
            );

      const isolation = input.isolation ?? "worktree";
      const augmentedTask = [
        "[Swarm Worker Instructions]",
        `swarmId: ${session.id}`,
        `roleName: ${input.roleName}`,
        '1. Read current swarm context via `swarm_board_read` (use `tool_search` with query "swarm" if deferred).',
        "2. Share progress, findings, blockers, or final completion on the shared board via `swarm_board_post`.",
        "3. Work inside your assigned checkout/worktree and return a clear final summary.",
        "",
        input.task,
      ].join("\n");

      const task = yield* orchestratorMcp.delegateTask(scope, {
        task: augmentedTask,
        ...(input.target === undefined ? {} : { target: input.target }),
        title: input.title ?? input.roleName,
        ...(input.delegatedRole === undefined ? {} : { role: input.delegatedRole }),
        isolation,
        mode: input.mode ?? "async",
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
        ...(input.interactionMode === undefined ? {} : { interactionMode: input.interactionMode }),
      });

      const childShell =
        task.childThreadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(task.childThreadId)
              .pipe(Effect.orElseSucceed(() => null));
      const resolvedProvider = providers.find(
        (candidate) => candidate.instanceId === task.providerInstanceId,
      );
      const authMethod =
        resolvedProvider !== undefined
          ? resolveAntigravityAuthMethod(resolvedProvider, settings)
          : null;

      const member = yield* swarm
        .addOrUpdateMember({
          swarmId: session.id,
          roleName: input.roleName,
          taskId: task.taskId,
          childThreadId: task.childThreadId,
          providerDriver: resolvedProvider?.driver ?? null,
          providerInstanceId: task.providerInstanceId,
          authMethod,
          modelSlug: task.executedModel ?? task.model,
          isolationMode: isolation,
          worktreePath: childShell?.worktreePath ?? null,
          status: mapTaskStatusToMemberStatus(task.status),
          summary: task.summary,
        })
        .pipe(Effect.mapError((error) => mcpFailure("orchestration_error", error.message)));

      return {
        swarmId: session.id,
        member,
        task,
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof SwarmToolkit.tools>;

export const layer = McpToolAccess.toLayer(SwarmToolkit, handlers);
