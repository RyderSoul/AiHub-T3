import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NodeId,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const SwarmSessionStatus = Schema.Literals(["active", "completed", "cancelled"]);
export type SwarmSessionStatus = typeof SwarmSessionStatus.Type;

export const SwarmMemberStatus = Schema.Literals([
  "queued",
  "working",
  "done",
  "failed",
  "cancelled",
]);
export type SwarmMemberStatus = typeof SwarmMemberStatus.Type;

export const SwarmBoardMessageKind = Schema.Literals([
  "plan",
  "progress",
  "finding",
  "blocker",
  "done",
  "note",
]);
export type SwarmBoardMessageKind = typeof SwarmBoardMessageKind.Type;

export const SwarmIsolationMode = Schema.Literals(["worktree", "shared"]);
export type SwarmIsolationMode = typeof SwarmIsolationMode.Type;

export const SwarmSession = Schema.Struct({
  id: TrimmedNonEmptyString,
  projectId: Schema.NullOr(ProjectId),
  coordinatorThreadId: ThreadId,
  title: TrimmedNonEmptyString,
  goal: Schema.String,
  status: SwarmSessionStatus,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type SwarmSession = typeof SwarmSession.Type;

export const SwarmMember = Schema.Struct({
  id: TrimmedNonEmptyString,
  swarmId: TrimmedNonEmptyString,
  roleName: TrimmedNonEmptyString,
  taskId: Schema.NullOr(NodeId),
  childThreadId: Schema.NullOr(ThreadId),
  providerDriver: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  authMethod: Schema.NullOr(Schema.String),
  modelSlug: Schema.NullOr(Schema.String),
  isolationMode: SwarmIsolationMode,
  worktreePath: Schema.NullOr(Schema.String),
  status: SwarmMemberStatus,
  summary: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type SwarmMember = typeof SwarmMember.Type;

export const SwarmBoardMessage = Schema.Struct({
  seq: PositiveInt,
  swarmId: TrimmedNonEmptyString,
  authorRole: TrimmedNonEmptyString,
  authorThreadId: Schema.NullOr(ThreadId),
  kind: SwarmBoardMessageKind,
  targetRole: Schema.NullOr(TrimmedNonEmptyString),
  body: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
export type SwarmBoardMessage = typeof SwarmBoardMessage.Type;

export const SwarmSnapshot = Schema.Struct({
  session: SwarmSession,
  members: Schema.Array(SwarmMember),
  messages: Schema.Array(SwarmBoardMessage),
});
export type SwarmSnapshot = typeof SwarmSnapshot.Type;

export const SwarmEnsureSessionInput = Schema.Struct({
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  coordinatorThreadId: ThreadId,
  title: Schema.optional(TrimmedNonEmptyString),
  goal: Schema.optional(Schema.String),
});
export type SwarmEnsureSessionInput = typeof SwarmEnsureSessionInput.Type;

export const SwarmPostMessageInput = Schema.Struct({
  authorRole: Schema.optional(TrimmedNonEmptyString),
  authorThreadId: Schema.optional(Schema.NullOr(ThreadId)),
  kind: Schema.optional(SwarmBoardMessageKind),
  targetRole: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
});
export type SwarmPostMessageInput = typeof SwarmPostMessageInput.Type;

export const SwarmUpdateStatusInput = Schema.Struct({
  status: SwarmSessionStatus,
});
export type SwarmUpdateStatusInput = typeof SwarmUpdateStatusInput.Type;
