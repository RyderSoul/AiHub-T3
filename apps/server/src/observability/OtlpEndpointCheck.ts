import type { OtlpEndpointCheckInput, OtlpEndpointCheckResult } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class OtlpEndpointCheck extends Context.Service<
  OtlpEndpointCheck,
  {
    readonly check: (input: OtlpEndpointCheckInput) => Effect.Effect<OtlpEndpointCheckResult>;
  }
>()("t3/observability/OtlpEndpointCheck") {}

/** External OTLP endpoint probing is permanently disabled in this fork. */
const make = Effect.succeed(
  OtlpEndpointCheck.of({
    check: Effect.fn("OtlpEndpointCheck.check")(() =>
      Effect.succeed({ _tag: "Rejected", status: 403 } as const),
    ),
  }),
);

export const layer = Layer.effect(OtlpEndpointCheck, make);
