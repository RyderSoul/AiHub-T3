// oxlint-disable effecttsgo/node-builtin-import -- real PNG fixture for end-to-end file streaming test.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import { expect, it } from "vite-plus/test";
import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ArtifactWall from "./ArtifactWall.ts";
import { excludedArtifactPath } from "./collection.ts";
import { layer as artifactWallHttpLayer, routes } from "./http.ts";

it.each([
  {
    name: "authenticated local list",
    host: "127.0.0.1",
    url: "http://127.0.0.1/api/artifact-wall/list?threadId=test",
    credential: "read",
    forwarded: false,
    status: 200,
    lists: 1,
    opens: 0,
  },
  {
    name: "missing credentials",
    host: "127.0.0.1",
    url: "http://127.0.0.1/api/artifact-wall/list?threadId=test",
    credential: "none",
    forwarded: false,
    status: 401,
    lists: 0,
    opens: 0,
  },
  {
    name: "insufficient scope",
    host: "127.0.0.1",
    url: "http://127.0.0.1/api/artifact-wall/list?threadId=test",
    credential: "other",
    forwarded: false,
    status: 403,
    lists: 0,
    opens: 0,
  },
  {
    name: "remote host",
    host: "127.0.0.1",
    url: "http://remote.example/api/artifact-wall/list?threadId=test",
    credential: "read",
    forwarded: false,
    status: 403,
    lists: 0,
    opens: 0,
  },
  {
    name: "public listener",
    host: "0.0.0.0",
    url: "http://127.0.0.1/api/artifact-wall/list?threadId=test",
    credential: "read",
    forwarded: false,
    status: 403,
    lists: 0,
    opens: 0,
  },
  {
    name: "forwarded local request",
    host: "127.0.0.1",
    url: "http://127.0.0.1/api/artifact-wall/list?threadId=test",
    credential: "read",
    forwarded: true,
    status: 403,
    lists: 0,
    opens: 0,
  },
  {
    name: "invalid scope",
    host: "127.0.0.1",
    url: "http://127.0.0.1/api/artifact-wall/list?threadId=test&scope=all",
    credential: "read",
    forwarded: false,
    status: 400,
    lists: 0,
    opens: 0,
  },
  {
    name: "unknown file capability",
    host: "127.0.0.1",
    url: "http://127.0.0.1/api/artifact-wall/file/unknown",
    credential: "none",
    forwarded: false,
    status: 403,
    lists: 0,
    opens: 1,
  },
  {
    name: "remote file capability without header reaches capability check",
    host: "0.0.0.0",
    url: "http://127.0.0.1/api/artifact-wall/file/unknown",
    credential: "none",
    forwarded: false,
    status: 403,
    lists: 0,
    opens: 1,
  },
  {
    name: "remote bearer-authenticated list",
    host: "0.0.0.0",
    url: "http://100.64.0.1:3773/api/artifact-wall/list?threadId=test",
    credential: "read",
    method: "bearer-access-token" as const,
    forwarded: false,
    status: 200,
    lists: 1,
    opens: 0,
  },
  {
    name: "remote file capability from tailnet host without bearer reaches capability check",
    host: "0.0.0.0",
    url: "http://100.64.0.1:3773/api/artifact-wall/file/unknown",
    credential: "none",
    forwarded: false,
    status: 403,
    lists: 0,
    opens: 1,
  },
])("$name", async (input) => {
  let lists = 0;
  let opens = 0;
  const services = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, {
      host: input.host,
    } as ServerConfig.ServerConfig["Service"]),
    Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
      authenticateHttpRequest: () =>
        input.credential === "none"
          ? Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({}))
          : Effect.succeed({
              sessionId: AuthSessionId.make("test"),
              subject: "test",
              method: "method" in input ? input.method : "browser-session-cookie",
              scopes: input.credential === "read" ? [AuthOrchestrationReadScope] : [],
            } as EnvironmentAuth.AuthenticatedSession),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
    Layer.succeed(ArtifactWall.ArtifactWall, {
      list: () =>
        Effect.sync(() => {
          lists++;
          return [];
        }),
      open: () =>
        Effect.sync(() => {
          opens++;
          return null;
        }),
      recordCheck: () => Effect.die("unused"),
    }),
    NodeCrypto.layer,
    NodeServices.layer,
    NodeHttpPlatform.layer,
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    routes.pipe(HttpRouter.provideRequest(services)),
    { disableLogger: true },
  );
  try {
    const response = await handler(
      new Request(input.url, {
        headers: {
          host: new URL(input.url).host,
          ...(input.forwarded ? { "x-forwarded-for": "10.0.0.1" } : {}),
        },
      }),
    );
    expect(response.status).toBe(input.status);
    expect(lists).toBe(input.lists);
    expect(opens).toBe(input.opens);
  } finally {
    await dispose();
  }
});

// Minimal 1x1 PNG so image dimensions and MIME type are exercised end-to-end.
const MINIMAL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

it("serves minted artifact images without auth headers when the server binds 0.0.0.0", async () => {
  const cwdReal = await NodeFSP.realpath(process.cwd());
  const tmpReal = await NodeFSP.realpath(NodeOS.tmpdir());
  const parentDir =
    excludedArtifactPath(cwdReal) && !excludedArtifactPath(tmpReal) ? tmpReal : process.cwd();
  const baseDir = await NodeFSP.mkdtemp(NodePath.join(parentDir, ".t3-artifact-http-"));
  const cwd = NodePath.join(baseDir, "outputs");
  await NodeFSP.mkdir(cwd, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(cwd, "shot.png"), MINIMAL_PNG);

  const db = NodeSqliteClient.layer({ filename: ":memory:" });
  const seed = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE projection_projects(project_id TEXT,workspace_root TEXT,deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT,project_id TEXT,archived_at TEXT,deleted_at TEXT,payload_json TEXT,created_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages(thread_id TEXT,role TEXT,created_at TEXT,payload_json TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items(thread_id TEXT,type TEXT,updated_at TEXT,payload_json TEXT)`;
      yield* sql`INSERT INTO projection_projects VALUES ('p',${cwd},NULL)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('t1','p',NULL,NULL,'{}','2026-01-01T00:00:00Z')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES ('t1','assistant','2026-10-06T01:00:00Z',${JSON.stringify({ role: "assistant", text: "./shot.png" })})`;
    }),
  );

  // Build a ServerConfig layer with host = "0.0.0.0" (matching Desktop network-accessible mode).
  const networkAccessibleConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return { ...config, host: "0.0.0.0" };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(parentDir, baseDir)),
    Layer.provide(NodeServices.layer),
  );

  const authLayer = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: (request: { readonly headers: Record<string, string | undefined> }) =>
      request.headers.authorization === "Bearer desktop-token"
        ? Effect.succeed({
            sessionId: AuthSessionId.make("desktop"),
            subject: "desktop-bootstrap",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationReadScope],
          } as EnvironmentAuth.AuthenticatedSession)
        : Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({})),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

  const deps = Layer.mergeAll(
    seed.pipe(Layer.provideMerge(db)),
    networkAccessibleConfig,
    authLayer,
    NodeCrypto.layer,
    NodeServices.layer,
    NodeHttpPlatform.layer,
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    artifactWallHttpLayer.pipe(Layer.provide(deps), HttpRouter.provideRequest(deps)),
    { disableLogger: true },
  );
  try {
    const listResponse = await handler(
      new Request("http://127.0.0.1/api/artifact-wall/list?threadId=t1", {
        headers: { host: "127.0.0.1", authorization: "Bearer desktop-token" },
      }),
    );
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as {
      artifacts: Array<{ id: string; name: string; width?: number; height?: number }>;
    };
    expect(listed.artifacts).toHaveLength(1);
    expect(listed.artifacts[0]?.name).toBe("shot.png");
    expect(listed.artifacts[0]?.width).toBe(1);
    expect(listed.artifacts[0]?.height).toBe(1);

    // Simulates browser `<img>` loading `/api/artifact-wall/file/:id` with no Authorization header.
    const fileResponse = await handler(
      new Request(`http://127.0.0.1/api/artifact-wall/file/${listed.artifacts[0]!.id}`, {
        headers: { host: "127.0.0.1" },
      }),
    );
    expect(fileResponse.status).toBe(200);
    expect(fileResponse.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await fileResponse.arrayBuffer())).toEqual(MINIMAL_PNG);

    // Unknown capability IDs are still rejected.
    const badResponse = await handler(
      new Request("http://127.0.0.1/api/artifact-wall/file/not-a-valid-capability", {
        headers: { host: "127.0.0.1" },
      }),
    );
    expect(badResponse.status).toBe(403);
  } finally {
    await dispose();
    await NodeFSP.rm(baseDir, { recursive: true, force: true });
  }
});
