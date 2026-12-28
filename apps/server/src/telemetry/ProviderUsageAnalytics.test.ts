import { describe, expect, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ProviderUsageAnalytics from "./ProviderUsageAnalytics.ts";

describe("ProviderUsageAnalytics (disabled in AiHub-T3)", () => {
  it.effect("provides a no-op ProviderTurnAnalytics layer", () =>
    Effect.gen(function* () {
      const analytics = yield* ProviderUsageAnalytics.ProviderTurnAnalytics;
      yield* analytics.runSettled({
        runId: RunId.make("run-1"),
        status: "failed",
        completedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        childrenRunning: false,
        failureClass: "provider_error",
        failureCode: "1",
      });
      expect(analytics).toBeDefined();
    }).pipe(Effect.provide(ProviderUsageAnalytics.layer)),
  );
});
