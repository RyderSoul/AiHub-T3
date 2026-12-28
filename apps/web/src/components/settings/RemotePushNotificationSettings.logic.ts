import { type AuthorizedRemoteHttpEnvironment } from "@t3tools/client-runtime/authorization";
import {
  type ConnectionAttemptError,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  DEFAULT_BARK_SERVER_URL,
  DEFAULT_MIN_TURN_DURATION_SEC,
  MAX_MIN_TURN_DURATION_SEC,
  NotificationConfig,
  NotificationTestResult,
  type NotificationConfig as NotificationConfigType,
  type NotificationConfigInput,
  type NotificationTestResult as NotificationTestResultType,
} from "@t3tools/contracts/notification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../../connection/runtime";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const NOTIFICATIONS_CONFIG_ENDPOINT = "/api/notifications/config";
const NOTIFICATIONS_TEST_ENDPOINT = "/api/notifications/test";

export interface NotificationDraft {
  readonly enabled: boolean;
  readonly barkEnabled: boolean;
  readonly barkServerUrl: string;
  readonly barkDeviceKeyDraft: string;
  readonly hasBarkDeviceKey: boolean;
  readonly barkDeviceKeyMask: string;
  readonly clearBarkDeviceKey: boolean;
  readonly webhookEnabled: boolean;
  readonly webhookUrl: string;
  readonly webhookSecretDraft: string;
  readonly hasWebhookSecret: boolean;
  readonly webhookSecretMask: string;
  readonly clearWebhookSecret: boolean;
  readonly notifyOnApproval: boolean;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnError: boolean;
  readonly minTurnDurationSecText: string;
}

export type NotificationDraftValidationCode =
  | "invalid_bark_url"
  | "missing_webhook_url"
  | "invalid_webhook_url"
  | "invalid_min_duration";

export interface NotificationEnvironmentOption {
  readonly environmentId: PreparedConnection["environmentId"];
  readonly label: string;
}

type DirectDpopConnection = Extract<
  PreparedHttpAuthorization,
  { readonly _tag: "Dpop" }
>["directConnection"];

export class NotificationHttpRequestError extends Schema.TaggedError<NotificationHttpRequestError>()(
  "NotificationHttpRequestError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

class RemoteEnvironmentAuthorizationService extends Context.Service<
  RemoteEnvironmentAuthorizationService,
  {
    readonly authorizeDpopHttp: (input: {
      readonly expectedEnvironmentId: AuthorizedRemoteHttpEnvironment["environmentId"];
      readonly rejectedAccessToken?: string;
    }) => Effect.Effect<AuthorizedRemoteHttpEnvironment, ConnectionAttemptError>;
    readonly authorizeDirectDpopHttp: (
      connection: NonNullable<DirectDpopConnection>,
      rejectedAccessToken?: string,
    ) => Effect.Effect<
      Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>,
      ConnectionAttemptError
    >;
  }
  // oxlint-disable-next-line effecttsgo/deterministic-keys -- references the shared service tag from @t3tools/client-runtime.
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const decodeNotificationConfig = Schema.decodeUnknownEffect(NotificationConfig);
const decodeNotificationTestResult = Schema.decodeUnknownEffect(NotificationTestResult);

export function createDefaultNotificationDraft(): NotificationDraft {
  return {
    enabled: false,
    barkEnabled: false,
    barkServerUrl: DEFAULT_BARK_SERVER_URL,
    barkDeviceKeyDraft: "",
    hasBarkDeviceKey: false,
    barkDeviceKeyMask: "",
    clearBarkDeviceKey: false,
    webhookEnabled: false,
    webhookUrl: "",
    webhookSecretDraft: "",
    hasWebhookSecret: false,
    webhookSecretMask: "",
    clearWebhookSecret: false,
    notifyOnApproval: true,
    notifyOnCompletion: true,
    notifyOnError: true,
    minTurnDurationSecText: String(DEFAULT_MIN_TURN_DURATION_SEC),
  };
}

export function draftFromNotificationConfig(config: NotificationConfigType): NotificationDraft {
  return {
    enabled: config.enabled,
    barkEnabled: config.barkEnabled,
    barkServerUrl: config.barkServerUrl || DEFAULT_BARK_SERVER_URL,
    barkDeviceKeyDraft: "",
    hasBarkDeviceKey: config.hasBarkDeviceKey,
    barkDeviceKeyMask: config.barkDeviceKeyMask,
    clearBarkDeviceKey: false,
    webhookEnabled: config.webhookEnabled,
    webhookUrl: config.webhookUrl,
    webhookSecretDraft: "",
    hasWebhookSecret: config.hasWebhookSecret,
    webhookSecretMask: config.webhookSecretMask,
    clearWebhookSecret: false,
    notifyOnApproval: config.notifyOnApproval,
    notifyOnCompletion: config.notifyOnCompletion,
    notifyOnError: config.notifyOnError,
    minTurnDurationSecText: String(config.minTurnDurationSec),
  };
}

function isValidHttpUrl(raw: string): boolean {
  if (/\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function validateNotificationDraft(
  draft: NotificationDraft,
): NotificationDraftValidationCode | null {
  const barkServerUrl = draft.barkServerUrl.trim().replace(/\/+$/, "");
  if (barkServerUrl !== "" && !isValidHttpUrl(barkServerUrl)) {
    return "invalid_bark_url";
  }

  const webhookUrl = draft.webhookUrl.trim();
  if (draft.webhookEnabled && webhookUrl === "") {
    return "missing_webhook_url";
  }
  if (webhookUrl !== "" && !isValidHttpUrl(webhookUrl)) {
    return "invalid_webhook_url";
  }

  const minDurationRaw = draft.minTurnDurationSecText.trim();
  if (!/^\d+$/.test(minDurationRaw)) {
    return "invalid_min_duration";
  }
  const minDuration = Number(minDurationRaw);
  if (
    !Number.isSafeInteger(minDuration) ||
    minDuration < 0 ||
    minDuration > MAX_MIN_TURN_DURATION_SEC
  ) {
    return "invalid_min_duration";
  }

  return null;
}

export function buildNotificationUpdateInput(draft: NotificationDraft): NotificationConfigInput {
  const barkServerUrl = draft.barkServerUrl.trim().replace(/\/+$/, "") || DEFAULT_BARK_SERVER_URL;
  const webhookUrl = draft.webhookUrl.trim();
  const minTurnDurationSec = Number(draft.minTurnDurationSecText.trim());
  const barkDeviceKey = draft.barkDeviceKeyDraft.trim();
  const webhookSecret = draft.webhookSecretDraft.trim();

  return {
    enabled: draft.enabled,
    barkEnabled: draft.barkEnabled,
    barkServerUrl,
    ...(barkDeviceKey !== ""
      ? { barkDeviceKey }
      : draft.clearBarkDeviceKey
        ? { clearBarkDeviceKey: true }
        : {}),
    webhookEnabled: draft.webhookEnabled,
    webhookUrl,
    ...(webhookSecret !== ""
      ? { webhookSecret }
      : draft.clearWebhookSecret
        ? { clearWebhookSecret: true }
        : {}),
    notifyOnApproval: draft.notifyOnApproval,
    notifyOnCompletion: draft.notifyOnCompletion,
    notifyOnError: draft.notifyOnError,
    minTurnDurationSec,
  };
}

export function isNotificationDraftDirty(
  draft: NotificationDraft,
  saved: NotificationConfigType | null,
): boolean {
  if (saved === null) return false;
  const normalizedBarkUrl =
    draft.barkServerUrl.trim().replace(/\/+$/, "") || DEFAULT_BARK_SERVER_URL;
  const savedBarkUrl = saved.barkServerUrl.trim().replace(/\/+$/, "") || DEFAULT_BARK_SERVER_URL;

  return (
    draft.enabled !== saved.enabled ||
    draft.barkEnabled !== saved.barkEnabled ||
    normalizedBarkUrl !== savedBarkUrl ||
    draft.barkDeviceKeyDraft.trim() !== "" ||
    (draft.clearBarkDeviceKey && saved.hasBarkDeviceKey) ||
    draft.webhookEnabled !== saved.webhookEnabled ||
    draft.webhookUrl.trim() !== saved.webhookUrl ||
    draft.webhookSecretDraft.trim() !== "" ||
    (draft.clearWebhookSecret && saved.hasWebhookSecret) ||
    draft.notifyOnApproval !== saved.notifyOnApproval ||
    draft.notifyOnCompletion !== saved.notifyOnCompletion ||
    draft.notifyOnError !== saved.notifyOnError ||
    draft.minTurnDurationSecText.trim() !== String(saved.minTurnDurationSec)
  );
}

export function pickNotificationEnvironmentId(input: {
  readonly primaryEnvironmentId: PreparedConnection["environmentId"] | null;
  readonly selectedEnvironmentId: PreparedConnection["environmentId"] | null;
  readonly connectedEnvironments: ReadonlyArray<NotificationEnvironmentOption>;
}): PreparedConnection["environmentId"] | null {
  if (
    input.selectedEnvironmentId !== null &&
    input.connectedEnvironments.some((env) => env.environmentId === input.selectedEnvironmentId)
  ) {
    return input.selectedEnvironmentId;
  }
  if (
    input.primaryEnvironmentId !== null &&
    input.connectedEnvironments.some((env) => env.environmentId === input.primaryEnvironmentId)
  ) {
    return input.primaryEnvironmentId;
  }
  return input.connectedEnvironments[0]?.environmentId ?? input.primaryEnvironmentId;
}

export function resolveNotificationEndpointUrl(
  prepared: Pick<PreparedConnection, "target" | "httpBaseUrl">,
  pathname: string,
): string {
  if (prepared.target._tag === "PrimaryConnectionTarget" && typeof window !== "undefined") {
    try {
      return resolvePrimaryEnvironmentHttpUrl(pathname);
    } catch {
      // Fall back to the prepared target's base URL outside standard desktop/browser hosts.
    }
  }
  return new URL(pathname, prepared.httpBaseUrl).toString();
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const payload = (await response.json()) as { readonly message?: unknown };
    if (typeof payload?.message === "string" && payload.message.trim() !== "") {
      return payload.message.trim();
    }
  } catch {
    // Ignore non-JSON error responses.
  }
  return response.statusText
    ? `HTTP ${response.status}: ${response.statusText}`
    : `HTTP ${response.status}`;
}

async function resolveDpopCredentials(
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  method: "GET" | "POST",
  pathname: string,
  rejectedAccessToken: string | undefined,
): Promise<{
  readonly url: string;
  readonly accessToken: string;
  readonly proof: string;
}> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime);
      return yield* Effect.gen(function* () {
        const signerOption = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
        const remoteAuthOption = yield* Effect.serviceOption(RemoteEnvironmentAuthorizationService);
        if (Option.isNone(signerOption) || Option.isNone(remoteAuthOption)) {
          return yield* new NotificationHttpRequestError({
            message: "DPoP authorization service is unavailable.",
          });
        }

        let httpBaseUrl = prepared.httpBaseUrl;
        let authorization = prepared.httpAuthorization;
        if (authorization?._tag !== "Dpop") {
          return yield* new NotificationHttpRequestError({
            message: "DPoP credentials are unavailable.",
          });
        }

        if (authorization.directConnection !== undefined) {
          authorization = yield* remoteAuthOption.value
            .authorizeDirectDpopHttp(authorization.directConnection, rejectedAccessToken)
            .pipe(
              Effect.mapError(
                (cause) =>
                  new NotificationHttpRequestError({
                    message: "Failed to authorize direct DPoP environment request.",
                    cause,
                  }),
              ),
            );
        } else {
          const renewed = yield* remoteAuthOption.value
            .authorizeDpopHttp({
              expectedEnvironmentId: prepared.environmentId,
              ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new NotificationHttpRequestError({
                    message: "Failed to authorize DPoP environment request.",
                    cause,
                  }),
              ),
            );
          if (prepared.target._tag === "RelayConnectionTarget") {
            httpBaseUrl = renewed.httpBaseUrl;
          }
          authorization = renewed.httpAuthorization;
        }

        if (authorization?._tag !== "Dpop") {
          return yield* new NotificationHttpRequestError({
            message: "Renewed authorization is not DPoP.",
          });
        }

        const url = resolveNotificationEndpointUrl(
          { target: prepared.target, httpBaseUrl },
          pathname,
        );
        const proof = yield* signerOption.value
          .createProof({
            method,
            url,
            accessToken: authorization.accessToken,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new NotificationHttpRequestError({
                  message: "Failed to create DPoP request proof.",
                  cause,
                }),
            ),
          );

        return {
          url,
          accessToken: authorization.accessToken,
          proof,
        };
      }).pipe(Effect.provide(context));
    }),
  );
}

async function executeDpopFetch(
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  method: "GET" | "POST",
  pathname: string,
  body: string | undefined,
): Promise<Response> {
  let rejectedAccessToken: string | undefined;
  for (;;) {
    const credentials = await resolveDpopCredentials(
      prepared,
      method,
      pathname,
      rejectedAccessToken,
    );
    const headers: Record<string, string> = {
      authorization: `DPoP ${credentials.accessToken}`,
      dpop: credentials.proof,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const response = await fetch(credentials.url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    if (response.status === 401 && rejectedAccessToken === undefined) {
      rejectedAccessToken = credentials.accessToken;
      continue;
    }
    return response;
  }
}

async function requestNotificationRaw(
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  method: "GET" | "POST",
  pathname: string,
  payload?: unknown,
): Promise<unknown> {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  let response: Response;

  if (prepared.httpAuthorization?._tag === "Dpop") {
    response = await executeDpopFetch(prepared, method, pathname, body);
  } else {
    const url = resolveNotificationEndpointUrl(prepared, pathname);
    const headers: Record<string, string> = {};
    if (prepared.httpAuthorization?._tag === "Bearer") {
      headers.authorization = `Bearer ${prepared.httpAuthorization.token}`;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    response = await fetch(url, {
      method,
      headers,
      ...(prepared.httpAuthorization === null ? { credentials: "include" as const } : {}),
      ...(body === undefined ? {} : { body }),
    });
  }

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  return (await response.json()) as unknown;
}

export async function fetchNotificationConfig(
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
): Promise<NotificationConfigType> {
  const json = await requestNotificationRaw(prepared, "GET", NOTIFICATIONS_CONFIG_ENDPOINT);
  return Effect.runPromise(
    decodeNotificationConfig(json).pipe(
      Effect.mapError(
        (cause) =>
          new NotificationHttpRequestError({
            message: "Invalid notification configuration response.",
            cause,
          }),
      ),
    ),
  );
}

export async function saveNotificationConfig(
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
  input: NotificationConfigInput,
): Promise<NotificationConfigType> {
  // POST avoids CORS preflight issues against cross-origin browser clients while hitting the same handler as PUT.
  const json = await requestNotificationRaw(prepared, "POST", NOTIFICATIONS_CONFIG_ENDPOINT, input);
  return Effect.runPromise(
    decodeNotificationConfig(json).pipe(
      Effect.mapError(
        (cause) =>
          new NotificationHttpRequestError({
            message: "Invalid notification configuration response.",
            cause,
          }),
      ),
    ),
  );
}

export async function sendTestNotification(
  prepared: Pick<
    PreparedConnection,
    "environmentId" | "httpBaseUrl" | "httpAuthorization" | "target"
  >,
): Promise<NotificationTestResultType> {
  const json = await requestNotificationRaw(prepared, "POST", NOTIFICATIONS_TEST_ENDPOINT);
  return Effect.runPromise(
    decodeNotificationTestResult(json).pipe(
      Effect.mapError(
        (cause) =>
          new NotificationHttpRequestError({
            message: "Invalid notification test response.",
            cause,
          }),
      ),
    ),
  );
}
