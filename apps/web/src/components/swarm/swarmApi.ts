import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NativeSwarmSnapshot,
  SwarmBoardMessage,
  type SwarmEnsureSessionInput,
  type SwarmPostMessageInput,
  SwarmSession,
  SwarmSnapshot,
  type SwarmUpdateStatusInput,
} from "@t3tools/contracts/swarm";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { readDesktopPrimaryBearerToken } from "~/environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "~/environments/primary/target";
import * as AppRuntime from "~/lib/runtime";
import { readPreparedConnection } from "~/state/session";

const decodeSnapshotOrNull = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NullOr(SwarmSnapshot)),
);
const decodeNativeSnapshotOrNull = Schema.decodeUnknownSync(
  Schema.toCodecJson(Schema.NullOr(NativeSwarmSnapshot)),
);
const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(SwarmSession));
const decodeMessage = Schema.decodeUnknownSync(Schema.toCodecJson(SwarmBoardMessage));

type SwarmHttpMethod = "GET" | "POST" | "PATCH";

export class SwarmApiError extends Schema.TaggedError<SwarmApiError>()("SwarmApiError", {
  message: Schema.String,
  status: Schema.Number,
  code: Schema.String,
}) {}

export type SwarmFetchImplementation = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

let customSwarmFetcherForTests: SwarmFetchImplementation | null = null;

export function __setSwarmFetcherForTests(fetcher?: SwarmFetchImplementation): void {
  customSwarmFetcherForTests = fetcher ?? null;
}

async function resolveSwarmHttpTarget(
  environmentId: EnvironmentId,
  method: SwarmHttpMethod,
  path: string,
): Promise<{
  readonly url: string;
  readonly credentials: RequestCredentials;
  readonly headers: Record<string, string>;
}> {
  const prepared = readPreparedConnection(environmentId);
  if (!prepared) {
    if (typeof window === "undefined") {
      return { url: `http://127.0.0.1${path}`, credentials: "include", headers: {} };
    }
    const url = resolvePrimaryEnvironmentHttpUrl(path);
    const bearerToken = await readDesktopPrimaryBearerToken();
    return {
      url,
      credentials: bearerToken ? "omit" : "include",
      headers: bearerToken ? { authorization: `Bearer ${bearerToken}` } : {},
    };
  }

  const url = new URL(path, prepared.httpBaseUrl).toString();
  if (prepared.httpAuthorization === null) {
    return { url, credentials: "include", headers: {} };
  }
  if (prepared.httpAuthorization._tag === "Bearer") {
    return {
      url,
      credentials: "omit",
      headers: { authorization: `Bearer ${prepared.httpAuthorization.token}` },
    };
  }

  const { accessToken } = prepared.httpAuthorization;
  const proof = await AppRuntime.runtime.runPromise(
    Effect.gen(function* () {
      const signerOption = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
      if (Option.isNone(signerOption)) {
        return yield* new SwarmApiError({
          message: "No DPoP signer is available for this remote environment.",
          status: 401,
          code: "dpop_signer_unavailable",
        });
      }
      return yield* signerOption.value.createProof({ method, url, accessToken }).pipe(
        Effect.mapError(
          (cause) =>
            new SwarmApiError({
              message: cause instanceof Error ? cause.message : String(cause),
              status: 401,
              code: "dpop_proof_failed",
            }),
        ),
      );
    }),
  );
  return {
    url,
    credentials: "omit",
    headers: {
      authorization: `DPoP ${accessToken}`,
      dpop: proof,
    },
  };
}

async function requestSwarmJson<T>(input: {
  readonly environmentId: EnvironmentId;
  readonly method: SwarmHttpMethod;
  readonly path: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  readonly decode: (raw: unknown) => T;
}): Promise<T> {
  const target = await resolveSwarmHttpTarget(input.environmentId, input.method, input.path);
  const fetcher = customSwarmFetcherForTests ?? globalThis.fetch;
  const response = await fetcher(target.url, {
    method: input.method,
    credentials: target.credentials,
    headers: {
      accept: "application/json",
      ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
      ...target.headers,
    },
    ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errorRecord =
      parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    const message =
      (typeof errorRecord?.message === "string" && errorRecord.message) ||
      `Swarm request failed with HTTP ${response.status}.`;
    const code =
      (typeof errorRecord?.error === "string" && errorRecord.error) || "swarm_http_error";
    throw new SwarmApiError({ message, status: response.status, code });
  }

  return input.decode(parsed);
}

export function fetchSwarmByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<SwarmSnapshot | null> {
  return requestSwarmJson({
    environmentId,
    method: "GET",
    path: `/api/swarm/by-thread/${encodeURIComponent(threadId)}`,
    signal: options?.signal,
    decode: decodeSnapshotOrNull,
  });
}

export function fetchNativeSwarmByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  options?: { readonly signal?: AbortSignal | undefined },
): Promise<NativeSwarmSnapshot | null> {
  return requestSwarmJson({
    environmentId,
    method: "GET",
    path: `/api/swarm/native/by-thread/${encodeURIComponent(threadId)}`,
    signal: options?.signal,
    decode: decodeNativeSnapshotOrNull,
  });
}

export function ensureSwarmSession(
  environmentId: EnvironmentId,
  input: SwarmEnsureSessionInput,
): Promise<SwarmSession> {
  return requestSwarmJson({
    environmentId,
    method: "POST",
    path: "/api/swarm/sessions",
    body: input,
    decode: decodeSession,
  });
}

export function postSwarmMessage(
  environmentId: EnvironmentId,
  swarmId: string,
  input: SwarmPostMessageInput,
): Promise<SwarmBoardMessage> {
  return requestSwarmJson({
    environmentId,
    method: "POST",
    path: `/api/swarm/${encodeURIComponent(swarmId)}/messages`,
    body: input,
    decode: decodeMessage,
  });
}

export function updateSwarmStatus(
  environmentId: EnvironmentId,
  swarmId: string,
  input: SwarmUpdateStatusInput,
): Promise<SwarmSession> {
  return requestSwarmJson({
    environmentId,
    method: "PATCH",
    path: `/api/swarm/${encodeURIComponent(swarmId)}/status`,
    body: input,
    decode: decodeSession,
  });
}
