import {
  DEFAULT_BARK_SERVER_URL,
  DEFAULT_MIN_TURN_DURATION_SEC,
  MASKED_NOTIFICATION_SECRET_PLACEHOLDER,
  MAX_MIN_TURN_DURATION_SEC,
  type NotificationConfig,
  type NotificationConfigInput,
} from "@t3tools/contracts/notification";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

export interface NotificationRuntime {
  readonly config: NotificationConfig;
  readonly barkDeviceKey: string;
  readonly webhookSecret: string;
}

export class NotificationValidationError extends Schema.TaggedError<NotificationValidationError>()(
  "NotificationValidationError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export class NotificationStoreError extends Schema.TaggedError<NotificationStoreError>()(
  "NotificationStoreError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

interface NotificationConfigRow {
  readonly enabled: number;
  readonly bark_enabled: number;
  readonly bark_server_url: string;
  readonly bark_device_key_secret: string;
  readonly webhook_enabled: number;
  readonly webhook_url: string;
  readonly webhook_secret: string;
  readonly notify_on_approval: number;
  readonly notify_on_completion: number;
  readonly notify_on_error: number;
  readonly min_turn_duration_sec: number;
  readonly updated_at: string;
}

function maskNotificationSecret(value: string): string {
  return value === "" ? "" : MASKED_NOTIFICATION_SECRET_PLACEHOLDER;
}

function defaultNotificationRuntime(): NotificationRuntime {
  return {
    config: {
      enabled: false,
      barkEnabled: false,
      barkServerUrl: DEFAULT_BARK_SERVER_URL,
      barkDeviceKeyMask: "",
      hasBarkDeviceKey: false,
      webhookEnabled: false,
      webhookUrl: "",
      webhookSecretMask: "",
      hasWebhookSecret: false,
      notifyOnApproval: true,
      notifyOnCompletion: true,
      notifyOnError: true,
      minTurnDurationSec: DEFAULT_MIN_TURN_DURATION_SEC,
      updatedAt: null,
    },
    barkDeviceKey: "",
    webhookSecret: "",
  };
}

function validateHttpUrl(
  raw: string,
  fieldName: string,
): Effect.Effect<string, NotificationValidationError> {
  if (/\s/.test(raw)) {
    return Effect.fail(
      new NotificationValidationError({
        message: `${fieldName} must not contain whitespace.`,
      }),
    );
  }
  return Effect.try({
    try: () => new URL(raw),
    catch: () =>
      new NotificationValidationError({
        message: `${fieldName} must be a valid http or https URL.`,
      }),
  }).pipe(
    Effect.flatMap((url) =>
      (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0
        ? Effect.succeed(raw)
        : Effect.fail(
            new NotificationValidationError({
              message: `${fieldName} must use http or https protocol.`,
            }),
          ),
    ),
  );
}

function applySecretInput(
  existing: string,
  incoming: string | undefined,
  clear: boolean | undefined,
): string {
  if (clear === true) return "";
  if (incoming === undefined) return existing;
  const trimmed = incoming.trim();
  if (trimmed === MASKED_NOTIFICATION_SECRET_PLACEHOLDER) {
    return existing;
  }
  return trimmed;
}

function rowToRuntime(row: NotificationConfigRow): NotificationRuntime {
  const barkServerUrl = row.bark_server_url.trim().replace(/\/+$/, "") || DEFAULT_BARK_SERVER_URL;
  const barkDeviceKey = row.bark_device_key_secret;
  const webhookSecret = row.webhook_secret;
  const updatedAt = row.updated_at.trim() === "" ? null : row.updated_at;
  return {
    config: {
      enabled: row.enabled !== 0,
      barkEnabled: row.bark_enabled !== 0,
      barkServerUrl,
      barkDeviceKeyMask: maskNotificationSecret(barkDeviceKey),
      hasBarkDeviceKey: barkDeviceKey !== "",
      webhookEnabled: row.webhook_enabled !== 0,
      webhookUrl: row.webhook_url,
      webhookSecretMask: maskNotificationSecret(webhookSecret),
      hasWebhookSecret: webhookSecret !== "",
      notifyOnApproval: row.notify_on_approval !== 0,
      notifyOnCompletion: row.notify_on_completion !== 0,
      notifyOnError: row.notify_on_error !== 0,
      minTurnDurationSec: row.min_turn_duration_sec,
      updatedAt,
    },
    barkDeviceKey,
    webhookSecret,
  };
}

export interface NotificationStoreShape {
  readonly getRuntime: Effect.Effect<NotificationRuntime, NotificationStoreError>;
  readonly getConfig: Effect.Effect<NotificationConfig, NotificationStoreError>;
  readonly updateConfig: (
    input: NotificationConfigInput,
  ) => Effect.Effect<NotificationConfig, NotificationStoreError | NotificationValidationError>;
}

export class NotificationStore extends Context.Service<NotificationStore, NotificationStoreShape>()(
  "t3/notifications/NotificationStore",
) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const writeMutex = yield* Semaphore.make(1);

  const getRuntime: NotificationStoreShape["getRuntime"] = Effect.gen(function* () {
    const rows = yield* sql<NotificationConfigRow>`
      SELECT
        enabled,
        bark_enabled,
        bark_server_url,
        bark_device_key_secret,
        webhook_enabled,
        webhook_url,
        webhook_secret,
        notify_on_approval,
        notify_on_completion,
        notify_on_error,
        min_turn_duration_sec,
        updated_at
      FROM notification_config
      WHERE id = 1
    `.pipe(
      Effect.mapError(
        (cause) =>
          new NotificationStoreError({
            message: "Failed to read notification configuration.",
            cause,
          }),
      ),
    );
    const row = rows[0];
    return row === undefined ? defaultNotificationRuntime() : rowToRuntime(row);
  });

  const getConfig: NotificationStoreShape["getConfig"] = getRuntime.pipe(
    Effect.map((runtime) => runtime.config),
  );

  const updateConfig: NotificationStoreShape["updateConfig"] = (input) =>
    writeMutex.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* getRuntime;
        const nextConfig = { ...current.config };

        const enabled = input.enabled ?? nextConfig.enabled;
        const barkEnabled = input.barkEnabled ?? nextConfig.barkEnabled;

        let barkServerUrl = nextConfig.barkServerUrl;
        if (input.barkServerUrl !== undefined) {
          const trimmed = input.barkServerUrl.trim().replace(/\/+$/, "");
          if (trimmed === "") {
            barkServerUrl = DEFAULT_BARK_SERVER_URL;
          } else {
            barkServerUrl = yield* validateHttpUrl(trimmed, "barkServerUrl");
          }
        }

        const barkDeviceKey = applySecretInput(
          current.barkDeviceKey,
          input.barkDeviceKey,
          input.clearBarkDeviceKey,
        );

        const webhookEnabled = input.webhookEnabled ?? nextConfig.webhookEnabled;

        let webhookUrl = nextConfig.webhookUrl;
        if (input.webhookUrl !== undefined) {
          const trimmed = input.webhookUrl.trim();
          if (trimmed !== "") {
            yield* validateHttpUrl(trimmed, "webhookUrl");
          }
          webhookUrl = trimmed;
        }
        if (webhookEnabled && webhookUrl === "") {
          return yield* new NotificationValidationError({
            message: "webhookUrl must be a valid http or https URL when webhook is enabled.",
          });
        }

        const webhookSecret = applySecretInput(
          current.webhookSecret,
          input.webhookSecret,
          input.clearWebhookSecret,
        );

        const notifyOnApproval = input.notifyOnApproval ?? nextConfig.notifyOnApproval;
        const notifyOnCompletion = input.notifyOnCompletion ?? nextConfig.notifyOnCompletion;
        const notifyOnError = input.notifyOnError ?? nextConfig.notifyOnError;

        let minTurnDurationSec = nextConfig.minTurnDurationSec;
        if (input.minTurnDurationSec !== undefined) {
          if (
            !Number.isInteger(input.minTurnDurationSec) ||
            input.minTurnDurationSec < 0 ||
            input.minTurnDurationSec > MAX_MIN_TURN_DURATION_SEC
          ) {
            return yield* new NotificationValidationError({
              message: `minTurnDurationSec must be an integer between 0 and ${MAX_MIN_TURN_DURATION_SEC}.`,
            });
          }
          minTurnDurationSec = input.minTurnDurationSec;
        }

        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO notification_config (
            id,
            enabled,
            bark_enabled,
            bark_server_url,
            bark_device_key_secret,
            webhook_enabled,
            webhook_url,
            webhook_secret,
            notify_on_approval,
            notify_on_completion,
            notify_on_error,
            min_turn_duration_sec,
            updated_at
          )
          VALUES (
            1,
            ${enabled ? 1 : 0},
            ${barkEnabled ? 1 : 0},
            ${barkServerUrl},
            ${barkDeviceKey},
            ${webhookEnabled ? 1 : 0},
            ${webhookUrl},
            ${webhookSecret},
            ${notifyOnApproval ? 1 : 0},
            ${notifyOnCompletion ? 1 : 0},
            ${notifyOnError ? 1 : 0},
            ${minTurnDurationSec},
            ${updatedAt}
          )
          ON CONFLICT(id) DO UPDATE SET
            enabled = excluded.enabled,
            bark_enabled = excluded.bark_enabled,
            bark_server_url = excluded.bark_server_url,
            bark_device_key_secret = excluded.bark_device_key_secret,
            webhook_enabled = excluded.webhook_enabled,
            webhook_url = excluded.webhook_url,
            webhook_secret = excluded.webhook_secret,
            notify_on_approval = excluded.notify_on_approval,
            notify_on_completion = excluded.notify_on_completion,
            notify_on_error = excluded.notify_on_error,
            min_turn_duration_sec = excluded.min_turn_duration_sec,
            updated_at = excluded.updated_at
        `.pipe(
          Effect.mapError(
            (cause) =>
              new NotificationStoreError({
                message: "Failed to save notification configuration.",
                cause,
              }),
          ),
        );

        return yield* getConfig;
      }),
    );

  return {
    getRuntime,
    getConfig,
    updateConfig,
  } satisfies NotificationStoreShape;
});

export const layer = Layer.effect(NotificationStore, make);
