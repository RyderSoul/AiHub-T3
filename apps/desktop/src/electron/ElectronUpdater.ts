// oxlint-disable effecttsgo/node-builtin-import -- Resolves app-update.yml and pending-updates beside Electron paths.
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as Electron from "electron";
import type { autoUpdater } from "electron-updater";

import {
  installDebPackage,
  makeAiHubSelfUpdater,
  readLinuxPackageType,
  runDittoExtract,
  spawnDetachedShellScript,
} from "./AiHubSelfUpdater.ts";

type AutoUpdater = typeof autoUpdater;

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater["setFeedURL"]>[0];

export class ElectronUpdaterCheckForUpdatesError extends Schema.TaggedError<ElectronUpdaterCheckForUpdatesError>()(
  "ElectronUpdaterCheckForUpdatesError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to check for updates on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterDownloadUpdateError extends Schema.TaggedError<ElectronUpdaterDownloadUpdateError>()(
  "ElectronUpdaterDownloadUpdateError",
  {
    channel: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to download the update on channel ${this.channel ?? "default"}.`;
  }
}

export class ElectronUpdaterQuitAndInstallError extends Schema.TaggedError<ElectronUpdaterQuitAndInstallError>()(
  "ElectronUpdaterQuitAndInstallError",
  {
    channel: Schema.NullOr(Schema.String),
    isSilent: Schema.Boolean,
    isForceRunAfter: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Electron updater failed to quit and install the update on channel ${this.channel ?? "default"} (silent: ${this.isSilent}, force run after: ${this.isForceRunAfter}).`;
  }
}

export const ElectronUpdaterError = Schema.Union([
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
]);
export type ElectronUpdaterError = typeof ElectronUpdaterError.Type;

export class ElectronUpdater extends Context.Service<
  ElectronUpdater,
  {
    readonly setFeedURL: (options: ElectronUpdaterFeedUrl) => Effect.Effect<void>;
    readonly setAutoDownload: (value: boolean) => Effect.Effect<void>;
    readonly setAutoInstallOnAppQuit: (value: boolean) => Effect.Effect<void>;
    readonly setChannel: (channel: string) => Effect.Effect<void>;
    readonly setAllowPrerelease: (value: boolean) => Effect.Effect<void>;
    readonly allowDowngrade: Effect.Effect<boolean>;
    readonly setAllowDowngrade: (value: boolean) => Effect.Effect<void>;
    readonly setFullChangelog: (value: boolean) => Effect.Effect<void>;
    readonly setDisableDifferentialDownload: (value: boolean) => Effect.Effect<void>;
    readonly checkForUpdates: (
      manualInstall: boolean,
    ) => Effect.Effect<void, ElectronUpdaterCheckForUpdatesError>;
    readonly downloadUpdate: Effect.Effect<void, ElectronUpdaterDownloadUpdateError>;
    readonly prepareInstall: Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly quitAndInstall: (options: {
      readonly isSilent: boolean;
      readonly isForceRunAfter: boolean;
    }) => Effect.Effect<void, ElectronUpdaterQuitAndInstallError>;
    readonly on: <Args extends ReadonlyArray<unknown>>(
      eventName: string,
      listener: (...args: Args) => void,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/electron/ElectronUpdater") {}

export const layer = Layer.effect(
  ElectronUpdater,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const processArch = yield* HostProcess.Architecture;
    const execPath = yield* HostProcess.ExecutablePath;
    const env = yield* HostProcess.Environment;
    const appImagePath = env.APPIMAGE?.trim() || null;
    const linuxPackageType =
      platform === "linux"
        ? readLinuxPackageType(NodePath.join(process.resourcesPath, "package-type"), appImagePath)
        : null;
    return makeAiHubSelfUpdater({
      currentVersion: Electron.app.getVersion(),
      platform,
      processArch,
      runningUnderArm64Translation: Boolean(
        (Electron.app as { readonly runningUnderARM64Translation?: boolean })
          .runningUnderARM64Translation,
      ),
      execPath,
      appUpdateYmlPath: NodePath.join(process.resourcesPath, "app-update.yml"),
      updatesDir: NodePath.join(Electron.app.getPath("userData"), "pending-updates"),
      appImagePath,
      linuxPackageType,
      // Use Electron's Chromium network stack so system proxy/PAC and root certs are respected.
      fetch: (input, init) => Electron.net.fetch(input, init),
      extractZip: runDittoExtract,
      spawnHelper: spawnDetachedShellScript,
      installDeb: installDebPackage,
      relaunchApp: () => {
        Electron.app.relaunch();
      },
      exitApp: (code) => {
        Electron.app.exit(code);
      },
      errors: {
        makeCheckError: (channel, cause) =>
          new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
        makeDownloadError: (channel, cause) =>
          new ElectronUpdaterDownloadUpdateError({ channel, cause }),
        makeQuitError: ({ channel, isSilent, isForceRunAfter, cause }) =>
          new ElectronUpdaterQuitAndInstallError({ channel, isSilent, isForceRunAfter, cause }),
      },
    });
  }),
);
