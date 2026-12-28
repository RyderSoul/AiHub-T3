import { NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  SwarmBoardMessage,
  SwarmBoardMessageKind,
  SwarmEnsureSessionInput,
  SwarmIsolationMode,
  SwarmMember,
  SwarmMemberStatus,
  SwarmSession,
  SwarmSessionStatus,
  SwarmSnapshot,
} from "@t3tools/contracts/swarm";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

export class SwarmValidationError extends Schema.TaggedError<SwarmValidationError>()(
  "SwarmValidationError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class SwarmNotFoundError extends Schema.TaggedError<SwarmNotFoundError>()(
  "SwarmNotFoundError",
  { message: Schema.String },
) {}

export class SwarmStoreError extends Schema.TaggedError<SwarmStoreError>()("SwarmStoreError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

interface SwarmSessionRow {
  readonly id: string;
  readonly project_id: string | null;
  readonly coordinator_thread_id: string;
  readonly title: string;
  readonly goal: string;
  readonly status: SwarmSessionStatus;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SwarmMemberRow {
  readonly id: string;
  readonly swarm_id: string;
  readonly role_name: string;
  readonly task_id: string | null;
  readonly child_thread_id: string | null;
  readonly provider_driver: string | null;
  readonly provider_instance_id: string | null;
  readonly auth_method: string | null;
  readonly model_slug: string | null;
  readonly isolation_mode: SwarmIsolationMode;
  readonly worktree_path: string | null;
  readonly status: SwarmMemberStatus;
  readonly summary: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SwarmBoardMessageRow {
  readonly swarm_id: string;
  readonly seq: number;
  readonly author_role: string;
  readonly author_thread_id: string | null;
  readonly kind: SwarmBoardMessageKind;
  readonly target_role: string | null;
  readonly body: string;
  readonly created_at: string;
}

export interface SwarmMemberUpsertInput {
  readonly id?: string | undefined;
  readonly swarmId: string;
  readonly roleName: string;
  readonly taskId?: NodeId | null | undefined;
  readonly childThreadId?: ThreadId | null | undefined;
  readonly providerDriver?: string | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | null | undefined;
  readonly authMethod?: string | null | undefined;
  readonly modelSlug?: string | null | undefined;
  readonly isolationMode?: SwarmIsolationMode | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly status?: SwarmMemberStatus | undefined;
  readonly summary?: string | null | undefined;
}

export interface SwarmBoardPostInput {
  readonly authorRole: string;
  readonly authorThreadId?: ThreadId | null | undefined;
  readonly kind?: SwarmBoardMessageKind | undefined;
  readonly targetRole?: string | null | undefined;
  readonly body: string;
}

function rowToSession(row: SwarmSessionRow): SwarmSession {
  return {
    id: row.id,
    projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
    coordinatorThreadId: ThreadId.make(row.coordinator_thread_id),
    title: row.title,
    goal: row.goal,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMember(row: SwarmMemberRow): SwarmMember {
  return {
    id: row.id,
    swarmId: row.swarm_id,
    roleName: row.role_name,
    taskId: row.task_id === null ? null : NodeId.make(row.task_id),
    childThreadId: row.child_thread_id === null ? null : ThreadId.make(row.child_thread_id),
    providerDriver: row.provider_driver,
    providerInstanceId:
      row.provider_instance_id === null ? null : ProviderInstanceId.make(row.provider_instance_id),
    authMethod: row.auth_method,
    modelSlug: row.model_slug,
    isolationMode: row.isolation_mode,
    worktreePath: row.worktree_path,
    status: row.status,
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMessage(row: SwarmBoardMessageRow): SwarmBoardMessage {
  return {
    seq: row.seq,
    swarmId: row.swarm_id,
    authorRole: row.author_role,
    authorThreadId: row.author_thread_id === null ? null : ThreadId.make(row.author_thread_id),
    kind: row.kind,
    targetRole: row.target_role,
    body: row.body,
    createdAt: row.created_at,
  };
}

function mapSubagentStatusToSwarmMemberStatus(
  subagentStatus: string,
  fallback: SwarmMemberStatus,
): SwarmMemberStatus {
  switch (subagentStatus) {
    case "pending":
    case "idle":
      return "queued";
    case "running":
    case "waiting":
      return "working";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "cancelled";
    default:
      return fallback;
  }
}

function deriveSwarmTitle(title: string | undefined, goal: string): string {
  const explicit = title?.trim();
  if (explicit) return explicit;
  const trimmedGoal = goal.trim();
  if (!trimmedGoal) return "Cross-Model Swarm";
  return trimmedGoal.length > 80 ? `${trimmedGoal.slice(0, 77)}...` : trimmedGoal;
}

const wrapSqlError =
  (message: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, SwarmStoreError, R> =>
    effect.pipe(Effect.mapError((cause) => new SwarmStoreError({ message, cause })));

export interface SwarmBoardStoreShape {
  readonly ensureSessionForThread: (
    input: SwarmEnsureSessionInput,
  ) => Effect.Effect<SwarmSession, SwarmStoreError>;
  readonly getByThread: (
    coordinatorThreadId: ThreadId,
  ) => Effect.Effect<SwarmSnapshot | null, SwarmStoreError>;
  readonly getById: (swarmId: string) => Effect.Effect<SwarmSnapshot | null, SwarmStoreError>;
  readonly findByMemberThread: (
    childThreadId: ThreadId,
  ) => Effect.Effect<SwarmSnapshot | null, SwarmStoreError>;
  readonly listByProject: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<SwarmSession>, SwarmStoreError>;
  readonly addOrUpdateMember: (
    input: SwarmMemberUpsertInput,
  ) => Effect.Effect<SwarmMember, SwarmStoreError | SwarmNotFoundError>;
  readonly postMessage: (
    swarmId: string,
    input: SwarmBoardPostInput,
  ) => Effect.Effect<
    SwarmBoardMessage,
    SwarmStoreError | SwarmNotFoundError | SwarmValidationError
  >;
  readonly readBoard: (
    swarmId: string,
    options?: { readonly afterSeq?: number | undefined },
  ) => Effect.Effect<SwarmSnapshot | null, SwarmStoreError>;
  readonly updateStatus: (
    swarmId: string,
    status: SwarmSessionStatus,
  ) => Effect.Effect<SwarmSession | null, SwarmStoreError>;
  readonly syncLiveMembers: (swarmId: string) => Effect.Effect<void, SwarmStoreError>;
}

export class SwarmBoardStore extends Context.Service<SwarmBoardStore, SwarmBoardStoreShape>()(
  "t3/swarm/SwarmBoardStore",
) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const writeMutex = yield* Semaphore.make(1);

  const loadSnapshotBySessionRow = (
    sessionRow: SwarmSessionRow | undefined,
    afterSeq?: number,
  ): Effect.Effect<SwarmSnapshot | null, SwarmStoreError> => {
    if (sessionRow === undefined) return Effect.succeed(null);
    return Effect.gen(function* () {
      const memberRows = yield* sql<SwarmMemberRow>`
        SELECT
          id, swarm_id, role_name, task_id, child_thread_id, provider_driver,
          provider_instance_id, auth_method, model_slug, isolation_mode,
          worktree_path, status, summary, created_at, updated_at
        FROM swarm_members
        WHERE swarm_id = ${sessionRow.id}
        ORDER BY created_at ASC, rowid ASC
      `;
      const messageRows =
        afterSeq !== undefined
          ? yield* sql<SwarmBoardMessageRow>`
              SELECT
                swarm_id, seq, author_role, author_thread_id, kind, target_role, body, created_at
              FROM swarm_board_messages
              WHERE swarm_id = ${sessionRow.id} AND seq > ${afterSeq}
              ORDER BY seq ASC
            `
          : yield* sql<SwarmBoardMessageRow>`
              SELECT
                swarm_id, seq, author_role, author_thread_id, kind, target_role, body, created_at
              FROM swarm_board_messages
              WHERE swarm_id = ${sessionRow.id}
              ORDER BY seq ASC
            `;
      return {
        session: rowToSession(sessionRow),
        members: memberRows.map(rowToMember),
        messages: messageRows.map(rowToMessage),
      };
    }).pipe(wrapSqlError("Failed to read swarm snapshot."));
  };

  const ensureSessionForThread: SwarmBoardStoreShape["ensureSessionForThread"] = (input) =>
    writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const goal = (input.goal ?? "").trim();
        const existingRows = yield* sql<SwarmSessionRow>`
          SELECT id, project_id, coordinator_thread_id, title, goal, status, created_at, updated_at
          FROM swarm_sessions
          WHERE coordinator_thread_id = ${input.coordinatorThreadId}
          ORDER BY updated_at DESC, rowid DESC
          LIMIT 1
        `.pipe(wrapSqlError("Failed to look up swarm session."));
        const existing = existingRows[0];

        if (existing !== undefined && existing.status === "active") {
          const nextProjectId = existing.project_id ?? input.projectId ?? null;
          if (goal === "" || existing.goal === goal) {
            const nextTitle = input.title?.trim() || existing.title;
            if (nextProjectId !== existing.project_id || nextTitle !== existing.title) {
              yield* sql`
                UPDATE swarm_sessions
                SET project_id = ${nextProjectId}, title = ${nextTitle}, updated_at = ${now}
                WHERE id = ${existing.id}
              `.pipe(wrapSqlError("Failed to update swarm session metadata."));
              return rowToSession({
                ...existing,
                project_id: nextProjectId,
                title: nextTitle,
                updated_at: now,
              });
            }
            return rowToSession(existing);
          }

          if (existing.goal === "") {
            const nextTitle = deriveSwarmTitle(input.title, goal);
            yield* sql`
              UPDATE swarm_sessions
              SET project_id = ${nextProjectId}, title = ${nextTitle}, goal = ${goal}, updated_at = ${now}
              WHERE id = ${existing.id}
            `.pipe(wrapSqlError("Failed to initialize swarm session goal."));
            return rowToSession({
              ...existing,
              project_id: nextProjectId,
              title: nextTitle,
              goal,
              updated_at: now,
            });
          }

          // Supersede the previous active session when starting a distinct new goal on the thread.
          yield* sql`
            UPDATE swarm_sessions
            SET status = 'completed', updated_at = ${now}
            WHERE id = ${existing.id}
          `.pipe(wrapSqlError("Failed to supersede prior active swarm session."));
        }

        const id = yield* random.uuidV4();
        const projectId = input.projectId ?? null;
        const title = deriveSwarmTitle(input.title, goal);
        yield* sql`
          INSERT INTO swarm_sessions (
            id, project_id, coordinator_thread_id, title, goal, status, created_at, updated_at
          )
          VALUES (
            ${id}, ${projectId}, ${input.coordinatorThreadId}, ${title}, ${goal}, 'active', ${now}, ${now}
          )
        `.pipe(wrapSqlError("Failed to create swarm session."));
        return rowToSession({
          id,
          project_id: projectId,
          coordinator_thread_id: input.coordinatorThreadId,
          title,
          goal,
          status: "active",
          created_at: now,
          updated_at: now,
        });
      }),
    );

  const getByThread: SwarmBoardStoreShape["getByThread"] = Effect.fn("SwarmBoardStore.getByThread")(
    function* (coordinatorThreadId) {
      const rows = yield* sql<SwarmSessionRow>`
        SELECT id, project_id, coordinator_thread_id, title, goal, status, created_at, updated_at
        FROM swarm_sessions
        WHERE coordinator_thread_id = ${coordinatorThreadId}
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 1
      `.pipe(wrapSqlError("Failed to load swarm session by thread."));
      return yield* loadSnapshotBySessionRow(rows[0]);
    },
  );

  const getById: SwarmBoardStoreShape["getById"] = (swarmId) => readBoard(swarmId);

  const findByMemberThread: SwarmBoardStoreShape["findByMemberThread"] = Effect.fn(
    "SwarmBoardStore.findByMemberThread",
  )(function* (childThreadId) {
    const rows = yield* sql<{ readonly swarm_id: string }>`
      SELECT swarm_id
      FROM swarm_members
      WHERE child_thread_id = ${childThreadId}
      ORDER BY updated_at DESC, rowid DESC
      LIMIT 1
    `.pipe(wrapSqlError("Failed to resolve swarm session for worker thread."));
    const swarmId = rows[0]?.swarm_id;
    if (swarmId === undefined) return null;
    return yield* readBoard(swarmId);
  });

  const listByProject: SwarmBoardStoreShape["listByProject"] = (projectId) =>
    sql<SwarmSessionRow>`
      SELECT id, project_id, coordinator_thread_id, title, goal, status, created_at, updated_at
      FROM swarm_sessions
      WHERE project_id = ${projectId}
      ORDER BY updated_at DESC, rowid DESC
    `.pipe(
      Effect.map((rows) => rows.map(rowToSession)),
      wrapSqlError("Failed to list swarm sessions for project."),
    );

  const addOrUpdateMember: SwarmBoardStoreShape["addOrUpdateMember"] = (input) =>
    writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const sessionRows = yield* sql<{ readonly id: string }>`
          SELECT id FROM swarm_sessions WHERE id = ${input.swarmId} LIMIT 1
        `.pipe(wrapSqlError("Failed to verify swarm session."));
        if (sessionRows.length === 0) {
          return yield* new SwarmNotFoundError({
            message: `Swarm ${input.swarmId} was not found.`,
          });
        }
        const existingRows = yield* sql<SwarmMemberRow>`
          SELECT
            id, swarm_id, role_name, task_id, child_thread_id, provider_driver,
            provider_instance_id, auth_method, model_slug, isolation_mode,
            worktree_path, status, summary, created_at, updated_at
          FROM swarm_members
          WHERE swarm_id = ${input.swarmId} AND role_name = ${input.roleName}
          LIMIT 1
        `.pipe(wrapSqlError("Failed to look up swarm member."));
        const existing = existingRows[0];
        const id = existing?.id ?? input.id ?? (yield* random.uuidV4());
        const taskId = input.taskId === undefined ? (existing?.task_id ?? null) : input.taskId;
        const childThreadId =
          input.childThreadId === undefined
            ? (existing?.child_thread_id ?? null)
            : input.childThreadId;
        const providerDriver =
          input.providerDriver === undefined
            ? (existing?.provider_driver ?? null)
            : input.providerDriver;
        const providerInstanceId =
          input.providerInstanceId === undefined
            ? (existing?.provider_instance_id ?? null)
            : input.providerInstanceId;
        const authMethod =
          input.authMethod === undefined ? (existing?.auth_method ?? null) : input.authMethod;
        const modelSlug =
          input.modelSlug === undefined ? (existing?.model_slug ?? null) : input.modelSlug;
        const isolationMode = input.isolationMode ?? existing?.isolation_mode ?? "worktree";
        const worktreePath =
          input.worktreePath === undefined ? (existing?.worktree_path ?? null) : input.worktreePath;
        const status = input.status ?? existing?.status ?? "queued";
        const summary = input.summary === undefined ? (existing?.summary ?? null) : input.summary;
        const createdAt = existing?.created_at ?? now;

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
              INSERT INTO swarm_members (
                id, swarm_id, role_name, task_id, child_thread_id, provider_driver,
                provider_instance_id, auth_method, model_slug, isolation_mode,
                worktree_path, status, summary, created_at, updated_at
              )
              VALUES (
                ${id}, ${input.swarmId}, ${input.roleName}, ${taskId}, ${childThreadId},
                ${providerDriver}, ${providerInstanceId}, ${authMethod}, ${modelSlug},
                ${isolationMode}, ${worktreePath}, ${status}, ${summary}, ${createdAt}, ${now}
              )
              ON CONFLICT (swarm_id, role_name) DO UPDATE SET
                task_id = excluded.task_id,
                child_thread_id = excluded.child_thread_id,
                provider_driver = excluded.provider_driver,
                provider_instance_id = excluded.provider_instance_id,
                auth_method = excluded.auth_method,
                model_slug = excluded.model_slug,
                isolation_mode = excluded.isolation_mode,
                worktree_path = excluded.worktree_path,
                status = excluded.status,
                summary = excluded.summary,
                updated_at = excluded.updated_at
            `;
              yield* sql`
              UPDATE swarm_sessions SET updated_at = ${now} WHERE id = ${input.swarmId}
            `;
            }),
          )
          .pipe(wrapSqlError("Failed to save swarm member."));

        return rowToMember({
          id,
          swarm_id: input.swarmId,
          role_name: input.roleName,
          task_id: taskId,
          child_thread_id: childThreadId,
          provider_driver: providerDriver,
          provider_instance_id: providerInstanceId,
          auth_method: authMethod,
          model_slug: modelSlug,
          isolation_mode: isolationMode,
          worktree_path: worktreePath,
          status,
          summary,
          created_at: createdAt,
          updated_at: now,
        });
      }),
    );

  const postMessage: SwarmBoardStoreShape["postMessage"] = (swarmId, input) =>
    writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const body = input.body.trim();
        const authorRole = input.authorRole.trim();
        if (!body || !authorRole) {
          return yield* new SwarmValidationError({
            message: "Message authorRole and body must be non-empty.",
          });
        }
        const now = DateTime.formatIso(yield* DateTime.now);
        const kind = input.kind ?? "note";
        const targetRole = input.targetRole?.trim() || null;
        const authorThreadId = input.authorThreadId ?? null;

        const inserted = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const sessionRows = yield* sql<{ readonly id: string }>`
              SELECT id FROM swarm_sessions WHERE id = ${swarmId} LIMIT 1
            `;
              if (sessionRows.length === 0) {
                return null;
              }
              const maxRows = yield* sql<{ readonly nextSeq: number }>`
              SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq
              FROM swarm_board_messages
              WHERE swarm_id = ${swarmId}
            `;
              const seq = maxRows[0]?.nextSeq ?? 1;
              yield* sql`
              INSERT INTO swarm_board_messages (
                swarm_id, seq, author_role, author_thread_id, kind, target_role, body, created_at
              )
              VALUES (
                ${swarmId}, ${seq}, ${authorRole}, ${authorThreadId}, ${kind}, ${targetRole}, ${body}, ${now}
              )
            `;
              yield* sql`
              UPDATE swarm_sessions SET updated_at = ${now} WHERE id = ${swarmId}
            `;
              return rowToMessage({
                swarm_id: swarmId,
                seq,
                author_role: authorRole,
                author_thread_id: authorThreadId,
                kind,
                target_role: targetRole,
                body,
                created_at: now,
              });
            }),
          )
          .pipe(wrapSqlError("Failed to post message to swarm board."));

        if (inserted === null) {
          return yield* new SwarmNotFoundError({
            message: `Swarm ${swarmId} was not found.`,
          });
        }
        return inserted;
      }),
    );

  const readBoard: SwarmBoardStoreShape["readBoard"] = Effect.fn("SwarmBoardStore.readBoard")(
    function* (swarmId, options) {
      const rows = yield* sql<SwarmSessionRow>`
        SELECT id, project_id, coordinator_thread_id, title, goal, status, created_at, updated_at
        FROM swarm_sessions
        WHERE id = ${swarmId}
        LIMIT 1
      `.pipe(wrapSqlError("Failed to load swarm session."));
      return yield* loadSnapshotBySessionRow(rows[0], options?.afterSeq);
    },
  );

  const updateStatus: SwarmBoardStoreShape["updateStatus"] = (swarmId, status) =>
    writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const updated = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<SwarmSessionRow>`
              SELECT id, project_id, coordinator_thread_id, title, goal, status, created_at, updated_at
              FROM swarm_sessions
              WHERE id = ${swarmId}
              LIMIT 1
            `;
              const existing = rows[0];
              if (existing === undefined) return null;
              yield* sql`
              UPDATE swarm_sessions
              SET status = ${status}, updated_at = ${now}
              WHERE id = ${swarmId}
            `;
              if (status === "cancelled") {
                yield* sql`
                UPDATE swarm_members
                SET status = 'cancelled', updated_at = ${now}
                WHERE swarm_id = ${swarmId} AND status IN ('queued', 'working')
              `;
              }
              return rowToSession({ ...existing, status, updated_at: now });
            }),
          )
          .pipe(wrapSqlError("Failed to update swarm session status."));
        return updated;
      }),
    );

  const syncLiveMembers: SwarmBoardStoreShape["syncLiveMembers"] = Effect.fn(
    "SwarmBoardStore.syncLiveMembers",
  )(function* (swarmId) {
    const tableRows = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN ('orchestration_v2_projection_subagents', 'orchestration_v2_projection_threads')
    `.pipe(wrapSqlError("Failed to inspect live projection tables."));
    const tables = new Set(tableRows.map((row) => row.name));
    const hasSubagents = tables.has("orchestration_v2_projection_subagents");
    const hasThreads = tables.has("orchestration_v2_projection_threads");
    if (!hasSubagents && !hasThreads) return;

    const sessionRows = yield* sql<{ readonly status: SwarmSessionStatus }>`
      SELECT status FROM swarm_sessions WHERE id = ${swarmId} LIMIT 1
    `.pipe(wrapSqlError("Failed to read swarm status for sync."));
    const sessionStatus = sessionRows[0]?.status;
    if (sessionStatus === undefined) return;

    const memberRows = yield* sql<SwarmMemberRow>`
      SELECT
        id, swarm_id, role_name, task_id, child_thread_id, provider_driver,
        provider_instance_id, auth_method, model_slug, isolation_mode,
        worktree_path, status, summary, created_at, updated_at
      FROM swarm_members
      WHERE swarm_id = ${swarmId}
    `.pipe(wrapSqlError("Failed to read swarm members for sync."));

    const updates: Array<{
      readonly id: string;
      readonly status: SwarmMemberStatus;
      readonly summary: string | null;
      readonly worktreePath: string | null;
    }> = [];

    for (const member of memberRows) {
      let nextStatus = member.status;
      let nextSummary = member.summary;
      let nextWorktreePath = member.worktree_path;

      if (hasSubagents && member.task_id !== null) {
        const subagentRows = yield* sql<{
          readonly status: string;
          readonly result_text: string | null;
        }>`
          SELECT
            status,
            json_extract(payload_json, '$.result') AS result_text
          FROM orchestration_v2_projection_subagents
          WHERE subagent_id = ${member.task_id}
          LIMIT 1
        `.pipe(wrapSqlError("Failed to read live subagent state."));
        const subagent = subagentRows[0];
        if (subagent !== undefined) {
          if (!(sessionStatus === "cancelled" && member.status === "cancelled")) {
            nextStatus = mapSubagentStatusToSwarmMemberStatus(subagent.status, member.status);
          }
          if (
            nextSummary === null &&
            typeof subagent.result_text === "string" &&
            subagent.result_text.trim() !== ""
          ) {
            nextSummary = subagent.result_text;
          }
        }
      }

      if (hasThreads && member.child_thread_id !== null && nextWorktreePath === null) {
        const threadRows = yield* sql<{ readonly worktree_path: string | null }>`
          SELECT json_extract(payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${member.child_thread_id}
          LIMIT 1
        `.pipe(wrapSqlError("Failed to read child thread worktree path."));
        const resolvedPath = threadRows[0]?.worktree_path;
        if (typeof resolvedPath === "string" && resolvedPath.trim() !== "") {
          nextWorktreePath = resolvedPath;
        }
      }

      if (
        nextStatus !== member.status ||
        nextSummary !== member.summary ||
        nextWorktreePath !== member.worktree_path
      ) {
        updates.push({
          id: member.id,
          status: nextStatus,
          summary: nextSummary,
          worktreePath: nextWorktreePath,
        });
      }
    }

    if (updates.length === 0) return;

    yield* writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql.withTransaction(
          Effect.gen(function* () {
            for (const update of updates) {
              yield* sql`
                UPDATE swarm_members
                SET
                  status = ${update.status},
                  summary = ${update.summary},
                  worktree_path = ${update.worktreePath},
                  updated_at = ${now}
                WHERE id = ${update.id}
              `;
            }
          }),
        );
      }).pipe(wrapSqlError("Failed to persist live swarm member sync.")),
    );
  });

  return SwarmBoardStore.of({
    ensureSessionForThread,
    getByThread,
    getById,
    findByMemberThread,
    listByProject,
    addOrUpdateMember,
    postMessage,
    readBoard,
    updateStatus,
    syncLiveMembers,
  });
});

export const layer: Layer.Layer<
  SwarmBoardStore,
  never,
  SqlClient.SqlClient | SecureRandom.SecureRandom
> = Layer.effect(SwarmBoardStore, make);
