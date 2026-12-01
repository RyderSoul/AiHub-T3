import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  NativeSwarmBoardMessage as IndexedNativeSwarmBoardMessage,
  NativeSwarmMember as IndexedNativeSwarmMember,
  NativeSwarmMemberRole as IndexedNativeSwarmMemberRole,
  NativeSwarmMemberState as IndexedNativeSwarmMemberState,
  NativeSwarmPlan as IndexedNativeSwarmPlan,
  NativeSwarmPlanGoal as IndexedNativeSwarmPlanGoal,
  NativeSwarmPlanThread as IndexedNativeSwarmPlanThread,
  NativeSwarmSnapshot as IndexedNativeSwarmSnapshot,
  ThreadId,
} from "./index.ts";
import {
  NativeSwarmBoardMessage,
  NativeSwarmMember,
  NativeSwarmMemberRole,
  NativeSwarmMemberState,
  NativeSwarmPlan,
  NativeSwarmPlanGoal,
  NativeSwarmPlanThread,
  NativeSwarmSnapshot,
} from "./swarm.ts";

const nativeSwarmSnapshotJsonCodec = Schema.toCodecJson(NativeSwarmSnapshot);
const encodeNativeSwarmSnapshotJson = Schema.encodeUnknownSync(nativeSwarmSnapshotJsonCodec);
const decodeNativeSwarmSnapshotJson = Schema.decodeUnknownSync(nativeSwarmSnapshotJsonCodec);

const makeFullSnapshot = (): NativeSwarmSnapshot => ({
  swarmId: "swarm-native-1",
  title: "Native Antigravity Swarm Rollout",
  backend: "antigravity",
  createdAt: "2026-12-01T04:00:00.000Z",
  rootSessionId: "root-session-1",
  coordinatorThreadId: ThreadId.make("thread-coord-1"),
  plan: {
    goal: {
      title: "Expose read-only native swarm snapshot",
      line: "Contracts, server state reader, and UI drawer",
    },
    tasks: {
      "task-contracts": "Add NativeSwarmSnapshot contracts",
      "task-server": "Read native swarm state from disk",
    },
    threads: [
      {
        id: "plan-thread-1",
        title: "Contracts",
        goal: "Define read-only native swarm schemas",
        tasks: ["task-contracts"],
      },
      {
        id: "plan-thread-2",
        title: "Server",
        goal: "Stream native swarm snapshots",
        tasks: ["task-server"],
      },
    ],
  },
  members: [
    {
      name: "coordinator",
      role: "coordinator",
      state: "working",
      model: "claude-opus-4-5",
      workspaceMode: "inherit",
      conversationId: "conv-coord-1",
      childThreadId: null,
      taskSummary: "Coordinating workers",
      lastReadSeq: 42,
      lastPostSeq: 42,
      lastPostTime: "2026-12-01 12:00:00",
    },
    {
      name: "nswarm-contracts",
      role: "worker",
      state: "waiting",
      model: "gemini-2.5-pro",
      workspaceMode: "share",
      conversationId: "conv-worker-1",
      childThreadId: ThreadId.make("thread-worker-1"),
      taskSummary: "Add native swarm schemas and tests",
      lastReadSeq: 41,
      lastPostSeq: 40,
      lastPostTime: "2026-12-01 11:59:30",
    },
    {
      name: "nswarm-server",
      role: "worker",
      state: "stopped",
      model: null,
      workspaceMode: null,
      conversationId: null,
      childThreadId: null,
      taskSummary: null,
      lastReadSeq: null,
      lastPostSeq: null,
      lastPostTime: null,
    },
    {
      name: "nswarm-old",
      role: "worker",
      state: "killed",
      model: null,
      workspaceMode: "branch",
      conversationId: "conv-worker-2",
      childThreadId: ThreadId.make("thread-worker-2"),
      taskSummary: "Completed earlier task",
      lastReadSeq: 12,
      lastPostSeq: null,
      lastPostTime: null,
    },
  ],
  messages: [
    {
      seq: 41,
      agent: "coordinator",
      text: "@nswarm-contracts Please implement NativeSwarmSnapshot.",
      time: "2026-12-01 11:59:00",
      kind: "brief",
    },
    {
      seq: 42,
      agent: "nswarm-contracts",
      text: "Working on packages/contracts/src/swarm.ts",
      time: "2026-12-01 12:00:00",
      kind: null,
    },
  ],
  totalMessageCount: 42,
  truncatedMessages: true,
});

describe("NativeSwarmSnapshot", () => {
  it("re-exports all native swarm schemas from the package index", () => {
    expect(IndexedNativeSwarmMemberState).toBe(NativeSwarmMemberState);
    expect(IndexedNativeSwarmMemberRole).toBe(NativeSwarmMemberRole);
    expect(IndexedNativeSwarmPlanGoal).toBe(NativeSwarmPlanGoal);
    expect(IndexedNativeSwarmPlanThread).toBe(NativeSwarmPlanThread);
    expect(IndexedNativeSwarmPlan).toBe(NativeSwarmPlan);
    expect(IndexedNativeSwarmMember).toBe(NativeSwarmMember);
    expect(IndexedNativeSwarmBoardMessage).toBe(NativeSwarmBoardMessage);
    expect(IndexedNativeSwarmSnapshot).toBe(NativeSwarmSnapshot);
  });

  it("round-trips a full snapshot through Schema.toCodecJson", () => {
    const snapshot = makeFullSnapshot();

    const encoded = encodeNativeSwarmSnapshotJson(snapshot);
    const wire = JSON.parse(JSON.stringify(encoded));
    const decoded = decodeNativeSwarmSnapshotJson(wire);

    expect(decoded).toStrictEqual(snapshot);
    expect(decoded.members.map((member) => member.state)).toEqual([
      "working",
      "waiting",
      "stopped",
      "killed",
    ]);
    expect(decoded.truncatedMessages).toBe(true);
    expect(decoded.totalMessageCount).toBe(42);
  });

  it("round-trips a minimal snapshot with null plan and empty arrays through Schema.toCodecJson", () => {
    const minimalSnapshot: NativeSwarmSnapshot = {
      swarmId: "swarm-minimal",
      title: "",
      backend: null,
      createdAt: null,
      rootSessionId: "root-session-minimal",
      coordinatorThreadId: ThreadId.make("thread-coord-minimal"),
      plan: null,
      members: [],
      messages: [],
      totalMessageCount: 0,
      truncatedMessages: false,
    };

    const encoded = encodeNativeSwarmSnapshotJson(minimalSnapshot);
    const wire = JSON.parse(JSON.stringify(encoded));
    const decoded = decodeNativeSwarmSnapshotJson(wire);

    expect(decoded).toStrictEqual(minimalSnapshot);
  });

  it("validates constrained fields such as member state, role, seq, and non-empty IDs", () => {
    const snapshot = makeFullSnapshot();

    expect(() =>
      decodeNativeSwarmSnapshotJson({
        ...snapshot,
        swarmId: "   ",
      }),
    ).toThrow();

    expect(() =>
      decodeNativeSwarmSnapshotJson({
        ...snapshot,
        members: [{ ...snapshot.members[0]!, state: "paused" }],
      }),
    ).toThrow();

    expect(() =>
      decodeNativeSwarmSnapshotJson({
        ...snapshot,
        members: [{ ...snapshot.members[0]!, role: "observer" }],
      }),
    ).toThrow();

    expect(() =>
      decodeNativeSwarmSnapshotJson({
        ...snapshot,
        messages: [{ ...snapshot.messages[0]!, seq: 0 }],
      }),
    ).toThrow();
  });
});
