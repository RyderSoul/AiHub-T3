import type { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import {
  getSqlClientForMaintenance,
  hardPurgeThreadRows,
  ProjectionMaintenanceV2,
  type ProjectionMaintenanceV2Shape,
  readThreadCleanupMetadata,
} from "./ProjectionMaintenance.ts";
import { cleanupDeletedThreadWorktreeAndGitState } from "../vcs/threadWorktreeCleanup.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";

export interface ThreadResourceCleanupShape {
  readonly cleanupScheduledTasks: (threadId: ThreadId) => Effect.Effect<void>;
  readonly cleanupTerminals: (threadId: string) => Effect.Effect<void>;
  readonly cleanupPreviews: (threadId: string) => Effect.Effect<void>;
  readonly cleanupDevices: (threadId: ThreadId) => Effect.Effect<void>;
  readonly cleanupAttachments: (attachmentIds: ReadonlyArray<string>) => Effect.Effect<void>;
}

export interface ThreadDeletionPlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

export interface ImmediateThreadHardCleanupCapturedServices {
  readonly projectionMaintenance?: ProjectionMaintenanceV2Shape | undefined;
  readonly resourceCleanup?: ThreadResourceCleanupShape | undefined;
  readonly detachProviderSession?:
    | ((input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => Effect.Effect<void>)
    | undefined;
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly path?: Path.Path | undefined;
  readonly gitVcsDriver?: GitVcsDriver.GitVcsDriver["Service"] | undefined;
  readonly taskFolders?: TaskFolders.TaskFolders["Service"] | undefined;
}

export interface ImmediateThreadHardCleanupInput {
  readonly threadId: ThreadId;
  readonly attachmentIds?: ReadonlyArray<string> | undefined;
  readonly detachProviderSessions?: Effect.Effect<void> | undefined;
  readonly runtimeKey?: object | undefined;
  readonly skipOutboxEffectsCleanup?: boolean | undefined;
  readonly skipSqlPurge?: boolean | undefined;
}

const immediateHardCleanupRunners = new WeakMap<
  object,
  (input: ImmediateThreadHardCleanupInput) => Effect.Effect<void>
>();

/**
 * Registers the executor-backed immediate hard-cleanup runner against a runtime's shared
 * `ProjectionStoreV2` instance so `Orchestrator` and `ProjectService` run full resource,
 * worktree, branch, ref, and SQLite hard purge even under stripped caller contexts.
 */
export function registerImmediateHardPurgeRunner(
  runtimeKey: object,
  runner: (input: ImmediateThreadHardCleanupInput) => Effect.Effect<void>,
): void {
  immediateHardCleanupRunners.set(runtimeKey, runner);
}

/**
 * Executes best-effort resource teardown (sessions, tasks, terminals, devices, previews,
 * attachments), dirty Git worktree / branch / ref cleanup, and immediate transactional SQLite
 * hard purge for a deleted thread.
 */
export const runDirectThreadHardCleanup = Effect.fn("ThreadDeletion.runDirectThreadHardCleanup")(
  function* (
    input: ImmediateThreadHardCleanupInput,
    captured: ImmediateThreadHardCleanupCapturedServices = {},
  ): Effect.fn.Return<void> {
    const maintenanceOption = yield* Effect.serviceOption(ProjectionMaintenanceV2);
    const maintenance = captured.projectionMaintenance ?? Option.getOrUndefined(maintenanceOption);
    const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
    const sql =
      Option.getOrUndefined(sqlOption) ??
      (maintenance !== undefined ? getSqlClientForMaintenance(maintenance) : undefined);

    const metadata =
      sql !== undefined
        ? yield* readThreadCleanupMetadata(sql, input.threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to read deleted thread metadata prior to purge", {
                threadId: input.threadId,
                cause,
              }).pipe(Effect.as(null)),
            ),
          )
        : null;

    if (input.detachProviderSessions !== undefined) {
      yield* input.detachProviderSessions.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to detach provider session during thread deletion", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );
    } else if (
      captured.detachProviderSession !== undefined &&
      metadata !== null &&
      metadata.activeProviderSessionIds.length > 0
    ) {
      const detach = captured.detachProviderSession;
      yield* Effect.forEach(
        metadata.activeProviderSessionIds,
        (sessionId) =>
          detach({
            providerSessionId: sessionId as ProviderSessionId,
            threadId: input.threadId,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to detach provider session during thread deletion", {
                threadId: input.threadId,
                providerSessionId: sessionId,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    }

    const resourceCleanup = captured.resourceCleanup;
    const attachmentIds = Array.from(new Set(input.attachmentIds ?? []));
    if (resourceCleanup !== undefined) {
      if (input.skipOutboxEffectsCleanup !== true) {
        yield* Effect.forEach(
          [
            resourceCleanup.cleanupScheduledTasks(input.threadId),
            resourceCleanup.cleanupTerminals(input.threadId),
            resourceCleanup.cleanupDevices(input.threadId),
            resourceCleanup.cleanupPreviews(input.threadId),
            attachmentIds.length > 0
              ? resourceCleanup.cleanupAttachments(attachmentIds)
              : Effect.void,
          ],
          (task) =>
            task.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Best-effort thread resource cleanup failed", {
                  threadId: input.threadId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        );
      } else if (attachmentIds.length > 0) {
        yield* resourceCleanup.cleanupAttachments(attachmentIds).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Best-effort thread attachment cleanup failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }
    }

    if (metadata !== null) {
      const runtimeFs = yield* Effect.serviceOption(FileSystem.FileSystem);
      const runtimePath = yield* Effect.serviceOption(Path.Path);
      const fileSystem = Option.getOrUndefined(runtimeFs) ?? captured.fileSystem;
      const path = Option.getOrUndefined(runtimePath) ?? captured.path;
      if (fileSystem !== undefined && path !== undefined) {
        const baseVcsEffect = cleanupDeletedThreadWorktreeAndGitState({
          threadId: input.threadId,
          worktreePath: metadata.worktreePath,
          branch: metadata.branch,
          projectWorkspaceRoot: metadata.projectWorkspaceRoot,
          scopeIds: metadata.scopeIds,
          runIds: metadata.runIds,
          scopeCwds: metadata.scopeCwds,
          preservedWorktreePaths: metadata.preservedWorktreePaths,
          preservedBranches: metadata.preservedBranches,
          preservedScopeIds: metadata.preservedScopeIds,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const withGitDriver =
          captured.gitVcsDriver !== undefined
            ? baseVcsEffect.pipe(
                Effect.provideService(GitVcsDriver.GitVcsDriver, captured.gitVcsDriver),
              )
            : baseVcsEffect;
        const withTaskFolders =
          captured.taskFolders !== undefined
            ? withGitDriver.pipe(
                Effect.provideService(TaskFolders.TaskFolders, captured.taskFolders),
              )
            : withGitDriver;
        yield* withTaskFolders.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Best-effort thread git/worktree cleanup failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }
    }

    if (input.skipSqlPurge === true) {
      return;
    }

    if (maintenance !== undefined) {
      yield* maintenance
        .purgeDeletedThread(input.threadId, {
          ignorePendingOutbox: input.skipOutboxEffectsCleanup !== true,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to purge deleted thread via ProjectionMaintenance", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      return;
    }

    if (sql !== undefined) {
      yield* hardPurgeThreadRows(sql, input.threadId, { requireDeletedTombstone: true }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to hard-purge deleted thread SQLite rows", {
            threadId: input.threadId,
            cause,
          }),
        ),
      );
    }
  },
);

export const executeImmediateThreadHardCleanup = Effect.fn(
  "ThreadDeletion.executeImmediateThreadHardCleanup",
)(function* (input: ImmediateThreadHardCleanupInput) {
  const registered =
    input.runtimeKey === undefined ? undefined : immediateHardCleanupRunners.get(input.runtimeKey);
  if (registered !== undefined) {
    yield* registered(input).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Registered immediate thread hard cleanup failed", {
          threadId: input.threadId,
          cause,
        }),
      ),
    );
    return;
  }
  yield* runDirectThreadHardCleanup(input).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Direct immediate thread hard cleanup failed", {
        threadId: input.threadId,
        cause,
      }),
    ),
  );
});

export const planThreadDeletion = Effect.fn("ThreadDeletion.planThreadDeletion")(function* (input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    | "thread"
    | "runs"
    | "attempts"
    | "nodes"
    | "providerTurns"
    | "runtimeRequests"
    | "subagents"
    | "providerSessions"
    | "providerThreads"
  >;
  readonly attachmentIds: ReadonlyArray<string>;
  readonly now: DateTime.Utc;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
}): Effect.fn.Return<ThreadDeletionPlan, IdAllocator.IdAllocatorV2Error> {
  const { command, projection, now, idAllocator } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const effects: Array<PendingOrchestrationEffectV2> = [];
  let current = projection;
  const emitEvent = Effect.fn("ThreadDeletion.emitEvent")(function* <
    Event extends OrchestrationV2DomainEvent,
  >(event: Omit<Event, "id">) {
    const id = yield* idAllocator.allocate.event({
      threadId: event.threadId,
      commandId: command.commandId,
    });
    const withId = { ...event, id } as Event;
    events.push(withId);
    if (withId.type === "run.updated") {
      current = {
        ...current,
        runs: current.runs.map((run) => (run.id === withId.payload.id ? withId.payload : run)),
      };
    }
    if (withId.type === "subagent.updated") {
      current = {
        ...current,
        subagents: current.subagents.map((task) =>
          task.id === withId.payload.id ? withId.payload : task,
        ),
      };
    }
  });

  yield* emitEvent({
    type: "thread.deleted",
    threadId: command.threadId,
    providerInstanceId: projection.thread.providerInstanceId,
    occurredAt: now,
    payload: {
      ...projection.thread,
      deletedAt: projection.thread.deletedAt ?? now,
      titleRegeneration: null,
      updatedAt: now,
    },
  });

  const activeRuns = projection.runs.filter((run) =>
    ["preparing", "queued", "starting", "running", "waiting"].includes(run.status),
  );
  const activeRunById = new Map(activeRuns.map((run) => [run.id, run]));
  for (const run of activeRuns) {
    yield* emitEvent({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    });
  }
  for (const attempt of projection.attempts) {
    const run = activeRunById.get(attempt.runId);
    if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running")) {
      continue;
    }
    yield* emitEvent({
      type: "run-attempt.updated",
      threadId: command.threadId,
      runId: attempt.runId,
      nodeId: attempt.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  for (const node of projection.nodes) {
    const run = node.runId === null ? undefined : activeRunById.get(node.runId);
    if (run === undefined || !["pending", "running", "waiting"].includes(node.status)) {
      continue;
    }
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: node.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...node, status: "cancelled", completedAt: now },
    });
  }
  const activeRunByAttemptId = new Map(
    projection.attempts.flatMap((attempt) => {
      const run = activeRunById.get(attempt.runId);
      return run === undefined ? [] : [[attempt.id, run] as const];
    }),
  );
  for (const providerTurn of projection.providerTurns) {
    const run =
      providerTurn.runAttemptId === null
        ? undefined
        : activeRunByAttemptId.get(providerTurn.runAttemptId);
    if (
      run === undefined ||
      (providerTurn.status !== "pending" && providerTurn.status !== "running")
    ) {
      continue;
    }
    yield* emitEvent({
      type: "provider-turn.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: providerTurn.nodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...providerTurn, status: "cancelled", completedAt: now },
    });
  }
  for (const providerThread of projection.providerThreads) {
    // The records include delegated tasks' provider threads, which belong to their child threads.
    if (providerThread.appThreadId !== command.threadId || providerThread.status !== "active") {
      continue;
    }
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      driver: providerThread.driver,
      providerInstanceId: providerThread.providerInstanceId,
      occurredAt: now,
      payload: { ...providerThread, status: "idle", updatedAt: now },
    });
  }
  for (const request of projection.runtimeRequests.filter(
    (request) => request.status === "pending",
  )) {
    yield* emitEvent({
      type: "runtime-request.updated",
      threadId: command.threadId,
      nodeId: request.nodeId,
      occurredAt: now,
      payload: {
        ...request,
        status: "cancelled",
        responseCapability: { type: "not_resumable", reason: "The thread was deleted." },
        resolvedAt: now,
      },
    });
  }

  const cohortRunIds = new Set([
    ...current.runs.filter((run) => run.delegatedCompletion !== undefined).map((run) => run.id),
    ...current.subagents
      .filter((task) => task.origin === "app_owned" && task.runId !== null)
      .map((task) => task.runId!),
  ]);
  for (const parentRunId of cohortRunIds) {
    // Use the projected cancellation so disposing a cohort cannot revive its run.
    const parentRun = current.runs.find((run) => run.id === parentRunId);
    if (parentRun === undefined) continue;
    const cohort = parentRun.delegatedCompletion;
    const tasks = current.subagents.filter(
      (task) => task.origin === "app_owned" && task.runId === parentRunId,
    );
    yield* emitEvent({
      type: "run.updated",
      threadId: parentRun.threadId,
      runId: parentRun.id,
      ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...parentRun,
        delegatedCompletion: {
          disposition: "disposed",
          nextGeneration: cohort?.nextGeneration ?? 1,
          delivery: null,
        },
      },
    });
    for (const task of tasks) {
      if (
        task.completionDelivery?.state === "acknowledged" ||
        task.completionDelivery?.state === "delivered" ||
        task.completionDelivery?.state === "disposed"
      ) {
        continue;
      }
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentRun.threadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        occurredAt: now,
        payload: {
          ...task,
          completionDelivery: { state: "disposed", observedByRunId: null },
          updatedAt: now,
        },
      });
    }
  }

  for (const session of projection.providerSessions) {
    // An errored session can still own a reusable live runtime.
    if (session.status === "stopped") continue;
    yield* emitEvent({
      type: "provider-session.detached",
      threadId: command.threadId,
      driver: session.driver,
      providerInstanceId: session.providerInstanceId,
      occurredAt: now,
      payload: {
        providerSessionId: session.id,
        detachedAt: now,
        reason: "Thread deleted.",
      },
    });
    effects.push({
      id: `effect:${command.commandId}:provider-session.detach:${session.id}`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: {
        type: "provider-session.detach",
        providerSessionId: session.id,
        detail: "Thread deleted.",
        revokeMcpCredential: true,
      },
    });
  }
  effects.push({
    id: `effect:${command.commandId}:scheduled-tasks.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "scheduled-tasks.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:terminal.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "terminal.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:preview.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "preview.cleanup" },
  });
  const attachmentIds = Array.from(new Set(input.attachmentIds));
  if (attachmentIds.length > 0) {
    effects.push({
      id: `effect:${command.commandId}:attachment.cleanup`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "attachment.cleanup", attachmentIds },
    });
  }
  effects.push({
    id: `effect:${command.commandId}:thread-content.purge`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "thread-content.purge" },
  });
  return { events, effects };
});
