// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Tests Linux AppImage fd cleanup during relaunch.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeAiHubSelfUpdater } from "./AiHubSelfUpdater.ts";
import {
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
} from "./ElectronUpdater.ts";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live("relaunches the installed AppImage without the updating process's descriptors", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
        const appImagePath = path.join(dir, "AiHub-T3-x86_64.AppImage");
        const fdReportPath = path.join(dir, "relaunched-fds.txt");
        yield* fileSystem.writeFileString(appImagePath, "old AppImage");

        const nextAppImageBytes = Buffer.from(
          `#!/bin/sh\nls /proc/self/fd > '${fdReportPath}'\n`,
          "utf8",
        );
        const sha512 = NodeCrypto.createHash("sha512").update(nextAppImageBytes).digest("base64");
        const arch = HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
        const feedFile = arch === "arm64" ? "/latest-linux-arm64.yml" : "/latest-linux.yml";
        const assetFile = arch === "arm64" ? "AiHub-T3-arm64.AppImage" : "AiHub-T3-x86_64.AppImage";

        const baseUrl = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const server = NodeHttp.createServer((req, res) => {
              if (req.url === feedFile) {
                res.end(
                  [
                    "version: 1.0.1",
                    "files:",
                    `  - url: ${assetFile}`,
                    `    sha512: ${sha512}`,
                    `path: ${assetFile}`,
                    `sha512: ${sha512}`,
                    "",
                  ].join("\n"),
                );
                return;
              }
              if (req.url === `/${assetFile}`) {
                res.end(nextAppImageBytes);
                return;
              }
              res.statusCode = 404;
              res.end();
            });
            await new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => resolve());
            });
            const address = server.address();
            if (address === null || typeof address === "string") {
              server.close();
              throw new Error("Expected numeric listening port.");
            }
            return { server, url: `http://127.0.0.1:${address.port}` };
          }),
          ({ server }) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  server.close(() => resolve());
                }),
            ),
        ).pipe(Effect.map(({ url }) => url));

        // Electron's main process holds the AppImage runtime's keepalive pipe and some
        // Chromium files without O_CLOEXEC. Simulate fd 7 opened that way before running swap.sh.
        const relaunched = yield* Deferred.make<void>();
        const deadChild = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]);
        assert.isNumber(deadChild.pid);

        const updater = makeAiHubSelfUpdater({
          currentVersion: "1.0.0",
          platform: "linux",
          processArch: arch,
          runningUnderArm64Translation: false,
          execPath: "/tmp/.mount_AiHub/t3code",
          appUpdateYmlPath: path.join(dir, "unused.yml"),
          updatesDir: path.join(dir, "pending-updates"),
          appImagePath,
          linuxPackageType: "appimage",
          currentPid: deadChild.pid,
          fetch: globalThis.fetch,
          extractZip: async () => undefined,
          spawnHelper: (scriptPath) => {
            const child = NodeChildProcess.spawn(
              "bash",
              ["-c", 'exec 7</dev/null; exec /bin/sh "$1"', "leaky-parent", scriptPath],
              { stdio: "ignore" },
            );
            child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
          },
          exitApp: () => undefined,
          errors: {
            makeCheckError: (channel, cause) =>
              new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
            makeDownloadError: (channel, cause) =>
              new ElectronUpdaterDownloadUpdateError({ channel, cause }),
            makeQuitError: ({ channel, isSilent, isForceRunAfter, cause }) =>
              new ElectronUpdaterQuitAndInstallError({
                channel,
                isSilent,
                isForceRunAfter,
                cause,
              }),
          },
        });

        yield* updater.setFeedURL({ provider: "generic", url: baseUrl });
        yield* updater.checkForUpdates;
        yield* updater.downloadUpdate;
        yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
        yield* Deferred.await(relaunched);

        const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
        assert.notInclude(
          descriptors,
          "7",
          `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);
