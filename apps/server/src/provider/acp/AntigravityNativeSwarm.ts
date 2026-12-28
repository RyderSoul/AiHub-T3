// oxlint-disable effecttsgo/node-builtin-import -- antigravityManagedPath and bounded file reads use node:fs directly.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  NativeSwarmBoardMessage,
  NativeSwarmMember,
  NativeSwarmMemberRole,
  NativeSwarmMemberState,
  NativeSwarmPlan,
  NativeSwarmPlanThread,
  NativeSwarmSnapshot,
} from "@t3tools/contracts/swarm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

const ROOT_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const MAX_SWARM_JSON_BYTES = 64 * 1024;
const MAX_PLAN_JSON_BYTES = 256 * 1024;
const MAX_MEMBERS_JSON_BYTES = 2 * 1024 * 1024;
const MAX_BOARD_FULL_READ_BYTES = 4 * 1024 * 1024;
const BOARD_TAIL_READ_BYTES = 2 * 1024 * 1024;
const MAX_BOARD_MESSAGES = 250;

const MEMBER_STATE_RANK: Record<NativeSwarmMemberState, number> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
};

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class AntigravityNativeSwarmReadError extends Schema.TaggedError<AntigravityNativeSwarmReadError>()(
  "AntigravityNativeSwarmReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Antigravity native swarm records.";
  }
}

export interface ReadAntigravityNativeSwarmInput {
  readonly profileDirectory: string;
  readonly rootSessionId: string;
  readonly coordinatorThreadId: ThreadId;
  readonly childThreadIdByConversationId?: ReadonlyMap<string, ThreadId> | undefined;
  readonly childThreadIdByRoleName?: ReadonlyMap<string, ThreadId> | undefined;
}

function isValidRootSessionId(rootSessionId: string): boolean {
  return (
    ROOT_SESSION_ID_PATTERN.test(rootSessionId) && rootSessionId !== "." && rootSessionId !== ".."
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function firstNonEmptyString(...values: ReadonlyArray<unknown>): string | null {
  for (const value of values) {
    const normalized = nonEmptyTrimmed(value);
    if (normalized !== null) return normalized;
  }
  return null;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function swarmSegments(rootSessionId: string, fileName: string): ReadonlyArray<string> {
  return ["antigravity-acp", "brain", rootSessionId, ".system_generated", "swarm", fileName];
}

async function readExactBytes(
  handle: NodeFSP.FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function readManagedTextFile(
  profileRoot: string,
  rootSessionId: string,
  fileName: string,
  maxBytes: number,
): Promise<string | undefined> {
  const file = await antigravityManagedPath(
    profileRoot,
    swarmSegments(rootSessionId, fileName),
    "file",
  );
  if (file === undefined || file.info.size === 0 || file.info.size > maxBytes) {
    return undefined;
  }
  const handle = await NodeFSP.open(
    file.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return undefined;
    }
    const bytes = await readExactBytes(handle, 0, stat.size);
    const text = bytes.toString("utf8");
    return text.trim().length > 0 ? text : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface BoardReadResult {
  readonly contents: string;
  readonly tailTruncated: boolean;
}

async function readManagedBoardFile(
  profileRoot: string,
  rootSessionId: string,
): Promise<BoardReadResult | undefined> {
  const file = await antigravityManagedPath(
    profileRoot,
    swarmSegments(rootSessionId, "board.jsonl"),
    "file",
  );
  if (file === undefined || file.info.size === 0) {
    return undefined;
  }
  const handle = await NodeFSP.open(
    file.path,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0),
  ).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) {
      return undefined;
    }
    if (stat.size <= MAX_BOARD_FULL_READ_BYTES) {
      const bytes = await readExactBytes(handle, 0, stat.size);
      const contents = bytes.toString("utf8");
      return contents.trim().length > 0 ? { contents, tailTruncated: false } : undefined;
    }
    const tailStart = stat.size - BOARD_TAIL_READ_BYTES;
    const bytes = await readExactBytes(handle, tailStart, BOARD_TAIL_READ_BYTES);
    const newline = bytes.indexOf(0x0a);
    const contents = newline === -1 ? "" : bytes.toString("utf8", newline + 1);
    return { contents, tailTruncated: true };
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parsePlan(raw: string | undefined): NativeSwarmPlan | null {
  const record = parseJsonRecord(raw);
  if (record === undefined) return null;
  const hasGoal = record.goal !== undefined;
  const hasTasks = record.tasks !== undefined;
  const hasThreads = record.threads !== undefined;
  if (!hasGoal && !hasTasks && !hasThreads) return null;

  let goalTitle = "";
  let goalLine = "";
  if (hasGoal) {
    if (!isPlainRecord(record.goal)) return null;
    if (record.goal.title !== undefined && typeof record.goal.title !== "string") return null;
    if (record.goal.line !== undefined && typeof record.goal.line !== "string") return null;
    goalTitle = record.goal.title ?? "";
    goalLine = record.goal.line ?? "";
  }

  const tasks: Record<string, string> = {};
  if (hasTasks) {
    if (!isPlainRecord(record.tasks)) return null;
    for (const [key, value] of Object.entries(record.tasks)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (typeof value === "string") {
        tasks[key] = value;
      }
    }
  }

  const threads: Array<NativeSwarmPlanThread> = [];
  if (hasThreads) {
    if (!Array.isArray(record.threads)) return null;
    for (const item of record.threads) {
      if (!isPlainRecord(item)) continue;
      if (item.id !== undefined && typeof item.id !== "string") continue;
      if (item.title !== undefined && typeof item.title !== "string") continue;
      if (item.goal !== undefined && typeof item.goal !== "string") continue;
      const id = item.id ?? "";
      const title = item.title ?? "";
      const goal = item.goal ?? "";
      if (id.length === 0 && title.length === 0 && goal.length === 0) continue;
      const threadTasks = Array.isArray(item.tasks)
        ? item.tasks.filter((task): task is string => typeof task === "string")
        : [];
      threads.push({ id, title, goal, tasks: threadTasks });
    }
  }

  return {
    goal: { title: goalTitle, line: goalLine },
    tasks,
    threads,
  };
}

function deriveMemberState(entry: Record<string, unknown>): NativeSwarmMemberState {
  if (entry.killed === true || entry.desired_state === "KILLED" || entry.phase === "KILLED") {
    return "killed";
  }
  if (entry.desired_state === "STOPPED" || entry.phase === "STOPPED") {
    return "stopped";
  }
  if (entry.wake_mode === "mentions" || entry.wake_mode === "anything") {
    return "waiting";
  }
  return "working";
}

function deriveMemberRole(role: unknown): NativeSwarmMemberRole {
  return typeof role === "string" && role.trim() === "coordinator" ? "coordinator" : "worker";
}

interface ParsedBoard {
  readonly messages: ReadonlyArray<NativeSwarmBoardMessage>;
  readonly totalMessageCount: number;
  readonly truncatedMessages: boolean;
  readonly lastPostByAgent: ReadonlyMap<string, { readonly seq: number; readonly time: string }>;
}

function parseBoard(boardRead: BoardReadResult | undefined): ParsedBoard {
  const lastPostByAgent = new Map<string, { readonly seq: number; readonly time: string }>();
  if (boardRead === undefined) {
    return {
      messages: [],
      totalMessageCount: 0,
      truncatedMessages: false,
      lastPostByAgent,
    };
  }
  const parsed: Array<NativeSwarmBoardMessage> = [];
  for (const line of boardRead.contents.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const row = parseJsonRecord(line);
    if (row === undefined) continue;
    const seq = row.seq;
    const agent = nonEmptyTrimmed(row.agent);
    const text = row.text;
    const time = row.time;
    if (
      typeof seq !== "number" ||
      !Number.isInteger(seq) ||
      seq < 1 ||
      agent === null ||
      typeof text !== "string" ||
      typeof time !== "string"
    ) {
      continue;
    }
    const kind = nonEmptyTrimmed(row.kind);
    parsed.push({ seq, agent, text, time, kind });
    const previous = lastPostByAgent.get(agent);
    if (previous === undefined || seq >= previous.seq) {
      lastPostByAgent.set(agent, { seq, time });
    }
  }
  const totalMessageCount = parsed.length;
  const messages = parsed.length > MAX_BOARD_MESSAGES ? parsed.slice(-MAX_BOARD_MESSAGES) : parsed;
  return {
    messages,
    totalMessageCount,
    truncatedMessages: totalMessageCount > messages.length || boardRead.tailTruncated,
    lastPostByAgent,
  };
}

function taskSummaryFor(plan: NativeSwarmPlan | null, name: string): string | null {
  if (plan === null || !Object.hasOwn(plan.tasks, name)) return null;
  return plan.tasks[name] ?? null;
}

function childThreadIdFor(
  input: ReadAntigravityNativeSwarmInput,
  name: string,
  conversationId: string | null,
): ThreadId | null {
  if (conversationId !== null) {
    const byConversation = input.childThreadIdByConversationId?.get(conversationId);
    if (byConversation !== undefined) return byConversation;
  }
  return input.childThreadIdByRoleName?.get(name) ?? null;
}

function sortMembers(members: Array<NativeSwarmMember>): Array<NativeSwarmMember> {
  return members.sort((left, right) => {
    if (left.role !== right.role) {
      return left.role === "coordinator" ? -1 : 1;
    }
    const stateDiff = MEMBER_STATE_RANK[left.state] - MEMBER_STATE_RANK[right.state];
    if (stateDiff !== 0) return stateDiff;
    return left.name.localeCompare(right.name);
  });
}

async function readNativeSwarmFromDisk(
  input: ReadAntigravityNativeSwarmInput,
): Promise<NativeSwarmSnapshot | null> {
  const profileRoot = await antigravityProfileRoot(input.profileDirectory);
  if (profileRoot === undefined) return null;

  const [swarmRaw, planRaw, membersRaw, boardRead] = await Promise.all([
    readManagedTextFile(profileRoot, input.rootSessionId, "swarm.json", MAX_SWARM_JSON_BYTES),
    readManagedTextFile(profileRoot, input.rootSessionId, "plan.json", MAX_PLAN_JSON_BYTES),
    readManagedTextFile(profileRoot, input.rootSessionId, "members.json", MAX_MEMBERS_JSON_BYTES),
    readManagedBoardFile(profileRoot, input.rootSessionId),
  ]);

  if (
    swarmRaw === undefined &&
    planRaw === undefined &&
    membersRaw === undefined &&
    boardRead === undefined
  ) {
    return null;
  }

  const swarmRecord = parseJsonRecord(swarmRaw);
  const swarmId = nonEmptyTrimmed(swarmRecord?.swarm_id) ?? input.rootSessionId;
  const backend = nonEmptyTrimmed(swarmRecord?.backend);
  const createdAt = nonEmptyTrimmed(swarmRecord?.created_at);

  const plan = parsePlan(planRaw);
  const board = parseBoard(boardRead);

  const membersRecord = parseJsonRecord(membersRaw);
  const title = typeof membersRecord?.title === "string" ? membersRecord.title : "";
  const rawMembers = isPlainRecord(membersRecord?.members) ? membersRecord.members : undefined;

  const members: Array<NativeSwarmMember> = [];
  if (rawMembers !== undefined) {
    for (const [rawName, entry] of Object.entries(rawMembers)) {
      if (DANGEROUS_KEYS.has(rawName) || !isPlainRecord(entry)) continue;
      const name = nonEmptyTrimmed(rawName);
      if (name === null) continue;
      const conversationId = firstNonEmptyString(entry.conversation_id);
      const boardPost = board.lastPostByAgent.get(name);
      members.push({
        name,
        role: deriveMemberRole(entry.role),
        state: deriveMemberState(entry),
        model: firstNonEmptyString(entry.applied_model, entry.desired_model, entry.model),
        workspaceMode: firstNonEmptyString(entry.workspace_mode),
        conversationId,
        childThreadId: childThreadIdFor(input, name, conversationId),
        taskSummary: taskSummaryFor(plan, name),
        lastReadSeq: finiteNumberOrNull(entry.last_read_seq),
        lastPostSeq: finiteNumberOrNull(entry.last_post_seq) ?? boardPost?.seq ?? null,
        lastPostTime: firstNonEmptyString(entry.last_post_time) ?? boardPost?.time ?? null,
      });
    }
  } else if (board.totalMessageCount > 0) {
    for (const [name, post] of board.lastPostByAgent) {
      members.push({
        name,
        role: name === "coordinator" ? "coordinator" : "worker",
        state: "working",
        model: null,
        workspaceMode: null,
        conversationId: null,
        childThreadId: childThreadIdFor(input, name, null),
        taskSummary: taskSummaryFor(plan, name),
        lastReadSeq: null,
        lastPostSeq: post.seq,
        lastPostTime: post.time,
      });
    }
  }

  return {
    swarmId,
    title,
    backend,
    createdAt,
    rootSessionId: input.rootSessionId,
    coordinatorThreadId: input.coordinatorThreadId,
    plan,
    members: sortMembers(members),
    messages: board.messages,
    totalMessageCount: board.totalMessageCount,
    truncatedMessages: board.truncatedMessages,
  };
}

/**
 * Reads the disk-backed native Antigravity swarm state for a session root.
 * Fails closed to `null` when records are absent, unreadable, empty, or symlinked.
 */
export const readAntigravityNativeSwarm = Effect.fn("readAntigravityNativeSwarm")(function* (
  input: ReadAntigravityNativeSwarmInput,
): Effect.fn.Return<NativeSwarmSnapshot | null> {
  if (!isValidRootSessionId(input.rootSessionId)) return null;
  return yield* Effect.tryPromise({
    try: () => readNativeSwarmFromDisk(input),
    catch: (cause) => new AntigravityNativeSwarmReadError({ cause }),
  }).pipe(Effect.orElseSucceed((): NativeSwarmSnapshot | null => null));
});
