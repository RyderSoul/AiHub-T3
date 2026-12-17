import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

import {
  antigravityQuotaFallbackEnvironment,
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";
import { resolveAntigravityUserHome } from "./Drivers/AntigravitySkills.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";
const MAX_QUOTA_OUTPUT_BYTES = 256 * 1024;
const AUTH_PROMPT_PATTERN =
  /Authentication required|Please visit the URL to log in|please sign in|no signed-in account/i;

class UnauthenticatedQuotaProbeError extends Schema.TaggedError<UnauthenticatedQuotaProbeError>()(
  "UnauthenticatedQuotaProbeError",
  {},
) {}

const isUnauthenticatedQuotaProbeError = Schema.is(UnauthenticatedQuotaProbeError);

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const decodeTokenEmail = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id_token_email: Schema.optional(Schema.String) })),
);
const UNIFIED_SESSION_MARKER_FILE = "antigravity-unified-session";
const UNIFIED_TOKEN_FILE = "jetski-standalone-oauth-token-unified";

function isUnifiedLoginDisabled(environment: NodeJS.ProcessEnv): boolean {
  let raw: string | undefined;
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === "AGY_UNIFIED_LOGIN") raw = value;
  }
  const normalized = raw?.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
}

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

function decodeUsagePayload(stdout: string) {
  const trimmed = stdout.trim();
  if (!trimmed) return Option.none();
  const direct = decodeUsageOutput(trimmed);
  if (Option.isSome(direct)) return direct;
  const lines = stdout.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line.startsWith("{") && line.endsWith("}")) {
      const candidate = decodeUsageOutput(line);
      if (Option.isSome(candidate)) return candidate;
    }
  }
  return Option.none();
}

/** Maps `agy usage --json` and `-p "/quota" --output-format json` output; groups are metered apart. */
function antigravityUsageOutputToLimits(
  stdout: string,
  checkedAt: string,
  credentialFingerprint?: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsagePayload(stdout);
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? {
        checkedAt,
        windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows),
        ...(credentialFingerprint !== undefined ? { credentialFingerprint } : {}),
      }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Antigravity did not return usable quota information.",
      });
}

const collectQuotaStream = <E>(
  stream: Stream.Stream<Uint8Array, E>,
): Effect.Effect<string, E | UnauthenticatedQuotaProbeError> =>
  Effect.suspend(() => {
    const decoder = new TextDecoder();
    let bytes = 0;
    let truncated = false;
    let text = "";
    return stream.pipe(
      Stream.runForEach((chunk) => {
        if (truncated) return Effect.void;
        const remainingBytes = MAX_QUOTA_OUTPUT_BYTES - bytes;
        if (remainingBytes <= 0) {
          truncated = true;
          return Effect.void;
        }
        const nextChunk =
          chunk.byteLength > remainingBytes ? chunk.subarray(0, remainingBytes) : chunk;
        bytes += nextChunk.byteLength;
        if (chunk.byteLength > remainingBytes) truncated = true;
        text += decoder.decode(nextChunk, { stream: true });
        if (AUTH_PROMPT_PATTERN.test(text)) {
          return Effect.fail(new UnauthenticatedQuotaProbeError());
        }
        return Effect.void;
      }),
      Effect.map(() => {
        text += decoder.decode();
        return text;
      }),
    );
  });

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const homeDir = yield* HostProcess.HomeDirectory;
  const userHome = resolveAntigravityUserHome(platform, input.environment, homeDir);
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const acpDir = path.join(input.profileDirectory, "antigravity-acp");
  const tokenPath = path.join(acpDir, "antigravity-oauth-token");
  const unifiedSessionPath = path.join(userHome, ".gemini", UNIFIED_SESSION_MARKER_FILE);
  const unifiedTokenPath = path.join(userHome, ".gemini", UNIFIED_TOKEN_FILE);
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  const unifiedLoginEnabled =
    input.authMethod === "oauth-personal" && !isUnifiedLoginDisabled(input.environment);
  // `agy` 1.5.32+ prefers the user's unified session over per-profile `antigravity-oauth-token`.
  const hasActiveUnifiedSession: Effect.Effect<boolean> = unifiedLoginEnabled
    ? fs.exists(unifiedSessionPath).pipe(Effect.orElseSucceed(() => false))
    : Effect.succeed(false);

  const sha256Hex = (parts: readonly Uint8Array[]): Effect.Effect<string> => {
    const totalLength = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const combined = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of parts) {
      combined.set(part, offset);
      offset += part.byteLength;
    }
    return digest.digest(Digest.sha256, combined).pipe(Effect.map(Hex.encode), Effect.orDie);
  };

  const resolveCredentialFingerprint = (
    mode: "profile-file" | "unified" | "keyring",
  ): Effect.Effect<string | undefined> => {
    if (mode === "profile-file") {
      return fs.readFile(tokenPath).pipe(
        Effect.flatMap((bytes) =>
          sha256Hex([new TextEncoder().encode("antigravity-file\0"), bytes]),
        ),
        Effect.orElseSucceed(() => undefined),
      );
    }
    const keyringFingerprint = Effect.gen(function* () {
      const hostname = yield* HostProcess.Hostname;
      return yield* sha256Hex([
        new TextEncoder().encode(`antigravity-keyring\0${hostname}\0${userHome}`),
      ]);
    });
    if (mode === "unified") {
      return fs.readFile(unifiedTokenPath).pipe(
        Effect.flatMap((bytes) =>
          sha256Hex([new TextEncoder().encode("antigravity-unified-file\0"), bytes]),
        ),
        Effect.catch(() => keyringFingerprint),
      );
    }
    return keyringFingerprint;
  };

  const readTokenEmail = (filePath: string): Effect.Effect<string | undefined> =>
    fs.readFileString(filePath).pipe(
      Effect.map(
        (text) =>
          Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const probeLegacyQuota = (
    executablePath: string,
    hasTokenFile: boolean,
    checkedAt: string,
    credentialFingerprint: string | undefined,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-quota-" });
        const child = yield* spawner.spawn(
          ChildProcess.make(executablePath, ["-p", "/quota", "--output-format", "json"], {
            cwd,
            env: antigravityQuotaFallbackEnvironment(input.environment, {
              profileDirectory: path.resolve(input.profileDirectory),
              caBundlePath,
              useFileStorage: hasTokenFile,
            }),
            extendEnv: false,
            shell: false,
            stdin: "ignore",
          }),
        );
        return yield* Effect.all(
          [collectQuotaStream(child.stdout), collectQuotaStream(child.stderr), child.exitCode],
          { concurrency: "unbounded" },
        );
      }),
    ).pipe(
      Effect.result,
      Effect.map((result) => {
        if (Result.isFailure(result)) {
          return isUnauthenticatedQuotaProbeError(result.failure)
            ? makeUnavailableUsageLimits({
                checkedAt,
                reason: "unsupported",
                message: SIGN_IN_MESSAGE,
              })
            : makeUnavailableUsageLimits({
                checkedAt,
                reason: "unsupported",
                message: UPDATE_MESSAGE,
              });
        }
        const [stdout, stderr, exitCode] = result.success;
        if (AUTH_PROMPT_PATTERN.test(stdout) || AUTH_PROMPT_PATTERN.test(stderr)) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          });
        }
        if (Number(exitCode) === 0) {
          const parsed = antigravityUsageOutputToLimits(stdout, checkedAt, credentialFingerprint);
          if (!parsed.unavailable) return parsed;
        }
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: UPDATE_MESSAGE,
        });
      }),
    );

  const runUsageSubcommand = (run: {
    readonly executablePath: string;
    readonly useProfileTokenFile: boolean;
    readonly checkedAt: string;
    readonly credentialFingerprint: string | undefined;
  }) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (run.useProfileTokenFile) {
          // Copy each time so the read follows the instance's current sign-in, not an older account.
          yield* fs.makeDirectory(path.dirname(usageTokenPath), { recursive: true, mode: 0o700 });
          yield* fs.copyFile(tokenPath, usageTokenPath);
          yield* fs.chmod(usageTokenPath, 0o600);
        } else {
          yield* fs.remove(usageTokenPath, { force: true });
          yield* fs.makeDirectory(usageHome, { recursive: true, mode: 0o700 });
        }
        const env = antigravityUsageEnvironment(
          input.environment,
          run.useProfileTokenFile ? usageHome : undefined,
          caBundlePath,
        );
        const resolved = yield* resolveSpawnCommand(run.executablePath, ["usage", "--json"], {
          env,
        });
        const child = yield* spawner.spawn(
          ChildProcess.make(resolved.command, resolved.args, {
            cwd: usageHome,
            env,
            extendEnv: false,
            shell: resolved.shell,
            stdin: "ignore",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
            collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (Number(exitCode) === 0) {
          return {
            status: "ok" as const,
            limits: antigravityUsageOutputToLimits(
              stdout.text,
              run.checkedAt,
              run.credentialFingerprint,
            ),
          };
        }
        if (/please sign in/i.test(stderr.text)) {
          return { status: "unauthenticated" as const };
        }
        // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
        if (/unexpected argument "usage"/.test(stderr.text)) {
          return {
            status: "ok" as const,
            limits: yield* probeLegacyQuota(
              run.executablePath,
              run.useProfileTokenFile,
              run.checkedAt,
              run.credentialFingerprint,
            ),
          };
        }
        yield* Effect.logWarning("Antigravity usage read failed.", {
          exitCode: Number(exitCode),
        });
        return {
          status: "ok" as const,
          limits: makeUnavailableUsageLimits({
            checkedAt: run.checkedAt,
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        };
      }),
    );

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const hasTokenFile = yield* fs.exists(tokenPath);
    const hasUnifiedSession = yield* hasActiveUnifiedSession;
    const useProfileTokenFile = hasTokenFile && !hasUnifiedSession;
    if (!hasTokenFile && !hasUnifiedSession) {
      yield* fs.remove(usageTokenPath, { force: true });
      // Enterprise (`oauth-business`) without a profile token cannot safely fall back to the shared OS keyring.
      if (input.authMethod !== "oauth-personal") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
    }
    const credentialMode = hasUnifiedSession
      ? "unified"
      : useProfileTokenFile
        ? "profile-file"
        : "keyring";
    const credentialFingerprint = yield* resolveCredentialFingerprint(credentialMode);
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return yield* probeLegacyQuota(
        executable.executablePath,
        useProfileTokenFile,
        checkedAt,
        credentialFingerprint,
      );
    }
    const primary = yield* runUsageSubcommand({
      executablePath: executable.executablePath,
      useProfileTokenFile,
      checkedAt,
      credentialFingerprint,
    });
    if (primary.status === "ok") {
      return primary.limits;
    }
    // A stale unified-session marker (e.g. headless SSH without keyring) falls back to the profile token.
    if (hasUnifiedSession && hasTokenFile) {
      const profileFingerprint = yield* resolveCredentialFingerprint("profile-file");
      const fallback = yield* runUsageSubcommand({
        executablePath: executable.executablePath,
        useProfileTokenFile: true,
        checkedAt,
        credentialFingerprint: profileFingerprint,
      });
      if (fallback.status === "ok") {
        return fallback.limits;
      }
    }
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: SIGN_IN_MESSAGE,
    });
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.timeout("30 seconds"),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // Only the address is decoded, so the same account merges across machines and instances.
    accountEmail:
      input.authMethod === "oauth-personal" || input.authMethod === "oauth-business"
        ? hasActiveUnifiedSession.pipe(
            Effect.flatMap((hasUnifiedSession) =>
              hasUnifiedSession ? readTokenEmail(unifiedTokenPath) : readTokenEmail(tokenPath),
            ),
          )
        : Effect.undefined,
    // Sign-out removes the copied credential with the instance's own.
    clear: fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore),
  };
});
