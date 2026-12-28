import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { NativeSwarmSnapshot, SwarmSnapshot } from "@t3tools/contracts/swarm";
import type { ThreadStructureTurnItem } from "@t3tools/client-runtime/state/models";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as sessionState from "~/state/session";
import { SwarmBoardPanel } from "./SwarmBoardPanel";
import {
  basenameWorktreePath,
  formatSwarmMemberTarget,
  hasActiveNativeAntigravitySwarm,
  hasEnabledPersonalAntigravity,
  swarmBoardMessageKindMeta,
  swarmMemberStatusMeta,
  swarmSessionStatusMeta,
} from "./SwarmBoardPanel.logic";
import {
  __setSwarmFetcherForTests,
  ensureSwarmSession,
  fetchNativeSwarmByThread,
  fetchSwarmByThread,
  postSwarmMessage,
  SwarmApiError,
  updateSwarmStatus,
} from "./swarmApi";

initializeGT({ defaultLocale: "en", locales: ["en"] });

const TEST_ENV_ID = EnvironmentId.make("environment-1");
const TEST_PROJECT_ID = ProjectId.make("project-1");
const TEST_THREAD_ID = ThreadId.make("thread-coordinator");
const TEST_CHILD_THREAD_ID = ThreadId.make("thread-worker-1");

function makeAntigravityProvider(enabled: boolean): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: "antigravity",
    displayName: "Antigravity",
    enabled,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [],
    hasChecked: true,
    supportsConversationRollback: true,
  } as unknown as ServerProvider;
}

function makeNativeSnapshot(overrides?: Partial<NativeSwarmSnapshot>): NativeSwarmSnapshot {
  return {
    swarmId: "native-swarm-1",
    title: "Native Web Integration",
    backend: "antigravity",
    createdAt: "2026-12-01T12:00:00.000Z",
    rootSessionId: "root-session-1",
    coordinatorThreadId: TEST_THREAD_ID,
    plan: {
      goal: {
        title: "Ship Native Swarm Board",
        line: "Observe native /swarm runs live in the side panel.",
      },
      tasks: {
        "worker-ui": "Build NativeSwarmBoardView and SwarmBoardPanel switcher",
        "worker-api": "Expose /api/swarm/native/by-thread/:threadId",
      },
      threads: [
        {
          id: "track-frontend",
          title: "Frontend Track",
          goal: "Render read-only board and markdown chip",
          tasks: ["worker-ui", "worker-api"],
        },
      ],
    },
    members: [
      {
        name: "coordinator",
        role: "coordinator",
        state: "waiting",
        model: "gemini-2.5-pro",
        workspaceMode: "inherit",
        conversationId: "conv-coord",
        childThreadId: null,
        taskSummary: "Coordinate stages",
        lastReadSeq: 2,
        lastPostSeq: 1,
        lastPostTime: "2026-12-01 12:00:00",
      },
      {
        name: "worker-ui",
        role: "worker",
        state: "working",
        model: "gemini-2.5-pro",
        workspaceMode: "share",
        conversationId: "conv-ui",
        childThreadId: TEST_CHILD_THREAD_ID,
        taskSummary: "Build NativeSwarmBoardView and SwarmBoardPanel switcher",
        lastReadSeq: 2,
        lastPostSeq: 2,
        lastPostTime: "2026-12-01 12:02:00",
      },
      {
        name: "worker-old",
        role: "worker",
        state: "killed",
        model: null,
        workspaceMode: null,
        conversationId: null,
        childThreadId: null,
        taskSummary: "Archived step",
        lastReadSeq: 1,
        lastPostSeq: null,
        lastPostTime: null,
      },
    ],
    messages: [
      {
        seq: 1,
        agent: "coordinator",
        text: "@worker-ui Build the native swarm view",
        time: "2026-12-01 12:00:00",
        kind: "brief",
      },
      {
        seq: 2,
        agent: "worker-ui",
        text: "@coordinator [done] NativeSwarmBoardView ready",
        time: "2026-12-01 12:02:00",
        kind: null,
      },
    ],
    totalMessageCount: 12,
    truncatedMessages: true,
    ...overrides,
  };
}

function makeXswarmSnapshot(): SwarmSnapshot {
  return {
    session: {
      id: "swarm-42",
      projectId: TEST_PROJECT_ID,
      coordinatorThreadId: TEST_THREAD_ID,
      title: "Cross-model audit",
      goal: "Audit server routes and MCP tools",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:05:00.000Z",
    },
    members: [
      {
        id: "member-1",
        swarmId: "swarm-42",
        roleName: "verifier",
        taskId: null,
        childThreadId: TEST_CHILD_THREAD_ID,
        providerDriver: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claude"),
        authMethod: null,
        modelSlug: "claude-sonnet-4-5",
        isolationMode: "worktree",
        worktreePath: "/tmp/repo/.worktrees/verifier-1",
        status: "working",
        summary: "Running Vitest suites",
        createdAt: "2026-01-01T00:01:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
      },
    ],
    messages: [
      {
        seq: 1,
        swarmId: "swarm-42",
        authorRole: "coordinator",
        authorThreadId: TEST_THREAD_ID,
        kind: "plan",
        targetRole: "verifier",
        body: "Verify MCP tool schemas",
        createdAt: "2026-01-01T00:01:30.000Z",
      },
    ],
  };
}

describe("SwarmBoardPanel.logic", () => {
  it("detects enabled oauth-personal Antigravity instances only when allowPersonalOAuthFanout is explicitly false", () => {
    const personalDefault = {
      antigravity: {
        driver: "antigravity",
        enabled: true,
        config: { authMethod: "oauth-personal" },
      },
    } as unknown as UnifiedSettings["providerInstances"];
    expect(hasEnabledPersonalAntigravity({ providerInstances: personalDefault })).toBe(false);

    const personalCapped = {
      antigravity: {
        driver: "antigravity",
        enabled: true,
        config: { authMethod: "oauth-personal", allowPersonalOAuthFanout: false },
      },
    } as unknown as UnifiedSettings["providerInstances"];
    expect(hasEnabledPersonalAntigravity({ providerInstances: personalCapped })).toBe(true);

    const apiKeyCapped = {
      "antigravity-api": {
        driver: "antigravity",
        enabled: true,
        config: { authMethod: "gemini-api-key", allowPersonalOAuthFanout: false },
      },
    } as unknown as UnifiedSettings["providerInstances"];
    expect(hasEnabledPersonalAntigravity({ providerInstances: apiKeyCapped })).toBe(false);

    const disabledPersonalCapped = {
      antigravity: {
        driver: "antigravity",
        enabled: false,
        config: { authMethod: "oauth-personal", allowPersonalOAuthFanout: false },
      },
    } as unknown as UnifiedSettings["providerInstances"];
    expect(
      hasEnabledPersonalAntigravity({
        providerInstances: disabledPersonalCapped,
        providerStatuses: [makeAntigravityProvider(false)],
      }),
    ).toBe(false);

    expect(
      hasEnabledPersonalAntigravity({
        providerInstances: {},
        providerStatuses: [makeAntigravityProvider(true)],
      }),
    ).toBe(false);

    const unlockedPersonal = {
      antigravity: {
        driver: "antigravity",
        enabled: true,
        config: { authMethod: "oauth-personal", allowPersonalOAuthFanout: true },
      },
    } as unknown as UnifiedSettings["providerInstances"];
    expect(
      hasEnabledPersonalAntigravity({
        providerInstances: unlockedPersonal,
        providerStatuses: [makeAntigravityProvider(true)],
      }),
    ).toBe(false);
  });

  it("detects active native Antigravity swarm work while ignoring non-Antigravity or settled threads", () => {
    const activeRunId = RunId.make("run-active");
    const olderRunId = RunId.make("run-older");
    const antigravityDriver = ProviderDriverKind.make("antigravity");
    const activeSubagent: Pick<OrchestrationV2Subagent, "origin" | "driver" | "status"> = {
      origin: "provider_native",
      driver: antigravityDriver,
      status: "running",
    };
    const settledSubagent: Pick<OrchestrationV2Subagent, "origin" | "driver" | "status"> = {
      origin: "provider_native",
      driver: antigravityDriver,
      status: "completed",
    };
    const appOwnedSubagent: Pick<OrchestrationV2Subagent, "origin" | "driver" | "status"> = {
      origin: "app_owned",
      driver: antigravityDriver,
      status: "running",
    };

    const makeDynamicToolItem = (overrides: {
      readonly status: ThreadStructureTurnItem["status"];
      readonly toolName: string | null;
      readonly title: string | null;
      readonly runId?: RunId | null;
    }): { readonly item: ThreadStructureTurnItem } => ({
      item: {
        id: TurnItemId.make("item-1"),
        threadId: TEST_THREAD_ID,
        runId: overrides.runId ?? activeRunId,
        nodeId: NodeId.make("node-1"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: overrides.status,
        title: overrides.title,
        startedAt: null,
        completedAt: null,
        updatedAt: "2026-12-01T00:00:00.000Z" as never,
        type: "dynamic_tool",
        toolName: overrides.toolName,
        input: {},
      },
    });

    const makeUserMessageItem = (
      text: string,
      runId: RunId | null = activeRunId,
    ): { readonly item: ThreadStructureTurnItem } => ({
      item: {
        id: TurnItemId.make("item-user"),
        threadId: TEST_THREAD_ID,
        runId,
        nodeId: NodeId.make("node-1"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: null,
        completedAt: null,
        updatedAt: "2026-12-01T00:00:00.000Z" as never,
        creationSource: "web",
        createdBy: { kind: "user" } as never,
        type: "user_message",
        messageId: MessageId.make("msg-1"),
        inputIntent: "turn_start",
        text,
        textOmitted: false as never,
        attachments: [],
      },
    });

    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: false,
        subagents: [activeSubagent],
      }),
    ).toBe(false);

    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        subagents: [activeSubagent],
      }),
    ).toBe(true);

    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        subagents: [settledSubagent, appOwnedSubagent],
      }),
    ).toBe(false);

    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        visibleTurnItems: [
          makeDynamicToolItem({
            status: "waiting",
            toolName: "Wait for swarm board",
            title: "Wait for swarm board",
          }),
        ],
      }),
    ).toBe(true);

    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        isWorking: true,
        activeRunId,
        visibleTurnItems: [
          makeDynamicToolItem({
            status: "completed",
            toolName: "Add swarm worker @ui",
            title: "Add swarm worker @ui",
            runId: activeRunId,
          }),
        ],
      }),
    ).toBe(true);

    // Completed native swarm items from an older run do not keep the dot active on follow-ups.
    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        isWorking: true,
        activeRunId,
        visibleTurnItems: [
          makeDynamicToolItem({
            status: "completed",
            toolName: "Add swarm worker @ui",
            title: "Add swarm worker @ui",
            runId: olderRunId,
          }),
          makeUserMessageItem("follow up question", activeRunId),
        ],
      }),
    ).toBe(false);

    // Cross-model /xswarm MCP tools do not activate the native /swarm indicator.
    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        isWorking: true,
        activeRunId,
        visibleTurnItems: [
          makeDynamicToolItem({
            status: "running",
            toolName: "swarm_spawn_worker",
            title: "swarm_spawn_worker",
            runId: activeRunId,
          }),
          makeUserMessageItem("/xswarm build feature", activeRunId),
        ],
      }),
    ).toBe(false);

    // Initial /swarm command during an active turn activates the indicator immediately.
    expect(
      hasActiveNativeAntigravitySwarm({
        isAntigravityThread: true,
        isWorking: true,
        activeRunId,
        visibleTurnItems: [makeUserMessageItem("/swarm build feature", activeRunId)],
      }),
    ).toBe(true);
  });

  it("formats member targets, worktree basenames, and badge metadata", () => {
    expect(
      formatSwarmMemberTarget({
        id: "m1",
        swarmId: "s1",
        roleName: "reviewer",
        taskId: null,
        childThreadId: null,
        providerDriver: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        authMethod: null,
        modelSlug: "gpt-5.4",
        isolationMode: "worktree",
        worktreePath: "/tmp/repo/.worktrees/reviewer/",
        status: "working",
        summary: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toBe("codex · gpt-5.4");

    expect(basenameWorktreePath("/tmp/repo/.worktrees/reviewer/")).toBe("reviewer");
    expect(basenameWorktreePath(null)).toBeNull();
    expect(swarmSessionStatusMeta("active").variant).toBe("info");
    expect(swarmMemberStatusMeta("done").variant).toBe("success");
    expect(swarmBoardMessageKindMeta("blocker").variant).toBe("error");
  });
});

describe("swarmApi", () => {
  afterEach(() => {
    __setSwarmFetcherForTests(undefined);
    vi.restoreAllMocks();
  });

  it("sends GET, POST, and PATCH requests and decodes responses via Schema codecs", async () => {
    vi.spyOn(sessionState, "readPreparedConnection").mockReturnValue({
      environmentId: TEST_ENV_ID,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      socketUrl: "ws://127.0.0.1:3773",
      httpAuthorization: { _tag: "Bearer", token: "swarm-test-token" },
      target: { _tag: "PrimaryConnectionTarget" } as never,
    });
    const calls: Array<{
      url: string;
      method: string;
      authorization: string | null;
      body?: string | undefined;
    }> = [];
    const sessionJson = {
      id: "swarm-1",
      projectId: TEST_PROJECT_ID,
      coordinatorThreadId: TEST_THREAD_ID,
      title: "Audit auth",
      goal: "Verify OAuth isolation",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const nativeSnapshotJson = makeNativeSnapshot();

    __setSwarmFetcherForTests(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method,
        authorization: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.includes("/api/swarm/native/by-thread/")) {
        return new Response(JSON.stringify(nativeSnapshotJson), { status: 200 });
      }
      if (url.includes("/api/swarm/by-thread/")) {
        return new Response(JSON.stringify({ session: sessionJson, members: [], messages: [] }), {
          status: 200,
        });
      }
      if (url.endsWith("/api/swarm/sessions")) {
        return new Response(JSON.stringify(sessionJson), { status: 200 });
      }
      if (url.endsWith("/messages")) {
        return new Response(
          JSON.stringify({
            seq: 1,
            swarmId: "swarm-1",
            authorRole: "user",
            authorThreadId: null,
            kind: "note",
            targetRole: "reviewer",
            body: "Check migration 121",
            createdAt: "2026-01-01T00:01:00.000Z",
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ...sessionJson, status: "completed" }), { status: 200 });
    });

    const snapshot = await fetchSwarmByThread(TEST_ENV_ID, TEST_THREAD_ID);
    expect(snapshot?.session.id).toBe("swarm-1");

    const nativeSnapshot = await fetchNativeSwarmByThread(TEST_ENV_ID, TEST_THREAD_ID);
    expect(nativeSnapshot?.swarmId).toBe("native-swarm-1");
    expect(nativeSnapshot?.members).toHaveLength(3);

    const ensured = await ensureSwarmSession(TEST_ENV_ID, {
      projectId: TEST_PROJECT_ID,
      coordinatorThreadId: TEST_THREAD_ID,
      goal: "Verify OAuth isolation",
    });
    expect(ensured.title).toBe("Audit auth");

    const posted = await postSwarmMessage(TEST_ENV_ID, "swarm-1", {
      authorRole: "user",
      kind: "note",
      targetRole: "reviewer",
      body: "Check migration 121",
    });
    expect(posted.seq).toBe(1);

    const updated = await updateSwarmStatus(TEST_ENV_ID, "swarm-1", { status: "completed" });
    expect(updated.status).toBe("completed");
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "POST", "POST", "PATCH"]);
    expect(calls[1]?.url).toContain(`/api/swarm/native/by-thread/${TEST_THREAD_ID}`);
    expect(calls.every((c) => c.authorization === "Bearer swarm-test-token")).toBe(true);
  });

  it("throws SwarmApiError with server message on non-OK HTTP status", async () => {
    vi.spyOn(sessionState, "readPreparedConnection").mockReturnValue(null);
    __setSwarmFetcherForTests(async () => {
      return new Response(
        JSON.stringify({ error: "invalid_request", message: "Personal OAuth blocked" }),
        { status: 400 },
      );
    });

    await expect(fetchSwarmByThread(TEST_ENV_ID, TEST_THREAD_ID)).rejects.toMatchObject({
      _tag: "SwarmApiError",
      status: 400,
      code: "invalid_request",
      message: "Personal OAuth blocked",
    } satisfies Partial<SwarmApiError>);
  });
});

describe("SwarmBoardPanel", () => {
  it("renders personal Antigravity isolation banner with Launch agy CLI action when enabled and empty state", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <SwarmBoardPanel
          hasPersonalAntigravity={true}
          initialNativeSnapshot={null}
          initialSnapshot={null}
          onLaunchAgyCli={() => {}}
          projectId={TEST_PROJECT_ID}
          threadRef={{ environmentId: TEST_ENV_ID, threadId: TEST_THREAD_ID }}
        />
      </GTProvider>,
    );

    expect(html).toContain("Swarm Board");
    expect(html).toContain("Personal OAuth fan-out limit active");
    expect(html).toContain("5h/weekly quota");
    expect(html).toContain("cross-model /xswarm");
    expect(html).toContain("native /swarm remains available directly in T3 Code");
    expect(html).toContain("Type /xswarm &lt;goal&gt;");
    expect(html).toContain("run native /swarm in Antigravity");
    expect(html).toContain("Launch agy CLI");
    expect(html).toContain("Initialize Swarm Board");
  });

  it("renders worker cards with isolation and Open thread button plus chronological board feed", () => {
    const snapshot = makeXswarmSnapshot();

    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <SwarmBoardPanel
          hasPersonalAntigravity={false}
          initialSnapshot={snapshot}
          projectId={TEST_PROJECT_ID}
          threadRef={{ environmentId: TEST_ENV_ID, threadId: TEST_THREAD_ID }}
        />
      </GTProvider>,
    );

    expect(html).not.toContain("Personal OAuth fan-out limit active");
    expect(html).not.toContain("swarm-mode-switcher");
    expect(html).toContain("Cross-model audit");
    expect(html).toContain("Audit server routes and MCP tools");
    expect(html).toContain("verifier");
    expect(html).toContain("claudeAgent · claude-sonnet-4-5");
    expect(html).toContain("worktree");
    expect(html).toContain("Open thread");
    expect(html).toContain("#1");
    expect(html).toContain("Verify MCP tool schemas");
  });

  it("renders native-only read-only view when only initialNativeSnapshot is present", () => {
    const nativeSnapshot = makeNativeSnapshot();

    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <SwarmBoardPanel
          hasPersonalAntigravity={false}
          initialNativeSnapshot={nativeSnapshot}
          initialSnapshot={null}
          projectId={TEST_PROJECT_ID}
          threadRef={{ environmentId: TEST_ENV_ID, threadId: TEST_THREAD_ID }}
        />
      </GTProvider>,
    );

    expect(html).not.toContain("swarm-mode-switcher");
    expect(html).toContain("native-swarm-board-view");
    expect(html).toContain("Native Web Integration");
    expect(html).toContain("Native Swarm");
    expect(html).toContain("2 active / 3 total");
    expect(html).toContain("Ship Native Swarm Board");
    expect(html).toContain("Frontend Track");
    expect(html).toContain("Active (2)");
    expect(html).toContain("All (3)");
    expect(html).toContain("worker-ui");
    expect(html).not.toContain("worker-old");
    expect(html).toContain("Open thread");
    expect(html).toContain("Showing latest 2 of 12 board messages.");
    expect(html).toContain("Brief");
    expect(html).toContain("Done");
    expect(html).toContain("Read-only live view from local Antigravity state.");
    expect(html).not.toContain("Post board message");
  });

  it("renders segmented mode switcher when both native and cross-model snapshots exist", () => {
    const html = renderToStaticMarkup(
      <GTProvider locale="en" translations={{}}>
        <SwarmBoardPanel
          hasPersonalAntigravity={false}
          initialNativeSnapshot={makeNativeSnapshot()}
          initialSnapshot={makeXswarmSnapshot()}
          projectId={TEST_PROJECT_ID}
          threadRef={{ environmentId: TEST_ENV_ID, threadId: TEST_THREAD_ID }}
        />
      </GTProvider>,
    );

    expect(html).toContain("swarm-mode-switcher");
    expect(html).toContain("Native /swarm");
    expect(html).toContain("Cross-model /xswarm");
    expect(html).toContain("native-swarm-board-view");
  });
});
