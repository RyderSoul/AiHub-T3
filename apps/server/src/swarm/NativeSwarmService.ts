import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { NativeSwarmSnapshot } from "@t3tools/contracts/swarm";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import type { ProjectionRecordField } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readAntigravityNativeSwarm } from "../provider/acp/AntigravityNativeSwarm.ts";
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";

export interface NativeSwarmServiceShape {
  readonly getByThread: (threadId: ThreadId) => Effect.Effect<NativeSwarmSnapshot | null>;
}

export class NativeSwarmService extends Context.Service<
  NativeSwarmService,
  NativeSwarmServiceShape
>()("t3/swarm/NativeSwarmService") {}

const SWARM_WORKER_DESCRIPTOR_PATTERN = /^Swarm\s+Worker\s+\(([^)]+)\)$/i;
const HANDLE_ONLY_PATTERN = /^@([A-Za-z0-9._-]+)(?:\s+\([^)]*\))?$/;
const ADD_WORKER_TITLE_PATTERN = /^Add\s+swarm\s+worker\s+@([A-Za-z0-9._-]+)$/i;

function extractSwarmRoleName(title: string | null): string | null {
  if (title === null) return null;
  const trimmed = title.trim();
  if (trimmed.length === 0) return null;
  const descriptorMatch = SWARM_WORKER_DESCRIPTOR_PATTERN.exec(trimmed);
  if (descriptorMatch?.[1] !== undefined) {
    const normalized = descriptorMatch[1].trim().replace(/^@/, "");
    return normalized.length > 0 ? normalized : null;
  }
  const handleMatch = HANDLE_ONLY_PATTERN.exec(trimmed);
  if (handleMatch?.[1] !== undefined) {
    return handleMatch[1];
  }
  const addTitleMatch = ADD_WORKER_TITLE_PATTERN.exec(trimmed);
  if (addTitleMatch?.[1] !== undefined) {
    return addTitleMatch[1];
  }
  return null;
}

function nonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface CandidateSession {
  readonly providerInstanceId: ProviderInstanceId;
  readonly rootSessionId: string;
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const readRecordsOrNull = <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
  ) => threads.getThreadRecords(threadId, fields).pipe(Effect.orElseSucceed(() => null));

  const getByThread: NativeSwarmServiceShape["getByThread"] = Effect.fn(
    "NativeSwarmService.getByThread",
  )(function* (threadId: ThreadId) {
    let rootThreadId = threadId;
    const visited = new Set<ThreadId>([rootThreadId]);
    const initialRecords = yield* readRecordsOrNull(rootThreadId, []);
    if (initialRecords === null || initialRecords.thread.deletedAt !== null) {
      return null;
    }

    let currentThread: OrchestrationV2AppThread = initialRecords.thread;
    while (
      isProviderNativeSubagentThread(currentThread) &&
      currentThread.lineage.parentThreadId !== null
    ) {
      const parentThreadId = currentThread.lineage.parentThreadId;
      if (visited.has(parentThreadId)) break;
      visited.add(parentThreadId);
      const parentRecords = yield* readRecordsOrNull(parentThreadId, []);
      if (parentRecords === null || parentRecords.thread.deletedAt !== null) {
        return null;
      }
      rootThreadId = parentThreadId;
      currentThread = parentRecords.thread;
    }

    const rootRecords = yield* readRecordsOrNull(rootThreadId, [
      "providerThreads",
      "runs",
      "attempts",
      "subagents",
    ]);
    if (rootRecords === null || rootRecords.thread.deletedAt !== null) {
      return null;
    }

    const subagentProviderThreadIds = new Set(
      rootRecords.subagents.flatMap((subagent) =>
        subagent.providerThreadId !== null ? [subagent.providerThreadId] : [],
      ),
    );
    const providerThreadById = new Map<string, OrchestrationV2ProviderThread>(
      rootRecords.providerThreads.map((providerThread) => [providerThread.id, providerThread]),
    );
    const isRootAntigravityProviderThread = (
      providerThread: OrchestrationV2ProviderThread | undefined,
    ): providerThread is OrchestrationV2ProviderThread =>
      providerThread !== undefined &&
      providerThread.driver === "antigravity" &&
      (providerThread.appThreadId == null || providerThread.appThreadId === rootThreadId) &&
      providerThread.ownerNodeId == null &&
      !subagentProviderThreadIds.has(providerThread.id);

    const knownAntigravityInstances = new Set<ProviderInstanceId>(
      rootRecords.providerThreads
        .filter(isRootAntigravityProviderThread)
        .map((providerThread) => providerThread.providerInstanceId),
    );

    const candidates: Array<CandidateSession> = [];
    const seenCandidates = new Set<string>();
    const pushCandidate = (
      providerInstanceId: ProviderInstanceId,
      sessionId: string | null | undefined,
    ) => {
      const rootSessionId = nonEmptyString(sessionId);
      if (rootSessionId === null) return;
      const key = `${providerInstanceId}\0${rootSessionId}`;
      if (seenCandidates.has(key)) return;
      seenCandidates.add(key);
      candidates.push({ providerInstanceId, rootSessionId });
    };

    const runsDesc = rootRecords.runs.toSorted((left, right) => right.ordinal - left.ordinal);
    const attemptsDesc = rootRecords.attempts.toSorted(
      (left, right) => right.attemptOrdinal - left.attemptOrdinal,
    );
    const attemptById = new Map(rootRecords.attempts.map((attempt) => [attempt.id, attempt]));

    const activeProviderThreadId = rootRecords.thread.activeProviderThreadId;
    if (activeProviderThreadId !== null) {
      const activeProviderThread = providerThreadById.get(activeProviderThreadId);
      if (isRootAntigravityProviderThread(activeProviderThread)) {
        for (const run of runsDesc) {
          if (run.providerThreadId !== activeProviderThreadId) continue;
          if (run.activeAttemptId !== null) {
            const activeAttempt = attemptById.get(run.activeAttemptId);
            if (activeAttempt !== undefined) {
              pushCandidate(activeAttempt.providerInstanceId, activeAttempt.nativeThreadId);
            }
          }
        }
        for (const attempt of attemptsDesc) {
          if (attempt.providerThreadId === activeProviderThreadId) {
            pushCandidate(attempt.providerInstanceId, attempt.nativeThreadId);
          }
        }
        pushCandidate(
          activeProviderThread.providerInstanceId,
          activeProviderThread.nativeThreadRef?.nativeId,
        );
      }
    }

    for (const run of runsDesc) {
      const runProviderThread =
        run.providerThreadId !== null ? providerThreadById.get(run.providerThreadId) : undefined;
      if (runProviderThread !== undefined) {
        if (!isRootAntigravityProviderThread(runProviderThread)) continue;
      } else if (!knownAntigravityInstances.has(run.providerInstanceId)) {
        continue;
      }

      if (run.activeAttemptId !== null) {
        const activeAttempt = attemptById.get(run.activeAttemptId);
        if (activeAttempt !== undefined) {
          pushCandidate(activeAttempt.providerInstanceId, activeAttempt.nativeThreadId);
        }
      }
      for (const attempt of attemptsDesc) {
        if (attempt.runId === run.id) {
          pushCandidate(attempt.providerInstanceId, attempt.nativeThreadId);
        }
      }
      if (runProviderThread !== undefined) {
        pushCandidate(
          runProviderThread.providerInstanceId,
          runProviderThread.nativeThreadRef?.nativeId,
        );
      }
    }

    for (const attempt of attemptsDesc) {
      const attemptProviderThread = providerThreadById.get(attempt.providerThreadId);
      if (
        attemptProviderThread !== undefined
          ? isRootAntigravityProviderThread(attemptProviderThread)
          : knownAntigravityInstances.has(attempt.providerInstanceId)
      ) {
        pushCandidate(attempt.providerInstanceId, attempt.nativeThreadId);
      }
    }

    const rootProviderThreadsDesc = rootRecords.providerThreads
      .filter(isRootAntigravityProviderThread)
      .toSorted((left, right) => {
        const ordinalDiff = (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0);
        if (ordinalDiff !== 0) return ordinalDiff;
        return DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt);
      });
    for (const providerThread of rootProviderThreadsDesc) {
      pushCandidate(providerThread.providerInstanceId, providerThread.nativeThreadRef?.nativeId);
    }

    if (candidates.length === 0) {
      return null;
    }

    const antigravitySubagents = rootRecords.subagents
      .filter(
        (subagent) =>
          subagent.driver === "antigravity" &&
          subagent.origin === "provider_native" &&
          subagent.childThreadId !== null,
      )
      .toSorted((left, right) => {
        const leftActive = isOrchestrationV2WorkActive(left.status) ? 1 : 0;
        const rightActive = isOrchestrationV2WorkActive(right.status) ? 1 : 0;
        if (leftActive !== rightActive) return leftActive - rightActive;
        return DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt);
      });

    const uniqueChildThreadIds = Array.from(
      new Set(
        antigravitySubagents.flatMap((subagent) =>
          subagent.childThreadId !== null ? [subagent.childThreadId] : [],
        ),
      ),
    );
    const childRecordsList = yield* Effect.forEach(
      uniqueChildThreadIds,
      (childThreadId) =>
        readRecordsOrNull(childThreadId, ["providerThreads"]).pipe(
          Effect.map((records) => [childThreadId, records] as const),
        ),
      { concurrency: 8 },
    );
    const childRecordsByThreadId = new Map(childRecordsList);

    const childThreadIdByConversationId = new Map<string, ThreadId>();
    const childThreadIdByRoleName = new Map<string, ThreadId>();

    for (const subagent of antigravitySubagents) {
      const childThreadId = subagent.childThreadId;
      if (childThreadId === null) continue;

      const roleName = extractSwarmRoleName(subagent.title);
      if (roleName !== null) {
        childThreadIdByRoleName.set(roleName, childThreadId);
      }

      for (const providerThread of rootRecords.providerThreads) {
        if (
          providerThread.driver === "antigravity" &&
          (providerThread.id === subagent.providerThreadId ||
            providerThread.appThreadId === childThreadId)
        ) {
          const nativeId = nonEmptyString(providerThread.nativeThreadRef?.nativeId);
          if (nativeId !== null) {
            childThreadIdByConversationId.set(nativeId, childThreadId);
          }
        }
      }

      const childRecords = childRecordsByThreadId.get(childThreadId);
      if (childRecords !== null && childRecords !== undefined) {
        const childActivePtId = childRecords.thread.activeProviderThreadId;
        for (const providerThread of childRecords.providerThreads) {
          if (providerThread.driver !== "antigravity" || providerThread.id === childActivePtId) {
            continue;
          }
          const nativeId = nonEmptyString(providerThread.nativeThreadRef?.nativeId);
          if (nativeId !== null) {
            childThreadIdByConversationId.set(nativeId, childThreadId);
          }
        }
        if (childActivePtId !== null) {
          const activeChildPt = childRecords.providerThreads.find(
            (providerThread) =>
              providerThread.id === childActivePtId && providerThread.driver === "antigravity",
          );
          const nativeId = nonEmptyString(activeChildPt?.nativeThreadRef?.nativeId);
          if (nativeId !== null) {
            childThreadIdByConversationId.set(nativeId, childThreadId);
          }
        }
      }
    }

    const profileByInstance = new Map<ProviderInstanceId, string>();
    for (const candidate of candidates) {
      let profileDirectory = profileByInstance.get(candidate.providerInstanceId);
      if (profileDirectory === undefined) {
        const directories = yield* resolveAntigravityInstanceDirectories(
          stateDir,
          candidate.providerInstanceId,
        ).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.provideService(Path.Path, path),
        );
        profileDirectory = directories.profile;
        profileByInstance.set(candidate.providerInstanceId, profileDirectory);
      }
      const snapshot = yield* readAntigravityNativeSwarm({
        profileDirectory,
        rootSessionId: candidate.rootSessionId,
        coordinatorThreadId: rootThreadId,
        childThreadIdByConversationId,
        childThreadIdByRoleName,
      });
      if (snapshot !== null) {
        return snapshot;
      }
    }

    return null;
  });

  return NativeSwarmService.of({ getByThread });
});

export const layer = Layer.effect(NativeSwarmService, make);
