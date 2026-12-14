import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as ServerConfig from "../config.ts";
import { assetFileResponse, authenticateRawRouteWithScope, isLoopbackHostname } from "../http.ts";
import * as ArtifactWall from "./ArtifactWall.ts";
import { artifactVideoMimeType } from "./collection.ts";

const localRequest = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = HttpServerRequest.toURL(request);
  return (
    isLoopbackHostname(config.host ?? "127.0.0.1") &&
    Boolean(request.headers.host) &&
    Option.isSome(url) &&
    isLoopbackHostname(url.value.hostname) &&
    !request.headers["x-forwarded-for"] &&
    !request.headers["x-forwarded-host"] &&
    !request.headers.forwarded
  );
});

const authorizeArtifactWallRequest = Effect.fnUntraced(function* () {
  const isLocal = yield* localRequest;
  const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  if (!isLocal && session.method !== "bearer-access-token") {
    return yield* Effect.fail("remote_cookie_forbidden" as const);
  }
  return session;
});

const authorizeArtifactWallFileRequest = Effect.fnUntraced(function* () {
  const isLocal = yield* localRequest;
  if (isLocal) return;
  const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  if (session.method !== "bearer-access-token") {
    return yield* Effect.fail("remote_cookie_forbidden" as const);
  }
});

export const routes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/api/artifact-wall/list",
    Effect.gen(function* () {
      yield* authorizeArtifactWallRequest();
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = Option.getOrThrow(HttpServerRequest.toURL(request));
      const threadId = url.searchParams.get("threadId");
      const scope = url.searchParams.get("scope") ?? "thread";
      if (!threadId || threadId.length > 256 || !["thread", "project"].includes(scope))
        return HttpServerResponse.empty({ status: 400 });
      const wall = yield* ArtifactWall.ArtifactWall;
      const artifacts = yield* wall.list(threadId, scope as "thread" | "project");
      return HttpServerResponse.jsonUnsafe(
        { artifacts },
        { headers: { "cache-control": "no-store" } },
      );
    }).pipe(
      Effect.catchIf(
        (error) => error === "remote_cookie_forbidden",
        () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
      ),
      Effect.catchTags({
        EnvironmentAuthInvalidError: () =>
          Effect.succeed(HttpServerResponse.empty({ status: 401 })),
        EnvironmentScopeRequiredError: () =>
          Effect.succeed(HttpServerResponse.empty({ status: 403 })),
      }),
      Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 500 })),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/api/artifact-wall/file/:id",
    Effect.gen(function* () {
      yield* authorizeArtifactWallFileRequest();
      const params = yield* HttpRouter.params;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const wall = yield* ArtifactWall.ArtifactWall;
      const opened = yield* wall.open(params.id ?? "");
      if (!opened) return HttpServerResponse.empty({ status: 403 });
      return yield* assetFileResponse(
        {
          path: opened.artifact.path,
          file: opened.file,
          fileName: opened.artifact.name,
          ...(artifactVideoMimeType(opened.artifact.extension)
            ? { mimeType: artifactVideoMimeType(opened.artifact.extension)! }
            : {}),
        },
        request.headers.range,
      );
    }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 403 }))),
  ),
);
export const layer = routes.pipe(HttpRouter.provideRequest(ArtifactWall.layer));
