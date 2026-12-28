import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { sortUsageWindows } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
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

const PROBE_TIMEOUT_MS = 30_000;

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
          description: Schema.optional(Schema.Unknown),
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
const decodeAcpAuthState = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ methodId: Schema.optional(Schema.String) })),
);
const HOST_UNIFIED_SESSION_MARKER_FILE = "antigravity-unified-session";
const HOST_UNIFIED_TOKEN_FILE = "jetski-standalone-oauth-token-unified";

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "Session", mins: 5 * 60 },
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
  const { groups } = decoded.value.command.data;
  // Managed accounts can return SUCCESS with instructions instead of quota readings.
  // An unexplained empty result is still a failed probe, so it preserves the last good limits.
  if (
    groups.every((group) => group.buckets?.length === 0) &&
    groups.some(
      ({ description }) =>
        typeof description === "string" &&
        /contact your administrator for usage details/i.test(description),
    )
  ) {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message:
          "Google does not report remaining quota for this account. Ask your administrator for usage details.",
      }),
      externalUsage: {
        label: "Antigravity quota",
        url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
      },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of groups) {
    const name = group.name?.trim().replace(/^(gemini|claude and gpt)\s+models$/i, "$1");
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const family =
        name ||
        (bucket.id.startsWith("gemini-")
          ? "Gemini"
          : bucket.id.startsWith("3p-")
            ? "Claude and GPT"
            : "Antigravity");
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label:
          window && family.toLowerCase() === "gemini"
            ? window.label
            : `${family} ${window?.kind ?? (bucket.name?.trim() || "quota")}`,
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
  const profile = path.join(input.profileDirectory, "antigravity-acp");
  const legacy = "antigravity-oauth-token";
  const unified = `${legacy}-unified`;
  const marker = `${unified}-session`;
  const hostUnifiedSessionPath = path.join(userHome, ".gemini", HOST_UNIFIED_SESSION_MARKER_FILE);
  const hostUnifiedTokenPath = path.join(userHome, ".gemini", HOST_UNIFIED_TOKEN_FILE);
  const allowUnified = ["", "1", "true", "on"].includes(
    (input.environment.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  // agy 1.5.30+ can keep both accounts. Only the session marker selects the unified one.
  const activeToken = Effect.gen(function* () {
    if (allowUnified && (yield* fs.exists(path.join(profile, marker)))) return unified;
    return (yield* fs.exists(path.join(profile, legacy))) ? legacy : undefined;
  });
  const hasHostUnifiedSession =
    input.authMethod === "oauth-personal" && allowUnified
      ? fs.exists(hostUnifiedSessionPath).pipe(Effect.orElseSucceed(() => false))
      : Effect.succeed(false);
  const hasKeyringAuthState =
    input.authMethod === "oauth-personal"
      ? fs.readFileString(path.join(profile, "cache", "acp-auth-state.json")).pipe(
          Effect.map(
            (raw) => Option.getOrUndefined(decodeAcpAuthState(raw))?.methodId === "oauth-personal",
          ),
          Effect.orElseSucceed(() => false),
        )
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

  const tokenIdentity = Effect.fn("AntigravityUsage.tokenIdentity")(function* (file: string) {
    const text = yield* fs.readFileString(file);
    // The CLI can report an address absent from the file. Keep it only for these exact contents.
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
    );
    const email =
      Option.getOrUndefined(decodeTokenEmail(text))?.id_token_email?.trim() || undefined;
    return { email, fingerprint };
  });

  const keyringFingerprint = Effect.gen(function* () {
    const hostname = yield* HostProcess.Hostname;
    return yield* sha256Hex([
      new TextEncoder().encode(`antigravity-keyring\0${hostname}\0${userHome}`),
    ]);
  });

  let lastRead:
    | {
        token: string;
        fingerprint: string;
        email: string | undefined;
      }
    | undefined;

  // Older builds left a copy in the persistent usage home.
  const removeOldCopy = fs
    .remove(path.join(input.profileDirectory, "usage-home", ".gemini", "antigravity-cli", legacy), {
      force: true,
    })
    .pipe(Effect.ignore);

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

  const probeWithHostSession = Effect.fn("AntigravityUsage.probeWithHostSession")(function* (run: {
    readonly executablePath: string;
    readonly version: string | null;
    readonly checkedAt: string;
    readonly useUnifiedFile: boolean;
  }) {
    const credentialFingerprint = run.useUnifiedFile
      ? yield* fs.readFile(hostUnifiedTokenPath).pipe(
          Effect.flatMap((bytes) =>
            sha256Hex([new TextEncoder().encode("antigravity-unified-file\0"), bytes]),
          ),
          Effect.catch(() => keyringFingerprint),
        )
      : yield* keyringFingerprint;
    if (
      run.version !== null &&
      compareSemverVersions(run.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return {
        status: "ok" as const,
        limits: yield* probeLegacyQuota(
          run.executablePath,
          false,
          run.checkedAt,
          credentialFingerprint,
        ),
      };
    }
    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const logFile = path.join(usageHome, "usage.log");
    const env = antigravityUsageEnvironment(platform, input.environment, undefined, caBundlePath);
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(run.executablePath, args, { env });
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
      const limits = antigravityUsageOutputToLimits(
        stdout.text,
        run.checkedAt,
        credentialFingerprint,
      );
      if (!limits.windows.length) return { status: "ok" as const, limits };
      const log = yield* collectUint8StreamText({
        stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const storedEmail = run.useUnifiedFile
        ? (yield* tokenIdentity(hostUnifiedTokenPath).pipe(Effect.orElseSucceed(() => undefined)))
            ?.email
        : undefined;
      const email =
        log?.text.match(
          /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
        )?.[1] ?? storedEmail;
      return { status: "ok" as const, limits: { ...limits, cliEmail: email } };
    }
    if (/please sign in/i.test(stderr.text)) {
      return { status: "unauthenticated" as const };
    }
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return {
        status: "ok" as const,
        limits: yield* probeLegacyQuota(
          run.executablePath,
          false,
          run.checkedAt,
          credentialFingerprint,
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
  });

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    yield* removeOldCopy;
    const token = yield* activeToken;
    const hasProfileToken =
      token !== undefined && (token !== unified || (yield* fs.exists(path.join(profile, token))));
    const hostUnified = yield* hasHostUnifiedSession;

    if (!hasProfileToken) {
      lastRead = undefined;
      if (input.authMethod !== "oauth-personal") {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
      // Personal OAuth can sign in through the host unified session or OS keyring when no profile token file exists.
      if (!hostUnified) {
        if (!(yield* hasKeyringAuthState)) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "unsupported",
            message: SIGN_IN_MESSAGE,
          });
        }
        const executable = yield* input.executable;
        const keyringResult = yield* probeWithHostSession({
          executablePath: executable.executablePath,
          version: executable.version,
          checkedAt,
          useUnifiedFile: false,
        });
        return keyringResult.status === "ok"
          ? keyringResult.limits
          : makeUnavailableUsageLimits({
              checkedAt,
              reason: "unsupported",
              message: SIGN_IN_MESSAGE,
            });
      }
    }

    const executable = yield* input.executable;

    // If a host unified session is active (agy 1.5.32+ without a profile-local unified token), try it first.
    if (hostUnified && token !== unified) {
      const hostResult = yield* probeWithHostSession({
        executablePath: executable.executablePath,
        version: executable.version,
        checkedAt,
        useUnifiedFile: true,
      });
      if (hostResult.status === "ok") return hostResult.limits;
      if (!hasProfileToken) {
        return makeUnavailableUsageLimits({
          checkedAt,
          reason: "unsupported",
          message: SIGN_IN_MESSAGE,
        });
      }
    }

    if (!token || !hasProfileToken) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }

    const profileTokenPath = path.join(profile, token);
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      const stored = yield* tokenIdentity(profileTokenPath);
      return yield* probeLegacyQuota(
        executable.executablePath,
        true,
        checkedAt,
        stored.fingerprint,
      );
    }

    const usageHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const logFile = path.join(usageHome, "usage.log");
    const dir = path.join(usageHome, ".gemini", "antigravity-cli");
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    const copy = path.join(dir, token);
    yield* fs.copyFile(profileTokenPath, copy);
    yield* fs.chmod(copy, 0o600);
    if (token === unified) yield* fs.writeFileString(path.join(dir, marker), "");
    const stored = yield* tokenIdentity(copy);
    const env = antigravityUsageEnvironment(platform, input.environment, usageHome, caBundlePath);
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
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

    // The CLI used a private copy. A session may have replaced the original while it ran,
    // even when neither credential carries an email.
    if (
      (yield* activeToken) !== token ||
      (yield* tokenIdentity(profileTokenPath)).fingerprint !== stored.fingerprint
    ) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    if (Number(exitCode) === 0) {
      const limits = antigravityUsageOutputToLimits(stdout.text, checkedAt, stored.fingerprint);
      if (!limits.windows.length) return limits;

      // The JSON omits identity; prefer this invocation's auth log over a token file without an email.
      const log = yield* collectUint8StreamText({
        stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const email =
        log?.text.match(
          /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
        )?.[1] ?? stored.email;
      lastRead = { token, fingerprint: stored.fingerprint, email };
      return { ...limits, cliEmail: email };
    }
    if (/please sign in/i.test(stderr.text)) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    if (/unexpected argument "usage"/.test(stderr.text)) {
      return yield* probeLegacyQuota(
        executable.executablePath,
        true,
        checkedAt,
        stored.fingerprint,
      );
    }
    yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
    });
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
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
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const token = yield* activeToken;
      if (token !== unified && (yield* hasHostUnifiedSession)) {
        const hostEmail = (yield* tokenIdentity(hostUnifiedTokenPath).pipe(
          Effect.orElseSucceed(() => undefined),
        ))?.email;
        if (hostEmail) return hostEmail;
      }
      if (token) {
        const stored = yield* tokenIdentity(path.join(profile, token));
        return lastRead && lastRead.token === token && lastRead.fingerprint === stored.fingerprint
          ? lastRead.email
          : stored.email;
      }
      return undefined;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    clear: Effect.gen(function* () {
      lastRead = undefined;
      yield* removeOldCopy;
    }),
  };
});
