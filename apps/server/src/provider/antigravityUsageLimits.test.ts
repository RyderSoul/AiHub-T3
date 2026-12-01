import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { AntigravityAuthConfig } from "./antigravityAuthSupport.ts";
import {
  parseAntigravityQuotaOutput,
  probeAntigravityUsageLimits,
} from "./antigravityUsageLimits.ts";

const checkedAt = "2026-12-01T10:00:00.000Z";
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const personalAuth: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

const sampleQuotaPayload = {
  status: "SUCCESS",
  command: {
    name: "quota",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              name: "Weekly",
              remaining_fraction: 0.75,
              reset_time: "2026-12-08T00:00:00Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              name: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              name: "Weekly",
              remaining_fraction: 0.35,
              reset_time: "2026-12-05T12:30:00Z",
            },
            {
              id: "3p-5h",
              window: "5h",
              name: "5h",
              remaining_fraction: 0.6,
              reset_time: "2026-12-01T15:00:00Z",
            },
          ],
        },
      ],
    },
  },
} as const;

describe("parseAntigravityQuotaOutput", () => {
  it("parses Antigravity 1.5.20 quota JSON and omits epoch-zero reset times", () => {
    const parsed = parseAntigravityQuotaOutput({
      stdout: JSON.stringify(sampleQuotaPayload),
      checkedAt,
    });

    expect(parsed).toEqual({
      _tag: "limits",
      limits: {
        checkedAt,
        windows: [
          {
            id: "gemini_5h",
            kind: "session",
            label: "Gemini · 5h",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "third_party_5h",
            kind: "session",
            label: "Claude & GPT · 5h",
            usedPercent: 40,
            windowDurationMins: 300,
            resetsAt: "2026-12-01T15:00:00.000Z",
          },
          {
            id: "gemini_weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 25,
            windowDurationMins: 10080,
            resetsAt: "2026-12-08T00:00:00.000Z",
          },
          {
            id: "third_party_weekly",
            kind: "weekly",
            label: "Claude & GPT · Weekly",
            usedPercent: 65,
            windowDurationMins: 10080,
            resetsAt: "2026-12-05T12:30:00.000Z",
          },
        ],
      },
    });
    if (parsed._tag === "limits") {
      const gemini5h = parsed.limits.windows.find((window) => window.id === "gemini_5h");
      expect(gemini5h?.resetsAt).toBeUndefined();
      expect("resetsAt" in gemini5h!).toBe(false);
    }
  });

  it("extracts the trailing JSON payload when noisy log lines precede it on stdout", () => {
    const stdout = [
      "[antigravity] Initializing profile cache...",
      '{"debug":"not-the-quota-line"}',
      "Loading quota buckets from backend",
      JSON.stringify(sampleQuotaPayload),
      "",
    ].join("\n");

    const parsed = parseAntigravityQuotaOutput({ stdout, checkedAt });
    expect(parsed._tag).toBe("limits");
    if (parsed._tag === "limits") {
      expect(parsed.limits.windows.map((window) => window.id)).toEqual([
        "gemini_5h",
        "third_party_5h",
        "gemini_weekly",
        "third_party_weekly",
      ]);
    }
  });

  it("returns unauthenticated when auth prompt text appears on stdout or stderr", () => {
    expect(
      parseAntigravityQuotaOutput({
        stdout: "Authentication required. Please visit the URL to log in: https://example.test",
        checkedAt,
      }),
    ).toEqual({ _tag: "unauthenticated" });

    expect(
      parseAntigravityQuotaOutput({
        stdout: "",
        stderr: "Authentication required. Please visit the URL to log in:\nhttps://example.test",
        checkedAt,
      }),
    ).toEqual({ _tag: "unauthenticated" });
  });

  it("returns invalid for non-SUCCESS status, malformed JSON, missing groups, or empty buckets", () => {
    expect(
      parseAntigravityQuotaOutput({
        stdout: JSON.stringify({ ...sampleQuotaPayload, status: "ERROR" }),
        checkedAt,
      }),
    ).toEqual({ _tag: "invalid" });

    expect(
      parseAntigravityQuotaOutput({
        stdout: "{not valid json",
        checkedAt,
      }),
    ).toEqual({ _tag: "invalid" });

    expect(
      parseAntigravityQuotaOutput({
        stdout: JSON.stringify({ status: "SUCCESS", command: { name: "quota", data: {} } }),
        checkedAt,
      }),
    ).toEqual({ _tag: "invalid" });

    expect(
      parseAntigravityQuotaOutput({
        stdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "quota",
            data: { groups: [{ name: "Gemini Models", buckets: [] }] },
          },
        }),
        checkedAt,
      }),
    ).toEqual({ _tag: "invalid" });
  });
});

describe("probeAntigravityUsageLimits", () => {
  const makeObservedSpawner = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const launches: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string | undefined;
      readonly extendEnv: boolean | undefined;
      readonly env: Record<string, string | undefined>;
      readonly handle: ChildProcessSpawner.ChildProcessHandle;
    }> = [];
    const observedSpawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") {
          return yield* Effect.die("Unexpected process pipeline.");
        }
        const environment = command.options.env ?? {};
        const readEnv = (value: string | Redacted.Redacted<string> | undefined) =>
          Redacted.isRedacted(value) ? Redacted.value(value) : value;
        const handle = yield* spawner.spawn(command);
        launches.push({
          command: command.command,
          args: command.args.map(String),
          cwd: command.options.cwd,
          extendEnv: command.options.extendEnv,
          env: Object.fromEntries(
            Object.entries(environment).map(([key, value]) => [key, readEnv(value)]),
          ),
          handle,
        });
        return handle;
      }),
    );
    return { launches, observedSpawner };
  });

  it.effect("returns unsupported without spawning when authMethod is non-OAuth", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-quota-unsupported-" });
        const { launches, observedSpawner } = yield* makeObservedSpawner;

        const result = yield* probeAntigravityUsageLimits({
          executablePath: path.join(root, "agy"),
          profileDirectory: path.join(root, "profile"),
          tempDirectory: path.join(root, "tmp"),
          auth: {
            authMethod: "gemini-api-key",
            apiKey: "secret-key",
            gcpProject: "",
            gcpLocation: "",
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

        expect(launches).toHaveLength(0);
        expect(result).toMatchObject({
          windows: [],
          unavailable: { reason: "unsupported" },
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(windowsHost)(
    "aborts quickly on interactive auth prompt and cleans up scoped temp directories",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-quota-auth-abort-" });
          const tempDirectory = path.join(root, "runtime-tmp");
          const scriptPath = path.join(root, "agy");
          yield* fs.writeFileString(
            scriptPath,
            [
              "#!/bin/sh",
              "printf 'Authentication required. Please visit the URL to log in: https://example.test/oauth\\n'",
              "exec sleep 30",
              "",
            ].join("\n"),
          );
          yield* fs.chmod(scriptPath, 0o755);

          const { launches, observedSpawner } = yield* makeObservedSpawner;
          // Live timeout ensures an aborted auth prompt returns `undefined` well before 3s instead of hitting `probeFailed`.
          const result = yield* probeAntigravityUsageLimits({
            executablePath: scriptPath,
            profileDirectory: path.join(root, "profile"),
            tempDirectory,
            auth: personalAuth,
            timeoutMs: 2_500,
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

          expect(result).toBeUndefined();
          expect(launches).toHaveLength(1);
          const launch = launches[0]!;
          expect(yield* launch.handle.isRunning).toBe(false);
          expect(launch.cwd).toBeDefined();
          expect(yield* fs.exists(launch.cwd!)).toBe(false);
          expect(launch.env.TMPDIR).toBeDefined();
          expect(launch.env.TMPDIR!.startsWith(path.resolve(tempDirectory))).toBe(true);
          expect(yield* fs.exists(launch.env.TMPDIR!)).toBe(false);
          expect(yield* fs.readDirectory(tempDirectory)).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(windowsHost)(
    "returns parsed limits, passes isolated quota env, and cleans up scoped temp directories",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-quota-valid-" });
          const profileDirectory = path.join(root, "profile");
          const tempDirectory = path.join(root, "runtime-tmp");
          const scriptPath = path.join(root, "agy");
          const jsonLine = JSON.stringify(sampleQuotaPayload);
          yield* fs.writeFileString(
            scriptPath,
            ["#!/bin/sh", `printf '%s\\n' '${jsonLine}'`, ""].join("\n"),
          );
          yield* fs.chmod(scriptPath, 0o755);

          const { launches, observedSpawner } = yield* makeObservedSpawner;
          const baseEnv = yield* HostProcess.Environment;
          const result = yield* probeAntigravityUsageLimits({
            executablePath: scriptPath,
            profileDirectory,
            tempDirectory,
            baseEnv: {
              PATH: baseEnv.PATH,
              DISPLAY: ":0",
              WAYLAND_DISPLAY: "wayland-0",
              GEMINI_HOME: "/wrong-home",
              JETSKI_APP_DATA_DIR: "wrong-app-data-dir",
            },
            auth: personalAuth,
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner));

          expect(result).toMatchObject({
            windows: [
              { id: "gemini_5h", kind: "session", label: "Gemini · 5h", usedPercent: 0 },
              {
                id: "third_party_5h",
                kind: "session",
                label: "Claude & GPT · 5h",
                usedPercent: 40,
              },
              { id: "gemini_weekly", kind: "weekly", label: "Gemini · Weekly", usedPercent: 25 },
              {
                id: "third_party_weekly",
                kind: "weekly",
                label: "Claude & GPT · Weekly",
                usedPercent: 65,
              },
            ],
          });
          expect(launches).toHaveLength(1);
          const launch = launches[0]!;
          expect(launch.args).toEqual(["-p", "/quota", "--output-format", "json"]);
          expect(launch.extendEnv).toBe(false);
          expect(launch.env.GEMINI_HOME).toBe(path.resolve(profileDirectory));
          expect(launch.env.JETSKI_APP_DATA_DIR).toBe("antigravity-acp");
          expect("DISPLAY" in launch.env).toBe(false);
          expect("WAYLAND_DISPLAY" in launch.env).toBe(false);
          expect(launch.env.TMPDIR).toBeDefined();
          expect(path.dirname(launch.env.TMPDIR!)).toBe(path.resolve(tempDirectory));
          expect(yield* fs.exists(launch.cwd!)).toBe(false);
          expect(yield* fs.exists(launch.env.TMPDIR!)).toBe(false);
          expect(yield* fs.readDirectory(tempDirectory)).toEqual([]);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
