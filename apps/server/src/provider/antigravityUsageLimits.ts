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

const CachedAuthState = Schema.Struct({
  methodId: Schema.optional(Schema.String),
});
const decodeCachedAuthState = Schema.decodeUnknownOption(Schema.fromJsonString(CachedAuthState));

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
  const caBundlePath = yield* resolveAntigravityCaBundle(
    yield* HostProcess.Platform,
    input.environment,
  );
  const acpDir = path.join(input.profileDirectory, "antigravity-acp");
  const tokenPath = path.join(acpDir, "antigravity-oauth-token");
  const authStatePath = path.join(acpDir, "cache", "acp-auth-state.json");
  const usageHome = path.join(input.profileDirectory, "usage-home");
  const usageTokenPath = path.join(
    usageHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );

  const hasCachedPersonalOAuthSignIn = fs.readFileString(authStatePath).pipe(
    Effect.map((raw) => {
      const decoded = decodeCachedAuthState(raw);
      return Option.isSome(decoded) && decoded.value.methodId === "oauth-personal";
    }),
    Effect.orElseSucceed(() => false),
  );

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

  const resolveCredentialFingerprint = (hasTokenFile: boolean): Effect.Effect<string | undefined> =>
    hasTokenFile
      ? fs.readFile(tokenPath).pipe(
          Effect.flatMap((bytes) =>
            sha256Hex([new TextEncoder().encode("antigravity-file\0"), bytes]),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : Effect.gen(function* () {
          const platform = yield* HostProcess.Platform;
          const hostname = yield* HostProcess.Hostname;
          const homeDir = yield* HostProcess.HomeDirectory;
          const userHome = resolveAntigravityUserHome(platform, input.environment, homeDir);
          return yield* sha256Hex([
            new TextEncoder().encode(`antigravity-keyring\0${hostname}\0${userHome}`),
          ]);
        });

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

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    const hasTokenFile = yield* fs.exists(tokenPath);
    // Enterprise (`oauth-business`) without a profile token cannot safely fall back to the shared OS keyring.
    const hasKeyringSignIn =
      !hasTokenFile &&
      input.authMethod === "oauth-personal" &&
      (yield* hasCachedPersonalOAuthSignIn);
    if (!hasTokenFile && !hasKeyringSignIn) {
      yield* fs.remove(usageTokenPath, { force: true });
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const credentialFingerprint = yield* resolveCredentialFingerprint(hasTokenFile);
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return yield* probeLegacyQuota(
        executable.executablePath,
        hasTokenFile,
        checkedAt,
        credentialFingerprint,
      );
    }
    if (hasTokenFile) {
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
      hasTokenFile ? usageHome : undefined,
      caBundlePath,
    );
    const resolved = yield* resolveSpawnCommand(executable.executablePath, ["usage", "--json"], {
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
      return antigravityUsageOutputToLimits(stdout.text, checkedAt, credentialFingerprint);
    }
    if (/please sign in/i.test(stderr.text)) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return yield* probeLegacyQuota(
        executable.executablePath,
        hasTokenFile,
        checkedAt,
        credentialFingerprint,
      );
    }
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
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
    // Sign-out removes the copied credential with the instance's own.
    clear: fs.remove(usageTokenPath, { force: true }).pipe(Effect.ignore),
  };
});
