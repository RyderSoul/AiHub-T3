import type {
  NativeSwarmBoardMessage,
  NativeSwarmMember,
  NativeSwarmMemberRole,
  NativeSwarmMemberState,
  NativeSwarmSnapshot,
} from "@t3tools/contracts/swarm";
import { msg } from "gt-react";

export type NativeSwarmMessageOrder = "desc" | "asc";
export type NativeSwarmBoardMessageTag = "brief" | "done" | "stall" | "blocker";

export interface NativeSwarmBadgeMeta<
  TVariant extends "info" | "secondary" | "warning" | "outline" | "success" | "error" =
    | "info"
    | "secondary"
    | "warning"
    | "outline"
    | "success"
    | "error",
> {
  readonly variant: TVariant;
  readonly label: string;
}

const ANTIGRAVITY_SWARM_BOARD_HREF_REGEX = /^sidecar:\/\/swarm\/swarm_board(?:\/|\?|$)/i;
const NATIVE_MESSAGE_TAG_PREFIX_REGEX =
  /^(?:@[A-Za-z0-9._-]+\s+)*\[(done|stall|blocker)\](?:[\s:.,;!?]|$)/i;

export function nativeSwarmMemberStateMeta(
  state: NativeSwarmMemberState,
): NativeSwarmBadgeMeta<"info" | "secondary" | "warning" | "outline"> {
  switch (state) {
    case "working":
      return { variant: "info", label: msg("Working") };
    case "waiting":
      return { variant: "secondary", label: msg("Waiting") };
    case "stopped":
      return { variant: "warning", label: msg("Stopped") };
    case "killed":
      return { variant: "outline", label: msg("Killed") };
  }
}

export function nativeSwarmMemberRoleMeta(
  role: NativeSwarmMemberRole,
): NativeSwarmBadgeMeta<"info" | "outline"> {
  switch (role) {
    case "coordinator":
      return { variant: "info", label: msg("Coordinator") };
    case "worker":
      return { variant: "outline", label: msg("Worker") };
  }
}

export function inferNativeBoardMessageTag(
  message: Pick<NativeSwarmBoardMessage, "kind" | "text">,
): NativeSwarmBoardMessageTag | null {
  if (message.kind === "brief") {
    return "brief";
  }
  const match = NATIVE_MESSAGE_TAG_PREFIX_REGEX.exec(message.text.trimStart());
  if (match?.[1]) {
    return match[1].toLowerCase() as "done" | "stall" | "blocker";
  }
  if (message.kind === "done" || message.kind === "stall" || message.kind === "blocker") {
    return message.kind;
  }
  return null;
}

export function nativeBoardMessageTagMeta(
  tag: NativeSwarmBoardMessageTag,
): NativeSwarmBadgeMeta<"info" | "success" | "warning" | "error"> {
  switch (tag) {
    case "brief":
      return { variant: "info", label: msg("Brief") };
    case "done":
      return { variant: "success", label: msg("Done") };
    case "stall":
      return { variant: "warning", label: msg("Stall") };
    case "blocker":
      return { variant: "error", label: msg("Blocker") };
  }
}

export function filterNativeSwarmMembers(
  members: ReadonlyArray<NativeSwarmMember>,
  showKilled: boolean,
): ReadonlyArray<NativeSwarmMember> {
  return showKilled ? members : members.filter((member) => member.state !== "killed");
}

export function filterNativeSwarmMessages(
  messages: ReadonlyArray<NativeSwarmBoardMessage>,
  agentFilter: string | null,
  order: NativeSwarmMessageOrder,
): ReadonlyArray<NativeSwarmBoardMessage> {
  const filtered =
    agentFilter === null ? messages : messages.filter((message) => message.agent === agentFilter);
  return [...filtered].sort((left, right) =>
    order === "asc" ? left.seq - right.seq : right.seq - left.seq,
  );
}

export function isNativeSwarmLive(snapshot: NativeSwarmSnapshot | null): boolean {
  return (
    snapshot !== null &&
    snapshot.members.some((member) => member.state === "working" || member.state === "waiting")
  );
}

export function countActiveNativeSwarmMembers(members: ReadonlyArray<NativeSwarmMember>): number {
  let count = 0;
  for (const member of members) {
    if (member.state === "working" || member.state === "waiting") {
      count += 1;
    }
  }
  return count;
}

export function isAntigravitySwarmBoardHref(href: string): boolean {
  return ANTIGRAVITY_SWARM_BOARD_HREF_REGEX.test(href.trim());
}
