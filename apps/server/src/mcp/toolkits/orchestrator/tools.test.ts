import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { OrchestratorToolkit } from "./tools.ts";

// Oversized page sizes clamp on decode, so the schema has no `maximum`; Codex also drops
// bounds from its TypeScript view. The description is the only place a model sees a limit.
it("states t3_thread_read page size limits in the parameter descriptions", () => {
  const schema = Tool.getJsonSchema(OrchestratorToolkit.tools.t3_thread_read) as {
    readonly properties: Readonly<Record<string, { readonly description?: string }>>;
  };
  const limits = { limit: "100", runLimit: "50", maxCharsPerItem: "20000" };
  for (const [name, maximum] of Object.entries(limits)) {
    expect(schema.properties[name]?.description, name).toContain(maximum);
  }
});

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("preserves optional riskNotice in orchestrator_capabilities and warning in delegate_task success schemas", () => {
  const encodeCapabilities = Schema.encodeSync(
    OrchestratorToolkit.tools.orchestrator_capabilities.successSchema,
  );
  const encodedCapabilities = encodeCapabilities({
    parentThreadId: null,
    inheritedProviderInstanceId: null,
    inheritedModel: null,
    runtimeMode: "full-access",
    interactionMode: "default",
    providers: [
      {
        providerInstanceId: "antigravity" as never,
        driverKind: "antigravity" as never,
        displayName: "Antigravity",
        models: [],
        canRunChildTask: true,
        canRunCrossProviderChildTask: true,
        constraints: [],
        riskNotice: "Avoid concurrent fan-out on personal OAuth.",
      },
    ],
    features: {
      appOwnedSubagents: true,
      asyncPolling: true,
      cancellation: true,
      batchThreadCreation: true,
      threadManagement: true,
      incrementalThreadRead: true,
      scheduledTasks: true,
      maxBatchThreads: 20,
    },
  });
  expect(encodedCapabilities.providers[0]?.riskNotice).toBe(
    "Avoid concurrent fan-out on personal OAuth.",
  );

  const encodeDelegate = Schema.encodeSync(OrchestratorToolkit.tools.delegate_task.successSchema);
  const encodedDelegate = encodeDelegate({
    taskId: "node-1" as never,
    childThreadId: "thread-1" as never,
    childRunId: null,
    childNodeId: "node-1" as never,
    status: "running",
    workState: "working",
    hasPendingChildRuns: false,
    latestTerminalRunId: null,
    latestTerminalStatus: null,
    latestTerminalSummary: null,
    latestTerminalResultContextTransferId: null,
    providerInstanceId: "antigravity" as never,
    model: "gemini-4-neon",
    summary: null,
    resultContextTransferId: null,
    hasPendingQuestion: false,
    pendingApproval: null,
    waitTimedOut: false,
    warning: "Single delegated task warning.",
  });
  expect(encodedDelegate.warning).toBe("Single delegated task warning.");
});
