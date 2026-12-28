import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  NativeSwarmSnapshot,
  SwarmBoardMessageKind,
  SwarmSnapshot,
} from "@t3tools/contracts/swarm";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckCircle2,
  GitBranch,
  Info,
  MessageSquarePlus,
  Network,
  RefreshCw,
  Send,
  TerminalSquare,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useRightPanelStore } from "~/rightPanelStore";

import { NativeSwarmBoardView } from "./NativeSwarmBoardView";
import { isNativeSwarmLive } from "./NativeSwarmBoardView.logic";
import {
  ensureSwarmSession,
  fetchNativeSwarmByThread,
  fetchSwarmByThread,
  postSwarmMessage,
  updateSwarmStatus,
} from "./swarmApi";
import {
  basenameWorktreePath,
  formatSwarmMemberTarget,
  SWARM_BOARD_COMPOSER_KINDS,
  swarmBoardMessageKindMeta,
  swarmMemberStatusMeta,
  swarmSessionStatusMeta,
} from "./SwarmBoardPanel.logic";

const ACTIVE_SWARM_POLL_INTERVAL_MS = 3500;

type SwarmBoardMode = "native" | "xswarm";

export interface SwarmBoardPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly projectId?: ProjectId | null | undefined;
  readonly defaultGoal?: string | null | undefined;
  readonly hasPersonalAntigravity: boolean;
  readonly onLaunchAgyCli?: (() => void) | undefined;
  readonly initialSnapshot?: SwarmSnapshot | null | undefined;
  readonly initialNativeSnapshot?: NativeSwarmSnapshot | null | undefined;
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function firstRejectedErrorMessage(
  results: ReadonlyArray<PromiseSettledResult<unknown>>,
  fallback: string,
): string | null {
  for (const result of results) {
    if (result.status === "rejected") {
      return result.reason instanceof Error ? result.reason.message : fallback;
    }
  }
  return null;
}

export function SwarmBoardPanel(props: SwarmBoardPanelProps) {
  const gt = useGT();
  const messages = useMessages();
  const openThread = useRightPanelStore((state) => state.openThread);

  const hasInitialState =
    props.initialSnapshot !== undefined || props.initialNativeSnapshot !== undefined;

  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null>(
    () => props.initialSnapshot ?? null,
  );
  const [nativeSnapshot, setNativeSnapshot] = useState<NativeSwarmSnapshot | null>(
    () => props.initialNativeSnapshot ?? null,
  );
  const [selectedMode, setSelectedMode] = useState<SwarmBoardMode | null>(null);
  const [loading, setLoading] = useState<boolean>(!hasInitialState);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusBusy, setStatusBusy] = useState<boolean>(false);
  const [initBusy, setInitBusy] = useState<boolean>(false);
  const [initGoal, setInitGoal] = useState<string>("");

  const [draftKind, setDraftKind] = useState<SwarmBoardMessageKind>("note");
  const [draftTargetRole, setDraftTargetRole] = useState<string>("");
  const [draftBody, setDraftBody] = useState<string>("");
  const [postingMessage, setPostingMessage] = useState<boolean>(false);

  const applyFetchResults = useStableCallback(
    (
      xswarmResult: PromiseSettledResult<SwarmSnapshot | null>,
      nativeResult: PromiseSettledResult<NativeSwarmSnapshot | null>,
    ) => {
      if (xswarmResult.status === "fulfilled") {
        setSnapshot(xswarmResult.value);
      }
      if (nativeResult.status === "fulfilled") {
        setNativeSnapshot(nativeResult.value);
      }
      const nextError = firstRejectedErrorMessage(
        [xswarmResult, nativeResult],
        gt`Failed to load swarm session.`,
      );
      setErrorMessage(nextError);
    },
  );

  const refreshSnapshot = useStableCallback(
    async (options?: { readonly silent?: boolean; readonly signal?: AbortSignal }) => {
      if (!options?.silent) {
        setLoading(true);
      }
      const [xswarmResult, nativeResult] = await Promise.allSettled([
        fetchSwarmByThread(props.threadRef.environmentId, props.threadRef.threadId, {
          signal: options?.signal,
        }),
        fetchNativeSwarmByThread(props.threadRef.environmentId, props.threadRef.threadId, {
          signal: options?.signal,
        }),
      ]);
      if (options?.signal?.aborted) return;
      applyFetchResults(xswarmResult, nativeResult);
      if (!options?.silent) {
        setLoading(false);
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetch latest /xswarm and native /swarm snapshots whenever thread changes
  useEffect(() => {
    if (hasInitialState) {
      return;
    }
    const controller = new AbortController();
    void Promise.allSettled([
      fetchSwarmByThread(props.threadRef.environmentId, props.threadRef.threadId, {
        signal: controller.signal,
      }),
      fetchNativeSwarmByThread(props.threadRef.environmentId, props.threadRef.threadId, {
        signal: controller.signal,
      }),
    ]).then(([xswarmResult, nativeResult]) => {
      if (controller.signal.aborted) return;
      applyFetchResults(xswarmResult, nativeResult);
      setLoading(false);
    });
    return () => {
      controller.abort();
    };
  }, [applyFetchResults, hasInitialState, props.threadRef.environmentId, props.threadRef.threadId]);

  const activeSessionId = snapshot?.session.id ?? null;
  const activeSessionStatus = snapshot?.session.status ?? null;
  const nativeSwarmLive = isNativeSwarmLive(nativeSnapshot);
  const shouldPoll =
    (activeSessionId !== null && activeSessionStatus === "active") || nativeSwarmLive;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- poll server for live worker and board updates while an /xswarm session or native /swarm is active
  useEffect(() => {
    if (!shouldPoll) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void refreshSnapshot({ silent: true, signal: controller.signal });
    }, ACTIVE_SWARM_POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [refreshSnapshot, shouldPoll]);

  const handleInitializeSession = useStableCallback(async () => {
    setInitBusy(true);
    setErrorMessage(null);
    try {
      const trimmedGoal = initGoal.trim() || props.defaultGoal?.trim() || "";
      await ensureSwarmSession(props.threadRef.environmentId, {
        projectId: props.projectId ?? null,
        coordinatorThreadId: props.threadRef.threadId,
        ...(trimmedGoal ? { goal: trimmedGoal } : {}),
      });
      setInitGoal("");
      setSelectedMode("xswarm");
      await refreshSnapshot({ silent: true });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : gt`Failed to initialize swarm session.`,
      );
    }
    setInitBusy(false);
  });

  const handleStatusChange = useStableCallback(
    async (status: "active" | "completed" | "cancelled") => {
      if (!snapshot) return;
      setStatusBusy(true);
      setErrorMessage(null);
      try {
        await updateSwarmStatus(props.threadRef.environmentId, snapshot.session.id, { status });
        await refreshSnapshot({ silent: true });
      } catch (error) {
        setErrorMessage(
          error instanceof Error ? error.message : gt`Failed to update swarm status.`,
        );
      }
      setStatusBusy(false);
    },
  );

  const handlePostMessage = useStableCallback(async () => {
    if (!snapshot) return;
    const body = draftBody.trim();
    if (!body) return;
    const targetRole = draftTargetRole.trim();
    setPostingMessage(true);
    setErrorMessage(null);
    try {
      await postSwarmMessage(props.threadRef.environmentId, snapshot.session.id, {
        authorRole: "user",
        kind: draftKind,
        ...(targetRole ? { targetRole } : {}),
        body,
      });
      setDraftBody("");
      setDraftTargetRole("");
      await refreshSnapshot({ silent: true });
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : gt`Failed to post message.`);
    }
    setPostingMessage(false);
  });

  const session = snapshot?.session ?? null;
  const sessionStatusMeta = session ? swarmSessionStatusMeta(session.status) : null;
  const hasNativeBoard = nativeSnapshot !== null;
  const hasXswarmBoard = session !== null;
  const hasBothBoards = hasNativeBoard && hasXswarmBoard;
  const defaultMode: SwarmBoardMode =
    hasNativeBoard && (!hasXswarmBoard || nativeSwarmLive || session.status !== "active")
      ? "native"
      : "xswarm";
  const activeMode: SwarmBoardMode = hasBothBoards
    ? (selectedMode ?? defaultMode)
    : hasNativeBoard
      ? "native"
      : "xswarm";

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background text-foreground"
      data-slot="swarm-board-panel"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Network className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-xs">
            <T>Swarm Board</T>
          </span>
          {activeMode === "xswarm" && sessionStatusMeta && (
            <Badge size="sm" variant={sessionStatusMeta.variant}>
              {messages(sessionStatusMeta.label)}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            aria-label={gt`Refresh swarm board`}
            disabled={loading}
            onClick={() => void refreshSnapshot()}
            size="icon-xs"
            variant="ghost"
          >
            <RefreshCw className={loading ? "animate-spin" : undefined} />
          </Button>
          {activeMode === "xswarm" && session?.status === "active" && (
            <>
              <Button
                disabled={statusBusy}
                onClick={() => void handleStatusChange("completed")}
                size="xs"
                variant="outline"
              >
                <CheckCircle2 />
                <span>
                  <T>Complete</T>
                </span>
              </Button>
              <Button
                disabled={statusBusy}
                onClick={() => void handleStatusChange("cancelled")}
                size="xs"
                variant="ghost"
              >
                <XCircle />
                <span>
                  <T>Cancel</T>
                </span>
              </Button>
            </>
          )}
          {activeMode === "xswarm" && session && session.status !== "active" && (
            <Button
              disabled={statusBusy}
              onClick={() => void handleStatusChange("active")}
              size="xs"
              variant="outline"
            >
              <T>Reopen</T>
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {props.hasPersonalAntigravity && (
          <Alert controlAlignment="first-line" variant="info">
            <Info />
            <AlertTitle>
              <T>Personal OAuth fan-out limit active</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                Multi-agent fan-out is turned off locally on your personal Antigravity OAuth account
                to preserve 5h/weekly quota, so cross-model /xswarm skips personal OAuth workers.
                Antigravity&apos;s native /swarm remains available directly in T3 Code, or you can
                re-enable multi-agent fan-out in Provider Settings.
              </T>
            </AlertDescription>
            {props.onLaunchAgyCli && (
              <AlertAction>
                <Button onClick={props.onLaunchAgyCli} size="compact" variant="outline">
                  <TerminalSquare />
                  <span>
                    <T>Launch agy CLI</T>
                  </span>
                </Button>
              </AlertAction>
            )}
          </Alert>
        )}

        {errorMessage && (
          <Alert variant="error">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        )}

        {hasBothBoards && (
          <div className="flex items-center justify-between gap-2" data-slot="swarm-mode-switcher">
            <ToggleGroup
              aria-label={gt`Swarm board mode`}
              onValueChange={(next) => {
                if (next[0] === "native" || next[0] === "xswarm") {
                  setSelectedMode(next[0]);
                }
              }}
              value={[activeMode]}
              variant="segmented"
            >
              <Toggle value="native">
                <T>Native /swarm</T>
              </Toggle>
              <Toggle value="xswarm">
                <T>Cross-model /xswarm</T>
              </Toggle>
            </ToggleGroup>
          </div>
        )}

        {!hasNativeBoard && !hasXswarmBoard && !loading && (
          <div className="space-y-3 rounded-xl border border-border bg-card p-3.5">
            <div className="space-y-1">
              <div className="font-medium text-sm">
                <T>No swarm session on this thread</T>
              </div>
              <p className="text-muted-foreground text-xs leading-relaxed">
                <T>
                  Type /xswarm &lt;goal&gt; in the composer to launch an isolated cross-model
                  orchestration run, run native /swarm in Antigravity, or initialize the shared
                  board below.
                </T>
              </p>
            </div>
            <div className="space-y-2">
              <Textarea
                aria-label={gt`Swarm goal`}
                onChange={(event) => setInitGoal(event.target.value)}
                placeholder={gt`Optional goal for the cross-model swarm...`}
                rows={2}
                size="sm"
                value={initGoal}
              />
              <Button
                disabled={initBusy}
                onClick={() => void handleInitializeSession()}
                size="xs"
                variant="default"
              >
                <Network />
                <span>
                  <T>Initialize Swarm Board</T>
                </span>
              </Button>
            </div>
          </div>
        )}

        {activeMode === "native" && nativeSnapshot && (
          <NativeSwarmBoardView snapshot={nativeSnapshot} threadRef={props.threadRef} />
        )}

        {activeMode === "xswarm" && session && (
          <>
            <section className="space-y-1.5 rounded-xl border border-border bg-card p-3">
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-medium text-sm leading-snug">{session.title}</h3>
              </div>
              {session.goal.trim().length > 0 && (
                <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs leading-relaxed">
                  {session.goal}
                </p>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
                  <T>Workers</T>
                </h4>
                <Badge size="sm" variant="secondary">
                  {snapshot?.members.length ?? 0}
                </Badge>
              </div>

              {snapshot && snapshot.members.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border px-3 py-2.5 text-muted-foreground text-xs">
                  <T>
                    No workers registered yet. Workers spawned via swarm_spawn_worker appear here
                    with their isolation mode and status.
                  </T>
                </div>
              ) : (
                <div className="space-y-2">
                  {snapshot?.members.map((member) => {
                    const memberStatus = swarmMemberStatusMeta(member.status);
                    const worktreeLabel = basenameWorktreePath(member.worktreePath);
                    return (
                      <div
                        className="space-y-1.5 rounded-lg border border-border bg-card p-2.5"
                        data-slot="swarm-member-card"
                        key={member.id}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-medium text-xs">{member.roleName}</span>
                            <Badge size="sm" variant={memberStatus.variant}>
                              {messages(memberStatus.label)}
                            </Badge>
                          </div>
                          {member.childThreadId && (
                            <Button
                              onClick={() => openThread(props.threadRef, member.childThreadId!)}
                              size="xs"
                              variant="outline"
                            >
                              <T>Open thread</T>
                            </Button>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1">
                          <Badge size="sm" variant="outline">
                            {formatSwarmMemberTarget(member)}
                          </Badge>
                          <Badge size="sm" variant="secondary">
                            {member.isolationMode === "worktree" ? (
                              <>
                                <GitBranch />
                                <span>{messages(msg("worktree"))}</span>
                              </>
                            ) : (
                              <span>{messages(msg("shared"))}</span>
                            )}
                          </Badge>
                          {worktreeLabel && (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span className="truncate font-mono text-2xs text-muted-foreground">
                                    {worktreeLabel}
                                  </span>
                                }
                              />
                              <TooltipPopup variant="code">{member.worktreePath}</TooltipPopup>
                            </Tooltip>
                          )}
                        </div>

                        {member.summary && (
                          <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs leading-snug">
                            {member.summary}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
                  <T>Shared Message Board</T>
                </h4>
                <Badge size="sm" variant="secondary">
                  {snapshot?.messages.length ?? 0}
                </Badge>
              </div>

              {snapshot && snapshot.messages.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border px-3 py-2.5 text-muted-foreground text-xs">
                  <T>
                    No messages posted yet. Coordinator and worker updates appear chronologically
                    here.
                  </T>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {snapshot?.messages.map((entry) => {
                    const kindMeta = swarmBoardMessageKindMeta(entry.kind);
                    return (
                      <div
                        className="space-y-1 rounded-lg border border-border bg-card px-2.5 py-2"
                        data-slot="swarm-board-message"
                        key={entry.seq}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="flex min-w-0 flex-wrap items-center gap-1">
                            <span className="font-mono text-2xs text-muted-foreground">
                              #<Var>{entry.seq}</Var>
                            </span>
                            <span className="truncate font-medium text-xs">{entry.authorRole}</span>
                            {entry.targetRole && (
                              <span className="truncate text-2xs text-muted-foreground">
                                -&gt; {entry.targetRole}
                              </span>
                            )}
                            <Badge size="sm" variant={kindMeta.variant}>
                              {messages(kindMeta.label)}
                            </Badge>
                          </div>
                          <span className="shrink-0 text-2xs text-muted-foreground">
                            {formatMessageTime(entry.createdAt)}
                          </span>
                        </div>
                        <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">
                          {entry.body}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {activeMode === "xswarm" && session && (
        <form
          className="shrink-0 space-y-2 border-t border-border bg-background p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handlePostMessage();
          }}
        >
          <div className="flex items-center gap-1.5">
            <Select
              onValueChange={(value) => {
                if (value) setDraftKind(value as SwarmBoardMessageKind);
              }}
              value={draftKind}
            >
              <SelectTrigger aria-label={gt`Message kind`} className="w-28 min-w-0" size="xs">
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {SWARM_BOARD_COMPOSER_KINDS.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {messages(swarmBoardMessageKindMeta(kind).label)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Input
              aria-label={gt`Target worker role`}
              onChange={(event) => setDraftTargetRole(event.target.value)}
              placeholder={gt`Target role (optional)`}
              size="compact"
              value={draftTargetRole}
            />
          </div>
          <div className="flex items-end gap-1.5">
            <Textarea
              aria-label={gt`Board message`}
              onChange={(event) => setDraftBody(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void handlePostMessage();
                }
              }}
              placeholder={gt`Post guidance or status to the swarm board...`}
              rows={2}
              size="sm"
              value={draftBody}
            />
            <Button
              aria-label={gt`Post board message`}
              disabled={postingMessage || draftBody.trim().length === 0}
              size="icon-sm"
              type="submit"
              variant="default"
            >
              {postingMessage ? <MessageSquarePlus /> : <Send />}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
