import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS notification_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0,
      bark_enabled INTEGER NOT NULL DEFAULT 0,
      bark_server_url TEXT NOT NULL DEFAULT 'https://api.day.app',
      bark_device_key_secret TEXT NOT NULL DEFAULT '',
      webhook_enabled INTEGER NOT NULL DEFAULT 0,
      webhook_url TEXT NOT NULL DEFAULT '',
      webhook_secret TEXT NOT NULL DEFAULT '',
      notify_on_approval INTEGER NOT NULL DEFAULT 1,
      notify_on_completion INTEGER NOT NULL DEFAULT 1,
      notify_on_error INTEGER NOT NULL DEFAULT 1,
      min_turn_duration_sec INTEGER NOT NULL DEFAULT 30,
      updated_at TEXT NOT NULL DEFAULT ''
    )
  `;
});
