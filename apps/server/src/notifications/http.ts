import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import {
  NotificationConfig,
  NotificationConfigInput,
  NotificationTestResult,
} from "@t3tools/contracts/notification";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import * as NotificationDispatcher from "./NotificationDispatcher.ts";
import * as NotificationStore from "./NotificationStore.ts";

export const NOTIFICATIONS_CONFIG_PATH = "/api/notifications/config";
export const NOTIFICATIONS_TEST_PATH = "/api/notifications/test";

const MAX_NOTIFICATION_JSON_BYTES = 64 * 1024;
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

const decodeConfigInput = Schema.decodeUnknownEffect(NotificationConfigInput);
const encodeConfig = Schema.encodeEffect(Schema.toCodecJson(NotificationConfig));
const encodeTestResult = Schema.encodeEffect(Schema.toCodecJson(NotificationTestResult));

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
  if (Number.isFinite(contentLength) && contentLength > MAX_NOTIFICATION_JSON_BYTES) {
    return yield* new NotificationStore.NotificationValidationError({
      message: "Request body exceeds maximum allowed size.",
    });
  }
  return yield* request.json.pipe(
    Effect.provideService(
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(MAX_NOTIFICATION_JSON_BYTES),
    ),
    Effect.mapError(
      (cause) =>
        new NotificationStore.NotificationValidationError({
          message: "Request body must be valid JSON.",
          cause,
        }),
    ),
  );
});

const handleGetConfig = Effect.gen(function* () {
  yield* authenticateRoute(AuthOrchestrationReadScope);
  const store = yield* NotificationStore.NotificationStore;
  const config = yield* store.getConfig;
  const body = yield* encodeConfig(config);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    NotificationStoreError: (error) => Effect.succeed(jsonError(500, "store_error", error.message)),
    SchemaError: () => Effect.succeed(jsonError(500, "encode_error", "Failed to encode config.")),
    ...handleAuthTags,
  }),
);

const handleUpdateConfig = Effect.gen(function* () {
  yield* authenticateRoute(AuthSettingsWriteScope);
  const rawBody = yield* readJsonBody;
  const input = yield* decodeConfigInput(rawBody).pipe(
    Effect.mapError(
      (cause) =>
        new NotificationStore.NotificationValidationError({
          message: "Invalid notification configuration payload.",
          cause,
        }),
    ),
  );
  const store = yield* NotificationStore.NotificationStore;
  const updated = yield* store.updateConfig(input);
  const body = yield* encodeConfig(updated);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    NotificationValidationError: (error) =>
      Effect.succeed(jsonError(400, "invalid_request", error.message)),
    NotificationStoreError: (error) => Effect.succeed(jsonError(500, "store_error", error.message)),
    SchemaError: () => Effect.succeed(jsonError(500, "encode_error", "Failed to encode config.")),
    ...handleAuthTags,
  }),
);

const handleTestNotification = Effect.gen(function* () {
  yield* authenticateRoute(AuthSettingsWriteScope);
  const dispatcher = yield* NotificationDispatcher.NotificationDispatcher;
  const result = yield* dispatcher.sendTest();
  const body = yield* encodeTestResult(result);
  return HttpServerResponse.jsonUnsafe(body, { status: 200, headers: NO_STORE_HEADERS });
}).pipe(
  Effect.catchTags({
    SchemaError: () =>
      Effect.succeed(jsonError(500, "encode_error", "Failed to encode test result.")),
    ...handleAuthTags,
  }),
);

const getConfigRouteLayer = HttpRouter.add("GET", NOTIFICATIONS_CONFIG_PATH, handleGetConfig);
const putConfigRouteLayer = HttpRouter.add("PUT", NOTIFICATIONS_CONFIG_PATH, handleUpdateConfig);
const postConfigRouteLayer = HttpRouter.add("POST", NOTIFICATIONS_CONFIG_PATH, handleUpdateConfig);
const testNotificationRouteLayer = HttpRouter.add(
  "POST",
  NOTIFICATIONS_TEST_PATH,
  handleTestNotification,
);

export const layer = Layer.mergeAll(
  getConfigRouteLayer,
  putConfigRouteLayer,
  postConfigRouteLayer,
  testNotificationRouteLayer,
);
