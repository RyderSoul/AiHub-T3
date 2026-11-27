import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryCancelDesktopUpdate,
  DesktopTelemetryCommitDesktopUpdate,
  DesktopTelemetryRequestDesktopUpdate,
  DesktopUpdateStatusReport,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRemoteUpdates from "./DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i += 1) {
    yield* Effect.yieldNow;
    yield* Effect.promise(() => Promise.resolve());
  }
});

function runRemoteUpdatesTest(
  harness: ReturnType<typeof makeHarness>,
  body: (context: {
    readonly reports: DesktopUpdateStatusReport[];
    readonly requests: Queue.Queue<DesktopTelemetryRequestDesktopUpdate>;
    readonly commits: Queue.Queue<DesktopTelemetryCommitDesktopUpdate>;
    readonly cancellations: Queue.Queue<DesktopTelemetryCancelDesktopUpdate>;
  }) => Effect.Effect<void, never, DesktopUpdates.DesktopUpdates | DesktopState.DesktopState>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<DesktopTelemetryRequestDesktopUpdate>();
      const commits = yield* Queue.unbounded<DesktopTelemetryCommitDesktopUpdate>();
      const cancellations = yield* Queue.unbounded<DesktopTelemetryCancelDesktopUpdate>();
      const reports: DesktopUpdateStatusReport[] = [];
      const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
        latest: Effect.succeedNone,
        changes: Stream.empty,
        encoded: Stream.empty,
        handleControlForSource: () => Effect.void,
        removeControlSource: () => Effect.void,
        publishUpdateReport: (report) =>
          Effect.sync(() => {
            reports.push(report);
          }),
        updateRequests: Stream.fromQueue(requests),
        updateCommits: Stream.fromQueue(commits),
        updateCancellations: Stream.fromQueue(cancellations),
      });

      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* DesktopRemoteUpdates.listen.pipe(
        Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
      );
      yield* settle;
      yield* body({ reports, requests, commits, cancellations });
    }),
  ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
}

describe("DesktopRemoteUpdates", () => {
  it.effect("reports failed immediately when remote updates are requested while disabled", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, {
          version: 1,
          type: "requestDesktopUpdate",
          requestId: "req-1",
        });
        yield* settle;

        const terminals = reports.filter((report) => report.outcome !== undefined);
        assert.equal(terminals.length, 1);
        assert.equal(terminals[0]?.outcome, "failed");
        assert.equal(terminals[0]?.requestId, "req-1");
        assert.equal(terminals[0]?.reason, "Automatic updates are disabled in this fork.");
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.downloadCount(), 0);
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });

  it.effect("refuses remote commit requests when no update is prepared", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, commits }) =>
      Effect.gen(function* () {
        yield* Queue.offer(commits, {
          version: 1,
          type: "commitDesktopUpdate",
          requestId: "req-missing",
        });
        yield* settle;

        const terminals = reports.filter((report) => report.outcome !== undefined);
        assert.equal(terminals.length, 1);
        assert.equal(terminals[0]?.outcome, "failed");
        assert.equal(terminals[0]?.requestId, "req-missing");
        assert.equal(terminals[0]?.reason, "This desktop update is no longer prepared.");
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    );
  });

  it.effect("ignores requests whose cancellation arrived beforehand", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests, cancellations }) =>
      Effect.gen(function* () {
        yield* Queue.offer(cancellations, {
          version: 1,
          type: "cancelDesktopUpdate",
          requestId: "req-cancelled",
        });
        yield* settle;
        yield* Queue.offer(requests, {
          version: 1,
          type: "requestDesktopUpdate",
          requestId: "req-cancelled",
        });
        yield* settle;

        const matching = reports.filter((report) => report.requestId === "req-cancelled");
        assert.deepEqual(matching, []);
        assert.equal(harness.checkCount(), 0);
      }),
    );
  });
});
