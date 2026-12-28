import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  selectComposerUsageLimitsAccessPrompt,
  selectComposerUsageLimitsCapsule,
  usageLimitsCapsuleTone,
} from "./ComposerUsageLimitsCapsule.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const futureResetShort = "2026-10-30T13:17:00.000Z";
const futureResetLong = "2026-11-04T12:00:00.000Z";
const pastReset = "2026-10-30T11:30:00.000Z";

const claudeDriver = ProviderDriverKind.make("claudeAgent");
const codexDriver = ProviderDriverKind.make("codex");
const antigravityDriver = ProviderDriverKind.make("antigravity");

const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");

function makeProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: claudeInstanceId,
    driver: claudeDriver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function makeLimits(
  windows: readonly ServerProviderUsageWindow[],
  overrides: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows,
    ...overrides,
  };
}

function makeHubSource(
  label: string,
  accounts: ReadonlyArray<{
    readonly id: string;
    readonly driver?: ProviderDriverKind;
    readonly models?: readonly string[];
    readonly limits: ServerProviderUsageLimits;
  }>,
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claudeDriver,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

describe("usageLimitsCapsuleTone", () => {
  it("maps <= 10 to error, <= 20 to warning, and > 20 to null", () => {
    expect(usageLimitsCapsuleTone(0)).toBe("error");
    expect(usageLimitsCapsuleTone(10)).toBe("error");
    expect(usageLimitsCapsuleTone(11)).toBe("warning");
    expect(usageLimitsCapsuleTone(20)).toBe("warning");
    expect(usageLimitsCapsuleTone(21)).toBeNull();
    expect(usageLimitsCapsuleTone(100)).toBeNull();
  });
});

describe("selectComposerUsageLimitsCapsule", () => {
  it("returns null when provider has no usageLimits or has unavailable limits without HTTP quotas", () => {
    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: null,
        model: null,
        providers: [makeProvider()],
        sources: [],
        now,
      }),
    ).toBeNull();

    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: claudeInstanceId,
        model: null,
        providers: [makeProvider({ usageLimits: undefined })],
        sources: [],
        now,
      }),
    ).toBeNull();

    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: claudeInstanceId,
        model: null,
        providers: [
          makeProvider({
            usageLimits: makeLimits([], { unavailable: { reason: "unsupported" } }),
          }),
        ],
        sources: [],
        now,
      }),
    ).toBeNull();

    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: claudeInstanceId,
        model: null,
        providers: [
          makeProvider({
            usageLimits: makeLimits([], {
              unavailable: { reason: "probeFailed", message: "Could not read limits." },
            }),
          }),
        ],
        sources: [],
        now,
      }),
    ).toBeNull();
  });

  it("scopes Antigravity primary selection to gemini_* or third_party_* while preserving all 4 windows in items", () => {
    const geminiTighterThirdPartyProvider = makeProvider({
      instanceId: antigravityInstanceId,
      driver: antigravityDriver,
      usageLimits: makeLimits([
        {
          id: "gemini_5h",
          kind: "session",
          label: "Gemini · 5h",
          usedPercent: 20,
          windowDurationMins: 300,
          resetsAt: futureResetShort,
        },
        {
          id: "gemini_weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          usedPercent: 60,
          windowDurationMins: 10_080,
          resetsAt: futureResetLong,
        },
        {
          id: "third_party_5h",
          kind: "session",
          label: "Claude & GPT · 5h",
          usedPercent: 85,
          windowDurationMins: 300,
          resetsAt: futureResetShort,
        },
        {
          id: "third_party_weekly",
          kind: "weekly",
          label: "Claude & GPT · Weekly",
          usedPercent: 95,
          windowDurationMins: 10_080,
          resetsAt: futureResetLong,
        },
      ]),
    });

    const geminiState = selectComposerUsageLimitsCapsule({
      providerInstanceId: antigravityInstanceId,
      model: "gemini-3.1-pro",
      providers: [geminiTighterThirdPartyProvider],
      sources: [],
      now,
    });
    expect(geminiState).not.toBeNull();
    expect(geminiState!.primary.id).toBe("gemini_weekly");
    expect(geminiState!.primary.remainingPercent).toBe(40);
    expect(geminiState!.dualRing?.outer.id).toBe("gemini_5h");
    expect(geminiState!.dualRing?.inner.id).toBe("gemini_weekly");
    expect(geminiState!.tone).toBeNull();
    expect(geminiState!.items.map((item) => item.id)).toEqual([
      "gemini_5h",
      "gemini_weekly",
      "third_party_5h",
      "third_party_weekly",
    ]);

    const tighterGeminiProvider = makeProvider({
      instanceId: antigravityInstanceId,
      driver: antigravityDriver,
      usageLimits: makeLimits([
        {
          id: "gemini_5h",
          kind: "session",
          label: "Gemini · 5h",
          usedPercent: 95,
          windowDurationMins: 300,
          resetsAt: futureResetShort,
        },
        {
          id: "gemini_weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          usedPercent: 90,
          windowDurationMins: 10_080,
          resetsAt: futureResetLong,
        },
        {
          id: "third_party_5h",
          kind: "session",
          label: "Claude & GPT · 5h",
          usedPercent: 85,
          windowDurationMins: 300,
          resetsAt: futureResetShort,
        },
        {
          id: "third_party_weekly",
          kind: "weekly",
          label: "Claude & GPT · Weekly",
          usedPercent: 50,
          windowDurationMins: 10_080,
          resetsAt: futureResetLong,
        },
      ]),
    });

    const claudeState = selectComposerUsageLimitsCapsule({
      providerInstanceId: antigravityInstanceId,
      model: "claude-opus-4-6",
      providers: [tighterGeminiProvider],
      sources: [],
      now,
    });
    expect(claudeState).not.toBeNull();
    expect(claudeState!.primary.id).toBe("third_party_5h");
    expect(claudeState!.primary.remainingPercent).toBe(15);
    expect(claudeState!.tone).toBe("warning");
    expect(claudeState!.items.map((item) => item.id)).toEqual([
      "gemini_5h",
      "gemini_weekly",
      "third_party_5h",
      "third_party_weekly",
    ]);

    const agyUsageProvider = makeProvider({
      instanceId: antigravityInstanceId,
      driver: antigravityDriver,
      usageLimits: makeLimits([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 10,
          windowDurationMins: 300,
          resetsAt: futureResetShort,
        },
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude & GPT · 5-hour",
          usedPercent: 85,
          windowDurationMins: 300,
          resetsAt: futureResetShort,
        },
      ]),
    });

    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: antigravityInstanceId,
        model: "gemini-3.1-pro",
        providers: [agyUsageProvider],
        sources: [],
        now,
      })?.primary.id,
    ).toBe("gemini-5h");
    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: antigravityInstanceId,
        model: "claude-opus-4-6",
        providers: [agyUsageProvider],
        sources: [],
        now,
      })?.primary.id,
    ).toBe("3p-5h");
  });

  it("picks lowest remainingPercent, tie-breaks on shorter windowDurationMins, prefers active windows over expired windows, and maps tones", () => {
    const lowestState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 20,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 85,
              windowDurationMins: 10_080,
              resetsAt: futureResetLong,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(lowestState?.primary.id).toBe("seven_day");
    expect(lowestState?.primary.remainingPercent).toBe(15);
    expect(lowestState?.tone).toBe("warning");
    expect(lowestState?.checkedAt).toBe(checkedAt);

    const tieBreakState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 50,
              windowDurationMins: 10_080,
              resetsAt: futureResetLong,
            },
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 50,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(tieBreakState?.primary.id).toBe("five_hour");

    const activeOverExpiredState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "expired_past",
              kind: "session",
              label: "Expired",
              usedPercent: 98,
              windowDurationMins: 300,
              resetsAt: pastReset,
            },
            {
              id: "expired_exact",
              kind: "session",
              label: "Expired Now",
              usedPercent: 95,
              windowDurationMins: 300,
              resetsAt: new Date(now).toISOString(),
            },
            {
              id: "active_future",
              kind: "weekly",
              label: "Active",
              usedPercent: 25,
              windowDurationMins: 10_080,
              resetsAt: futureResetLong,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(activeOverExpiredState?.primary.id).toBe("active_future");
    expect(activeOverExpiredState?.primary.remainingPercent).toBe(75);
    expect(activeOverExpiredState?.tone).toBeNull();

    const untimedActiveState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "expired",
              kind: "session",
              label: "Expired",
              usedPercent: 95,
              windowDurationMins: 300,
              resetsAt: pastReset,
            },
            {
              id: "untimed",
              kind: "monthly",
              label: "Monthly",
              usedPercent: 30,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(untimedActiveState?.primary.id).toBe("untimed");
    expect(untimedActiveState?.primary.resetsAt).toBeNull();

    const zeroRemainingState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(zeroRemainingState?.primary.remainingPercent).toBe(0);
    expect(zeroRemainingState?.tone).toBe("error");
  });

  it("supports pooled CLI Proxy hub windows when instance routes through a hub", () => {
    const endpoint = "http://127.0.0.1:8317";
    const provider = makeProvider({
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        label: "Custom API endpoint",
        endpoint,
      },
      usageLimits: makeLimits([], { unavailable: { reason: "unsupported" } }),
    });
    const hub = makeHubSource(
      "CLI Proxy Hub",
      [
        {
          id: "account-a.json",
          models: ["claude-opus-4-6"],
          limits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 90,
              windowDurationMins: 300,
              resetsAt: "2026-10-30T13:00:00.000Z",
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              windowDurationMins: 10_080,
              resetsAt: "2026-11-01T12:00:00.000Z",
            },
          ]),
        },
        {
          id: "account-b.json",
          models: ["claude-opus-4-6"],
          limits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 70,
              windowDurationMins: 300,
              resetsAt: "2026-10-30T15:00:00.000Z",
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 40,
              windowDurationMins: 10_080,
              resetsAt: "2026-11-03T12:00:00.000Z",
            },
          ]),
        },
        {
          id: "codex-c.json",
          driver: codexDriver,
          models: ["gpt-5.6-sol"],
          limits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 99,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
          ]),
        },
      ],
      endpoint,
    );

    const state = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: "claude-opus-4-6",
      providers: [provider],
      sources: [hub],
      now,
    });

    expect(state).not.toBeNull();
    expect(state!.checkedAt).toBeNull();
    expect(state!.tone).toBe("warning");
    expect(state!.primary).toMatchObject({
      id: "five_hour",
      label: "Session",
      remainingPercent: 20,
      tone: "warning",
      accountCount: 2,
      resetsAt: "2026-10-30T13:00:00.000Z",
      restoresPercent: 45,
      sourceLabels: ["CLI Proxy Hub"],
    });
    expect(state!.items).toHaveLength(2);
    expect(state!.items[1]).toMatchObject({
      id: "seven_day",
      label: "Weekly",
      remainingPercent: 70,
      tone: null,
      accountCount: 2,
      restoresPercent: 10,
      sourceLabels: ["CLI Proxy Hub"],
    });
  });

  it("supports HTTP quota windows bound to the provider instance", () => {
    const httpSource: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("team-quota"),
      kind: "http",
      label: "Team Quota",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        {
          id: "work",
          label: "Work plan",
          providerInstanceId: claudeInstanceId,
          windows: [
            {
              id: "monthly",
              kind: "monthly",
              label: "Monthly",
              usedPercent: 92,
              resetsAt: futureResetLong,
            },
          ],
        },
        {
          id: "unbound",
          label: "Unbound",
          windows: [
            {
              id: "monthly",
              kind: "monthly",
              label: "Unbound Monthly",
              usedPercent: 99,
            },
          ],
        },
        {
          id: "other",
          label: "Other plan",
          providerInstanceId: ProviderInstanceId.make("other"),
          windows: [
            {
              id: "monthly",
              kind: "monthly",
              label: "Other Monthly",
              usedPercent: 100,
            },
          ],
        },
      ],
    };

    const probeFailedWithHttp = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([], { unavailable: { reason: "probeFailed" } }),
        }),
      ],
      sources: [httpSource],
      now,
    });
    expect(probeFailedWithHttp).not.toBeNull();
    expect(probeFailedWithHttp!.checkedAt).toBeNull();
    expect(probeFailedWithHttp!.tone).toBe("error");
    expect(probeFailedWithHttp!.items).toHaveLength(1);
    expect(probeFailedWithHttp!.primary).toMatchObject({
      id: JSON.stringify(["team-quota", "work", "monthly"]),
      label: "Monthly",
      accountLabel: "Work plan",
      remainingPercent: 8,
      tone: "error",
      resetsAt: futureResetLong,
      accountCount: 1,
    });

    const combinedWithInstance = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 20,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
          ]),
        }),
      ],
      sources: [httpSource],
      now,
    });
    expect(combinedWithInstance).not.toBeNull();
    expect(combinedWithInstance!.checkedAt).toBe(checkedAt);
    expect(combinedWithInstance!.items.map((item) => item.label)).toEqual(["Session", "Monthly"]);
    expect(combinedWithInstance!.primary.label).toBe("Monthly");
    expect(combinedWithInstance!.primary.accountLabel).toBe("Work plan");
  });

  it("suppresses only the same-group Antigravity 5h window in single-instance view when weekly is exhausted", () => {
    const capsule = selectComposerUsageLimitsCapsule({
      providerInstanceId: antigravityInstanceId,
      model: "gemini-3.1-pro",
      providers: [
        makeProvider({
          instanceId: antigravityInstanceId,
          driver: antigravityDriver,
          usageLimits: makeLimits([
            {
              id: "gemini-5h",
              kind: "session",
              label: "Gemini Models · 5-hour",
              usedPercent: 0,
              windowDurationMins: 300,
            },
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini Models · Weekly",
              usedPercent: 100,
              windowDurationMins: 10_080,
              resetsAt: futureResetLong,
            },
            {
              id: "3p-5h",
              kind: "session",
              label: "Claude and GPT models · 5-hour",
              usedPercent: 10,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(capsule).not.toBeNull();
    const byId = new Map(capsule!.items.map((item) => [item.id, item]));
    expect(byId.get("gemini-5h")).toMatchObject({
      remainingPercent: 0,
      tone: "error",
      resetsAt: futureResetLong,
    });
    expect(byId.get("3p-5h")).toMatchObject({
      remainingPercent: 90,
      tone: null,
      resetsAt: futureResetShort,
    });
  });

  it("returns an access prompt when provider limits require usageAccess and no windows are shown", () => {
    const needsAccessProvider = makeProvider({
      instanceId: antigravityInstanceId,
      driver: antigravityDriver,
      usageLimits: makeLimits([], { needsUsageAccess: true }),
    });

    expect(
      selectComposerUsageLimitsCapsule({
        providerInstanceId: antigravityInstanceId,
        model: "gemini-3.1-pro",
        providers: [needsAccessProvider],
        sources: [],
        now,
      }),
    ).toBeNull();

    expect(
      selectComposerUsageLimitsAccessPrompt({
        providerInstanceId: antigravityInstanceId,
        model: "gemini-3.1-pro",
        providers: [needsAccessProvider],
        sources: [],
        now,
      }),
    ).toEqual({
      instanceId: antigravityInstanceId,
      driver: antigravityDriver,
      limits: needsAccessProvider.usageLimits,
    });

    expect(
      selectComposerUsageLimitsAccessPrompt({
        providerInstanceId: antigravityInstanceId,
        model: "gemini-3.1-pro",
        providers: [
          makeProvider({
            instanceId: antigravityInstanceId,
            driver: antigravityDriver,
            usageLimits: makeLimits([], { unavailable: { reason: "unsupported" } }),
          }),
        ],
        sources: [],
        now,
      }),
    ).toBeNull();
  });

  it("pairs session (outer) and weekly (inner) into dualRing only when both slots exist", () => {
    const dualState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 15,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
            {
              id: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 27,
              windowDurationMins: 10_080,
              resetsAt: futureResetLong,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(dualState?.dualRing?.outer.id).toBe("five_hour");
    expect(dualState?.dualRing?.outer.remainingPercent).toBe(85);
    expect(dualState?.dualRing?.inner.id).toBe("seven_day");
    expect(dualState?.dualRing?.inner.remainingPercent).toBe(73);

    const singleState = selectComposerUsageLimitsCapsule({
      providerInstanceId: claudeInstanceId,
      model: null,
      providers: [
        makeProvider({
          usageLimits: makeLimits([
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent: 15,
              windowDurationMins: 300,
              resetsAt: futureResetShort,
            },
          ]),
        }),
      ],
      sources: [],
      now,
    });
    expect(singleState?.dualRing).toBeUndefined();
  });
});
