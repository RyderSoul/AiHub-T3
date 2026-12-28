import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as NotificationDispatcher from "./NotificationDispatcher.ts";

const MAX_TRACKED_IDS = 2_000;

function rememberBounded<K>(set: Set<K>, key: K, maxSize = MAX_TRACKED_IDS): boolean {
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize = MAX_TRACKED_IDS): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function formatRequestKind(kind: string): string {
  switch (kind) {
    case "command":
    case "command_execution_approval":
      return "Command execution approval";
    case "file-change":
    case "file_change_approval":
      return "File change approval";
    case "file-read":
    case "file_read_approval":
      return "File read approval";
    case "mcp-elicitation":
    case "mcp_tool_call_approval":
      return "MCP interaction approval";
    case "permission":
      return "Permission approval";
    case "dynamic_tool_call":
      return "Dynamic tool approval";
    case "user_input":
      return "User input";
    default:
      return kind.replaceAll(/[_-]/g, " ");
  }
}

function isThreadIgnored(shell: OrchestrationV2ThreadShell | null): boolean {
  if (shell === null) return false;
  return shell.archivedAt !== null || shell.deletedAt !== null;
}

function isListedOrUnknown(shell: OrchestrationV2ThreadShell | null): boolean {
  if (shell === null) return true;
  return !isThreadIgnored(shell) && isListedThreadLineage(shell.lineage);
}

export interface NotificationServiceShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly handleEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  readonly drain: Effect.Effect<void>;
}

export class NotificationService extends Context.Service<
  NotificationService,
  NotificationServiceShape
>()("t3/notifications/NotificationService") {}

const make = Effect.gen(function* () {
  const dispatcher = yield* NotificationDispatcher.NotificationDispatcher;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;

  const seenPendingRequestIds = new Set<string>();
  const completedRunIds = new Set<string>();
  const failedRunIds = new Set<string>();
  const completedTurnIds = new Set<string>();
  const failedTurnIds = new Set<string>();
  const failedSessionKeys = new Set<string>();

  const runStartTimes = new Map<string, number>();
  const turnStartTimes = new Map<string, number>();

  const readThreadShell = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));

  const readEnvironmentId = serverEnvironment.getEnvironmentId.pipe(
    Effect.orElseSucceed(() => undefined),
  );

  const handleRuntimeRequestUpdated = Effect.fn("NotificationService.handleRuntimeRequestUpdated")(
    function* (event: Extract<OrchestrationV2DomainEvent, { type: "runtime-request.updated" }>) {
      const request = event.payload;
      if (request.status !== "pending" || request.kind === "auth_refresh") {
        return;
      }
      if (!rememberBounded(seenPendingRequestIds, request.id)) {
        return;
      }

      const [shell, records, environmentId] = yield* Effect.all([
        readThreadShell(event.threadId),
        threads
          .getThreadRecords(event.threadId, ["turnItems", "nodes"])
          .pipe(Effect.orElseSucceed(() => null)),
        readEnvironmentId,
      ]);

      if (isThreadIgnored(shell)) {
        return;
      }

      let summary = formatRequestKind(request.kind);
      let resolvedRunId: string | undefined = event.runId;
      if (records !== null) {
        const node = records.nodes.find((candidate) => candidate.id === request.nodeId);
        if (resolvedRunId === undefined && node?.runId !== null && node?.runId !== undefined) {
          resolvedRunId = node.runId;
        }
        const matchingItem = records.turnItems.find(
          (item) =>
            (item.type === "approval_request" || item.type === "user_input_request") &&
            item.requestId === request.id,
        );
        if (matchingItem?.type === "approval_request") {
          summary =
            matchingItem.prompt?.trim() ||
            matchingItem.reason?.trim() ||
            matchingItem.title?.trim() ||
            summary;
        } else if (matchingItem?.type === "user_input_request") {
          summary =
            matchingItem.questions[0]?.question?.trim() ||
            matchingItem.questions[0]?.header?.trim() ||
            matchingItem.title?.trim() ||
            summary;
        }
      }

      yield* dispatcher.notifyApprovalRequested({
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId: event.threadId,
        threadTitle: shell?.title ?? event.threadId,
        turnId: request.providerTurnId ?? resolvedRunId ?? "",
        requestId: request.id,
        requestKind: request.kind,
        summary,
      });
    },
  );

  const recordRunStart = (run: OrchestrationV2Run, occurredAt: DateTime.Utc): void => {
    const explicitStart =
      run.startedAt !== null
        ? DateTime.toEpochMillis(run.startedAt)
        : run.workStartedAt !== undefined
          ? DateTime.toEpochMillis(run.workStartedAt)
          : undefined;
    if (explicitStart !== undefined) {
      setBounded(runStartTimes, run.id, explicitStart);
      return;
    }
    if (!runStartTimes.has(run.id)) {
      setBounded(runStartTimes, run.id, DateTime.toEpochMillis(occurredAt));
    }
  };

  const handleRunUpdated = Effect.fn("NotificationService.handleRunUpdated")(function* (
    event: Extract<OrchestrationV2DomainEvent, { type: "run.created" | "run.updated" }>,
  ) {
    const run = event.payload;
    if (
      run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    ) {
      recordRunStart(run, event.occurredAt);
      return;
    }

    if (
      run.status === "cancelled" ||
      run.status === "interrupted" ||
      run.status === "rolled_back"
    ) {
      runStartTimes.delete(run.id);
      return;
    }

    if (run.status === "completed") {
      if (!rememberBounded(completedRunIds, run.id)) {
        return;
      }
      const recordedStart = runStartTimes.get(run.id);
      runStartTimes.delete(run.id);

      const [shell, environmentId] = yield* Effect.all([
        readThreadShell(event.threadId),
        readEnvironmentId,
      ]);
      if (!isListedOrUnknown(shell)) {
        return;
      }

      const startMs =
        run.startedAt !== null
          ? DateTime.toEpochMillis(run.startedAt)
          : run.workStartedAt !== undefined
            ? DateTime.toEpochMillis(run.workStartedAt)
            : (recordedStart ?? DateTime.toEpochMillis(run.requestedAt));
      const endMs =
        run.completedAt !== null
          ? DateTime.toEpochMillis(run.completedAt)
          : DateTime.toEpochMillis(event.occurredAt);
      const durationMs = Math.max(0, endMs - startMs);

      yield* dispatcher.notifyTurnCompleted({
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId: event.threadId,
        threadTitle: shell?.title ?? event.threadId,
        turnId: run.id,
        durationMs,
        stopReason: "completed",
      });
      return;
    }

    if (run.status === "failed") {
      if (!rememberBounded(failedRunIds, run.id)) {
        return;
      }
      runStartTimes.delete(run.id);

      const [shell, records, environmentId] = yield* Effect.all([
        readThreadShell(event.threadId),
        threads
          .getThreadRecords(event.threadId, ["turnItems"])
          .pipe(Effect.orElseSucceed(() => null)),
        readEnvironmentId,
      ]);
      if (!isListedOrUnknown(shell)) {
        return;
      }

      const failure = records ? latestRootProviderFailure(run, records.turnItems) : null;
      const errorMessage =
        shell?.lastError?.trim() || failure?.message?.trim() || "Session execution failed.";

      yield* dispatcher.notifySessionError({
        ...(environmentId === undefined ? {} : { environmentId }),
        threadId: event.threadId,
        threadTitle: shell?.title ?? event.threadId,
        turnId: run.id,
        errorMessage,
      });
    }
  });

  const handleProviderTurnUpdated = Effect.fn("NotificationService.handleProviderTurnUpdated")(
    function* (event: Extract<OrchestrationV2DomainEvent, { type: "provider-turn.updated" }>) {
      const turn = event.payload;
      if (turn.status === "pending" || turn.status === "running") {
        const startMs =
          turn.startedAt !== null
            ? DateTime.toEpochMillis(turn.startedAt)
            : DateTime.toEpochMillis(event.occurredAt);
        if (!turnStartTimes.has(turn.id) || turn.startedAt !== null) {
          setBounded(turnStartTimes, turn.id, startMs);
        }
        return;
      }

      // Run-bound turns are notified once at `run.updated` so multi-event turns never duplicate.
      if (turn.runAttemptId !== null || event.runId !== undefined) {
        if (
          turn.status === "completed" ||
          turn.status === "failed" ||
          turn.status === "cancelled" ||
          turn.status === "interrupted"
        ) {
          turnStartTimes.delete(turn.id);
        }
        return;
      }

      if (turn.status === "completed") {
        if (!rememberBounded(completedTurnIds, turn.id)) return;
        const recordedStart = turnStartTimes.get(turn.id);
        turnStartTimes.delete(turn.id);

        const [shell, environmentId] = yield* Effect.all([
          readThreadShell(event.threadId),
          readEnvironmentId,
        ]);
        if (!isListedOrUnknown(shell)) return;

        const startMs =
          turn.startedAt !== null
            ? DateTime.toEpochMillis(turn.startedAt)
            : (recordedStart ?? DateTime.toEpochMillis(event.occurredAt));
        const endMs =
          turn.completedAt !== null
            ? DateTime.toEpochMillis(turn.completedAt)
            : DateTime.toEpochMillis(event.occurredAt);

        yield* dispatcher.notifyTurnCompleted({
          ...(environmentId === undefined ? {} : { environmentId }),
          threadId: event.threadId,
          threadTitle: shell?.title ?? event.threadId,
          turnId: turn.id,
          durationMs: Math.max(0, endMs - startMs),
          stopReason: "completed",
        });
        return;
      }

      if (turn.status === "failed") {
        if (!rememberBounded(failedTurnIds, turn.id)) return;
        turnStartTimes.delete(turn.id);

        const [shell, environmentId] = yield* Effect.all([
          readThreadShell(event.threadId),
          readEnvironmentId,
        ]);
        if (!isListedOrUnknown(shell)) return;

        yield* dispatcher.notifySessionError({
          ...(environmentId === undefined ? {} : { environmentId }),
          threadId: event.threadId,
          threadTitle: shell?.title ?? event.threadId,
          turnId: turn.id,
          errorMessage: shell?.lastError?.trim() || "Session turn failed.",
        });
      }
    },
  );

  const handleProviderSessionUpdated = Effect.fn(
    "NotificationService.handleProviderSessionUpdated",
  )(function* (
    event: Extract<
      OrchestrationV2DomainEvent,
      { type: "provider-session.attached" | "provider-session.updated" }
    >,
  ) {
    const session = event.payload;
    if (session.status !== "error" || !session.lastError?.trim()) {
      return;
    }

    const [shell, environmentId] = yield* Effect.all([
      readThreadShell(event.threadId),
      readEnvironmentId,
    ]);
    if (!isListedOrUnknown(shell)) {
      return;
    }
    // If an active or failed run owns this thread, `run.updated` handles the failure alert.
    if (shell !== null && (shell.activeRunId !== null || shell.status === "failed")) {
      return;
    }

    const dedupeKey = `${event.threadId}:${session.id}:${session.lastError.trim()}`;
    if (!rememberBounded(failedSessionKeys, dedupeKey)) {
      return;
    }

    yield* dispatcher.notifySessionError({
      ...(environmentId === undefined ? {} : { environmentId }),
      threadId: event.threadId,
      threadTitle: shell?.title ?? event.threadId,
      turnId: event.runId ?? "",
      errorMessage: session.lastError.trim(),
    });
  });

  const handleEvent: NotificationServiceShape["handleEvent"] = (event) => {
    switch (event.type) {
      case "runtime-request.updated":
        return handleRuntimeRequestUpdated(event);
      case "run.created":
      case "run.updated":
        return handleRunUpdated(event);
      case "provider-turn.updated":
        return handleProviderTurnUpdated(event);
      case "provider-session.attached":
      case "provider-session.updated":
        return handleProviderSessionUpdated(event);
      default:
        return Effect.void;
    }
  };

  const start: NotificationServiceShape["start"] = Effect.fn("NotificationService.start")(
    function* () {
      yield* forkParked(
        Stream.runForEach(threads.streamDomainEvents, (event) =>
          handleEvent(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("notification event handler error", {
                eventType: event.type,
                threadId: event.threadId,
                cause,
              }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("notification domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return {
    start,
    handleEvent,
    drain: dispatcher.drain,
  } satisfies NotificationServiceShape;
});

export const layer = Layer.effect(NotificationService, make);
