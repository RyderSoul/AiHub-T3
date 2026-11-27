import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

describe("DesktopUpdates", () => {
  it.effect(
    "permanently disables automatic updates, listeners, feeds, and background pollers",
    () => {
      const harness = makeHarness({
        platform: "linux",
        packageType: "deb\n",
        env: { T3CODE_DESKTOP_MOCK_UPDATES: "true" },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const desktopState = yield* DesktopState.DesktopState;
          yield* updates.configure;
          yield* TestClock.adjust(Duration.hours(10));

          const state = yield* updates.getState;
          assert.equal(state.enabled, false);
          assert.equal(state.status, "disabled");
          assert.equal(state.message, "Automatic updates are disabled in this fork.");
          assert.deepEqual(
            yield* updates.disabledReason,
            Option.some("Automatic updates are disabled in this fork."),
          );
          assert.isFalse(yield* Ref.get(desktopState.canInstallUpdates));
          assert.equal(harness.listenerCount(), 0);
          assert.deepEqual(harness.feedUrls(), []);
          assert.equal(harness.checkCount(), 0);
          assert.equal(harness.downloadCount(), 0);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("keeps updates disabled across check, download, install, and channel switches", () => {
    const harness = makeHarness();
    const reason = "Automatic updates are disabled in this fork.";

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;

        const checked = yield* updates.check("manual");
        assert.isFalse(checked.checked);
        assert.equal(checked.state.status, "disabled");
        assert.equal(checked.state.message, reason);

        const downloaded = yield* updates.download;
        assert.isFalse(downloaded.accepted);
        assert.isFalse(downloaded.completed);
        assert.equal(downloaded.state.status, "disabled");

        const installed = yield* updates.install;
        assert.isFalse(installed.accepted);
        assert.isFalse(installed.completed);
        assert.equal(installed.state.status, "disabled");

        const prepared = yield* updates.installPrepared("9.9.9");
        assert.isFalse(prepared.accepted);
        assert.isFalse(prepared.completed);

        const switched = yield* updates.setChannel("nightly");
        assert.equal(switched.channel, "nightly");
        assert.equal(switched.enabled, false);
        assert.equal(switched.status, "disabled");
        assert.equal(switched.message, reason);
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.downloadCount(), 0);
        assert.equal(harness.quitAndInstalls(), 0);
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});

describe("describeUpdateErrorCause", () => {
  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];

    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });

  it("bounds long messages, parallel failures, and cyclic causes", () => {
    const longError = new Error("x".repeat(10_000));
    const parallel = Cause.combine(Cause.fail(longError), Cause.die(longError));
    assert.isAtMost(DesktopUpdates.describeUpdateErrorCause(parallel).length, 1024);

    const cyclic = new Error("retry failed");
    cyclic.cause = cyclic;
    assert.include(DesktopUpdates.describeUpdateErrorCause(cyclic), "[truncated cause]");
    assert.isAtMost(DesktopUpdates.describeUpdateErrorCause(cyclic).length, 1024);

    const describeCause = (outer: string, inner: string) =>
      DesktopUpdates.describeUpdateErrorCause(
        Object.assign(new Error(outer), { cause: new Error(inner) }),
      );
    const a = "a".repeat(512);
    const b = "b".repeat(485);
    const pair = "\u{1F680}";
    assert.equal(
      describeCause(`${a.slice(1)}${pair}`, "b"),
      `Error: ${a.slice(1)}; caused by Error: b`,
    );
    assert.equal(describeCause(a, `${b}${pair}`), `Error: ${a}; caused by Error: ${b}`);
  });

  it("does not serialize arbitrary payloads or let unreadable errors break logging", () => {
    assert.equal(DesktopUpdates.describeUpdateErrorCause({ payload: "secret" }), "object");
    const unreadable = Object.defineProperty({}, "message", {
      get() {
        throw new Error("unreadable error");
      },
    });
    assert.equal(DesktopUpdates.describeUpdateErrorCause(unreadable), "UnknownError");
  });
});

describe("DesktopUpdates under a managed policy", () => {
  const message = "Example Corp manages T3 Code updates.";
  const managed = (
    policy: Partial<DesktopUpdatePolicy.UpdatePolicy>,
  ): DesktopUpdatePolicy.UpdatePolicy => ({
    ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
    message,
    ...policy,
  });

  it.effect(
    "stays disabled with zero feed configuration even when a policy configures a mirror",
    () => {
      const harness = makeHarness({
        policy: managed({ feedUrl: "https://updates.example.com/t3code" }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* TestClock.adjust("10 minutes");

          const state = yield* updates.getState;
          assert.equal(state.status, "disabled");
          assert.equal(state.message, "Automatic updates are disabled in this fork.");
          assert.isFalse((yield* updates.check("menu")).checked);
          assert.deepEqual(harness.feedUrls(), []);
          assert.equal(harness.checkCount(), 0);
          assert.equal(harness.listenerCount(), 0);
        }),
      ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
    },
  );

  it.effect("still enforces managed nightly channel restrictions", () => {
    const harness = makeHarness({ policy: managed({ allowNightly: false }) });

    return Effect.scoped(
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const error = yield* updates.setChannel("nightly").pipe(Effect.flip);
        assert.equal(error._tag, "DesktopUpdateChannelManagedError");
        assert.equal((yield* updates.getState).channel, "latest");
      }),
    ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
  });
});
