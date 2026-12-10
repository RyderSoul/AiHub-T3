import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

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
