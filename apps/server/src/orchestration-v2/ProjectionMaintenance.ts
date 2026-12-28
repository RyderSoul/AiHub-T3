import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EVENT_LOG_PRUNE_MARK,
  EVENT_LOG_PRUNED_THROUGH,
} from "../persistence/OrchestrationEventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { expiredOutputMark, makeStepRetention } from "./StepRetention.ts";

export class ProjectionMaintenanceError extends Schema.TaggedError<ProjectionMaintenanceError>()(
  "ProjectionMaintenanceError",
  {
    operation: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ProjectionMaintenanceV2Shape {
  /**
   * Deletes events the projections already cover once they are older than the retained history,
   * then purges any deleted thread that still holds conversation content.
   */
  readonly pruneEventStore: (
    betweenPages?: Effect.Effect<void>,
    options?: { readonly offline?: boolean },
  ) => Effect.Effect<
    {
      readonly deletedEventCount: number;
      readonly deletedReceiptCount: number;
      readonly purgedRowCount: number;
      readonly reclaimableBytes: number;
    },
    ProjectionMaintenanceError
  >;
  /**
   * Removes a deleted thread's conversation, and that of deleted run-fork sources it alone kept.
   * Returns the number of rows removed.
   */
  readonly purgeDeletedThread: (
    threadId: ThreadId,
    options?: { readonly ignorePendingOutbox?: boolean | undefined },
  ) => Effect.Effect<number, ProjectionMaintenanceError>;
  /**
   * Deletes the steps of idle threads, the tool output from before a compaction, and the nodes of
   * finished steps, which repeat their items.
   */
  readonly pruneSteps: (options?: { readonly betweenPages?: Effect.Effect<void> }) => Effect.Effect<
    {
      readonly deletedStepCount: number;
      readonly expiredOutputCount: number;
      readonly deletedNodeCount: number;
    },
    ProjectionMaintenanceError
  >;
}

export class ProjectionMaintenanceV2 extends Context.Service<
  ProjectionMaintenanceV2,
  ProjectionMaintenanceV2Shape
>()("t3/orchestration-v2/ProjectionMaintenance/ProjectionMaintenanceV2") {}

// Reconnect replay and command-id retries read this tail; older cursors resync from a snapshot.
const RETAINED_EVENT_HISTORY = Duration.days(1);
// Small pages bound work on the reader worker and synchronous fallback.
const PAGE_SIZE = 50;
const REFERENCE_SCAN_WINDOW = 1000;
const HEAD_SCAN_STREAMS = 500;
// Only the v2 migration made legacy receipts, so every later receipt has a higher rowid. This
// holds the newest legacy thread receipt a pass left, and later passes read no further.
const LEGACY_RECEIPTS_THROUGH = "legacy-receipts-through";
// Placeholder title retained as an exported constant for compatibility with older callers/tests.
export const DELETED_THREAD_TITLE = "Deleted thread";

// Core V2/V1 tables referencing a thread directly by `thread_id`.
export const DELETED_THREAD_CONTENT_TABLES = [
  "orchestration_v2_turn_item_positions",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_runs",
  "orchestration_v2_projection_subagents",
  "orchestration_v2_projection_context_handoffs",
  "orchestration_v2_projection_runtime_requests",
  "orchestration_v2_projection_plans",
  "mcp_app_model_context",
  "projection_thread_messages",
] as const;

export interface ThreadSqlCleanupMetadata {
  readonly threadId: ThreadId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly scopeIds: ReadonlyArray<string>;
  readonly scopeCwds: ReadonlyArray<string>;
  readonly runIds: ReadonlyArray<string>;
  readonly activeProviderSessionIds: ReadonlyArray<string>;
  readonly preservedWorktreePaths: ReadonlyArray<string>;
  readonly preservedBranches: ReadonlyArray<string>;
  readonly preservedScopeIds: ReadonlyArray<string>;
  readonly remainingForkReferencedThreadIds: ReadonlyArray<string>;
}

const maintenanceSqlClients = new WeakMap<ProjectionMaintenanceV2Shape, SqlClient.SqlClient>();

export function getSqlClientForMaintenance(
  maintenance: ProjectionMaintenanceV2Shape,
): SqlClient.SqlClient | undefined {
  return maintenanceSqlClients.get(maintenance);
}

const listExistingTables = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `.pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))));

/**
 * Reads all Git/worktree/fork metadata for a thread before its SQLite rows are permanently purged.
 */
export const readThreadCleanupMetadata = Effect.fn(
  "ProjectionMaintenance.readThreadCleanupMetadata",
)(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
): Effect.fn.Return<ThreadSqlCleanupMetadata, import("effect/sql/SqlError").SqlError> {
  const tables = yield* listExistingTables(sql).pipe(NodeSqliteClient.readOnly);

  let worktreePath: string | null = null;
  let branch: string | null = null;
  let projectId: string | null = null;
  let projectWorkspaceRoot: string | null = null;

  if (tables.has("orchestration_v2_projection_threads")) {
    const rows = tables.has("projection_projects")
      ? yield* sql<{
          readonly projectId: string;
          readonly branch: string | null;
          readonly worktreePath: string | null;
          readonly workspaceRoot: string | null;
        }>`
            SELECT
              t.project_id AS "projectId",
              json_extract(t.payload_json, '$.branch') AS branch,
              json_extract(t.payload_json, '$.worktreePath') AS "worktreePath",
              p.workspace_root AS "workspaceRoot"
            FROM orchestration_v2_projection_threads t
            LEFT JOIN projection_projects p ON p.project_id = t.project_id
            WHERE t.thread_id = ${threadId}
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly)
      : yield* sql<{
          readonly projectId: string;
          readonly branch: string | null;
          readonly worktreePath: string | null;
          readonly workspaceRoot: string | null;
        }>`
            SELECT
              project_id AS "projectId",
              json_extract(payload_json, '$.branch') AS branch,
              json_extract(payload_json, '$.worktreePath') AS "worktreePath",
              NULL AS "workspaceRoot"
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly);
    if (rows[0]) {
      projectId = rows[0].projectId;
      branch = rows[0].branch;
      worktreePath = rows[0].worktreePath;
      projectWorkspaceRoot = rows[0].workspaceRoot;
    }
  }

  if (projectId === null && tables.has("projection_threads")) {
    const rows = tables.has("projection_projects")
      ? yield* sql<{
          readonly projectId: string;
          readonly branch: string | null;
          readonly worktreePath: string | null;
          readonly workspaceRoot: string | null;
        }>`
            SELECT
              t.project_id AS "projectId",
              t.branch AS branch,
              t.worktree_path AS "worktreePath",
              p.workspace_root AS "workspaceRoot"
            FROM projection_threads t
            LEFT JOIN projection_projects p ON p.project_id = t.project_id
            WHERE t.thread_id = ${threadId}
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly)
      : [];
    if (rows[0]) {
      projectId = rows[0].projectId;
      branch = rows[0].branch;
      worktreePath = rows[0].worktreePath;
      projectWorkspaceRoot = rows[0].workspaceRoot;
    }
  }

  const scopeRows = tables.has("orchestration_v2_projection_checkpoint_scopes")
    ? yield* sql<{ readonly scopeId: string; readonly cwd: string | null }>`
          SELECT scope_id AS "scopeId", json_extract(payload_json, '$.cwd') AS cwd
          FROM orchestration_v2_projection_checkpoint_scopes
          WHERE thread_id = ${threadId}
        `.pipe(NodeSqliteClient.readOnly)
    : [];

  const runRows = tables.has("orchestration_v2_projection_runs")
    ? yield* sql<{ readonly runId: string }>`
          SELECT run_id AS "runId"
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
        `.pipe(NodeSqliteClient.readOnly)
    : [];

  const activeProviderSessionIds = tables.has("orchestration_v2_projection_provider_sessions")
    ? (yield* sql<{ readonly id: string }>`
            SELECT provider_session_id AS id
            FROM orchestration_v2_projection_provider_sessions
            WHERE thread_id = ${threadId} AND status <> 'stopped'
          `.pipe(NodeSqliteClient.readOnly)).map((row) => row.id)
    : [];

  const preservedWorktreePaths: string[] = [];
  const preservedBranches: string[] = [];
  const remainingForkReferencedThreadIds = new Set<string>();
  if (tables.has("orchestration_v2_projection_threads")) {
    const otherThreads = yield* sql<{
      readonly projectId: string;
      readonly worktreePath: string | null;
      readonly branch: string | null;
      readonly forkedFromThreadId: string | null;
    }>`
        SELECT
          project_id AS "projectId",
          json_extract(payload_json, '$.worktreePath') AS "worktreePath",
          json_extract(payload_json, '$.branch') AS branch,
          json_extract(payload_json, '$.forkedFrom.threadId') AS "forkedFromThreadId"
        FROM orchestration_v2_projection_threads
        WHERE thread_id <> ${threadId} AND deleted_at IS NULL
      `.pipe(NodeSqliteClient.readOnly);
    for (const row of otherThreads) {
      if (row.worktreePath) preservedWorktreePaths.push(row.worktreePath);
      if (row.branch && (projectId === null || row.projectId === projectId)) {
        preservedBranches.push(row.branch);
      }
      if (row.forkedFromThreadId) {
        remainingForkReferencedThreadIds.add(row.forkedFromThreadId);
      }
    }
  }

  const preservedScopeIds: string[] = tables.has("orchestration_v2_projection_checkpoint_scopes")
    ? (yield* sql<{ readonly scopeId: string }>`
            SELECT scope_id AS "scopeId"
            FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id <> ${threadId}
          `.pipe(NodeSqliteClient.readOnly)).map((row) => row.scopeId)
    : [];

  return {
    threadId,
    worktreePath,
    branch,
    projectWorkspaceRoot,
    scopeIds: scopeRows.map((row) => row.scopeId),
    scopeCwds: scopeRows.flatMap((row) => (row.cwd ? [row.cwd] : [])),
    runIds: runRows.map((row) => row.runId),
    activeProviderSessionIds,
    preservedWorktreePaths,
    preservedBranches,
    preservedScopeIds,
    remainingForkReferencedThreadIds: [...remainingForkReferencedThreadIds],
  };
});

/**
 * Transactionally deletes all SQLite rows referencing `threadId` in trigger-safe order.
 * If `requireDeletedTombstone` is true and a live row exists, returns 0 without deleting.
 */
export const hardPurgeThreadRows = Effect.fn("ProjectionMaintenance.hardPurgeThreadRows")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
    options?: { readonly requireDeletedTombstone?: boolean },
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const tables = yield* listExistingTables(sql);

        if (options?.requireDeletedTombstone === true) {
          if (tables.has("orchestration_v2_projection_threads")) {
            const v2Rows = yield* sql<{ readonly deleted_at: string | null }>`
            SELECT deleted_at FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
            LIMIT 1
          `;
            if (v2Rows[0] && v2Rows[0].deleted_at === null) {
              return 0;
            }
          }
          if (tables.has("projection_threads")) {
            const v1Rows = yield* sql<{ readonly deleted_at: string | null }>`
            SELECT deleted_at FROM projection_threads
            WHERE thread_id = ${threadId}
            LIMIT 1
          `;
            if (
              v1Rows[0] &&
              v1Rows[0].deleted_at === null &&
              (!tables.has("orchestration_v2_projection_threads") ||
                (yield* sql<{ readonly count: number }>`
                  SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads
                  WHERE thread_id = ${threadId}
                `)[0]?.count === 0)
            ) {
              return 0;
            }
          }
        }

        let deletedCount = 0;
        const runDelete = (
          tableName: string,
          stmt: Effect.Effect<ReadonlyArray<unknown>, import("effect/sql/SqlError").SqlError>,
        ) =>
          tables.has(tableName)
            ? stmt.pipe(Effect.tap((rows) => Effect.sync(() => (deletedCount += rows.length))))
            : Effect.void;

        const runIds = tables.has("orchestration_v2_projection_runs")
          ? (yield* sql<{ readonly run_id: string }>`
              SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
            `).map((row) => row.run_id)
          : [];

        const sessionIdSet = new Set<string>();
        for (const [table, column] of [
          ["orchestration_v2_projection_provider_session_bindings", "thread_id"],
          ["orchestration_v2_projection_provider_sessions", "thread_id"],
          ["orchestration_v2_projection_provider_threads", "thread_id"],
        ] as const) {
          if (!tables.has(table)) continue;
          const rows = yield* sql<{ readonly provider_session_id: string | null }>`
          SELECT provider_session_id FROM ${sql(table)} WHERE ${sql(column)} = ${threadId}
        `;
          for (const row of rows) {
            if (row.provider_session_id) sessionIdSet.add(row.provider_session_id);
          }
        }

        // 1. Leaf projection rows & triggers: turn_items before runs & counts; messages triggers FTS5 delete.
        yield* runDelete(
          "orchestration_v2_turn_item_positions",
          sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_turn_items",
          sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_messages",
          sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_nodes",
          sql`DELETE FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_provider_turns",
          sql`DELETE FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_run_attempts",
          sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );

        if (tables.has("agent_feedback")) {
          yield* runDelete(
            "agent_feedback",
            runIds.length > 0
              ? sql`
                DELETE FROM agent_feedback
                WHERE thread_id = ${threadId} OR run_id IN ${sql.in(runIds)}
                RETURNING 1 AS d
              `
              : sql`DELETE FROM agent_feedback WHERE thread_id = ${threadId} RETURNING 1 AS d`,
          );
        }
        if (tables.has("workflow_steps")) {
          yield* runDelete(
            "workflow_steps",
            sql`DELETE FROM workflow_steps WHERE thread_id = ${threadId} RETURNING 1 AS d`,
          );
        }

        yield* runDelete(
          "orchestration_v2_projection_runs",
          sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_turn_item_counts",
          sql`DELETE FROM orchestration_v2_projection_turn_item_counts WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_thread_item_counts",
          sql`DELETE FROM orchestration_v2_projection_thread_item_counts WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_checkpoints",
          sql`DELETE FROM orchestration_v2_projection_checkpoints WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_checkpoint_scopes",
          sql`DELETE FROM orchestration_v2_projection_checkpoint_scopes WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_runtime_requests",
          sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_plans",
          sql`DELETE FROM orchestration_v2_projection_plans WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_context_handoffs",
          sql`DELETE FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_context_transfers",
          sql`
          DELETE FROM orchestration_v2_projection_context_transfers
          WHERE source_thread_id = ${threadId} OR target_thread_id = ${threadId}
          RETURNING 1 AS d
        `,
        );
        yield* runDelete(
          "orchestration_v2_projection_subagents",
          sql`
          DELETE FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${threadId} OR child_thread_id = ${threadId}
          RETURNING 1 AS d
        `,
        );

        // 2. Provider session bindings / sessions / threads (preserve sessions shared with other live bindings).
        yield* runDelete(
          "orchestration_v2_projection_provider_session_bindings",
          sql`
          DELETE FROM orchestration_v2_projection_provider_session_bindings
          WHERE thread_id = ${threadId}
          RETURNING 1 AS d
        `,
        );
        for (const sessionId of sessionIdSet) {
          const survivingBindings = tables.has(
            "orchestration_v2_projection_provider_session_bindings",
          )
            ? yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id
              FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${sessionId}
              LIMIT 1
            `
            : [];
          const otherThreadId = survivingBindings[0]?.thread_id;
          if (otherThreadId !== undefined) {
            if (tables.has("orchestration_v2_projection_provider_sessions")) {
              yield* sql`
              UPDATE orchestration_v2_projection_provider_sessions
              SET thread_id = ${otherThreadId}
              WHERE provider_session_id = ${sessionId} AND thread_id = ${threadId}
            `;
            }
            if (
              tables.has("orchestration_v2_projection_provider_threads") &&
              tables.has("orchestration_v2_projection_runs")
            ) {
              yield* sql`
              UPDATE orchestration_v2_projection_provider_threads
              SET thread_id = ${otherThreadId}
              WHERE provider_session_id = ${sessionId}
                AND thread_id = ${threadId}
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS run
                  WHERE run.thread_id = ${otherThreadId}
                    AND run.provider_thread_id = orchestration_v2_projection_provider_threads.provider_thread_id
                )
            `;
            }
            yield* runDelete(
              "orchestration_v2_projection_provider_threads",
              sql`
              DELETE FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId}
              RETURNING 1 AS d
            `,
            );
          } else {
            yield* runDelete(
              "orchestration_v2_projection_provider_threads",
              sql`
              DELETE FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} OR provider_session_id = ${sessionId}
              RETURNING 1 AS d
            `,
            );
            yield* runDelete(
              "orchestration_v2_projection_provider_sessions",
              sql`
              DELETE FROM orchestration_v2_projection_provider_sessions
              WHERE thread_id = ${threadId} OR provider_session_id = ${sessionId}
              RETURNING 1 AS d
            `,
            );
          }
        }
        yield* runDelete(
          "orchestration_v2_projection_provider_threads",
          sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_provider_sessions",
          sql`DELETE FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );

        // 3. Auxiliary runtime / app / automation state.
        yield* runDelete(
          "provider_session_runtime",
          sql`DELETE FROM provider_session_runtime WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "mcp_app_model_context",
          sql`DELETE FROM mcp_app_model_context WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );

        const coordinatorSwarmIds = tables.has("swarm_sessions")
          ? (yield* sql<{ readonly id: string }>`
              SELECT id FROM swarm_sessions WHERE coordinator_thread_id = ${threadId}
            `).map((row) => row.id)
          : [];
        if (tables.has("swarm_board_messages")) {
          yield* runDelete(
            "swarm_board_messages",
            coordinatorSwarmIds.length > 0
              ? sql`
                  DELETE FROM swarm_board_messages
                  WHERE author_thread_id = ${threadId} OR swarm_id IN ${sql.in(coordinatorSwarmIds)}
                  RETURNING 1 AS d
                `
              : sql`
                  DELETE FROM swarm_board_messages
                  WHERE author_thread_id = ${threadId}
                  RETURNING 1 AS d
                `,
          );
        }
        if (tables.has("swarm_members")) {
          yield* runDelete(
            "swarm_members",
            coordinatorSwarmIds.length > 0
              ? sql`
                  DELETE FROM swarm_members
                  WHERE child_thread_id = ${threadId} OR swarm_id IN ${sql.in(coordinatorSwarmIds)}
                  RETURNING 1 AS d
                `
              : sql`
                  DELETE FROM swarm_members
                  WHERE child_thread_id = ${threadId}
                  RETURNING 1 AS d
                `,
          );
        }
        if (tables.has("swarm_sessions")) {
          yield* runDelete(
            "swarm_sessions",
            sql`DELETE FROM swarm_sessions WHERE coordinator_thread_id = ${threadId} RETURNING 1 AS d`,
          );
        }
        if (tables.has("scheduled_tasks")) {
          for (const webhookChild of [
            "scheduled_task_webhook_deliveries",
            "scheduled_task_webhook_relay_deliveries",
            "scheduled_task_webhook_replay_keys",
            "scheduled_task_webhook_pending",
          ] as const) {
            yield* runDelete(
              webhookChild,
              sql`
              DELETE FROM ${sql(webhookChild)}
              WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
              RETURNING 1 AS d
            `,
            );
          }
          yield* runDelete(
            "scheduled_tasks",
            sql`DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING 1 AS d`,
          );
        }

        // 4. Launch workflows, legacy import markers, outbox, command receipts, and events.
        yield* runDelete(
          "orchestration_v2_thread_launch_workflows",
          sql`DELETE FROM orchestration_v2_thread_launch_workflows WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_legacy_imports",
          sql`DELETE FROM orchestration_v2_legacy_imports WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_effect_outbox",
          sql`DELETE FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_projection_metadata",
          sql`DELETE FROM orchestration_v2_projection_metadata WHERE projection_name = ${expiredOutputMark(threadId)} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_v2_command_receipts",
          sql`DELETE FROM orchestration_v2_command_receipts WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_command_receipts",
          sql`
          DELETE FROM orchestration_command_receipts
          WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
          RETURNING 1 AS d
        `,
        );
        yield* runDelete(
          "orchestration_v2_events",
          sql`DELETE FROM orchestration_v2_events WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );
        yield* runDelete(
          "orchestration_events",
          sql`
          DELETE FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${threadId}
          RETURNING 1 AS d
        `,
        );

        // 5. V1 legacy tables (including historical tables if present in older DB schemas).
        for (const v1Table of [
          "projection_thread_messages",
          "projection_thread_sessions",
          "projection_thread_pull_requests",
          "projection_thread_activities",
          "projection_pending_approvals",
          "checkpoint_diff_blobs",
        ] as const) {
          yield* runDelete(
            v1Table,
            sql`DELETE FROM ${sql(v1Table)} WHERE thread_id = ${threadId} RETURNING 1 AS d`,
          );
        }
        if (tables.has("projection_turns")) {
          yield* runDelete(
            "projection_turns",
            sql`
            DELETE FROM projection_turns
            WHERE thread_id = ${threadId} OR source_proposed_plan_thread_id = ${threadId}
            RETURNING 1 AS d
          `,
          );
        }
        if (tables.has("projection_thread_proposed_plans")) {
          yield* runDelete(
            "projection_thread_proposed_plans",
            sql`
            DELETE FROM projection_thread_proposed_plans
            WHERE thread_id = ${threadId} OR implementation_thread_id = ${threadId}
            RETURNING 1 AS d
          `,
          );
        }
        yield* runDelete(
          "projection_threads",
          sql`DELETE FROM projection_threads WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );

        // 6. Thread tombstone itself.
        yield* runDelete(
          "orchestration_v2_projection_threads",
          sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} RETURNING 1 AS d`,
        );

        return deletedCount;
      }),
    );
  },
);

/**
 * Returns deleted thread IDs whose rows can be permanently purged without breaking
 * live run-fork descendants, active delegated child threads, pending merge-backs,
 * or (unless `ignorePendingOutbox` is true) active effect-outbox work.
 */
export const findPurgeableDeletedThreadIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  deletedThreadId?: ThreadId | undefined,
  options?: { readonly ignorePendingOutbox?: boolean | undefined },
) {
  const tables = yield* listExistingTables(sql).pipe(NodeSqliteClient.readOnly);
  const ids = new Set<string>();
  const blocked = new Set<string>();
  const outboxBusy = new Set<string>();

  if (tables.has("orchestration_v2_projection_threads")) {
    const hasTransfers = tables.has("orchestration_v2_projection_context_transfers");
    const hasSubagents = tables.has("orchestration_v2_projection_subagents");
    const hasOutbox = tables.has("orchestration_v2_effect_outbox");
    const hasCheckpointScopes = tables.has("orchestration_v2_projection_checkpoint_scopes");

    const shownCte = hasTransfers
      ? sql`
          WITH RECURSIVE shown(thread_id) AS (
            SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
            UNION
            SELECT transfer.source_thread_id
            FROM orchestration_v2_projection_context_transfers AS transfer
            JOIN orchestration_v2_projection_threads AS target
              ON target.thread_id = transfer.target_thread_id
            WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
              AND target.deleted_at IS NULL
            UNION
            SELECT CASE WHEN json_valid(fork.payload_json)
              THEN CASE WHEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
                THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
              ELSE (
                SELECT transfer.source_thread_id
                FROM orchestration_v2_projection_context_transfers AS transfer
                WHERE transfer.type = 'fork' AND transfer.target_thread_id = fork.thread_id
              ) END
            FROM shown
            JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
          )
        `
      : sql`
          WITH RECURSIVE shown(thread_id) AS (
            SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL
            UNION
            SELECT CASE WHEN json_valid(fork.payload_json)
              THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
            FROM shown
            JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
            WHERE (CASE WHEN json_valid(fork.payload_json)
              THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
          )
        `;

    const blockedRows = yield* sql<{ readonly thread_id: string }>`
      ${shownCte}
      SELECT thread_id FROM shown WHERE thread_id IS NOT NULL
      ${
        hasSubagents
          ? sql`
              UNION
              SELECT task.child_thread_id AS thread_id
              FROM orchestration_v2_projection_subagents AS task
              JOIN orchestration_v2_projection_threads AS parent ON parent.thread_id = task.thread_id
              WHERE task.status IN ('idle', 'pending', 'running', 'waiting')
                AND parent.deleted_at IS NULL
                AND task.child_thread_id IS NOT NULL
            `
          : sql``
      }
      ${
        hasCheckpointScopes && deletedThreadId === undefined
          ? sql`
              UNION
              SELECT DISTINCT thread_id
              FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id IS NOT NULL
            `
          : sql``
      }
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of blockedRows) blocked.add(row.thread_id);

    if (options?.ignorePendingOutbox !== true && hasOutbox) {
      const busyRows = yield* sql<{ readonly thread_id: string }>`
        SELECT DISTINCT thread_id
        FROM orchestration_v2_effect_outbox
        WHERE status IN ('pending', 'running')
          AND effect_type NOT IN ('thread-content.purge', 'thread-title.generate')
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of busyRows) outboxBusy.add(row.thread_id);
    }

    const candidateRows = yield* (
      deletedThreadId === undefined
        ? sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NOT NULL
              AND json_valid(payload_json)
          `
        : sql<{ readonly thread_id: string }>`
            WITH RECURSIVE candidate(thread_id) AS (
              SELECT ${deletedThreadId}
              UNION
              SELECT CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
              FROM candidate
              JOIN orchestration_v2_projection_threads AS fork
                ON fork.thread_id = candidate.thread_id
              WHERE (CASE WHEN json_valid(fork.payload_json)
                THEN json_extract(fork.payload_json, '$.forkedFrom.type') END) = 'run'
            )
            SELECT thread.thread_id
            FROM candidate
            JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = candidate.thread_id
            WHERE thread.deleted_at IS NOT NULL
              AND json_valid(thread.payload_json)
          `
    ).pipe(NodeSqliteClient.readOnly);
    for (const row of candidateRows) {
      if (!blocked.has(row.thread_id) && !outboxBusy.has(row.thread_id)) {
        ids.add(row.thread_id);
      }
    }
  }

  if (tables.has("projection_threads")) {
    const rows = yield* (
      deletedThreadId === undefined
        ? sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM projection_threads WHERE deleted_at IS NOT NULL
          `
        : sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM projection_threads
            WHERE thread_id = ${deletedThreadId} AND deleted_at IS NOT NULL
          `
    ).pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      if (!blocked.has(row.thread_id) && !outboxBusy.has(row.thread_id)) {
        ids.add(row.thread_id);
      }
    }
  }

  if (tables.has("orchestration_events")) {
    const rows = yield* (
      deletedThreadId === undefined
        ? sql<{ readonly stream_id: string }>`
            SELECT DISTINCT stream_id
            FROM orchestration_events
            WHERE aggregate_kind = 'thread'
              AND event_type = 'thread.deleted'
          `
        : sql<{ readonly stream_id: string }>`
            SELECT DISTINCT stream_id
            FROM orchestration_events
            WHERE aggregate_kind = 'thread'
              AND stream_id = ${deletedThreadId}
              AND event_type = 'thread.deleted'
          `
    ).pipe(NodeSqliteClient.readOnly);
    for (const row of rows) {
      if (!blocked.has(row.stream_id) && !outboxBusy.has(row.stream_id)) {
        ids.add(row.stream_id);
      }
    }
  }

  return [...ids].map((id) => ThreadId.make(id));
});

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
  readonly updated_at: string;
};

export const layer: Layer.Layer<ProjectionMaintenanceV2, never, SqlClient.SqlClient> = Layer.effect(
  ProjectionMaintenanceV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // Database recovery can leave blank payloads, and one malformed read fails the whole statement.
    // Only CASE guarantees that json_valid is checked first.
    const promptSequence = sql`CASE WHEN json_valid(payload_json) THEN
      CASE WHEN json_type(payload_json, '$.promptSequence') = 'integer'
        THEN json_extract(payload_json, '$.promptSequence') END
    END`;
    const isRunning = sql`(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.status') END
    ) IS 'running'`;

    const writeMetadata = (name: string, sequence: number, at: DateTime.Utc) => sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      VALUES (
        ${name},
        ${ProjectionStore.ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
        ${sequence},
        ${DateTime.formatIso(at)}
      )
      ON CONFLICT(projection_name) DO UPDATE SET
        last_sequence = excluded.last_sequence,
        updated_at = excluded.updated_at
    `;

    // Collects anchors whose prompt later rows borrow through promptSequence.
    const readPromptReferences = Effect.fnUntraced(function* (
      afterSequence: number,
      throughSequence: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = new Set<number>();
      for (let cursor = afterSequence; cursor < throughSequence;) {
        const windowEnd = Math.min(cursor + REFERENCE_SCAN_WINDOW, throughSequence);
        const rows = yield* sql<{ readonly prompt_sequence: number }>`
          SELECT ${promptSequence} AS prompt_sequence
          FROM orchestration_events
          WHERE sequence > ${cursor}
            AND sequence <= ${windowEnd}
            AND event_type IN ('subagent.updated', 'turn-item.updated')
            AND ${promptSequence} IS NOT NULL
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of rows) referenced.add(row.prompt_sequence);
        cursor = windowEnd;
        yield* betweenPages;
      }
      return referenced;
    });

    const pruneEvents = Effect.fnUntraced(function* (
      throughSequence: number,
      head: number,
      betweenPages: Effect.Effect<void>,
    ) {
      const referenced = yield* readPromptReferences(throughSequence, head, betweenPages);
      // Stream heads at or below the boundary are kept, so the anchors they borrow must stay too.
      // Walks streams in descending key order, one index seek per stream landing on its head, so
      // each page stays bounded however long or many the streams are. A later page's seed row is
      // only the cursor: its NULL sequence joins no event.
      let below: { readonly kind: string; readonly stream: string } | undefined;
      while (true) {
        const start = below
          ? sql`SELECT ${below.kind}, ${below.stream}, NULL, 0`
          : sql`
              SELECT aggregate_kind, stream_id, sequence, 1 FROM (
                SELECT aggregate_kind, stream_id, sequence FROM orchestration_events
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            `;
        const heads = yield* sql<{
          readonly aggregate_kind: string;
          readonly stream_id: string;
          readonly prompt_sequence: number | null;
        }>`
          WITH RECURSIVE heads(aggregate_kind, stream_id, sequence, n) AS (
            ${start}
            UNION ALL
            SELECT event.aggregate_kind, event.stream_id, event.sequence, heads.n + 1
            FROM heads
            JOIN orchestration_events AS event ON event.sequence = coalesce(
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind = heads.aggregate_kind AND stream_id < heads.stream_id
                ORDER BY stream_id DESC, stream_version DESC
                LIMIT 1
              ),
              (
                SELECT sequence FROM orchestration_events
                WHERE aggregate_kind < heads.aggregate_kind
                ORDER BY aggregate_kind DESC, stream_id DESC, stream_version DESC
                LIMIT 1
              )
            )
            WHERE heads.n < ${HEAD_SCAN_STREAMS}
          )
          SELECT
            event.aggregate_kind,
            event.stream_id,
            CASE
              WHEN event.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
              THEN ${promptSequence}
            END AS prompt_sequence
          FROM heads
          JOIN orchestration_events AS event ON event.sequence = heads.sequence
          ORDER BY heads.n
        `.pipe(NodeSqliteClient.readOnly);
        for (const row of heads) {
          if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
        }
        yield* betweenPages;
        const last = heads.at(-1);
        if (last === undefined || heads.length < HEAD_SCAN_STREAMS) break;
        below = { kind: last.aggregate_kind, stream: last.stream_id };
      }
      let referencesThrough = head;
      let deleted = 0;
      let cursor = throughSequence + 1;
      while (cursor > 1) {
        const rows = yield* sql<{ readonly sequence: number; readonly prunable: number }>`
          SELECT
            event.sequence,
            CASE
              WHEN event.application_event_version = 1 THEN 0
              -- The legacy importer treats a thread without thread.created as not yet imported.
              WHEN event.event_type = 'thread.created' THEN 0
              -- Codex usage history reads the selection a run attempt started with.
              WHEN event.event_type = 'run.updated'
                AND ${isRunning} THEN 0
              -- The newest row keeps each stream's high water, stream_version, and snapshot sequence.
              WHEN event.stream_version = (
                SELECT MAX(newer.stream_version) FROM orchestration_events AS newer
                WHERE newer.aggregate_kind = event.aggregate_kind
                  AND newer.stream_id = event.stream_id
              ) THEN 0
              ELSE 1
            END AS prunable
          FROM orchestration_events AS event
          WHERE event.sequence < ${cursor}
          -- Newest first: a row borrowing its prompt goes before the anchor it borrows from.
          ORDER BY event.sequence DESC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const candidates = rows.filter((row) => row.prunable === 1).map((row) => row.sequence);
        // Never hold a transaction or the reader lock across a yield or a rest.
        yield* Effect.yieldNow;
        if (candidates.length > 0) {
          deleted += yield* sql.withTransaction(
            Effect.gen(function* () {
              // Rows appended since the reference scan may borrow a prompt from a candidate.
              const appended = yield* sql<{
                readonly sequence: number;
                readonly prompt_sequence: number | null;
              }>`
                SELECT
                  sequence,
                  CASE
                    WHEN event_type IN ('subagent.updated', 'turn-item.updated')
                    THEN ${promptSequence}
                  END AS prompt_sequence
                FROM orchestration_events
                WHERE sequence > ${referencesThrough}
              `;
              for (const row of appended) {
                if (row.prompt_sequence !== null) referenced.add(row.prompt_sequence);
                referencesThrough = Math.max(referencesThrough, row.sequence);
              }
              const obsolete = candidates.filter((sequence) => !referenced.has(sequence));
              if (obsolete.length === 0) return 0;
              yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
              return obsolete.length;
            }),
          );
          yield* Effect.yieldNow;
        }
        // Rest after every page, including the last, so the next loop starts a fresh slice.
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? 1;
      }
      return deleted;
    });

    const readChanges = Effect.fnUntraced(function* () {
      const [row] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
      return row?.count ?? 0;
    });

    // Offline repair holds exclusive access, so set-based deletes in one transaction skip per-page commits and correlated head lookups.
    const pruneEventsOffline = Effect.fnUntraced(function* (throughSequence: number, head: number) {
      if (throughSequence <= 0) return 0;
      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_stream_heads (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_stream_heads`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_stream_heads (sequence)
              SELECT MAX(sequence) FROM orchestration_events
              GROUP BY aggregate_kind, stream_id
            `;
            yield* sql`CREATE TEMP TABLE IF NOT EXISTS _prune_keep_sequences (sequence INTEGER PRIMARY KEY)`;
            yield* sql`DELETE FROM _prune_keep_sequences`;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT sequence FROM _prune_stream_heads
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT ${promptSequence}
              FROM _prune_stream_heads AS heads
              JOIN orchestration_events AS event ON event.sequence = heads.sequence
              WHERE heads.sequence <= ${throughSequence}
                AND event.event_type IN ('subagent.updated', 'turn-item.updated')
                AND ${promptSequence} IS NOT NULL
            `;
            yield* sql`
              INSERT OR IGNORE INTO _prune_keep_sequences (sequence)
              SELECT ${promptSequence}
              FROM orchestration_events
              WHERE sequence > ${throughSequence}
                AND sequence <= ${head}
                AND event_type IN ('subagent.updated', 'turn-item.updated')
                AND ${promptSequence} IS NOT NULL
            `;
            yield* sql`
              DELETE FROM orchestration_events
              WHERE sequence <= ${throughSequence}
                AND application_event_version <> 1
                AND event_type <> 'thread.created'
                AND NOT (
                  event_type = 'run.updated'
                  AND ${isRunning}
                )
                AND NOT EXISTS (
                  SELECT 1 FROM _prune_keep_sequences AS keep
                  WHERE keep.sequence = orchestration_events.sequence
                )
            `;
            return yield* readChanges();
          }),
        )
        .pipe(
          Effect.ensuring(
            sql`DROP TABLE IF EXISTS _prune_keep_sequences`.pipe(
              Effect.andThen(sql`DROP TABLE IF EXISTS _prune_stream_heads`),
              Effect.ignore,
            ),
          ),
        );
    });

    // Imported legacy threads are served from v2 rows; their v1 events and receipts have no reader.
    const pruneImportedLegacyHistory = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
      betweenPages: Effect.Effect<void>,
    ) {
      let deletedEventCount = 0;
      let deletedReceiptCount = 0;
      let legacyReceiptsThrough = 0;
      for (let cursor = 0; ;) {
        const rows = yield* sql<{ readonly sequence: number; readonly imported: number }>`
          SELECT
            event.sequence,
            event.aggregate_kind = 'thread' AND EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = event.stream_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_events AS event
            INDEXED BY idx_orchestration_events_application_sequence
          WHERE event.application_event_version = 1
            AND event.sequence > ${cursor}
            AND event.sequence <= ${throughSequence}
          ORDER BY event.sequence ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.sequence);
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(obsolete)}`;
          deletedEventCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.sequence ?? cursor;
      }
      for (let cursor = 0; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly command_id: string;
          readonly imported: number;
        }>`
          SELECT
            receipt.rowid AS row_id,
            receipt.command_id,
            EXISTS (
              SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
              WHERE legacy_import.thread_id = receipt.aggregate_id
                AND legacy_import.transcript_imported_at IS NOT NULL
            ) AS imported
          FROM orchestration_command_receipts AS receipt
          WHERE receipt.command_type = 'legacy'
            AND receipt.aggregate_kind = 'thread'
            AND receipt.rowid > ${cursor}
            AND receipt.rowid <= ${throughReceiptRowId}
          ORDER BY receipt.rowid ASC
          LIMIT ${PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const obsolete = rows.filter((row) => row.imported === 1).map((row) => row.command_id);
        for (const row of rows) {
          if (row.imported === 0) legacyReceiptsThrough = row.row_id;
        }
        yield* Effect.yieldNow;
        if (obsolete.length > 0) {
          yield* sql`DELETE FROM orchestration_command_receipts WHERE command_id IN ${sql.in(obsolete)}`;
          deletedReceiptCount += obsolete.length;
          yield* Effect.yieldNow;
        }
        yield* betweenPages;
        if (rows.length < PAGE_SIZE) break;
        cursor = rows.at(-1)?.row_id ?? cursor;
      }
      return { deletedEventCount, deletedReceiptCount, legacyReceiptsThrough };
    });

    const pruneImportedLegacyHistoryOffline = Effect.fnUntraced(function* (
      throughSequence: number,
      throughReceiptRowId: number,
    ) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            DELETE FROM orchestration_events
            WHERE application_event_version = 1
              AND sequence <= ${throughSequence}
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_events.stream_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedEventCount = yield* readChanges();
          if (throughReceiptRowId <= 0) {
            return { deletedEventCount, deletedReceiptCount: 0, legacyReceiptsThrough: 0 };
          }
          yield* sql`
            DELETE FROM orchestration_command_receipts
            WHERE rowid <= ${throughReceiptRowId}
              AND command_type = 'legacy'
              AND aggregate_kind = 'thread'
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = orchestration_command_receipts.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          const deletedReceiptCount = yield* readChanges();
          const [remaining] = yield* sql<{ readonly row_id: number }>`
            SELECT COALESCE(MAX(receipt.rowid), 0) AS row_id
            FROM orchestration_command_receipts AS receipt
            WHERE receipt.rowid <= ${throughReceiptRowId}
              AND receipt.command_type = 'legacy'
              AND receipt.aggregate_kind = 'thread'
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_legacy_imports AS legacy_import
                WHERE legacy_import.thread_id = receipt.aggregate_id
                  AND legacy_import.transcript_imported_at IS NOT NULL
              )
          `;
          return {
            deletedEventCount,
            deletedReceiptCount,
            legacyReceiptsThrough: remaining?.row_id ?? 0,
          };
        }),
      );
    });

    const purgeThreads = Effect.fnUntraced(function* (
      deletedThreadId: ThreadId | undefined,
      betweenPages: Effect.Effect<void>,
      options?: { readonly ignorePendingOutbox?: boolean | undefined },
    ) {
      const threadIds = yield* findPurgeableDeletedThreadIds(sql, deletedThreadId, options);
      let purged = 0;
      for (const threadId of threadIds) {
        purged += yield* hardPurgeThreadRows(sql, threadId, { requireDeletedTombstone: true });
        yield* Effect.yieldNow;
        yield* betweenPages;
      }
      return purged;
    });

    const purgeThreadsOffline = Effect.fnUntraced(function* () {
      const threadIds = yield* findPurgeableDeletedThreadIds(sql, undefined);
      if (threadIds.length === 0) return 0;
      let purged = 0;
      for (const threadId of threadIds) {
        purged += yield* hardPurgeThreadRows(sql, threadId, { requireDeletedTombstone: true });
      }
      return purged;
    });

    const purgeDeletedThread: ProjectionMaintenanceV2Shape["purgeDeletedThread"] = (
      threadId,
      options,
    ) =>
      purgeThreads(threadId, Effect.void, options).pipe(
        Effect.withSpan("ProjectionMaintenance.purgeDeletedThread"),
        Effect.mapError(
          (cause) => new ProjectionMaintenanceError({ operation: "purge deleted thread", cause }),
        ),
      );

    // A pass prunes through the mark the previous pass left once that mark is a day old, so
    // at least RETAINED_EVENT_HISTORY of events always remains. Receipts stay for idempotency.
    const pruneEventStore = Effect.fn("ProjectionMaintenance.pruneEventStore")(
      function* (
        betweenPages: Effect.Effect<void> = Effect.void,
        options?: { readonly offline?: boolean },
      ) {
        const offline = options?.offline === true;
        const now = yield* DateTime.now;
        const metadata = yield* sql<MetadataRow>`
          SELECT projection_name, last_sequence, updated_at
          FROM orchestration_v2_projection_metadata
          WHERE projection_name IN (
            'thread-projections', ${EVENT_LOG_PRUNE_MARK}, ${EVENT_LOG_PRUNED_THROUGH},
            ${LEGACY_RECEIPTS_THROUGH}
          )
        `.pipe(NodeSqliteClient.readOnly);
        const read = (name: string) => metadata.find((row) => row.projection_name === name);
        const projected = read("thread-projections")?.last_sequence ?? 0;
        const mark = read(EVENT_LOG_PRUNE_MARK);
        const prunedThrough = read(EVENT_LOG_PRUNED_THROUGH)?.last_sequence ?? 0;
        // Fixed bounds: foreground commits during the pass wait for the next one.
        const bounds = yield* sql<{ readonly sequence: number; readonly receipt_row_id: number }>`
          SELECT
            COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS sequence,
            COALESCE((SELECT MAX(rowid) FROM orchestration_command_receipts), 0) AS receipt_row_id
        `.pipe(NodeSqliteClient.readOnly);
        const head = bounds[0]?.sequence ?? 0;

        let deletedEventCount = 0;
        const markIsDue =
          mark !== undefined &&
          DateTime.toEpochMillis(now) - Date.parse(mark.updated_at) >=
            Duration.toMillis(RETAINED_EVENT_HISTORY);
        if (mark !== undefined && markIsDue) {
          const throughSequence = Math.max(Math.min(mark.last_sequence, projected), prunedThrough);
          if (throughSequence > prunedThrough) {
            // Publish the boundary first so resuming clients take a snapshot, never a partial replay.
            yield* writeMetadata(EVENT_LOG_PRUNED_THROUGH, throughSequence, now);
          }
          deletedEventCount += offline
            ? yield* pruneEventsOffline(throughSequence, head)
            : yield* pruneEvents(throughSequence, head, betweenPages);
        }
        if (mark === undefined || markIsDue) yield* writeMetadata(EVENT_LOG_PRUNE_MARK, head, now);

        // Catches threads deleted before purging existed, and any purge a crash interrupted.
        // It runs first so the legacy prune below takes the v1 events of threads it marks.
        const purgedRowCount = offline
          ? yield* purgeThreadsOffline()
          : yield* purgeThreads(undefined, betweenPages);

        const receiptRowId = bounds[0]?.receipt_row_id ?? 0;
        const legacyReceiptsThrough = read(LEGACY_RECEIPTS_THROUGH)?.last_sequence;
        const throughReceiptRowId = Math.min(receiptRowId, legacyReceiptsThrough ?? receiptRowId);
        const legacy = offline
          ? yield* pruneImportedLegacyHistoryOffline(head, throughReceiptRowId)
          : yield* pruneImportedLegacyHistory(head, throughReceiptRowId, betweenPages);
        deletedEventCount += legacy.deletedEventCount;
        if (legacy.legacyReceiptsThrough !== legacyReceiptsThrough) {
          yield* writeMetadata(LEGACY_RECEIPTS_THROUGH, legacy.legacyReceiptsThrough, now);
        }

        const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
        const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
        const reclaimableBytes =
          (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);

        return {
          deletedEventCount,
          deletedReceiptCount: legacy.deletedReceiptCount,
          purgedRowCount,
          reclaimableBytes,
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune event store", cause }),
      ),
    );

    const steps = makeStepRetention(sql);
    const pruneSteps = Effect.fn("ProjectionMaintenance.pruneSteps")(
      function* ({
        betweenPages = Effect.void,
      }: {
        readonly betweenPages?: Effect.Effect<void>;
      } = {}) {
        const now = yield* DateTime.now;
        return {
          deletedStepCount: yield* steps.deleteIdleSteps(now, betweenPages),
          expiredOutputCount: yield* steps.expireCompactedOutput(now, betweenPages),
          deletedNodeCount: yield* steps.deleteStepNodes(betweenPages),
        };
      },
      Effect.mapError(
        (cause) => new ProjectionMaintenanceError({ operation: "prune steps", cause }),
      ),
    );

    const service = ProjectionMaintenanceV2.of({ pruneEventStore, purgeDeletedThread, pruneSteps });
    maintenanceSqlClients.set(service, sql);
    return service;
  }),
);
