import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  buildAntigravityQuotaEnvironment,
  type AntigravityAuthConfig,
} from "./antigravityAuthSupport.ts";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MAX_PROBE_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 15_000;
const PROBE_FAILED_MESSAGE = "Antigravity could not read subscription limits.";
const AUTH_PROMPT_PATTERN =
  /Authentication required|Please visit the URL to log in|no signed-in account/i;

export type AntigravityQuotaParseResult =
  | { readonly _tag: "limits"; readonly limits: ServerProviderUsageLimits }
  | { readonly _tag: "unauthenticated" }
  | { readonly _tag: "invalid" };

class UnauthenticatedQuotaProbeError extends Schema.TaggedError<UnauthenticatedQuotaProbeError>()(
  "UnauthenticatedQuotaProbeError",
  {},
) {}

const isUnauthenticatedQuotaProbeError = Schema.is(UnauthenticatedQuotaProbeError);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseQuotaPayload(stdout: string): Readonly<Record<string, unknown>> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const direct = parseJsonObject(trimmed);
  if (direct !== null) return direct;

  const lines = stdout.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (line.startsWith("{") && line.endsWith("}")) {
      const candidate = parseJsonObject(line);
      if (candidate !== null) return candidate;
    }
  }
  return null;
}

function normalizeGroupLabel(rawName: unknown): string {
  if (typeof rawName !== "string") return "";
  const trimmed = rawName.trim();
  if (!trimmed) return "";
  if (/^gemini models$/i.test(trimmed)) return "Gemini";
  if (/^claude and gpt models$/i.test(trimmed)) return "Claude & GPT";
  const stripped = trimmed.replace(/\s+models$/i, "").trim();
  return stripped || trimmed;
}

function normalizeBucketDescriptor(bucket: Readonly<Record<string, unknown>>): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowDurationMins: number | undefined;
  readonly shortLabel: string;
} {
  const bucketId = typeof bucket.id === "string" ? bucket.id.trim() : "";
  const bucketWindow = typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "";
  const bucketName = typeof bucket.name === "string" ? bucket.name.trim() : "";

  if (bucketWindow === "5h" || bucketId.endsWith("-5h")) {
    return { kind: "session", windowDurationMins: SESSION_MINS, shortLabel: "5h" };
  }
  if (bucketWindow === "weekly" || bucketId.endsWith("-weekly")) {
    return { kind: "weekly", windowDurationMins: WEEK_MINS, shortLabel: "Weekly" };
  }
  if (bucketWindow === "monthly") {
    return { kind: "monthly", windowDurationMins: undefined, shortLabel: "Monthly" };
  }
  const fallbackWindow = typeof bucket.window === "string" ? bucket.window.trim() : "";
  return {
    kind: "other",
    windowDurationMins: undefined,
    shortLabel: bucketName || fallbackWindow || bucketId || "Quota",
  };
}

function normalizeBucketId(bucketId: string, groupLabel: string, shortLabel: string): string {
  switch (bucketId) {
    case "gemini-5h":
      return "gemini_5h";
    case "gemini-weekly":
      return "gemini_weekly";
    case "3p-5h":
      return "third_party_5h";
    case "3p-weekly":
      return "third_party_weekly";
    default: {
      const raw = bucketId || `${groupLabel}_${shortLabel}`;
      const normalized = raw
        .toLowerCase()
        .replace(/^3p(?=[-_])/, "third_party")
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");
      return normalized || "quota";
    }
  }
}

function parseOptionalResetTime(rawResetTime: unknown): string | undefined {
  if (typeof rawResetTime !== "string") return undefined;
  const trimmed = rawResetTime.trim();
  if (!trimmed) return undefined;
  const parsed = DateTime.make(trimmed);
  if (Option.isNone(parsed) || DateTime.toEpochMillis(parsed.value) <= 1_000) {
    return undefined;
  }
  return DateTime.formatIso(parsed.value);
}

/** Parse `antigravity -p "/quota" --output-format json` stdout/stderr into T3 usage limits. */
export function parseAntigravityQuotaOutput(input: {
  readonly stdout: string;
  readonly stderr?: string;
  readonly checkedAt: string;
}): AntigravityQuotaParseResult {
  if (
    AUTH_PROMPT_PATTERN.test(input.stdout) ||
    (input.stderr !== undefined && AUTH_PROMPT_PATTERN.test(input.stderr))
  ) {
    return { _tag: "unauthenticated" };
  }

  const payload = parseQuotaPayload(input.stdout);
  if (payload === null || payload.status !== "SUCCESS") {
    return { _tag: "invalid" };
  }

  const command = isRecord(payload.command) ? payload.command : null;
  const data = command && isRecord(command.data) ? command.data : null;
  const groups = data && Array.isArray(data.groups) ? data.groups : null;
  if (groups === null) {
    return { _tag: "invalid" };
  }

  const seenIds = new Set<string>();
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    const groupLabel = normalizeGroupLabel(group.name);
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      if (
        typeof bucket.remaining_fraction !== "number" ||
        !Number.isFinite(bucket.remaining_fraction)
      ) {
        continue;
      }
      const remaining = Math.max(0, Math.min(1, bucket.remaining_fraction));
      const usedPercent = clampPercent((1 - remaining) * 100);
      const bucketId = typeof bucket.id === "string" ? bucket.id.trim() : "";
      const { kind, windowDurationMins, shortLabel } = normalizeBucketDescriptor(bucket);
      const id = normalizeBucketId(bucketId, groupLabel, shortLabel);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const label = groupLabel ? `${groupLabel} · ${shortLabel}` : shortLabel;
      const resetsAt = parseOptionalResetTime(bucket.reset_time);
      windows.push({
        id,
        kind,
        label,
        usedPercent,
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      });
    }
  }

  if (windows.length === 0) {
    return { _tag: "invalid" };
  }

  return {
    _tag: "limits",
    limits: makeUsageLimits({ checkedAt: input.checkedAt, windows }),
  };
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
        if (truncated) {
          return Effect.void;
        }
        const remainingBytes = MAX_PROBE_OUTPUT_BYTES - bytes;
        if (remainingBytes <= 0) {
          truncated = true;
          return Effect.void;
        }
        const nextChunk =
          chunk.byteLength > remainingBytes ? chunk.subarray(0, remainingBytes) : chunk;
        bytes += nextChunk.byteLength;
        if (chunk.byteLength > remainingBytes) {
          truncated = true;
        }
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

/**
 * Probe Antigravity's read-only `-p "/quota" --output-format json` command using the isolated
 * T3 profile directory, aborting immediately if the CLI asks for interactive OAuth login.
 */
export const probeAntigravityUsageLimits = Effect.fn("probeAntigravityUsageLimits")(
  function* (input: {
    readonly executablePath: string;
    readonly profileDirectory: string;
    readonly tempDirectory: string;
    readonly baseEnv?: NodeJS.ProcessEnv;
    readonly auth: AntigravityAuthConfig;
    readonly timeoutMs?: number;
  }): Effect.fn.Return<
    ServerProviderUsageLimits | undefined,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (input.auth.authMethod !== "oauth-personal" && input.auth.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;

    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* fs.makeDirectory(input.tempDirectory, { recursive: true });
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-quota-" });
        const runtimeTempDirectory = yield* fs.makeTempDirectoryScoped({
          directory: input.tempDirectory,
          prefix: "quota-run-",
        });
        const env = buildAntigravityQuotaEnvironment({
          profileDirectory: path.resolve(input.profileDirectory),
          ...(input.baseEnv !== undefined ? { baseEnv: input.baseEnv } : {}),
          auth: input.auth,
          runtimeTempDirectory,
          platform,
        });
        const child = yield* spawner.spawn(
          ChildProcess.make(input.executablePath, ["-p", "/quota", "--output-format", "json"], {
            cwd,
            env,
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
    ).pipe(Effect.timeout(input.timeoutMs ?? DEFAULT_QUOTA_PROBE_TIMEOUT_MS), Effect.result);

    if (Result.isFailure(result)) {
      if (isUnauthenticatedQuotaProbeError(result.failure)) {
        return undefined;
      }
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: PROBE_FAILED_MESSAGE,
      });
    }

    const [stdout, stderr, exitCode] = result.success;
    const parsed = parseAntigravityQuotaOutput({ stdout, stderr, checkedAt });
    if (parsed._tag === "unauthenticated") {
      return undefined;
    }
    if (Number(exitCode) !== 0 || parsed._tag !== "limits") {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: PROBE_FAILED_MESSAGE,
      });
    }
    return parsed.limits;
  },
);
