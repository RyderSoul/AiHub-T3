import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  SwarmBoardMessage,
  SwarmEnsureSessionInput,
  SwarmMember,
  SwarmPostMessageInput,
  SwarmSession,
  SwarmSessionStatus,
  SwarmSnapshot,
} from "@t3tools/contracts/swarm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SwarmBoardStore from "./SwarmBoardStore.ts";

export interface SwarmServiceShape {
  readonly ensureSessionForThread: (
    input: SwarmEnsureSessionInput,
  ) => Effect.Effect<SwarmSession, SwarmBoardStore.SwarmStoreError>;
  readonly getByThread: (
    coordinatorThreadId: ThreadId,
  ) => Effect.Effect<SwarmSnapshot | null, SwarmBoardStore.SwarmStoreError>;
  readonly getById: (
    swarmId: string,
  ) => Effect.Effect<SwarmSnapshot | null, SwarmBoardStore.SwarmStoreError>;
  readonly findByMemberThread: (
    childThreadId: ThreadId,
  ) => Effect.Effect<SwarmSnapshot | null, SwarmBoardStore.SwarmStoreError>;
  readonly listByProject: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<SwarmSession>, SwarmBoardStore.SwarmStoreError>;
  readonly addOrUpdateMember: SwarmBoardStore.SwarmBoardStoreShape["addOrUpdateMember"];
  readonly postMessage: (
    swarmId: string,
    input: SwarmPostMessageInput,
  ) => Effect.Effect<
    SwarmBoardMessage,
    | SwarmBoardStore.SwarmStoreError
    | SwarmBoardStore.SwarmNotFoundError
    | SwarmBoardStore.SwarmValidationError
  >;
  readonly readBoard: (
    swarmId: string,
    options?: { readonly afterSeq?: number | undefined },
  ) => Effect.Effect<SwarmSnapshot | null, SwarmBoardStore.SwarmStoreError>;
  readonly updateStatus: (
    swarmId: string,
    status: SwarmSessionStatus,
  ) => Effect.Effect<SwarmSession | null, SwarmBoardStore.SwarmStoreError>;
}

export class SwarmService extends Context.Service<SwarmService, SwarmServiceShape>()(
  "t3/swarm/SwarmService",
) {}

const make = Effect.gen(function* () {
  const store = yield* SwarmBoardStore.SwarmBoardStore;
  const threadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );

  const syncAndRead = Effect.fn("SwarmService.syncAndRead")(function* (
    snapshot: SwarmSnapshot | null,
    afterSeq?: number,
  ) {
    if (snapshot === null) return null;
    yield* store.syncLiveMembers(snapshot.session.id);
    return yield* store.readBoard(
      snapshot.session.id,
      afterSeq === undefined ? undefined : { afterSeq },
    );
  });

  const ensureSessionForThread: SwarmServiceShape["ensureSessionForThread"] = Effect.fn(
    "SwarmService.ensureSessionForThread",
  )(function* (input) {
    let projectId = input.projectId;
    let title = input.title;
    if ((projectId === undefined || title === undefined) && threadManagement._tag === "Some") {
      const shell = yield* threadManagement.value
        .getThreadShell(input.coordinatorThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null) {
        projectId ??= shell.projectId;
        if (title === undefined && (input.goal ?? "").trim() === "" && shell.title.trim() !== "") {
          title = shell.title.trim();
        }
      }
    }
    return yield* store.ensureSessionForThread({
      ...input,
      ...(projectId === undefined ? {} : { projectId }),
      ...(title === undefined ? {} : { title }),
    });
  });

  const getByThread: SwarmServiceShape["getByThread"] = (coordinatorThreadId) =>
    store.getByThread(coordinatorThreadId).pipe(Effect.flatMap((snap) => syncAndRead(snap)));

  const getById: SwarmServiceShape["getById"] = (swarmId) =>
    store.getById(swarmId).pipe(Effect.flatMap((snap) => syncAndRead(snap)));

  const findByMemberThread: SwarmServiceShape["findByMemberThread"] = (childThreadId) =>
    store.findByMemberThread(childThreadId).pipe(Effect.flatMap((snap) => syncAndRead(snap)));

  const listByProject: SwarmServiceShape["listByProject"] = (projectId) =>
    store.listByProject(projectId);

  const addOrUpdateMember: SwarmServiceShape["addOrUpdateMember"] = (input) =>
    store.addOrUpdateMember(input);

  const postMessage: SwarmServiceShape["postMessage"] = (swarmId, input) =>
    store.postMessage(swarmId, {
      authorRole: input.authorRole ?? "user",
      authorThreadId: input.authorThreadId ?? null,
      kind: input.kind ?? "note",
      targetRole: input.targetRole ?? null,
      body: input.body,
    });

  const readBoard: SwarmServiceShape["readBoard"] = (swarmId, options) =>
    store
      .readBoard(swarmId, options)
      .pipe(Effect.flatMap((snap) => syncAndRead(snap, options?.afterSeq)));

  const updateStatus: SwarmServiceShape["updateStatus"] = (swarmId, status) =>
    store.updateStatus(swarmId, status);

  return SwarmService.of({
    ensureSessionForThread,
    getByThread,
    getById,
    findByMemberThread,
    listByProject,
    addOrUpdateMember,
    postMessage,
    readBoard,
    updateStatus,
  });
});

export const layer: Layer.Layer<SwarmService, never, SwarmBoardStore.SwarmBoardStore> =
  Layer.effect(SwarmService, make);

export type { SwarmMember };
