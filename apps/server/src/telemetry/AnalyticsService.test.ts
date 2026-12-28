import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(NodeServices.layer)("AnalyticsService test", (it) => {
  it.effect("never records events, errors, owners, or sends batch requests even when enabled", () =>
    Effect.gen(function* () {
      const capturedPaths: Array<string> = [];
      let httpClientCalls = 0;

      const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-telemetry-noop-",
      });
      const layerTelemetry = AnalyticsService.layer.pipe(Layer.provideMerge(layerServerConfig));
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          T3CODE_TELEMETRY_ENABLED: true,
          T3CODE_TELEMETRY_KEY: "phc_test_key",
          T3CODE_TELEMETRY_HOST: "http://localhost",
          T3CODE_TELEMETRY_FLUSH_BATCH_SIZE: 1,
        }),
      );
      const layerBatchServer = HttpServer.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          capturedPaths.push(request.url);
          return HttpServerResponse.jsonUnsafe({});
        }),
      );
      const layerRuntime = layerTelemetry.pipe(
        Layer.provide(layerConfig),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() =>
                Effect.sync(() => {
                  httpClientCalls += 1;
                }).pipe(Effect.andThen(Effect.die("unexpected telemetry HTTP request"))),
              ),
            ),
            ManagedPolicy.layerTest({
              schemaVersion: 1,
              organization: "Example Corp",
              limits: { telemetry: true },
            }),
          ),
        ),
        Layer.provideMerge(NodeHttpServer.layerTest),
      );

      yield* Effect.gen(function* () {
        yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
        const analytics = yield* AnalyticsService.AnalyticsService;
        const status = yield* analytics.status;
        assert.deepEqual(status, { effectiveTier: "off", configuredTier: "off" });

        const firstChange = yield* Stream.runHead(analytics.statusChanges);
        assert.deepEqual(Option.getOrUndefined(firstChange), {
          effectiveTier: "off",
          configuredTier: "off",
        });

        const updatedStatus = yield* analytics.setTier({ tier: "full" });
        assert.deepEqual(updatedStatus, { effectiveTier: "off", configuredTier: "off" });

        const queued = yield* analytics.record("test.noop", { index: 1 });
        assert.isFalse(queued);

        const errorQueued = yield* analytics.recordError({
          runtime: "server",
          source: "test",
          errorTag: "TestError",
        });
        assert.isFalse(errorQueued);

        yield* analytics.recordOwners([{ source: "connect", ownerId: "a".repeat(64) }], "server");
        yield* analytics.watchOwners([{ source: "device", ownerId: "b".repeat(64) }], "client");
        yield* analytics.flush;
      }).pipe(Effect.provide(layerRuntime));

      assert.deepEqual(capturedPaths, []);
      assert.equal(httpClientCalls, 0);
    }),
  );
});
