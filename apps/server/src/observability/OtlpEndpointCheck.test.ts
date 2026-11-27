import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";

import { OtlpEndpointCheck, layer } from "./OtlpEndpointCheck.ts";

it.layer(layer)("OtlpEndpointCheck", (it) => {
  it.effect("rejects OTLP endpoint probes without making any network requests", () =>
    Effect.gen(function* () {
      let requestCount = 0;
      const client = HttpClient.make(() =>
        Effect.sync(() => {
          requestCount += 1;
        }).pipe(Effect.andThen(Effect.die("unexpected OTLP probe request"))),
      );

      const probe = yield* OtlpEndpointCheck;
      for (const url of [
        "https://otlp.example.com/v1/traces",
        "http://127.0.0.1:4318/v1/traces",
        "not a url",
      ]) {
        const result = yield* probe
          .check({ signal: "traces", url })
          .pipe(Effect.provideService(HttpClient.HttpClient, client));
        assert.deepEqual(result, { _tag: "Rejected", status: 403 });
      }
      assert.equal(requestCount, 0);
    }),
  );
});
