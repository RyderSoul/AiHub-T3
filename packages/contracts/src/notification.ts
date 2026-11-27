import * as Schema from "effect/Schema";

export const DEFAULT_BARK_SERVER_URL = "https://api.day.app";
export const DEFAULT_MIN_TURN_DURATION_SEC = 30;
export const MAX_MIN_TURN_DURATION_SEC = 86_400;
export const MASKED_NOTIFICATION_SECRET_PLACEHOLDER = "••••";
export const NOTIFICATION_GROUP = "AiHub-T3";

export const NotificationEventType = Schema.Literals([
  "approval.requested",
  "turn.completed",
  "session.error",
  "notification.test",
]);
export type NotificationEventType = typeof NotificationEventType.Type;

export const NotificationChannel = Schema.Literals(["bark", "webhook"]);
export type NotificationChannel = typeof NotificationChannel.Type;

export const NotificationConfig = Schema.Struct({
  enabled: Schema.Boolean,
  barkEnabled: Schema.Boolean,
  barkServerUrl: Schema.String,
  barkDeviceKeyMask: Schema.String,
  hasBarkDeviceKey: Schema.Boolean,
  webhookEnabled: Schema.Boolean,
  webhookUrl: Schema.String,
  webhookSecretMask: Schema.String,
  hasWebhookSecret: Schema.Boolean,
  notifyOnApproval: Schema.Boolean,
  notifyOnCompletion: Schema.Boolean,
  notifyOnError: Schema.Boolean,
  minTurnDurationSec: Schema.Int,
  updatedAt: Schema.NullOr(Schema.String),
});
export type NotificationConfig = typeof NotificationConfig.Type;

export const NotificationConfigInput = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  barkEnabled: Schema.optional(Schema.Boolean),
  barkServerUrl: Schema.optional(Schema.String),
  barkDeviceKey: Schema.optional(Schema.String),
  clearBarkDeviceKey: Schema.optional(Schema.Boolean),
  webhookEnabled: Schema.optional(Schema.Boolean),
  webhookUrl: Schema.optional(Schema.String),
  webhookSecret: Schema.optional(Schema.String),
  clearWebhookSecret: Schema.optional(Schema.Boolean),
  notifyOnApproval: Schema.optional(Schema.Boolean),
  notifyOnCompletion: Schema.optional(Schema.Boolean),
  notifyOnError: Schema.optional(Schema.Boolean),
  minTurnDurationSec: Schema.optional(Schema.Number),
});
export type NotificationConfigInput = typeof NotificationConfigInput.Type;

export const NotificationTestResult = Schema.Struct({
  ok: Schema.Boolean,
  deliveredChannels: Schema.Array(NotificationChannel),
  message: Schema.String,
});
export type NotificationTestResult = typeof NotificationTestResult.Type;
