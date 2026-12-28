import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  NativeSwarmBoardMessage,
  NativeSwarmMember,
  NativeSwarmSnapshot,
} from "@t3tools/contracts/swarm";
import { describe, expect, it } from "vite-plus/test";

import {
  countActiveNativeSwarmMembers,
  filterNativeSwarmMembers,
  filterNativeSwarmMessages,
  inferNativeBoardMessageTag,
  isAntigravitySwarmBoardHref,
  isNativeSwarmLive,
  nativeBoardMessageTagMeta,
  nativeSwarmMemberRoleMeta,
  nativeSwarmMemberStateMeta,
} from "./NativeSwarmBoardView.logic";

const TEST_COORD_THREAD_ID = ThreadId.make("thread-coordinator");

function makeMember(
  name: string,
  state: NativeSwarmMember["state"],
  role: NativeSwarmMember["role"] = "worker",
): NativeSwarmMember {
  return {
    name,
    role,
    state,
    model: "gemini-2.5-pro",
    workspaceMode: "share",
    conversationId: `conv-${name}`,
    childThreadId: null,
    taskSummary: `Task for ${name}`,
    lastReadSeq: 1,
    lastPostSeq: 2,
    lastPostTime: "2026-12-01 12:00:00",
  };
}

function makeMessage(
  seq: number,
  agent: string,
  text: string,
  kind: string | null = null,
): NativeSwarmBoardMessage {
  return {
    seq,
    agent,
    text,
    time: `2026-12-01 12:0${seq}:00`,
    kind,
  };
}

function makeSnapshot(members: ReadonlyArray<NativeSwarmMember>): NativeSwarmSnapshot {
  return {
    swarmId: "swarm-native-1",
    title: "Native Refactor Swarm",
    backend: "antigravity",
    createdAt: "2026-12-01T12:00:00Z",
    rootSessionId: "root-session-1",
    coordinatorThreadId: TEST_COORD_THREAD_ID,
    plan: null,
    members,
    messages: [],
    totalMessageCount: 0,
    truncatedMessages: false,
  };
}

describe("NativeSwarmBoardView.logic", () => {
  it("maps member states and roles to expected badge metadata", () => {
    expect(nativeSwarmMemberStateMeta("working").variant).toBe("info");
    expect(nativeSwarmMemberStateMeta("waiting").variant).toBe("secondary");
    expect(nativeSwarmMemberStateMeta("stopped").variant).toBe("warning");
    expect(nativeSwarmMemberStateMeta("killed").variant).toBe("outline");
    expect(nativeSwarmMemberRoleMeta("coordinator").variant).toBe("info");
    expect(nativeSwarmMemberRoleMeta("worker").variant).toBe("outline");
  });

  it("infers native board message tags from kind and leading markers", () => {
    expect(inferNativeBoardMessageTag({ kind: "brief", text: "@worker Own API" })).toBe("brief");
    expect(inferNativeBoardMessageTag({ kind: null, text: "[done] Completed build" })).toBe("done");
    expect(
      inferNativeBoardMessageTag({ kind: null, text: "@coordinator [done] All tests pass" }),
    ).toBe("done");
    expect(
      inferNativeBoardMessageTag({ kind: null, text: "  @a @b [stall] Waiting on lock" }),
    ).toBe("stall");
    expect(
      inferNativeBoardMessageTag({ kind: null, text: "@coordinator [blocker] Missing token" }),
    ).toBe("blocker");
    expect(
      inferNativeBoardMessageTag({ kind: null, text: "Check [done] marker inside prose" }),
    ).toBeNull();
    expect(inferNativeBoardMessageTag({ kind: null, text: "Regular progress update" })).toBeNull();

    expect(nativeBoardMessageTagMeta("brief").variant).toBe("info");
    expect(nativeBoardMessageTagMeta("done").variant).toBe("success");
    expect(nativeBoardMessageTagMeta("stall").variant).toBe("warning");
    expect(nativeBoardMessageTagMeta("blocker").variant).toBe("error");
  });

  it("filters killed members only when showKilled is false", () => {
    const members = [
      makeMember("coordinator", "working", "coordinator"),
      makeMember("worker-a", "waiting"),
      makeMember("worker-b", "stopped"),
      makeMember("worker-c", "killed"),
    ];
    expect(filterNativeSwarmMembers(members, false).map((m) => m.name)).toEqual([
      "coordinator",
      "worker-a",
      "worker-b",
    ]);
    expect(filterNativeSwarmMembers(members, true).map((m) => m.name)).toEqual([
      "coordinator",
      "worker-a",
      "worker-b",
      "worker-c",
    ]);
    expect(countActiveNativeSwarmMembers(members)).toBe(2);
  });

  it("filters messages by agent and orders them ascending or descending", () => {
    const messages = [
      makeMessage(2, "worker-a", "Second"),
      makeMessage(1, "coordinator", "First", "brief"),
      makeMessage(3, "worker-a", "@coordinator [done] Third"),
    ];

    expect(filterNativeSwarmMessages(messages, null, "asc").map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(filterNativeSwarmMessages(messages, null, "desc").map((m) => m.seq)).toEqual([3, 2, 1]);
    expect(filterNativeSwarmMessages(messages, "worker-a", "desc").map((m) => m.seq)).toEqual([
      3, 2,
    ]);
    expect(filterNativeSwarmMessages(messages, "worker-a", "asc").map((m) => m.seq)).toEqual([
      2, 3,
    ]);
  });

  it("detects live native swarms based on working or waiting members", () => {
    expect(isNativeSwarmLive(null)).toBe(false);
    expect(isNativeSwarmLive(makeSnapshot([makeMember("worker-a", "stopped")]))).toBe(false);
    expect(isNativeSwarmLive(makeSnapshot([makeMember("worker-a", "killed")]))).toBe(false);
    expect(isNativeSwarmLive(makeSnapshot([makeMember("worker-a", "working")]))).toBe(true);
    expect(isNativeSwarmLive(makeSnapshot([makeMember("worker-a", "waiting")]))).toBe(true);
  });

  it("matches Antigravity sidecar swarm board hrefs and rejects unrelated hrefs", () => {
    expect(isAntigravitySwarmBoardHref("sidecar://swarm/swarm_board")).toBe(true);
    expect(isAntigravitySwarmBoardHref("sidecar://swarm/swarm_board/")).toBe(true);
    expect(isAntigravitySwarmBoardHref("sidecar://swarm/swarm_board/?auto_open=false")).toBe(true);
    expect(isAntigravitySwarmBoardHref("sidecar://swarm/swarm_board?auto_open=true")).toBe(true);
    expect(isAntigravitySwarmBoardHref("SIDECAR://SWARM/SWARM_BOARD/?auto_open=false")).toBe(true);
    expect(isAntigravitySwarmBoardHref("sidecar://swarm/swarm_board_other")).toBe(false);
    expect(isAntigravitySwarmBoardHref("sidecar://other/panel")).toBe(false);
    expect(isAntigravitySwarmBoardHref("https://example.com/swarm_board")).toBe(false);
  });
});
