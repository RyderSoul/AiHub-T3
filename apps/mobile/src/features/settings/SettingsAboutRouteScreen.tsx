import { T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  AIHUB_RELEASES_URL,
  checkMobileGitHubRelease,
  type MobileReleaseCheckResult,
} from "../updates/github-release-check";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <AppSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const [checking, setChecking] = useState(false);
  const [releaseResult, setReleaseResult] = useState<MobileReleaseCheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const checkInFlight = useRef(false);

  const aihubReleaseTag =
    typeof Constants.expoConfig?.extra?.aihubReleaseTag === "string" &&
    Constants.expoConfig.extra.aihubReleaseTag.trim().length > 0
      ? Constants.expoConfig.extra.aihubReleaseTag.trim()
      : null;
  const version = aihubReleaseTag ?? Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;

  async function handleCheckRelease() {
    if (checkInFlight.current) return;
    checkInFlight.current = true;
    setChecking(true);
    setCheckError(null);
    const result = await settlePromise(() => checkMobileGitHubRelease(aihubReleaseTag));
    checkInFlight.current = false;
    setChecking(false);
    if (result._tag === "Failure") {
      const message =
        result.cause instanceof Error ? result.cause.message : gt`Could not reach GitHub Releases.`;
      setCheckError(message);
      return;
    }
    setReleaseResult(result.value);
    if (result.value.hasUpdate && result.value.latestTag) {
      Dialog.alert(
        gt`Update available`,
        Platform.OS === "ios"
          ? gt`AiHub-T3 ${{ version: result.value.latestTag }} is available on GitHub Releases. Download the IPA and sign it to update.`
          : gt`AiHub-T3 ${{ version: result.value.latestTag }} is available on GitHub Releases. Download the APK to update.`,
        [
          { text: gt`Later`, style: "cancel" },
          {
            text: gt`Open Releases`,
            onPress: () => void tryOpenExternalUrl(result.value.releaseUrl),
          },
        ],
      );
    }
  }

  const statusLabel = checking
    ? gt`Checking…`
    : checkError
      ? checkError
      : releaseResult?.hasUpdate && releaseResult.latestTag
        ? gt`${{ version: releaseResult.latestTag }} available`
        : releaseResult
          ? gt`Up to date`
          : null;

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsActionRow
        icon="arrow.down.circle"
        label={gt`Check for updates`}
        loading={checking}
        disabled={checking}
        onPress={() => void handleCheckRelease()}
      />
      {releaseResult?.hasUpdate ? (
        <SettingsActionRow
          icon="arrow.up.right.circle"
          label={gt`Download from GitHub Releases`}
          onPress={() => void tryOpenExternalUrl(releaseResult.releaseUrl || AIHUB_RELEASES_URL)}
        />
      ) : null}
      <View className="flex-row items-center gap-4 border-t border-border-subtle p-4">
        <SymbolView
          name="info.circle"
          size={22}
          tintColorClassName="accent-icon"
          type="monochrome"
          weight="regular"
        />
        <Text className="flex-1 text-lg text-foreground">
          <T>Version</T>
        </Text>
        <View className="items-end">
          <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
          {statusLabel ? (
            <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
          ) : null}
        </View>
      </View>
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
