import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NativeSwarmSnapshot,
  SwarmBoardMessage,
  SwarmEnsureSessionInput,
  SwarmPostMessageInput,
  SwarmSession,
  SwarmSnapshot,
  SwarmUpdateStatusInput,
} from "@t3tools/contracts/swarm";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import * as NativeSwarmService from "./NativeSwarmService.ts";
import * as SwarmBoardStore from "./SwarmBoardStore.ts";
import * as SwarmService from "./SwarmService.ts";

const SWARM_BY_THREAD_PATH = "/api/swarm/by-thread/:threadId";
const NATIVE_SWARM_BY_THREAD_PATH = "/api/swarm/native/by-thread/:threadId";
const SWARM_SESSIONS_PATH = "/api/swarm/sessions";
const SWARM_MESSAGES_PATH = "/api/swarm/:swarmId/messages";
const SWARM_STATUS_PATH = "/api/swarm/:swarmId/status";

const MAX_SWARM_JSON_BYTES = 128 * 1024;
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

const decodeEnsureSessionInput = Schema.decodeUnknownEffect(SwarmEnsureSessionInput);
const decodePostMessageInput = Schema.decodeUnknownEffect(SwarmPostMessageInput);
const decodeUpdateStatusInput = Schema.decodeUnknownEffect(SwarmUpdateStatusInput);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);

const encodeSession = Schema.encodeEffect(Schema.toCodecJson(SwarmSession));
const encodeMessage = Schema.encodeEffect(Schema.toCodecJson(SwarmBoardMessage));
const encodeSnapshotOrNull = Schema.encodeEffect(Schema.toCodecJson(Schema.NullOr(SwarmSnapshot)));
const encodeNativeSnapshotOrNull = Schema.encodeEffect(
  Schema.toCodecJson(Schema.NullOr(NativeSwarmSnapshot)),
);

const authenticateRoute = Effect.fnUntraced(function* (requiredScope: AuthEnvironmentScope) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      failEnvironmentAuthInvalid(
        EnvironmentAuth.serverAuthCredentialReason(error),
        EnvironmentAuth.serverAuthDpopFailureReason(error),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
      failEnvironmentInternal("internal_error", error),
    ),
  );
  if (!session.scopes.includes(requiredScope)) {
    return yield* failEnvironmentScopeRequired(requiredScope);
  }
  return session;
});

const handleAuthTags = {
  EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
  EnvironmentInternalError: HttpServerRespondable.toResponse,
  EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
} as const;

const jsonError = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error, message }, { status, headers: NO_STORE_HEADERS });

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const contentLength = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_SWARM_JSON_BYTES) {
    return yield* new SwarmBoardStore.SwarmValidationError({
      message: "Request body exceeds maximum allowed size.",
    });
  }
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_SWARM_JSON_BYTES)),
    Effect.mapError(
      (cause) =>
        new SwarmBoardStore.SwarmValidationError({
          message: "Request body must be valid JSON.",
          cause,
        }),
    ),
  );
});

function extractSingleSegment(pathname: string, prefix: string, suffix = ""): string | null {
  if (!pathname.startsWith(prefix) || !pathname.endsWith(suffix)) return null;
  const raw = pathname.slice(prefix.length, suffix.length > 0 ? -suffix.length : undefined);
  if (!raw || raw.includes("/")) return null;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

const handleGetByThread = Effect.gen(function* () {
  yield* authenticateRoute(AuthOrchestrationReadScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const rawThreadId = Option.isSome(url)
    ? extractSingleSegment(url.value.pathname, "/api/swarm/by-thread/")
    : null;
  const threadId = yield* decodeThreadId(rawThreadId).pipe(
    Effect.mapError(
      (cause) =>
        new SwarmBoardStore.SwarmValidationError({
          message: "Valid threadId path parameter is required.",
          cause,
        }),
    ),
  );
  const swarm = yield* SwarmService.SwarmService;
  const snapshot = yield* swarm.getByThread(threadId);
  const body = yield* encodeSnapshotOrNull(snapshot);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    SwarmValidationError: (error) =>
      Effect.succeed(jsonError(400, "invalid_request", error.message)),
    SwarmStoreError: (error) => Effect.succeed(jsonError(500, "store_error", error.message)),
    SchemaError: () => Effect.succeed(jsonError(500, "encode_error", "Failed to encode swarm.")),
    ...handleAuthTags,
  }),
);

const handleGetNativeByThread = Effect.gen(function* () {
  yield* authenticateRoute(AuthOrchestrationReadScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const rawThreadId = Option.isSome(url)
    ? extractSingleSegment(url.value.pathname, "/api/swarm/native/by-thread/")
    : null;
  const threadId = yield* decodeThreadId(rawThreadId).pipe(
    Effect.mapError(
      (cause) =>
        new SwarmBoardStore.SwarmValidationError({
          message: "Valid threadId path parameter is required.",
          cause,
        }),
    ),
  );
  const nativeSwarm = yield* Effect.serviceOption(NativeSwarmService.NativeSwarmService);
  const snapshot = Option.isSome(nativeSwarm)
    ? yield* nativeSwarm.value.getByThread(threadId)
    : null;
  const body = yield* encodeNativeSnapshotOrNull(snapshot);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    SwarmValidationError: (error) =>
      Effect.succeed(jsonError(400, "invalid_request", error.message)),
    SchemaError: () =>
      Effect.succeed(jsonError(500, "encode_error", "Failed to encode native swarm.")),
    ...handleAuthTags,
  }),
);

const handleEnsureSession = Effect.gen(function* () {
  yield* authenticateRoute(AuthOrchestrationOperateScope);
  const rawBody = yield* readJsonBody;
  const input = yield* decodeEnsureSessionInput(rawBody).pipe(
    Effect.mapError(
      (cause) =>
        new SwarmBoardStore.SwarmValidationError({
          message: "Invalid swarm session payload.",
          cause,
        }),
    ),
  );
  const swarm = yield* SwarmService.SwarmService;
  const session = yield* swarm.ensureSessionForThread(input);
  const body = yield* encodeSession(session);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    SwarmValidationError: (error) =>
      Effect.succeed(jsonError(400, "invalid_request", error.message)),
    SwarmStoreError: (error) => Effect.succeed(jsonError(500, "store_error", error.message)),
    SchemaError: () => Effect.succeed(jsonError(500, "encode_error", "Failed to encode session.")),
    ...handleAuthTags,
  }),
);

const handlePostMessage = Effect.gen(function* () {
  yield* authenticateRoute(AuthOrchestrationOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const swarmId = Option.isSome(url)
    ? extractSingleSegment(url.value.pathname, "/api/swarm/", "/messages")
    : null;
  if (swarmId === null) {
    return yield* new SwarmBoardStore.SwarmValidationError({
      message: "Valid swarmId path parameter is required.",
    });
  }
  const rawBody = yield* readJsonBody;
  const input = yield* decodePostMessageInput(rawBody).pipe(
    Effect.mapError(
      (cause) =>
        new SwarmBoardStore.SwarmValidationError({
          message: "Invalid swarm board message payload.",
          cause,
        }),
    ),
  );
  const swarm = yield* SwarmService.SwarmService;
  const message = yield* swarm.postMessage(swarmId, input);
  const body = yield* encodeMessage(message);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    SwarmValidationError: (error) =>
      Effect.succeed(jsonError(400, "invalid_request", error.message)),
    SwarmNotFoundError: (error) => Effect.succeed(jsonError(404, "not_found", error.message)),
    SwarmStoreError: (error) => Effect.succeed(jsonError(500, "store_error", error.message)),
    SchemaError: () => Effect.succeed(jsonError(500, "encode_error", "Failed to encode message.")),
    ...handleAuthTags,
  }),
);

const handleUpdateStatus = Effect.gen(function* () {
  yield* authenticateRoute(AuthOrchestrationOperateScope);
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  const swarmId = Option.isSome(url)
    ? extractSingleSegment(url.value.pathname, "/api/swarm/", "/status")
    : null;
  if (swarmId === null) {
    return yield* new SwarmBoardStore.SwarmValidationError({
      message: "Valid swarmId path parameter is required.",
    });
  }
  const rawBody = yield* readJsonBody;
  const input = yield* decodeUpdateStatusInput(rawBody).pipe(
    Effect.mapError(
      (cause) =>
        new SwarmBoardStore.SwarmValidationError({
          message: "Invalid swarm status payload.",
          cause,
        }),
    ),
  );
  const swarm = yield* SwarmService.SwarmService;
  const session = yield* swarm.updateStatus(swarmId, input.status);
  if (session === null) {
    return yield* new SwarmBoardStore.SwarmNotFoundError({
      message: `Swarm ${swarmId} was not found.`,
    });
  }
  const body = yield* encodeSession(session);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    SwarmValidationError: (error) =>
      Effect.succeed(jsonError(400, "invalid_request", error.message)),
    SwarmNotFoundError: (error) => Effect.succeed(jsonError(404, "not_found", error.message)),
    SwarmStoreError: (error) => Effect.succeed(jsonError(500, "store_error", error.message)),
    SchemaError: () => Effect.succeed(jsonError(500, "encode_error", "Failed to encode session.")),
    ...handleAuthTags,
  }),
);

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", SWARM_BY_THREAD_PATH, handleGetByThread),
  HttpRouter.add("GET", NATIVE_SWARM_BY_THREAD_PATH, handleGetNativeByThread),
  HttpRouter.add("POST", SWARM_SESSIONS_PATH, handleEnsureSession),
  HttpRouter.add("POST", SWARM_MESSAGES_PATH, handlePostMessage),
  HttpRouter.add("PATCH", SWARM_STATUS_PATH, handleUpdateStatus),
  HttpRouter.add("POST", SWARM_STATUS_PATH, handleUpdateStatus),
);
