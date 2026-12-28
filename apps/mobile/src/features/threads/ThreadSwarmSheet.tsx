import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NativeSwarmSnapshot,
  SwarmBoardMessage,
  SwarmSession,
  SwarmSnapshot,
} from "@t3tools/contracts/swarm";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { fetchEnvironmentJson } from "../../state/environment-http";
import { useEnvironmentScope } from "../../state/session";

const decodeSwarmOrNull = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NullOr(SwarmSnapshot)),
);
const decodeNativeSwarmOrNull = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NullOr(NativeSwarmSnapshot)),
);
const decodeSwarmMessage = Schema.decodeUnknownSync(Schema.toCodecJson(SwarmBoardMessage));
const decodeSwarmSession = Schema.decodeUnknownSync(Schema.toCodecJson(SwarmSession));

type SwarmSheetParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

function statusToneStyle(status: string): { readonly bg: string; readonly text: string } {
  switch (status) {
    case "active":
    case "working":
      return { bg: "bg-primary/15", text: "text-primary" };
    case "completed":
    case "done":
      return {
        bg: "bg-adaptive-emerald-500-a12-a16",
        text: "text-adaptive-emerald-600-400",
      };
    case "failed":
    case "killed":
    case "cancelled":
      return { bg: "bg-danger", text: "text-danger-foreground" };
    default:
      return { bg: "bg-subtle", text: "text-foreground-muted" };
  }
}

function fetchSwarmSnapshots(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  signal?: AbortSignal,
): Promise<readonly [SwarmSnapshot | null, NativeSwarmSnapshot | null]> {
  return Promise.all([
    fetchEnvironmentJson({
      environmentId,
      method: "GET",
      path: `/api/swarm/by-thread/${encodeURIComponent(threadId)}`,
      ...(signal ? { signal } : {}),
      decode: decodeSwarmOrNull,
    }).catch(() => null),
    fetchEnvironmentJson({
      environmentId,
      method: "GET",
      path: `/api/swarm/native/by-thread/${encodeURIComponent(threadId)}`,
      ...(signal ? { signal } : {}),
      decode: decodeNativeSwarmOrNull,
    }).catch(() => null),
  ]);
}

export function ThreadSwarmSheet({ route }: StaticScreenProps<SwarmSheetParams>) {
  const { environmentId, threadId } = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const [loading, setLoading] = useState(true);
  const [xswarm, setXswarm] = useState<SwarmSnapshot | null>(null);
  const [nativeSwarm, setNativeSwarm] = useState<NativeSwarmSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [posting, setPosting] = useState(false);
  const [updatingStatus, setUpdatingStatus] = useState(false);

  async function refreshNow() {
    const outcome = await fetchSwarmSnapshots(environmentId, threadId).then(
      (snapshots) => ({ ok: true as const, snapshots }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    if (!outcome.ok) {
      setError(
        outcome.cause instanceof Error
          ? outcome.cause.message
          : m(msg("Could not load swarm board.")),
      );
      return;
    }
    setXswarm(outcome.snapshots[0]);
    setNativeSwarm(outcome.snapshots[1]);
    setError(null);
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches and polls swarm snapshots from the server HTTP API while the sheet is open
  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      fetchSwarmSnapshots(environmentId, threadId, controller.signal).then(
        ([crossModel, nativeBoard]) => {
          if (controller.signal.aborted) return;
          setXswarm(crossModel);
          setNativeSwarm(nativeBoard);
          setError(null);
          setLoading(false);
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : m(msg("Could not load swarm board.")));
          setLoading(false);
        },
      );

    void load();
    const interval = setInterval(() => {
      void load();
    }, 3_500);
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  }, [environmentId, threadId, m]);

  async function handlePostNote() {
    const body = draftNote.trim();
    if (!xswarm || body.length === 0 || posting || !canOperate) return;
    setPosting(true);
    setError(null);
    const outcome = await fetchEnvironmentJson({
      environmentId,
      method: "POST",
      path: `/api/swarm/${encodeURIComponent(xswarm.session.id)}/messages`,
      body: { authorRole: "user", kind: "note", body },
      decode: decodeSwarmMessage,
    }).then(
      () => ({ ok: true as const }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    setPosting(false);
    if (!outcome.ok) {
      setError(
        outcome.cause instanceof Error ? outcome.cause.message : gt`Could not post message.`,
      );
      return;
    }
    setDraftNote("");
    await refreshNow();
  }

  async function handleUpdateStatus(status: "completed" | "cancelled") {
    if (!xswarm || updatingStatus || !canOperate) return;
    setUpdatingStatus(true);
    setError(null);
    const outcome = await fetchEnvironmentJson({
      environmentId,
      method: "PATCH",
      path: `/api/swarm/${encodeURIComponent(xswarm.session.id)}/status`,
      body: { status },
      decode: decodeSwarmSession,
    }).then(
      () => ({ ok: true as const }),
      (cause: unknown) => ({ ok: false as const, cause }),
    );
    setUpdatingStatus(false);
    if (!outcome.ok) {
      setError(
        outcome.cause instanceof Error ? outcome.cause.message : gt`Could not update swarm status.`,
      );
      return;
    }
    await refreshNow();
  }

  return (
    <View className="flex-1 bg-sheet">
      <SheetHeader title={gt`Swarm board`} onClose={() => navigation.goBack()} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
      >
        {loading ? (
          <View className="flex-row items-center gap-3 py-8">
            <AppActivityIndicator size="small" />
            <Text className="text-sm text-foreground-muted">
              <T>Loading swarm board…</T>
            </Text>
          </View>
        ) : null}

        {error ? <Text className="text-sm text-danger-foreground">{error}</Text> : null}

        {!loading && xswarm === null && nativeSwarm === null ? (
          <View className="gap-2 rounded-[20px] bg-grouped-card p-5">
            <Text className="text-base font-t3-medium text-foreground">
              <T>No active swarm on this thread</T>
            </Text>
            <Text className="text-sm leading-relaxed text-foreground-muted">
              <T>
                Start a cross-model team with /xswarm or an Antigravity native team with /swarm in
                chat to track members and board updates here.
              </T>
            </Text>
          </View>
        ) : null}

        {xswarm !== null ? (
          <View className="gap-4">
            <View className="gap-2 rounded-[20px] bg-grouped-card p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="min-w-0 flex-1 text-base font-t3-bold text-foreground">
                  {xswarm.session.title}
                </Text>
                <View
                  className={cn(
                    "rounded-full px-2.5 py-0.5",
                    statusToneStyle(xswarm.session.status).bg,
                  )}
                >
                  <Text
                    className={cn(
                      "text-xs font-t3-medium capitalize",
                      statusToneStyle(xswarm.session.status).text,
                    )}
                  >
                    {xswarm.session.status}
                  </Text>
                </View>
              </View>
              {xswarm.session.goal.trim().length > 0 ? (
                <Text className="text-sm leading-relaxed text-foreground-muted">
                  {xswarm.session.goal}
                </Text>
              ) : null}
              {canOperate && xswarm.session.status === "active" ? (
                <View className="mt-1 flex-row gap-2">
                  <View className="flex-1">
                    <Button
                      label={gt`Mark completed`}
                      tone="secondary"
                      fullWidth
                      disabled={updatingStatus}
                      onPress={() => void handleUpdateStatus("completed")}
                    />
                  </View>
                  <View className="flex-1">
                    <Button
                      label={gt`Cancel swarm`}
                      tone="danger"
                      fullWidth
                      disabled={updatingStatus}
                      onPress={() => void handleUpdateStatus("cancelled")}
                    />
                  </View>
                </View>
              ) : null}
            </View>

            {xswarm.members.length > 0 ? (
              <View className="gap-2 rounded-[20px] bg-grouped-card p-4">
                <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
                  <T>Members</T>
                </Text>
                {xswarm.members.map((member) => (
                  <View
                    key={member.id}
                    className="gap-1 border-t border-border-subtle pt-2.5 first:border-t-0 first:pt-0"
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <Text className="text-sm font-t3-medium text-foreground">
                        {member.roleName}
                      </Text>
                      <Text className="text-xs capitalize text-foreground-muted">
                        {member.status}
                      </Text>
                    </View>
                    {member.modelSlug ? (
                      <Text className="text-xs text-foreground-tertiary">{member.modelSlug}</Text>
                    ) : null}
                    {member.summary ? (
                      <Text className="text-xs text-foreground-muted">{member.summary}</Text>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}

            <View className="gap-2.5 rounded-[20px] bg-grouped-card p-4">
              <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
                <T>Message board</T>
              </Text>
              {xswarm.messages.length === 0 ? (
                <Text className="text-sm text-foreground-muted">
                  <T>No board updates yet.</T>
                </Text>
              ) : (
                xswarm.messages.map((entry) => (
                  <View
                    key={entry.seq}
                    className="gap-1 border-t border-border-subtle pt-2.5 first:border-t-0 first:pt-0"
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <Text className="text-xs font-t3-bold text-foreground">
                        {entry.authorRole}
                        {entry.targetRole ? ` → ${entry.targetRole}` : ""}
                      </Text>
                      <Text className="text-[11px] uppercase text-foreground-tertiary">
                        {entry.kind}
                      </Text>
                    </View>
                    <Text selectable className="text-sm leading-relaxed text-foreground">
                      {entry.body}
                    </Text>
                  </View>
                ))
              )}

              {canOperate && xswarm.session.status === "active" ? (
                <View className="mt-2 gap-2 border-t border-border-subtle pt-3">
                  <AppTextInput
                    className="rounded-xl border border-input-border bg-input px-3 py-2 text-sm text-foreground"
                    placeholder={gt`Post a note to the swarm board…`}
                    multiline
                    value={draftNote}
                    onChangeText={setDraftNote}
                  />
                  <Button
                    label={posting ? gt`Posting…` : gt`Post note`}
                    tone="primary"
                    fullWidth
                    disabled={posting || draftNote.trim().length === 0}
                    onPress={() => void handlePostNote()}
                  />
                </View>
              ) : null}
            </View>
          </View>
        ) : null}

        {nativeSwarm !== null ? (
          <View className="gap-4">
            <View className="gap-1.5 rounded-[20px] bg-grouped-card p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="min-w-0 flex-1 text-base font-t3-bold text-foreground">
                  {nativeSwarm.title || gt`Native /swarm`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  <T>Read-only</T>
                </Text>
              </View>
              {nativeSwarm.plan?.goal.line ? (
                <Text className="text-sm text-foreground-muted">{nativeSwarm.plan.goal.line}</Text>
              ) : null}
            </View>

            {nativeSwarm.members.length > 0 ? (
              <View className="gap-2 rounded-[20px] bg-grouped-card p-4">
                <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
                  <T>Workers</T>
                </Text>
                {nativeSwarm.members.map((member) => (
                  <View
                    key={member.name}
                    className="gap-1 border-t border-border-subtle pt-2.5 first:border-t-0 first:pt-0"
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <Text className="text-sm font-t3-medium text-foreground">
                        {member.name} ({member.role})
                      </Text>
                      <Text className="text-xs capitalize text-foreground-muted">
                        {member.state}
                      </Text>
                    </View>
                    {member.model ? (
                      <Text className="text-xs text-foreground-tertiary">{member.model}</Text>
                    ) : null}
                    {member.taskSummary ? (
                      <Text className="text-xs text-foreground-muted">{member.taskSummary}</Text>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}

            {nativeSwarm.messages.length > 0 ? (
              <View className="gap-2.5 rounded-[20px] bg-grouped-card p-4">
                <Text className="text-xs font-t3-bold uppercase text-foreground-muted">
                  <T>Live feed</T>
                </Text>
                {nativeSwarm.messages.map((entry) => (
                  <View
                    key={entry.seq}
                    className="gap-1 border-t border-border-subtle pt-2.5 first:border-t-0 first:pt-0"
                  >
                    <View className="flex-row items-center justify-between gap-2">
                      <Text className="text-xs font-t3-bold text-foreground">{entry.agent}</Text>
                      <Text className="text-[11px] text-foreground-tertiary">{entry.time}</Text>
                    </View>
                    <Text selectable className="text-sm leading-relaxed text-foreground">
                      {entry.text}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        <Pressable
          accessibilityRole="button"
          onPress={() => {
            void refreshNow();
          }}
          className="items-center py-2 active:opacity-60"
        >
          <Text className="text-xs text-foreground-muted">
            <T>Tap to refresh now</T>
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}
