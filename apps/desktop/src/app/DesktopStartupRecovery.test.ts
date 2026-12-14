import { assert, describe, it } from "@effect/vitest";
import { createInitialDesktopUpdateState } from "../updates/updateMachine.ts";
import type { DesktopRuntimeInfo, DesktopUpdateState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";

const runtimeInfo: DesktopRuntimeInfo = {
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
};

function makeUpdateState(overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState {
  return {
    ...createInitialDesktopUpdateState("0.1.0", runtimeInfo, "latest"),
    ...overrides,
  };
}

function makeFakeWindow(windowOptions?: Electron.BrowserWindowConstructorOptions) {
  let destroyed = false;
  let visible = false;
  const loadedUrls: string[] = [];
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of handlers.get(event) ?? []) {
      listener(...args);
    }
  };
  const addListener = (event: string, listener: (...args: unknown[]) => void) => {
    const existing = handlers.get(event) ?? [];
    existing.push(listener);
    handlers.set(event, existing);
  };
  const window = {
    options: windowOptions,
    webContents: {
      setWindowOpenHandler: () => undefined,
      on: (event: string, listener: (...args: unknown[]) => void) => {
        addListener(`webContents:${event}`, listener);
      },
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      addListener(event, listener);
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      addListener(event, listener);
    },
    show: () => {
      visible = true;
      emit("show");
    },
    close: () => {
      destroyed = true;
      emit("closed");
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    loadURL: (url: string) => {
      loadedUrls.push(url);
      return Promise.resolve();
    },
  };
  return {
    window: window as unknown as Electron.BrowserWindow,
    loadedUrls,
    emitWebContents: (event: string, ...args: unknown[]) => emit(`webContents:${event}`, ...args),
    isDestroyed: () => destroyed,
  };
}

function makeHarness() {
  const createdWindows: Array<{
    readonly title: string | undefined;
    readonly fake: ReturnType<typeof makeFakeWindow>;
  }> = [];
  const copiedTexts: string[] = [];
  const openedExternal: string[] = [];
  const writtenFiles = new Map<string, string>();
  let checkCount = 0;
  let quitCount = 0;
  const appListeners = new Map<string, Array<(...args: unknown[]) => void>>();

  const layer = Layer.unwrap(
    Effect.gen(function* () {
      const startupRef = yield* SubscriptionRef.make<DesktopState.PrimaryBackendStartup>({
        _tag: "Starting",
      });
      const quittingRef = yield* Ref.make(false);
      const canInstallUpdates = yield* Ref.make(false);
      const updatePubSub = yield* PubSub.unbounded<DesktopUpdateState>();
      const initialUpdateState = makeUpdateState({ enabled: false, status: "disabled" });
      const mainWindowRef = yield* Ref.make(Option.none<Electron.BrowserWindow>());

      const desktopState = Layer.succeed(DesktopState.DesktopState, {
        quitting: quittingRef,
        primaryBackendStartup: startupRef,
        canInstallUpdates,
      } as unknown as DesktopState.DesktopState["Service"]);

      const updates = Layer.succeed(DesktopUpdates.DesktopUpdates, {
        getState: Effect.succeed(initialUpdateState),
        subscribe: Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(updatePubSub);
          return { latest: initialUpdateState, changes: Stream.fromSubscription(subscription) };
        }),
        check: () =>
          Effect.sync(() => {
            checkCount += 1;
            return { checked: false, state: initialUpdateState };
          }),
      } as unknown as DesktopUpdates.DesktopUpdates["Service"]);

      const env = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        appVersion: "0.1.0",
        stateDir: "/tmp/aihub-t3-recovery-test",
        logDir: "/tmp/aihub-t3-recovery-test/logs",
        platform: "darwin",
        processArch: "arm64",
        path: { join: (...parts: string[]) => parts.join("/") },
      } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

      const electronApp = Layer.succeed(ElectronApp.ElectronApp, {
        on: (event: string, listener: (...args: unknown[]) => void) =>
          Effect.sync(() => {
            const list = appListeners.get(event) ?? [];
            list.push(listener);
            appListeners.set(event, list);
          }),
        quit: Effect.sync(() => {
          quitCount += 1;
        }),
      } as unknown as ElectronApp.ElectronApp["Service"]);

      const electronShell = Layer.succeed(
        ElectronShell.ElectronShell,
        ElectronShell.ElectronShell.of({
          copyText: (text) =>
            Effect.sync(() => {
              copiedTexts.push(text);
            }),
          openExternal: (url) =>
            Effect.sync(() => {
              openedExternal.push(String(url));
              return true;
            }),
          openSystemSettings: () => Effect.succeed(false),
          showItemInFolder: () => Effect.void,
        }),
      );

      const electronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
        shouldUseDarkColors: Effect.succeed(false),
      } as unknown as ElectronTheme.ElectronTheme["Service"]);

      const electronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
        main: Ref.get(mainWindowRef),
        create: (options: Electron.BrowserWindowConstructorOptions) =>
          Effect.sync(() => {
            const fake = makeFakeWindow(options);
            createdWindows.push({ title: options.title, fake });
            return fake.window;
          }),
        reveal: () => Effect.void,
      } as unknown as ElectronWindow.ElectronWindow["Service"]);

      const fileSystem = FileSystem.layerNoop({
        readFileString: (filePath) =>
          writtenFiles.has(filePath)
            ? Effect.succeed(writtenFiles.get(filePath)!)
            : Effect.fail(
                PlatformError.systemError({
                  module: "FileSystem",
                  method: "readFileString",
                  _tag: "NotFound",
                  pathOrDescriptor: filePath,
                }),
              ),
        writeFileString: (filePath, contents) =>
          Effect.sync(() => {
            writtenFiles.set(filePath, contents);
          }),
      });

      return Layer.mergeAll(
        desktopState,
        updates,
        env,
        electronApp,
        electronShell,
        electronTheme,
        electronWindow,
        fileSystem,
        Path.layer,
      );
    }),
  );

  return {
    layer,
    createdWindows,
    copiedTexts,
    openedExternal,
    writtenFiles,
    checkCount: () => checkCount,
    quitCount: () => quitCount,
  };
}

describe("resolveStartupRecoveryOffer", () => {
  it("always recommends local log inspection or managed policy without online update actions", () => {
    const available = makeUpdateState({ availableVersion: "0.2.0", status: "available" });
    const downloaded = makeUpdateState({
      downloadedVersion: "0.2.0",
      availableVersion: "0.2.0",
      status: "downloaded",
    });

    assert.deepEqual(
      DesktopStartupRecovery.resolveStartupRecoveryOffer(available, "0.0.9", false),
      { _tag: "Releases" },
    );
    assert.deepEqual(
      DesktopStartupRecovery.resolveStartupRecoveryOffer(downloaded, "0.0.9", false),
      { _tag: "Releases" },
    );
    assert.deepEqual(
      DesktopStartupRecovery.resolveStartupRecoveryOffer(downloaded, "0.0.9", true),
      { _tag: "ManagedPolicy" },
    );
  });
});

describe("DesktopStartupRecovery", () => {
  it.effect("shows AiHub-T3 local recovery guidance without remote checks or external URLs", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        yield* DesktopStartupRecovery.listen;
        const { primaryBackendStartup } = yield* DesktopState.DesktopState;

        yield* SubscriptionRef.set(primaryBackendStartup, {
          _tag: "Failing",
          reason: "Database failed to open",
          output: "sqlite error details",
          managedPolicy: false,
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.createdWindows.length, 1);
        const recovery = harness.createdWindows[0]!;
        assert.equal(recovery.title, "AiHub-T3 could not start");
        const html = decodeURIComponent(recovery.fake.loadedUrls.at(-1) ?? "");
        assert.include(html, "Inspect the logs below or rebuild AiHub-T3 locally.");
        assert.notInclude(html, "T3 Code");

        recovery.fake.emitWebContents(
          "will-navigate",
          { preventDefault: () => undefined },
          "https://startup-recovery.invalid/copy",
        );
        recovery.fake.emitWebContents(
          "will-navigate",
          { preventDefault: () => undefined },
          "https://startup-recovery.invalid/releases",
        );
        recovery.fake.emitWebContents(
          "will-navigate",
          { preventDefault: () => undefined },
          "https://startup-recovery.invalid/quit",
        );
        yield* Effect.yieldNow;

        assert.equal(harness.openedExternal.length, 0);
        assert.equal(harness.copiedTexts.length, 1);
        assert.include(harness.copiedTexts[0]!, "AiHub-T3 0.1.0");
        assert.equal(harness.quitCount(), 1);
      }),
    ).pipe(Effect.provide(harness.layer));
  });

  it.effect("records the running version and closes cleanly once the backend is ready", () => {
    const harness = makeHarness();

    return Effect.scoped(
      Effect.gen(function* () {
        yield* DesktopStartupRecovery.listen;
        const { primaryBackendStartup } = yield* DesktopState.DesktopState;

        yield* SubscriptionRef.set(primaryBackendStartup, { _tag: "Ready" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.createdWindows.length, 0);
        assert.equal(
          harness.writtenFiles.get("/tmp/aihub-t3-recovery-test/desktop-last-started-version"),
          "0.1.0",
        );
      }),
    ).pipe(Effect.provide(harness.layer));
  });
});
