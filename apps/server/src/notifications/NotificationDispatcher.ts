/* oxlint-disable effecttsgo/node-builtin-import -- HMAC-SHA256 webhook signing uses node:crypto. */
import * as NodeCrypto from "node:crypto";

import {
  DEFAULT_BARK_SERVER_URL,
  NOTIFICATION_GROUP,
  type NotificationChannel,
  type NotificationEventType,
  type NotificationTestResult,
} from "@t3tools/contracts/notification";
import { promptLinkDeepLink } from "@t3tools/shared/promptLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TxRef from "effect/TxRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as NotificationStore from "./NotificationStore.ts";

const DEFAULT_NOTIFICATION_HTTP_TIMEOUT = Duration.seconds(6);

class NotificationDeliveryError extends Schema.TaggedError<NotificationDeliveryError>()(
  "NotificationDeliveryError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeBarkResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.optional(Schema.Unknown),
      message: Schema.optional(Schema.Unknown),
    }),
  ),
);

export interface NotificationMessage {
  readonly event: NotificationEventType;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly sound: "minuet" | "bell" | "alarm";
  readonly threadId: string;
  readonly turnId: string;
  readonly timestamp: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface ApprovalNotificationInput {
  readonly environmentId?: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly requestKind: string;
  readonly summary: string;
}

export interface TurnCompletedNotificationInput {
  readonly environmentId?: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly turnId: string;
  readonly durationMs: number;
  readonly stopReason?: string;
}

export interface SessionErrorNotificationInput {
  readonly environmentId?: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly turnId: string;
  readonly errorMessage: string;
}

export interface NotificationDispatcherShape {
  readonly notifyApprovalRequested: (input: ApprovalNotificationInput) => Effect.Effect<void>;
  readonly notifyTurnCompleted: (input: TurnCompletedNotificationInput) => Effect.Effect<void>;
  readonly notifySessionError: (input: SessionErrorNotificationInput) => Effect.Effect<void>;
  readonly sendTest: () => Effect.Effect<NotificationTestResult>;
  readonly drain: Effect.Effect<void>;
}

export class NotificationDispatcher extends Context.Service<
  NotificationDispatcher,
  NotificationDispatcherShape
>()("t3/notifications/NotificationDispatcher") {}

function signWebhookBody(secret: string, rawBody: string | Uint8Array): string {
  const mac = NodeCrypto.createHmac("sha256", secret);
  mac.update(rawBody);
  return `sha256=${mac.digest("hex")}`;
}

const NOTIFICATION_DEEP_LINK_SCHEME = "aihub-t3";

function buildNotificationDeepLink(environmentId?: string, threadId?: string): string {
  if (
    environmentId !== undefined &&
    environmentId.trim() !== "" &&
    threadId !== undefined &&
    threadId.trim() !== ""
  ) {
    return promptLinkDeepLink(
      `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
      NOTIFICATION_DEEP_LINK_SCHEME,
    );
  }
  return `${NOTIFICATION_DEEP_LINK_SCHEME}://`;
}

function truncateText(value: string, maxLength: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxLength) return value;
  return `${chars.slice(0, maxLength).join("")}...`;
}

function formatDurationShort(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1_000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h${remMinutes}m`;
}

function fallbackTitle(threadTitle: string, threadId: string): string {
  const trimmed = threadTitle.trim();
  return trimmed === "" ? threadId : trimmed;
}

const make = Effect.gen(function* () {
  const store = yield* NotificationStore.NotificationStore;
  const httpClient = yield* HttpClient.HttpClient;

  const closing = yield* Ref.make(false);
  const inFlight = yield* TxRef.make(0);
  const deliveryScope = yield* Scope.make();

  const drain: Effect.Effect<void> = TxRef.get(inFlight).pipe(
    Effect.flatMap((count) => (count > 0 ? Effect.txRetry : Effect.void)),
    Effect.tx,
  );

  yield* Effect.addFinalizer(() =>
    Ref.set(closing, true).pipe(
      Effect.andThen(drain.pipe(Effect.timeoutOption(DEFAULT_NOTIFICATION_HTTP_TIMEOUT))),
      Effect.andThen(Scope.close(deliveryScope, Exit.void)),
      Effect.asVoid,
    ),
  );

  const sendBark = Effect.fn("NotificationDispatcher.sendBark")(function* (
    serverUrl: string,
    deviceKey: string,
    msg: NotificationMessage,
  ) {
    const base = serverUrl.trim().replace(/\/+$/, "") || DEFAULT_BARK_SERVER_URL;
    const rawBody = yield* encodeJsonString({
      device_key: deviceKey,
      title: msg.title,
      body: msg.body,
      url: msg.url,
      group: NOTIFICATION_GROUP,
      sound: msg.sound || "bell",
    });

    const request = HttpClientRequest.post(`${base}/push`).pipe(
      HttpClientRequest.bodyText(rawBody, "application/json; charset=utf-8"),
    );

    const response = yield* httpClient.execute(request).pipe(
      Effect.timeoutOrElse({
        duration: DEFAULT_NOTIFICATION_HTTP_TIMEOUT,
        orElse: () =>
          Effect.fail(new NotificationDeliveryError({ message: "request timed out after 6s" })),
      }),
    );

    const text = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    if (response.status < 200 || response.status >= 300) {
      return yield* new NotificationDeliveryError({ message: `HTTP ${response.status}` });
    }

    const trimmed = text.trim();
    if (trimmed !== "") {
      const parsed = yield* decodeBarkResponse(trimmed).pipe(Effect.option);
      if (
        parsed._tag === "Some" &&
        typeof parsed.value.code === "number" &&
        parsed.value.code !== 0 &&
        parsed.value.code !== 200
      ) {
        const message =
          typeof parsed.value.message === "string" ? parsed.value.message : "unknown error";
        return yield* new NotificationDeliveryError({
          message: `bark code ${parsed.value.code}: ${message}`,
        });
      }
    }
  });

  const sendWebhook = Effect.fn("NotificationDispatcher.sendWebhook")(function* (
    webhookUrl: string,
    webhookSecret: string,
    msg: NotificationMessage,
  ) {
    const rawBody = yield* encodeJsonString({
      event: msg.event,
      title: msg.title,
      body: msg.body,
      url: msg.url,
      group: NOTIFICATION_GROUP,
      thread_id: msg.threadId,
      turn_id: msg.turnId,
      timestamp: msg.timestamp,
      details: msg.details,
    });

    let request = HttpClientRequest.post(webhookUrl).pipe(
      HttpClientRequest.setHeader("X-AiHub-Event", msg.event),
      HttpClientRequest.bodyText(rawBody, "application/json; charset=utf-8"),
    );
    if (webhookSecret !== "") {
      request = HttpClientRequest.setHeader(
        request,
        "X-AiHub-Signature",
        signWebhookBody(webhookSecret, rawBody),
      );
    }

    const response = yield* httpClient.execute(request).pipe(
      Effect.timeoutOrElse({
        duration: DEFAULT_NOTIFICATION_HTTP_TIMEOUT,
        orElse: () =>
          Effect.fail(new NotificationDeliveryError({ message: "request timed out after 6s" })),
      }),
    );

    // Drain response body cleanly.
    yield* response.text.pipe(Effect.ignore);
    if (response.status < 200 || response.status >= 300) {
      return yield* new NotificationDeliveryError({ message: `HTTP ${response.status}` });
    }
  });

  const deliver = Effect.fn("NotificationDispatcher.deliver")(function* (
    runtime: NotificationStore.NotificationRuntime,
    msg: NotificationMessage,
  ) {
    const delivered: NotificationChannel[] = [];
    const errors: string[] = [];

    const tasks: Array<Effect.Effect<void>> = [];

    if (runtime.config.barkEnabled && runtime.barkDeviceKey.trim() !== "") {
      tasks.push(
        sendBark(runtime.config.barkServerUrl, runtime.barkDeviceKey, msg).pipe(
          Effect.match({
            onSuccess: () => {
              delivered.push("bark");
            },
            onFailure: (error) => {
              const reason = error instanceof Error ? error.message : String(error);
              errors.push(`bark: ${reason}`);
            },
          }),
        ),
      );
    }

    if (runtime.config.webhookEnabled && runtime.config.webhookUrl.trim() !== "") {
      tasks.push(
        sendWebhook(runtime.config.webhookUrl, runtime.webhookSecret, msg).pipe(
          Effect.match({
            onSuccess: () => {
              delivered.push("webhook");
            },
            onFailure: (error) => {
              const reason = error instanceof Error ? error.message : String(error);
              errors.push(`webhook: ${reason}`);
            },
          }),
        ),
      );
    }

    if (tasks.length > 0) {
      yield* Effect.all(tasks, { concurrency: 2 });
    }

    return { delivered, errors };
  });

  const enqueue = Effect.fnUntraced(function* (
    runtime: NotificationStore.NotificationRuntime,
    msg: NotificationMessage,
  ) {
    if (yield* Ref.get(closing)) {
      return;
    }
    const hasBark = runtime.config.barkEnabled && runtime.barkDeviceKey.trim() !== "";
    const hasWebhook = runtime.config.webhookEnabled && runtime.config.webhookUrl.trim() !== "";
    if (!hasBark && !hasWebhook) {
      return;
    }

    yield* TxRef.update(inFlight, (n) => n + 1).pipe(Effect.tx);
    yield* deliver(runtime, msg).pipe(
      Effect.flatMap(({ errors }) =>
        errors.length > 0
          ? Effect.logWarning("notification delivery error", {
              event: msg.event,
              errors: errors.join("; "),
            })
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("notification delivery failed unexpectedly", {
          event: msg.event,
          cause,
        }),
      ),
      Effect.ensuring(TxRef.update(inFlight, (n) => Math.max(0, n - 1)).pipe(Effect.tx)),
      Effect.forkIn(deliveryScope),
    );
  });

  const notifyApprovalRequested: NotificationDispatcherShape["notifyApprovalRequested"] = Effect.fn(
    "NotificationDispatcher.notifyApprovalRequested",
  )(function* (input) {
    if (yield* Ref.get(closing)) return;
    const runtime = yield* store.getRuntime.pipe(Effect.orElseSucceed(() => null));
    if (runtime === null || !runtime.config.enabled || !runtime.config.notifyOnApproval) {
      return;
    }
    const threadTitle = fallbackTitle(input.threadTitle, input.threadId);
    const summary = truncateText(input.summary.trim() || input.requestKind, 140);
    const body = `Thread "${threadTitle}" requires action: ${summary}`;

    const timestamp = DateTime.formatIso(yield* DateTime.now);

    yield* enqueue(runtime, {
      event: "approval.requested",
      title: "AiHub-T3: Approval Required",
      body,
      url: buildNotificationDeepLink(input.environmentId, input.threadId),
      sound: "minuet",
      threadId: input.threadId,
      turnId: input.turnId,
      timestamp,
      details: {
        request_id: input.requestId,
        request_kind: input.requestKind,
        summary,
      },
    });
  });

  const notifyTurnCompleted: NotificationDispatcherShape["notifyTurnCompleted"] = Effect.fn(
    "NotificationDispatcher.notifyTurnCompleted",
  )(function* (input) {
    if (yield* Ref.get(closing)) return;
    const stopReason = input.stopReason ?? "completed";
    if (stopReason.toLowerCase() === "error" || stopReason.toLowerCase() === "cancelled") {
      return;
    }
    const runtime = yield* store.getRuntime.pipe(Effect.orElseSucceed(() => null));
    if (runtime === null || !runtime.config.enabled || !runtime.config.notifyOnCompletion) {
      return;
    }
    const minMs = runtime.config.minTurnDurationSec * 1_000;
    if (input.durationMs < minMs) {
      return;
    }

    const threadTitle = fallbackTitle(input.threadTitle, input.threadId);
    const durText = formatDurationShort(input.durationMs);
    const body = `Thread "${threadTitle}" completed in ${durText}.`;
    const timestamp = DateTime.formatIso(yield* DateTime.now);

    yield* enqueue(runtime, {
      event: "turn.completed",
      title: "AiHub-T3: Turn Completed",
      body,
      url: buildNotificationDeepLink(input.environmentId, input.threadId),
      sound: "bell",
      threadId: input.threadId,
      turnId: input.turnId,
      timestamp,
      details: {
        duration_ms: input.durationMs,
        stop_reason: stopReason,
      },
    });
  });

  const notifySessionError: NotificationDispatcherShape["notifySessionError"] = Effect.fn(
    "NotificationDispatcher.notifySessionError",
  )(function* (input) {
    if (yield* Ref.get(closing)) return;
    const runtime = yield* store.getRuntime.pipe(Effect.orElseSucceed(() => null));
    if (runtime === null || !runtime.config.enabled || !runtime.config.notifyOnError) {
      return;
    }

    const threadTitle = fallbackTitle(input.threadTitle, input.threadId);
    const detail = truncateText(input.errorMessage.trim() || "Session execution failed.", 140);
    const body = `Thread "${threadTitle}" encountered an error: ${detail}`;
    const timestamp = DateTime.formatIso(yield* DateTime.now);

    yield* enqueue(runtime, {
      event: "session.error",
      title: "AiHub-T3: Session Error",
      body,
      url: buildNotificationDeepLink(input.environmentId, input.threadId),
      sound: "alarm",
      threadId: input.threadId,
      turnId: input.turnId,
      timestamp,
      details: {
        error: detail,
      },
    });
  });

  const sendTest: NotificationDispatcherShape["sendTest"] = Effect.fn(
    "NotificationDispatcher.sendTest",
  )(
    function* () {
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const runtime = yield* store.getRuntime;
      const msg: NotificationMessage = {
        event: "notification.test",
        title: "AiHub-T3: Test Notification",
        body: "Remote push notification channel is connected.",
        url: buildNotificationDeepLink(),
        sound: "bell",
        threadId: "",
        turnId: "",
        timestamp,
        details: { test: true },
      };

      const { delivered, errors } = yield* deliver(runtime, msg);
      if (delivered.length === 0 && errors.length === 0) {
        return {
          ok: false,
          deliveredChannels: [],
          message:
            "No notification channels are enabled and configured. Enable Bark or Webhook and provide credentials or a target URL.",
        };
      }
      if (errors.length > 0) {
        return {
          ok: false,
          deliveredChannels: delivered,
          message: errors.join("; "),
        };
      }
      return {
        ok: true,
        deliveredChannels: delivered,
        message: `Test notification delivered to: ${delivered.join(", ")}`,
      };
    },
    Effect.catch((error) =>
      Effect.succeed({
        ok: false,
        deliveredChannels: [],
        message: error.message,
      } satisfies NotificationTestResult),
    ),
  );

  return {
    notifyApprovalRequested,
    notifyTurnCompleted,
    notifySessionError,
    sendTest,
    drain,
  } satisfies NotificationDispatcherShape;
});

export const layer = Layer.effect(NotificationDispatcher, make);
