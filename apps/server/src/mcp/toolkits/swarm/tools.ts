import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpClientRequestId,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpInteractionMode,
  OrchestratorMcpRuntimeMode,
  OrchestratorMcpTarget,
  OrchestratorMcpTaskRole,
} from "@t3tools/contracts/orchestratorMcp";
import {
  SwarmBoardMessage,
  SwarmBoardMessageKind,
  SwarmMember,
  SwarmSnapshot,
} from "@t3tools/contracts/swarm";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SwarmService from "../../../swarm/SwarmService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";

const boardDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  SwarmService.SwarmService,
];

const spawnDependencies = [
  ...boardDependencies,
  OrchestratorMcpService.OrchestratorMcpService,
  ProviderRegistry.ProviderRegistry,
  ServerSettings.ServerSettingsService,
];

const SwarmBoardReadInput = Schema.Struct({
  swarmId: Schema.optional(TrimmedNonEmptyString),
  afterSeq: Schema.optional(NonNegativeInt),
});

const SwarmBoardPostInput = Schema.Struct({
  swarmId: Schema.optional(TrimmedNonEmptyString),
  kind: SwarmBoardMessageKind,
  targetRole: Schema.optional(TrimmedNonEmptyString),
  authorRole: Schema.optional(TrimmedNonEmptyString),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(20_000)),
});

const SwarmSpawnWorkerInput = Schema.Struct({
  swarmId: Schema.optional(TrimmedNonEmptyString),
  goal: Schema.optional(Schema.String),
  roleName: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(120_000)),
  target: Schema.optional(
    Schema.Union([OrchestratorMcpTarget, Schema.fromJsonString(OrchestratorMcpTarget)]),
  ),
  title: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  delegatedRole: Schema.optional(OrchestratorMcpTaskRole),
  isolation: Schema.optional(Schema.Literals(["worktree", "shared"])),
  mode: Schema.optional(Schema.Literals(["async", "wait"])),
  timeoutMs: Schema.optional(Schema.Finite),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
  runtimeMode: Schema.optional(OrchestratorMcpRuntimeMode),
  interactionMode: Schema.optional(OrchestratorMcpInteractionMode),
});

const SwarmSpawnWorkerResult = Schema.Struct({
  swarmId: TrimmedNonEmptyString,
  member: SwarmMember,
  task: OrchestratorMcpDelegateTaskResult,
});

const SwarmBoardReadTool = Tool.make("swarm_board_read", {
  description:
    "Read the shared cross-model swarm board (`session`, `members`, `messages`). Auto-resolves the caller's swarm from its thread unless `swarmId` is passed. Use `afterSeq` to read only newer messages.",
  parameters: SwarmBoardReadInput,
  success: SwarmSnapshot,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: boardDependencies,
})
  .annotate(Tool.Title, "Read swarm board")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SwarmBoardPostTool = Tool.make("swarm_board_post", {
  description:
    "Post a structured update (`plan`, `progress`, `finding`, `blocker`, `done`, `note`) to the shared cross-model swarm board so the coordinator, peer workers, and UI panel stay aligned.",
  parameters: SwarmBoardPostInput,
  success: SwarmBoardMessage,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: boardDependencies,
})
  .annotate(Tool.Title, "Post to swarm board")
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const SwarmSpawnWorkerTool = Tool.make("swarm_spawn_worker", {
  description:
    "Spawn an isolated cross-model `/xswarm` worker (`isolation: 'worktree'` by default) in its own checkout and register it on the swarm board. Supports Codex, Claude, and Antigravity (including `oauth-personal` unless capped by the user's quota-preservation setting).",
  parameters: SwarmSpawnWorkerInput,
  success: SwarmSpawnWorkerResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: spawnDependencies,
})
  .annotate(Tool.Title, "Spawn swarm worker")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const SwarmToolkit = Toolkit.make(
  SwarmBoardReadTool,
  SwarmBoardPostTool,
  SwarmSpawnWorkerTool,
);
