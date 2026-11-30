import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { readMagpieLocalUsage } from "./MagpieLocalUsage.ts";

const FIXED_NOW_ISO = "2026-11-30T12:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

describe("MagpieLocalUsage", () => {
  it.effect("returns available: false with zero totals when MAGPIE_CONFIG_DIR does not exist", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped();
      const missingDir = path.join(tmp, "does-not-exist");

      const snapshot = yield* readMagpieLocalUsage({ days: 30 }).pipe(
        Effect.provideService(HostProcess.Environment, { MAGPIE_CONFIG_DIR: missingDir }),
      );

      expect(snapshot).toEqual({
        available: false,
        computers: [],
        agents: [],
        models: [],
        quotas: [],
        totals: {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        updatedAt: FIXED_NOW_ISO,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to ~/.config/magpie via HomeDirectory when MAGPIE_CONFIG_DIR is unset",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDir = yield* fs.makeTempDirectoryScoped();
        const magpieDir = path.join(homeDir, ".config", "magpie");
        yield* fs.makeDirectory(magpieDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(magpieDir, "usage-computer.json"),
          JSON.stringify({ id: "home-comp-1" }),
        );
        yield* fs.writeFileString(
          path.join(magpieDir, "usage.jsonl"),
          JSON.stringify({
            t: "2026-11-29T10:00:00Z",
            agent: "t3code",
            provider: "heihei",
            model: "gpt-6.2-sol",
            served: "gpt-6.2-sol",
            in: 120,
            out: 30,
            cache_read: 40,
            cache_write: 10,
            status: 200,
          }),
        );

        const snapshot = yield* readMagpieLocalUsage({ days: 7 }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
          Effect.provideService(HostProcess.Hostname, "MyMacBook.local"),
        );

        expect(snapshot.available).toBe(true);
        expect(snapshot.configDir).toBe(magpieDir);
        expect(snapshot.localComputerId).toBe("home-comp-1");
        expect(snapshot.computers).toEqual([
          {
            computerId: "home-comp-1",
            name: "MyMacBook.local",
            isLocal: true,
            calls: 1,
            inputTokens: 120,
            outputTokens: 30,
            cacheReadTokens: 40,
            cacheWriteTokens: 10,
          },
        ]);
        expect(snapshot.totals).toEqual({
          calls: 1,
          inputTokens: 120,
          outputTokens: 30,
          cacheReadTokens: 40,
          cacheWriteTokens: 10,
        });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "filters handed-on zero-token retries, applies days window, merges peer computers, and resolves model fallbacks",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const magpieDir = yield* fs.makeTempDirectoryScoped();

        yield* fs.writeFileString(
          path.join(magpieDir, "usage-computer.json"),
          JSON.stringify({ id: "local-id" }),
        );

        const jsonlLines = [
          // Within 7 days, handed_on retry with 0/0 tokens -> MUST be filtered out.
          JSON.stringify({
            t: "2026-11-30T11:00:00Z",
            agent: "t3code",
            provider: "remote-magpie",
            model: "group/mix-gpt",
            req: "group/jinx",
            served: "group/mix-gpt",
            in: 0,
            out: 0,
            cache_read: 0,
            cache_write: 0,
            status: 502,
            handed_on: true,
          }),
          // Within 7 days, handed_on WITH tokens -> MUST be kept.
          JSON.stringify({
            t: "2026-11-28T11:00:00Z",
            agent: "codex",
            provider: "fufu",
            model: "gpt-6.2-sol",
            req: "group/jinx",
            served: "gpt-6.2-sol",
            in: 1000,
            out: 250,
            cache_read: 100,
            cache_write: 50,
            status: 200,
            handed_on: true,
          }),
          // Within 7 days, uses model fallback (no served)
          JSON.stringify({
            t: "2026-11-25T10:00:00Z",
            agent: "antigravity",
            provider: "claude",
            model: "claude-sonnet-4-5",
            req: "claude-alias",
            in: 500,
            out: 100,
            cache_read: 0,
            cache_write: 0,
            status: 200,
          }),
          // 15 days ago -> outside 7 days, inside 30 days, uses req fallback
          JSON.stringify({
            t: "2026-11-15T10:00:00Z",
            agent: "t3code",
            provider: "heihei",
            model: "",
            req: "req-only-model",
            in: 400,
            out: 80,
            cache_read: 20,
            cache_write: 0,
            status: 200,
          }),
          // 45 days ago -> outside 30 days, inside 90 days
          JSON.stringify({
            t: "2026-10-16T10:00:00Z",
            agent: "codex",
            provider: "fufu",
            model: "gpt-6.2-sol",
            in: 200,
            out: 40,
            cache_read: 0,
            cache_write: 0,
            status: 200,
          }),
          // 120 days ago -> only included when days === null
          JSON.stringify({
            t: "2026-08-01T10:00:00Z",
            agent: "antigravity",
            provider: "claude",
            model: "claude-opus-4-5",
            in: 300,
            out: 60,
            cache_read: 0,
            cache_write: 0,
            status: 200,
          }),
          "{not valid json",
          "",
        ];
        yield* fs.writeFileString(path.join(magpieDir, "usage.jsonl"), jsonlLines.join("\n"));

        // Peer computer MacMiniM4.lan
        const peerDir = path.join(magpieDir, "usage-others", "peer-mini-id");
        yield* fs.makeDirectory(peerDir, { recursive: true });
        yield* fs.writeFileString(path.join(peerDir, "name"), "MacMiniM4.lan\n");
        yield* fs.writeFileString(
          path.join(peerDir, "2026-11-29.json"),
          JSON.stringify({
            computer: "peer-mini-id",
            name: "MacMiniM4.lan",
            day: "2026-11-29",
            calls: [
              {
                t: "2026-11-29T08:00:00Z",
                agent: "t3code",
                provider: "fufu",
                model: "gpt-6.2-sol",
                served: "gpt-6.2-sol",
                in: 800,
                out: 200,
                cache_read: 50,
                cache_write: 0,
                status: 200,
              },
              {
                t: "2026-11-29T09:00:00Z",
                agent: "t3code",
                provider: "remote-magpie",
                model: "gpt-6.2-sol",
                in: 0,
                out: 0,
                handed_on: true,
              },
            ],
          }),
        );
        yield* fs.writeFileString(
          path.join(peerDir, "2026-11-10.json"),
          JSON.stringify({
            computer: "peer-mini-id",
            name: "MacMiniM4.lan",
            day: "2026-11-10",
            calls: [
              {
                t: "2026-11-10T08:00:00Z",
                agent: "codex",
                provider: "fufu",
                model: "gpt-6.2-sol",
                in: 300,
                out: 50,
              },
            ],
          }),
        );

        // Duplicate directory matching localComputerId must not double-count
        const dupLocalPeerDir = path.join(magpieDir, "usage-others", "local-id");
        yield* fs.makeDirectory(dupLocalPeerDir, { recursive: true });
        yield* fs.writeFileString(path.join(dupLocalPeerDir, "name"), "LocalDup");
        yield* fs.writeFileString(
          path.join(dupLocalPeerDir, "2026-11-29.json"),
          JSON.stringify({
            computer: "local-id",
            name: "LocalDup",
            day: "2026-11-29",
            calls: [
              { t: "2026-11-29T08:00:00Z", agent: "t3code", model: "dup", in: 9999, out: 9999 },
            ],
          }),
        );

        const runWithDays = (days: 7 | 30 | 90 | null) =>
          readMagpieLocalUsage({ days }).pipe(
            Effect.provideService(HostProcess.Environment, { MAGPIE_CONFIG_DIR: magpieDir }),
            Effect.provideService(HostProcess.Hostname, "StudioBook.local"),
          );

        const s7 = yield* runWithDays(7);
        expect(s7.totals).toEqual({
          calls: 3,
          inputTokens: 2300,
          outputTokens: 550,
          cacheReadTokens: 150,
          cacheWriteTokens: 50,
        });
        expect(s7.computers).toEqual([
          {
            computerId: "local-id",
            name: "StudioBook.local",
            isLocal: true,
            calls: 2,
            inputTokens: 1500,
            outputTokens: 350,
            cacheReadTokens: 100,
            cacheWriteTokens: 50,
          },
          {
            computerId: "peer-mini-id",
            name: "MacMiniM4.lan",
            isLocal: false,
            calls: 1,
            inputTokens: 800,
            outputTokens: 200,
            cacheReadTokens: 50,
            cacheWriteTokens: 0,
          },
        ]);
        expect(s7.agents).toEqual([
          {
            agent: "codex",
            calls: 1,
            inputTokens: 1000,
            outputTokens: 250,
            cacheReadTokens: 100,
            cacheWriteTokens: 50,
          },
          {
            agent: "t3code",
            calls: 1,
            inputTokens: 800,
            outputTokens: 200,
            cacheReadTokens: 50,
            cacheWriteTokens: 0,
          },
          {
            agent: "antigravity",
            calls: 1,
            inputTokens: 500,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ]);
        expect(s7.models).toEqual([
          {
            model: "gpt-6.2-sol",
            provider: "fufu",
            calls: 2,
            inputTokens: 1800,
            outputTokens: 450,
            cacheReadTokens: 150,
            cacheWriteTokens: 50,
          },
          {
            model: "claude-sonnet-4-5",
            provider: "claude",
            calls: 1,
            inputTokens: 500,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ]);

        const s30 = yield* runWithDays(30);
        expect(s30.totals.calls).toBe(5);
        expect(s30.models.map((m) => m.model)).toContain("req-only-model");

        const s90 = yield* runWithDays(90);
        expect(s90.totals.calls).toBe(6);

        const sAll = yield* runWithDays(null);
        expect(sAll.totals.calls).toBe(7);
        expect(sAll.models.map((m) => m.model)).toContain("claude-opus-4-5");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "parses quotas.json while stripping outer keys and sensitive fields, and strictly avoids reading forbidden files",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW_MS);
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const magpieDir = yield* baseFs.makeTempDirectoryScoped();

        // Populate allowed files with realistic sensitive fields inside records.
        yield* baseFs.writeFileString(
          path.join(magpieDir, "usage-computer.json"),
          JSON.stringify({ id: "comp-safe" }),
        );
        yield* baseFs.writeFileString(
          path.join(magpieDir, "usage.jsonl"),
          JSON.stringify({
            t: "2026-11-30T10:00:00Z",
            agent: "t3code",
            provider: "heihei",
            host: "secret-upstream-host.example",
            client_ip: "192.0.2.99",
            providerAccount: "user@secret.example",
            providerKeyId: "secret-key-id-999",
            model: "gpt-6.2-sol",
            served: "gpt-6.2-sol",
            in: 10,
            out: 5,
          }),
        );
        yield* baseFs.writeFileString(
          path.join(magpieDir, "quotas.json"),
          JSON.stringify({
            "heihei/sk-secret-key-123": {
              at: "2026-11-30T11:30:00Z",
              quota: {
                provider: "heihei",
                name: "heihei",
                icon: "https://secret-icon.example/icon.png",
                balance: "$67.18",
                readAt: "2026-11-30T11:29:59Z",
                secretToken: "tok-do-not-leak",
                windows: [
                  {
                    label: "5h",
                    usedPercent: 25,
                    remainingPercent: 75,
                    resetAt: "2026-11-30T16:00:00Z",
                    host: "secret-window-host.example",
                  },
                ],
              },
            },
            "fufu/key-456": {
              at: "2026-11-30T11:30:00Z",
              quota: {
                provider: "fufu",
                name: "fufu",
                balance: "$-1.00",
                windows: [],
                readAt: "2026-11-30T11:29:59Z",
              },
            },
          }),
        );

        // Decoy forbidden files that MUST never be read.
        const decoyFiles = [
          "logins.json",
          "providers.json",
          "sync.json",
          "self-secret",
          "redact.key",
          "caller-keys.json",
        ];
        for (const filename of decoyFiles) {
          yield* baseFs.writeFileString(
            path.join(magpieDir, filename),
            JSON.stringify({ secret: `FORBIDDEN_${filename}` }),
          );
        }

        // Decoy non-YYYY-MM-DD file inside peer dir that MUST never be read.
        const peerDir = path.join(magpieDir, "usage-others", "peer-1");
        yield* baseFs.makeDirectory(peerDir, { recursive: true });
        yield* baseFs.writeFileString(path.join(peerDir, "name"), "PeerBox");
        yield* baseFs.writeFileString(path.join(peerDir, "auth.json"), '{"token":"DO_NOT_READ"}');

        const touchedPaths: string[] = [];
        const spyFs = FileSystem.makeNoop({
          stat: (targetPath) => {
            touchedPaths.push(`stat:${targetPath}`);
            return baseFs.stat(targetPath);
          },
          readDirectory: (targetPath, options) => {
            touchedPaths.push(`readdir:${targetPath}`);
            return baseFs.readDirectory(targetPath, options);
          },
          readFileString: (targetPath, encoding) => {
            touchedPaths.push(`readFileString:${targetPath}`);
            return baseFs.readFileString(targetPath, encoding);
          },
          stream: (targetPath, options) => {
            touchedPaths.push(`stream:${targetPath}`);
            return baseFs.stream(targetPath, options);
          },
        });

        const snapshot = yield* readMagpieLocalUsage({ days: 7 }).pipe(
          Effect.provideService(FileSystem.FileSystem, spyFs),
          Effect.provideService(HostProcess.Environment, { MAGPIE_CONFIG_DIR: magpieDir }),
          Effect.provideService(HostProcess.Hostname, "LocalHost"),
        );

        expect(snapshot.quotas).toEqual([
          {
            provider: "fufu",
            name: "fufu",
            balance: null,
            windows: [],
            readAt: "2026-11-30T11:29:59Z",
          },
          {
            provider: "heihei",
            name: "heihei",
            balance: "$67.18",
            windows: [
              {
                label: "5h",
                usedPercent: 25,
                remainingPercent: 75,
                resetAt: "2026-11-30T16:00:00Z",
              },
            ],
            readAt: "2026-11-30T11:29:59Z",
          },
        ]);

        // Verify none of the forbidden files or root readdir were accessed.
        expect(touchedPaths).not.toContain(`readdir:${magpieDir}`);
        for (const filename of [...decoyFiles, "auth.json"]) {
          expect(touchedPaths.some((entry) => entry.includes(filename))).toBe(false);
        }

        // Verify no IP, host, account, key, token, or icon leaked into the serialized snapshot.
        const serialized = JSON.stringify(snapshot);
        for (const forbidden of [
          "sk-secret-key-123",
          "key-456",
          "secret-upstream-host.example",
          "192.0.2.99",
          "user@secret.example",
          "secret-key-id-999",
          "tok-do-not-leak",
          "secret-window-host.example",
          "secret-icon.example",
          "FORBIDDEN_",
          "DO_NOT_READ",
        ]) {
          expect(serialized).not.toContain(forbidden);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
