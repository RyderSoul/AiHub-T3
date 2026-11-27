import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarm_sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      coordinator_thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_swarm_sessions_coordinator_thread_id
      ON swarm_sessions (coordinator_thread_id, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_swarm_sessions_project_id
      ON swarm_sessions (project_id, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarm_members (
      id TEXT PRIMARY KEY,
      swarm_id TEXT NOT NULL,
      role_name TEXT NOT NULL,
      task_id TEXT,
      child_thread_id TEXT,
      provider_driver TEXT,
      provider_instance_id TEXT,
      auth_method TEXT,
      model_slug TEXT,
      isolation_mode TEXT NOT NULL DEFAULT 'worktree',
      worktree_path TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      summary TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (swarm_id, role_name)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_swarm_members_swarm_id
      ON swarm_members (swarm_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_swarm_members_child_thread_id
      ON swarm_members (child_thread_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS swarm_board_messages (
      swarm_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      author_role TEXT NOT NULL,
      author_thread_id TEXT,
      kind TEXT NOT NULL DEFAULT 'note',
      target_role TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (swarm_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_swarm_board_messages_swarm_seq
      ON swarm_board_messages (swarm_id, seq)
  `;
});
