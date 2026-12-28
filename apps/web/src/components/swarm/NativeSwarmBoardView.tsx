import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { NativeSwarmMember, NativeSwarmSnapshot } from "@t3tools/contracts/swarm";
import { T, useGT, useMessages, Var } from "gt-react";
import { ArrowUpDown, Filter, X } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useRightPanelStore } from "~/rightPanelStore";

import {
  countActiveNativeSwarmMembers,
  filterNativeSwarmMembers,
  filterNativeSwarmMessages,
  inferNativeBoardMessageTag,
  nativeBoardMessageTagMeta,
  nativeSwarmMemberRoleMeta,
  nativeSwarmMemberStateMeta,
  type NativeSwarmMessageOrder,
} from "./NativeSwarmBoardView.logic";

export interface NativeSwarmBoardViewProps {
  readonly snapshot: NativeSwarmSnapshot;
  readonly threadRef: ScopedThreadRef;
}

function formatNativeMessageTime(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function NativeSwarmBoardView(props: NativeSwarmBoardViewProps) {
  const gt = useGT();
  const messages = useMessages();
  const openThread = useRightPanelStore((state) => state.openThread);

  const [showKilled, setShowKilled] = useState<boolean>(false);
  const [agentFilter, setAgentFilter] = useState<string | null>(null);
  const [messageOrder, setMessageOrder] = useState<NativeSwarmMessageOrder>("desc");

  const { snapshot } = props;
  const activeMemberCount = countActiveNativeSwarmMembers(snapshot.members);
  const nonKilledMembers = filterNativeSwarmMembers(snapshot.members, false);
  const visibleMembers = filterNativeSwarmMembers(snapshot.members, showKilled);
  const visibleMessages = filterNativeSwarmMessages(snapshot.messages, agentFilter, messageOrder);

  const memberByName = new Map<string, NativeSwarmMember>();
  for (const member of snapshot.members) {
    memberByName.set(member.name, member);
  }

  const displayTitle = snapshot.title.trim() || gt`Native Antigravity Swarm`;

  return (
    <div className="space-y-3" data-slot="native-swarm-board-view">
      <section className="space-y-2 rounded-xl border border-border bg-card p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="min-w-0 font-medium text-sm leading-snug">{displayTitle}</h3>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Badge size="sm" variant="info">
              <T>Native Swarm</T>
            </Badge>
            <Badge size="sm" variant="secondary">
              <T>
                <Var>{activeMemberCount}</Var> active / <Var>{snapshot.members.length}</Var> total
              </T>
            </Badge>
          </div>
        </div>
      </section>

      {snapshot.plan !== null && (
        <section className="space-y-2" data-slot="native-swarm-overview">
          <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
            <T>Overview</T>
          </h4>
          <div className="space-y-2 rounded-xl border border-border bg-card p-3">
            {snapshot.plan.goal.title.trim().length > 0 && (
              <div className="font-medium text-xs leading-snug">{snapshot.plan.goal.title}</div>
            )}
            {snapshot.plan.goal.line.trim().length > 0 && (
              <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs leading-relaxed">
                {snapshot.plan.goal.line}
              </p>
            )}
            {snapshot.plan.threads.length > 0 && (
              <div className="space-y-2 pt-1">
                {snapshot.plan.threads.map((thread) => (
                  <div
                    className="space-y-1.5 rounded-lg border border-border bg-background p-2.5"
                    data-slot="native-swarm-plan-thread"
                    key={thread.id}
                  >
                    <div className="font-medium text-xs leading-snug">{thread.title}</div>
                    {thread.goal.trim().length > 0 && (
                      <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs leading-snug">
                        {thread.goal}
                      </p>
                    )}
                    {thread.tasks.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 pt-0.5">
                        {thread.tasks.map((taskName) => {
                          const member = memberByName.get(taskName);
                          if (!member) {
                            return (
                              <Badge key={taskName} size="sm" variant="outline">
                                {taskName}
                              </Badge>
                            );
                          }
                          const stateMeta = nativeSwarmMemberStateMeta(member.state);
                          return (
                            <Badge key={taskName} size="sm" variant={stateMeta.variant}>
                              <span
                                aria-hidden
                                className="size-1.5 shrink-0 rounded-full bg-current"
                              />
                              <span>{taskName}</span>
                              <span>·</span>
                              <span>{messages(stateMeta.label)}</span>
                            </Badge>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      <section className="space-y-2" data-slot="native-swarm-members">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
            <T>Members</T>
          </h4>
          <ToggleGroup
            aria-label={gt`Filter swarm members`}
            onValueChange={(next) => {
              if (next[0] === "active") {
                setShowKilled(false);
              } else if (next[0] === "all") {
                setShowKilled(true);
              }
            }}
            value={[showKilled ? "all" : "active"]}
            variant="segmented"
          >
            <Toggle value="active">
              <T>
                Active (<Var>{nonKilledMembers.length}</Var>)
              </T>
            </Toggle>
            <Toggle value="all">
              <T>
                All (<Var>{snapshot.members.length}</Var>)
              </T>
            </Toggle>
          </ToggleGroup>
        </div>

        {visibleMembers.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-3 py-2.5 text-muted-foreground text-xs">
            <T>No members match the current filter.</T>
          </div>
        ) : (
          <div className="space-y-2">
            {visibleMembers.map((member) => {
              const roleMeta = nativeSwarmMemberRoleMeta(member.role);
              const stateMeta = nativeSwarmMemberStateMeta(member.state);
              const isAgentFiltered = agentFilter === member.name;
              return (
                <div
                  className="space-y-1.5 rounded-lg border border-border bg-card p-2.5"
                  data-slot="native-swarm-member-card"
                  key={member.name}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-xs">{member.name}</span>
                      <Badge size="sm" variant={roleMeta.variant}>
                        {messages(roleMeta.label)}
                      </Badge>
                      <Badge size="sm" variant={stateMeta.variant}>
                        {messages(stateMeta.label)}
                      </Badge>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        aria-pressed={isAgentFiltered}
                        data-filter-agent={member.name}
                        onClick={() => setAgentFilter(isAgentFiltered ? null : member.name)}
                        size="xs"
                        variant={isAgentFiltered ? "secondary" : "ghost"}
                      >
                        <Filter />
                        <span>{isAgentFiltered ? <T>Filtered</T> : <T>Filter board</T>}</span>
                      </Button>
                      {member.childThreadId !== null && (
                        <Button
                          onClick={() => openThread(props.threadRef, member.childThreadId!)}
                          size="xs"
                          variant="outline"
                        >
                          <T>Open thread</T>
                        </Button>
                      )}
                    </div>
                  </div>

                  {(member.model || member.workspaceMode) && (
                    <div className="flex flex-wrap items-center gap-1">
                      {member.model && (
                        <Badge size="sm" variant="outline">
                          {member.model}
                        </Badge>
                      )}
                      {member.workspaceMode && (
                        <Badge size="sm" variant="secondary">
                          {member.workspaceMode}
                        </Badge>
                      )}
                    </div>
                  )}

                  {member.taskSummary && (
                    <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs leading-snug">
                      {member.taskSummary}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-2" data-slot="native-swarm-board-messages">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
              <T>Shared Message Board</T>
            </h4>
            <Badge size="sm" variant="secondary">
              {visibleMessages.length}
            </Badge>
          </div>
          <Button
            aria-pressed={messageOrder === "asc"}
            onClick={() => setMessageOrder((current) => (current === "desc" ? "asc" : "desc"))}
            size="xs"
            variant="outline"
          >
            <ArrowUpDown />
            <span>{messageOrder === "desc" ? <T>Latest first</T> : <T>Oldest first</T>}</span>
          </Button>
        </div>

        {snapshot.truncatedMessages && (
          <p className="text-2xs text-muted-foreground">
            <T>
              Showing latest <Var>{snapshot.messages.length}</Var> of{" "}
              <Var>{snapshot.totalMessageCount}</Var> board messages.
            </T>
          </p>
        )}

        {agentFilter !== null && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5">
            <span className="truncate text-xs text-muted-foreground">
              <T>
                Filtered by <Var>{agentFilter}</Var>
              </T>
            </span>
            <Button onClick={() => setAgentFilter(null)} size="xs" variant="ghost">
              <X />
              <span>
                <T>Clear</T>
              </span>
            </Button>
          </div>
        )}

        {visibleMessages.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-3 py-2.5 text-muted-foreground text-xs">
            {agentFilter !== null ? (
              <T>
                No board messages from <Var>{agentFilter}</Var> yet.
              </T>
            ) : (
              <T>No messages posted yet. Coordinator and worker updates appear here.</T>
            )}
          </div>
        ) : (
          <div className="space-y-1.5">
            {visibleMessages.map((entry) => {
              const tag = inferNativeBoardMessageTag(entry);
              const tagMeta = tag ? nativeBoardMessageTagMeta(tag) : null;
              return (
                <div
                  className="space-y-1 rounded-lg border border-border bg-card px-2.5 py-2"
                  data-slot="native-swarm-board-message"
                  key={entry.seq}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="font-mono text-2xs text-muted-foreground">
                        #<Var>{entry.seq}</Var>
                      </span>
                      <span className="truncate font-medium text-xs">{entry.agent}</span>
                      {tagMeta && (
                        <Badge size="sm" variant={tagMeta.variant}>
                          {messages(tagMeta.label)}
                        </Badge>
                      )}
                    </div>
                    <span className="shrink-0 text-2xs text-muted-foreground">
                      {formatNativeMessageTime(entry.time)}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">
                    {entry.text}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <div
        className="rounded-lg border border-border bg-card px-3 py-2 text-2xs text-muted-foreground leading-relaxed"
        data-slot="native-swarm-readonly-notice"
      >
        <T>
          Read-only live view from local Antigravity state. Message the coordinator in chat to steer
          the swarm.
        </T>
      </div>
    </div>
  );
}
