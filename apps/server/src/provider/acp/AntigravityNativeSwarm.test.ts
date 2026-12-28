import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityNativeSwarm } from "./AntigravityNativeSwarm.ts";

const COORD_THREAD_ID = ThreadId.make("thread-coord-native");
const WORKER_A_THREAD_ID = ThreadId.make("thread-worker-a");
const WORKER_B_THREAD_ID = ThreadId.make("thread-worker-b");
const ROOT_SESSION_ID = "7d40e54d-5977-4239-940b-246cdd81a12b";

const makeSwarmProfile = Effect.fn("makeSwarmProfile")(function* (rootSessionId = ROOT_SESSION_ID) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-native-swarm-" });
  const swarmDir = path.join(
    profile,
    "antigravity-acp",
    "brain",
    rootSessionId,
    ".system_generated",
    "swarm",
  );
  yield* fs.makeDirectory(swarmDir, { recursive: true });
  const writeSwarmFile = (fileName: string, content: string) =>
    fs.writeFileString(path.join(swarmDir, fileName), content);
  return { profile, swarmDir, writeSwarmFile };
});

it.layer(NodeServices.layer)("readAntigravityNativeSwarm", (it) => {
  it.effect("reads all 4 files, maps states/models/child threads, and sorts members", () =>
    Effect.gen(function* () {
      const { profile, writeSwarmFile } = yield* makeSwarmProfile();

      yield* writeSwarmFile(
        "swarm.json",
        JSON.stringify({
          swarm_id: "swarm-123",
          backend: "native-board",
          created_at: "2026-12-01T04:00:00.000Z",
          unknown_field: "ignored",
        }),
      );

      yield* writeSwarmFile(
        "plan.json",
        JSON.stringify({
          goal: {
            title: "Ship native swarm UI",
            line: "Expose disk-backed swarm state cleanly",
            extra: true,
          },
          tasks: {
            alpha: "Implement reader",
            beta: "Wire service",
            coordinator: "Coordinate rollout",
          },
          threads: [
            {
              id: "t-1",
              title: "Backend",
              goal: "Build reader and service",
              tasks: ["alpha", "beta"],
              extra: 1,
            },
          ],
          version: 2,
        }),
      );

      yield* writeSwarmFile(
        "members.json",
        JSON.stringify({
          title: "Native Swarm Verification",
          members: {
            zebra: {
              conversation_id: "conv-zebra",
              role: "worker",
              desired_state: "STOPPED",
              model: "gemini-2.5-flash",
              workspace_mode: "branch",
              last_read_seq: 3,
            },
            alpha: {
              conversation_id: "conv-alpha",
              role: "worker",
              wake_mode: "mentions",
              applied_model: "gemini-2.5-pro",
              desired_model: "gemini-2.5-flash",
              workspace_mode: "share",
              last_read_seq: 10,
            },
            beta: {
              conversation_id: "conv-beta",
              role: "worker",
              desired_model: "claude-sonnet-4-5",
              workspace_mode: "inherit",
              last_read_seq: 8,
              last_post_seq: 7,
              last_post_time: "2026-12-01 11:58:00",
            },
            retired: {
              conversation_id: "conv-retired",
              role: "worker",
              killed: true,
              wake_mode: "mentions",
              phase: "ALIVE",
            },
            phase_killed: {
              role: "worker",
              phase: "KILLED",
            },
            phase_stopped: {
              role: "worker",
              phase: "STOPPED",
            },
            coordinator: {
              conversation_id: ROOT_SESSION_ID,
              role: "coordinator",
              wake_mode: "anything",
              applied_model: "claude-opus-4-5",
              workspace_mode: "inherit",
              last_read_seq: 11,
            },
          },
        }),
      );

      yield* writeSwarmFile(
        "board.jsonl",
        [
          JSON.stringify({
            seq: 1,
            agent: "coordinator",
            text: "@alpha @beta start work",
            time: "2026-12-01 11:55:00",
            kind: "brief",
          }),
          JSON.stringify({
            seq: 2,
            agent: "alpha",
            text: "Starting reader",
            time: "2026-12-01 11:56:00",
          }),
          JSON.stringify({
            seq: 9,
            agent: "alpha",
            text: "Finished reader",
            time: "2026-12-01 11:59:00",
            kind: "done",
          }),
          JSON.stringify({
            seq: 10,
            agent: "beta",
            text: "Ignored because members.json already has last_post_seq",
            time: "2026-12-01 12:00:00",
          }),
        ].join("\n") + "\n",
      );

      const snapshot = yield* readAntigravityNativeSwarm({
        profileDirectory: profile,
        rootSessionId: ROOT_SESSION_ID,
        coordinatorThreadId: COORD_THREAD_ID,
        childThreadIdByConversationId: new Map([["conv-alpha", WORKER_A_THREAD_ID]]),
        childThreadIdByRoleName: new Map([
          ["alpha", WORKER_B_THREAD_ID],
          ["beta", WORKER_B_THREAD_ID],
        ]),
      });

      expect(snapshot).not.toBeNull();
      expect(snapshot).toMatchObject({
        swarmId: "swarm-123",
        title: "Native Swarm Verification",
        backend: "native-board",
        createdAt: "2026-12-01T04:00:00.000Z",
        rootSessionId: ROOT_SESSION_ID,
        coordinatorThreadId: COORD_THREAD_ID,
        totalMessageCount: 4,
        truncatedMessages: false,
      });
      expect(snapshot?.plan).toEqual({
        goal: {
          title: "Ship native swarm UI",
          line: "Expose disk-backed swarm state cleanly",
        },
        tasks: {
          alpha: "Implement reader",
          beta: "Wire service",
          coordinator: "Coordinate rollout",
        },
        threads: [
          {
            id: "t-1",
            title: "Backend",
            goal: "Build reader and service",
            tasks: ["alpha", "beta"],
          },
        ],
      });

      // Sorted: coordinator first, then working (beta), waiting (alpha), stopped (phase_stopped, zebra), killed (phase_killed, retired).
      expect(snapshot?.members.map((member) => [member.name, member.role, member.state])).toEqual([
        ["coordinator", "coordinator", "waiting"],
        ["beta", "worker", "working"],
        ["alpha", "worker", "waiting"],
        ["phase_stopped", "worker", "stopped"],
        ["zebra", "worker", "stopped"],
        ["phase_killed", "worker", "killed"],
        ["retired", "worker", "killed"],
      ]);

      const alpha = snapshot?.members.find((member) => member.name === "alpha");
      expect(alpha).toEqual({
        name: "alpha",
        role: "worker",
        state: "waiting",
        model: "gemini-2.5-pro",
        workspaceMode: "share",
        conversationId: "conv-alpha",
        childThreadId: WORKER_A_THREAD_ID,
        taskSummary: "Implement reader",
        lastReadSeq: 10,
        lastPostSeq: 9,
        lastPostTime: "2026-12-01 11:59:00",
      });

      const beta = snapshot?.members.find((member) => member.name === "beta");
      expect(beta).toEqual({
        name: "beta",
        role: "worker",
        state: "working",
        model: "claude-sonnet-4-5",
        workspaceMode: "inherit",
        conversationId: "conv-beta",
        childThreadId: WORKER_B_THREAD_ID,
        taskSummary: "Wire service",
        lastReadSeq: 8,
        lastPostSeq: 7,
        lastPostTime: "2026-12-01 11:58:00",
      });

      const zebra = snapshot?.members.find((member) => member.name === "zebra");
      expect(zebra?.model).toBe("gemini-2.5-flash");
      expect(zebra?.childThreadId).toBeNull();
    }),
  );

  it.effect(
    "skips malformed board lines, caps at latest 250 messages, and handles malformed plan.json",
    () =>
      Effect.gen(function* () {
        const { profile, writeSwarmFile } = yield* makeSwarmProfile();

        yield* writeSwarmFile("plan.json", "{truncated-json");
        yield* writeSwarmFile(
          "members.json",
          JSON.stringify({
            title: "Long Board",
            members: {
              coordinator: { role: "coordinator" },
              worker: { role: "worker", wake_mode: "mentions" },
            },
          }),
        );

        const lines: Array<string> = [
          "",
          "not json at all",
          JSON.stringify({ seq: 0, agent: "worker", text: "zero seq", time: "t0" }),
          JSON.stringify({ seq: 1.5, agent: "worker", text: "float seq", time: "t0" }),
          JSON.stringify({ seq: 1, agent: "   ", text: "blank agent", time: "t0" }),
          JSON.stringify({ seq: 1, agent: "worker", text: 42, time: "t0" }),
        ];
        for (let seq = 1; seq <= 265; seq += 1) {
          lines.push(
            JSON.stringify({
              seq,
              agent: seq % 2 === 0 ? "worker" : "coordinator",
              text: `msg-${seq}`,
              time: `2026-12-01 12:${String(seq).padStart(3, "0")}`,
            }),
          );
        }
        yield* writeSwarmFile("board.jsonl", lines.join("\n") + "\n");

        const snapshot = yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: ROOT_SESSION_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        });

        expect(snapshot).not.toBeNull();
        expect(snapshot?.swarmId).toBe(ROOT_SESSION_ID);
        expect(snapshot?.plan).toBeNull();
        expect(snapshot?.totalMessageCount).toBe(265);
        expect(snapshot?.truncatedMessages).toBe(true);
        expect(snapshot?.messages).toHaveLength(250);
        expect(snapshot?.messages[0]?.seq).toBe(16);
        expect(snapshot?.messages[249]?.seq).toBe(265);

        const coordinator = snapshot?.members.find((member) => member.name === "coordinator");
        expect(coordinator?.lastPostSeq).toBe(265);
      }),
  );

  it.effect("synthesizes minimal members from board.jsonl when members.json is missing", () =>
    Effect.gen(function* () {
      const { profile, writeSwarmFile } = yield* makeSwarmProfile();

      yield* writeSwarmFile(
        "plan.json",
        JSON.stringify({
          goal: { title: "Partial swarm" },
          tasks: { parser: "Parse AST" },
        }),
      );
      yield* writeSwarmFile(
        "board.jsonl",
        [
          JSON.stringify({
            seq: 1,
            agent: "coordinator",
            text: "@parser begin",
            time: "2026-12-01 12:00:00",
          }),
          JSON.stringify({
            seq: 2,
            agent: "parser",
            text: "Working on AST",
            time: "2026-12-01 12:01:00",
          }),
        ].join("\n") + "\n",
      );

      const snapshot = yield* readAntigravityNativeSwarm({
        profileDirectory: profile,
        rootSessionId: ROOT_SESSION_ID,
        coordinatorThreadId: COORD_THREAD_ID,
        childThreadIdByRoleName: new Map([["parser", WORKER_A_THREAD_ID]]),
      });

      expect(snapshot).not.toBeNull();
      expect(snapshot?.title).toBe("");
      expect(snapshot?.plan).toEqual({
        goal: { title: "Partial swarm", line: "" },
        tasks: { parser: "Parse AST" },
        threads: [],
      });
      expect(snapshot?.members).toEqual([
        {
          name: "coordinator",
          role: "coordinator",
          state: "working",
          model: null,
          workspaceMode: null,
          conversationId: null,
          childThreadId: null,
          taskSummary: null,
          lastReadSeq: null,
          lastPostSeq: 1,
          lastPostTime: "2026-12-01 12:00:00",
        },
        {
          name: "parser",
          role: "worker",
          state: "working",
          model: null,
          workspaceMode: null,
          conversationId: null,
          childThreadId: WORKER_A_THREAD_ID,
          taskSummary: "Parse AST",
          lastReadSeq: null,
          lastPostSeq: 2,
          lastPostTime: "2026-12-01 12:01:00",
        },
      ]);
    }),
  );

  it.effect("tail-reads board.jsonl above 4 MiB starting from the first newline boundary", () =>
    Effect.gen(function* () {
      const { profile, writeSwarmFile } = yield* makeSwarmProfile();

      const padding = "x".repeat(4_000);
      const lines: Array<string> = [];
      // ~1150 lines * ~4.1 KiB > 4.5 MiB
      for (let seq = 1; seq <= 1150; seq += 1) {
        lines.push(
          JSON.stringify({
            seq,
            agent: "worker",
            text: `${seq}:${padding}`,
            time: "2026-12-01 12:00:00",
          }),
        );
      }
      yield* writeSwarmFile("board.jsonl", lines.join("\n") + "\n");

      const snapshot = yield* readAntigravityNativeSwarm({
        profileDirectory: profile,
        rootSessionId: ROOT_SESSION_ID,
        coordinatorThreadId: COORD_THREAD_ID,
      });

      expect(snapshot).not.toBeNull();
      expect(snapshot?.truncatedMessages).toBe(true);
      expect(snapshot?.messages).toHaveLength(250);
      expect(snapshot?.messages[0]?.seq).toBe(901);
      expect(snapshot?.messages[249]?.seq).toBe(1150);
      // Tail read of last 2 MiB cannot contain lines from the beginning of the >4 MiB file.
      expect(snapshot?.totalMessageCount).toBeLessThan(1150);
      expect(snapshot?.totalMessageCount).toBeGreaterThanOrEqual(250);
    }),
  );

  it.effect("returns null for missing swarms, invalid session ids, empty files, and symlinks", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { profile, swarmDir, writeSwarmFile } = yield* makeSwarmProfile();

      // Empty directory -> null
      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: ROOT_SESSION_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();

      // Invalid session ids -> null
      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: "../escape",
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();
      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: "..",
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();
      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: "bad/slash",
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();

      // Missing profile directory -> null
      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: path.join(profile, "does-not-exist"),
          rootSessionId: ROOT_SESSION_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();

      // Empty whitespace files -> null
      yield* writeSwarmFile("swarm.json", "   \n");
      yield* writeSwarmFile("board.jsonl", "");
      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: ROOT_SESSION_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();

      // Symlinked swarm file must be rejected.
      const outsideFile = path.join(profile, "outside.json");
      yield* fs.writeFileString(outsideFile, JSON.stringify({ swarm_id: "hijacked" }));
      yield* fs.remove(path.join(swarmDir, "swarm.json"));
      yield* fs.symlink(outsideFile, path.join(swarmDir, "swarm.json"));

      expect(
        yield* readAntigravityNativeSwarm({
          profileDirectory: profile,
          rootSessionId: ROOT_SESSION_ID,
          coordinatorThreadId: COORD_THREAD_ID,
        }),
      ).toBeNull();
    }),
  );
});
