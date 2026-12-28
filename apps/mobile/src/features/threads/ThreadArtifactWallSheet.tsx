import { WallArtifactList, type WallArtifact } from "@t3tools/contracts/artifactWall";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { Image } from "expo-image";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { fetchEnvironmentJson, resolveEnvironmentHttpTarget } from "../../state/environment-http";

const decodeArtifactList = Schema.decodeUnknownSync(WallArtifactList);

type ArtifactScope = "thread" | "project";

type ArtifactWallSheetParams = {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
};

function formatFileSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

function verificationBadgeStyle(status: string): {
  readonly bg: string;
  readonly text: string;
} {
  switch (status) {
    case "passed":
      return {
        bg: "bg-adaptive-emerald-500-a12-a16",
        text: "text-adaptive-emerald-600-400",
      };
    case "failed":
      return { bg: "bg-danger", text: "text-danger-foreground" };
    case "stale":
      return { bg: "bg-warning", text: "text-warning-foreground" };
    default:
      return { bg: "bg-subtle", text: "text-foreground-muted" };
  }
}

export function ThreadArtifactWallSheet({ route }: StaticScreenProps<ArtifactWallSheetParams>) {
  const { environmentId, threadId } = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();

  const [scope, setScope] = useState<ArtifactScope>("thread");
  const [refreshTick, setRefreshTick] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<ReadonlyArray<WallArtifact>>([]);
  const [error, setError] = useState<string | null>(null);
  const requestKey = `${environmentId}:${threadId}:${scope}:${refreshTick}`;
  const loading = loadedKey !== requestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads artifacts from the connected environment HTTP API
  useEffect(() => {
    const controller = new AbortController();
    const query = `/api/artifact-wall/list?threadId=${encodeURIComponent(threadId)}&scope=${scope}`;
    void fetchEnvironmentJson({
      environmentId,
      method: "GET",
      path: query,
      signal: controller.signal,
      decode: decodeArtifactList,
    }).then(
      (result) => {
        if (controller.signal.aborted) return;
        setArtifacts(result.artifacts);
        setError(null);
        setLoadedKey(requestKey);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setArtifacts([]);
        setError(cause instanceof Error ? cause.message : m(msg("Could not load artifacts.")));
        setLoadedKey(requestKey);
      },
    );
    return () => controller.abort();
  }, [environmentId, threadId, scope, requestKey, m]);

  const scopeOptions = [
    { value: "thread" as const, label: gt`This thread` },
    { value: "project" as const, label: gt`Project` },
  ];

  return (
    <View className="flex-1 bg-sheet">
      <SheetHeader title={gt`Artifacts`} onClose={() => navigation.goBack()} />
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
      >
        <SegmentedControl
          options={scopeOptions}
          selected={scope}
          onSelect={setScope}
          size="compact"
        />

        {loading ? (
          <View className="flex-row items-center gap-3 py-8">
            <AppActivityIndicator size="small" />
            <Text className="text-sm text-foreground-muted">
              <T>Loading artifacts…</T>
            </Text>
          </View>
        ) : error ? (
          <View className="gap-2 rounded-[20px] bg-grouped-card p-4">
            <Text className="text-sm text-danger-foreground">{error}</Text>
          </View>
        ) : artifacts.length === 0 ? (
          <View className="gap-1.5 rounded-[20px] bg-grouped-card p-5">
            <Text className="text-base font-t3-medium text-foreground">
              <T>No artifacts collected yet</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              <T>
                Images, videos, HTML previews, and generated files referenced in turns appear here.
              </T>
            </Text>
          </View>
        ) : (
          <View className="gap-3">
            {artifacts.map((artifact) => {
              const target = resolveEnvironmentHttpTarget(
                environmentId,
                `/api/artifact-wall/file/${encodeURIComponent(artifact.id)}`,
              );
              const verification = artifact.verification;
              return (
                <Pressable
                  key={artifact.id}
                  accessibilityRole="button"
                  onPress={() => {
                    if (target) void tryOpenExternalUrl(target.url);
                  }}
                  className="overflow-hidden rounded-[20px] bg-grouped-card active:opacity-80"
                >
                  {artifact.kind === "image" && target ? (
                    <Image
                      source={{ uri: target.url, headers: target.headers }}
                      contentFit="cover"
                      style={{ width: "100%", height: 180 }}
                    />
                  ) : null}
                  <View className="gap-1.5 p-4">
                    <View className="flex-row items-center gap-2">
                      <SymbolView
                        name={artifact.kind === "page" ? "globe" : "doc.text"}
                        size={15}
                        tintColorClassName="accent-icon-muted"
                        type="monochrome"
                      />
                      <Text
                        className="min-w-0 flex-1 text-base font-t3-medium text-foreground"
                        numberOfLines={1}
                      >
                        {artifact.name}
                      </Text>
                      {verification ? (
                        <View
                          className={cn(
                            "rounded-full px-2 py-0.5",
                            verificationBadgeStyle(verification.status).bg,
                          )}
                        >
                          <Text
                            className={cn(
                              "text-[11px] font-t3-medium capitalize",
                              verificationBadgeStyle(verification.status).text,
                            )}
                          >
                            {verification.label ?? verification.status}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text className="text-xs text-foreground-tertiary" numberOfLines={1}>
                      {artifact.path}
                    </Text>
                    <Text className="text-xs tabular-nums text-foreground-muted">
                      {artifact.kind.toUpperCase()} · {formatFileSize(artifact.sizeBytes)}
                      {artifact.width && artifact.height
                        ? ` · ${artifact.width}×${artifact.height}`
                        : ""}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}

        <Pressable
          accessibilityRole="button"
          onPress={() => setRefreshTick((tick) => tick + 1)}
          className="items-center py-2 active:opacity-60"
        >
          <Text className="text-xs text-foreground-muted">
            <T>Tap to refresh</T>
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}
