import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { appAtomRegistry } from "./atom-registry";
import { environmentSession } from "./session";

export class EnvironmentHttpError extends Schema.TaggedError<EnvironmentHttpError>()(
  "EnvironmentHttpError",
  {
    message: Schema.String,
    status: Schema.Number,
    code: Schema.String,
  },
) {}

export interface EnvironmentHttpTarget {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export function resolveEnvironmentHttpTarget(
  environmentId: EnvironmentId,
  path: string,
): EnvironmentHttpTarget | null {
  const preparedOption = appAtomRegistry.get(
    environmentSession.preparedConnectionValueAtom(environmentId),
  );
  if (Option.isNone(preparedOption)) {
    return null;
  }
  const prepared = preparedOption.value;
  const url = new URL(path, prepared.httpBaseUrl).toString();
  if (prepared.httpAuthorization?._tag === "Bearer") {
    return {
      url,
      headers: {
        authorization: `Bearer ${prepared.httpAuthorization.token}`,
      },
    };
  }
  return { url, headers: {} };
}

export async function fetchEnvironmentJson<T>(input: {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  readonly decode: (raw: unknown) => T;
}): Promise<T> {
  const target = resolveEnvironmentHttpTarget(input.environmentId, input.path);
  if (target === null) {
    throw new EnvironmentHttpError({
      message: "Environment connection is not ready yet.",
      status: 0,
      code: "connection_unavailable",
    });
  }

  let response: Response;
  try {
    response = await fetch(target.url, {
      method: input.method,
      headers: {
        accept: "application/json",
        ...(input.body !== undefined ? { "content-type": "application/json" } : {}),
        ...target.headers,
      },
      ...(input.body !== undefined ? { body: JSON.stringify(input.body) } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (input.signal?.aborted) throw error;
    throw new EnvironmentHttpError({
      message: error instanceof Error ? error.message : "Network request failed.",
      status: 0,
      code: "network_error",
    });
  }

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
    const record =
      parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    const message =
      (typeof record?.message === "string" && record.message.trim().length > 0
        ? record.message
        : null) ?? `Request failed with HTTP ${response.status}.`;
    const code =
      (typeof record?.error === "string" && record.error.trim().length > 0 ? record.error : null) ??
      "http_error";
    throw new EnvironmentHttpError({
      message,
      status: response.status,
      code,
    });
  }

  return input.decode(parsed);
}
