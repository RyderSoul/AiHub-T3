import {
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  assistantTurnTelemetryEqual,
  deriveAssistantTurnTelemetry,
  formatTurnModelLabel,
  formatTurnThroughputRate,
  type TurnTelemetryProjection,
  type TurnTelemetryProvider,
} from "./turnTelemetry.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);

const ANTIGRAVITY_INSTANCE = ProviderInstanceId.make("antigravity");
const CODEX_INSTANCE = ProviderInstanceId.make("codex");

const PROVIDERS: ReadonlyArray<TurnTelemetryProvider> = [
  {
    instanceId: ANTIGRAVITY_INSTANCE,
    driver: ProviderDriverKind.make("antigravity"),
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              type: "select",
              id: "thought_level",
              label: "Thinking",
              role: "reasoning",
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "XHigh" },
              ],
            },
          ],
        },
      },
    ],
  },
  {
    instanceId: CODEX_INSTANCE,
    driver: ProviderDriverKind.make("codex"),
    models: [
      {
        slug: "group/jinx-fufu-heihei-astra",
        name: "GPT-6.3 Astra · Jinx → fufu → heihei · routing group",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              type: "select",
              id: "reasoningEffort",
              label: "Reasoning",
              role: "reasoning",
              options: [
                { id: "medium", label: "Medium", isDefault: true },
                { id: "ultra", label: "Ultra" },
              ],
            },
          ],
        },
      },
    ],
  },
];

describe("deriveAssistantTurnTelemetry", () => {
  it("derives model, effort, cache %, and model-only tok/s excluding tool execution", () => {
    const runId = RunId.make("run-1");
    const attemptId = RunAttemptId.make("attempt-1");
    const turnId = ProviderTurnId.make("turn-1");
    const msgId = TurnItemId.make("msg-1");

    const projection = {
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerInstanceId: ANTIGRAVITY_INSTANCE,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: ANTIGRAVITY_INSTANCE,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "xhigh" }],
          },
        },
      ],
      attempts: [{ id: attemptId, runId, attemptOrdinal: 1 }],
      providerTurns: [
        {
          id: turnId,
          providerThreadId: ProviderThreadId.make("pt-1"),
          runAttemptId: attemptId,
          ordinal: 1,
          status: "completed",
          startedAt: at(1_000),
          completedAt: at(11_000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 312_000,
            outputTokens: 544,
            cachedInputTokens: 309_192,
            cacheCreationTokens: 1_200,
            reasoningTokens: 200,
          },
        },
      ],
      turnItems: [
        {
          id: TurnItemId.make("tool-1"),
          type: "command_execution",
          status: "completed",
          runId,
          providerTurnId: turnId,
          startedAt: at(2_000),
          completedAt: at(8_000),
        },
        {
          id: msgId,
          type: "assistant_message",
          status: "completed",
          runId,
          providerTurnId: turnId,
          startedAt: at(8_100),
          completedAt: at(11_000),
        },
      ],
      visibleTurnItems: [],
    } as unknown as TurnTelemetryProjection;

    const telemetry = deriveAssistantTurnTelemetry({
      projection,
      sourceItemId: msgId,
      providers: PROVIDERS,
    });

    expect(telemetry).toEqual({
      modelLabel: "Gemini 4 Neon",
      effortLabel: "XHigh",
      outputRate: 136,
      inputTokens: 312_000,
      outputTokens: 544,
      cachedInputTokens: 309_192,
      cacheCreationTokens: 1_200,
      reasoningTokens: 200,
      cacheHitPercent: 99,
      durationMs: 10_000,
      modelMs: 4_000,
      toolMs: 6_000,
    });
    expect(formatTurnModelLabel(telemetry!)).toBe("Gemini 4 Neon (XHigh)");
    expect(formatTurnThroughputRate(telemetry!.outputRate!)).toBe("136");
    expect(formatTurnThroughputRate(42.56)).toBe("42.6");
    expect(assistantTurnTelemetryEqual(telemetry, { ...telemetry! })).toBe(true);
    expect(assistantTurnTelemetryEqual(telemetry, { ...telemetry!, outputTokens: 999 })).toBe(
      false,
    );
  });

  it("strips routing group suffixes and falls back to raw effort when provider catalog is absent", () => {
    const runId = RunId.make("run-2");
    const attemptId = RunAttemptId.make("attempt-2");
    const turnId = ProviderTurnId.make("turn-2");
    const msgId = TurnItemId.make("msg-2");

    const projection = {
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerInstanceId: CODEX_INSTANCE,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: CODEX_INSTANCE,
            model: "group/jinx-fufu-heihei-astra",
            options: [{ id: "reasoningEffort", value: "ultra" }],
          },
        },
      ],
      attempts: [{ id: attemptId, runId, attemptOrdinal: 1 }],
      providerTurns: [
        {
          id: turnId,
          providerThreadId: ProviderThreadId.make("pt-2"),
          runAttemptId: attemptId,
          ordinal: 1,
          status: "completed",
          startedAt: at(1_000),
          completedAt: at(1_500),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            inputTokens: 5_000,
            outputTokens: 120,
          },
        },
      ],
      turnItems: [
        {
          id: msgId,
          type: "assistant_message",
          status: "completed",
          runId,
          providerTurnId: turnId,
          startedAt: at(1_100),
          completedAt: at(1_500),
        },
      ],
      visibleTurnItems: [],
    } as unknown as TurnTelemetryProjection;

    const withProviders = deriveAssistantTurnTelemetry({
      projection,
      sourceItemId: msgId,
      providers: PROVIDERS,
    });
    expect(withProviders?.modelLabel).toBe("GPT-6.3 Astra");
    expect(withProviders?.effortLabel).toBe("Ultra");
    // Sub-1s model generation stays unreported rather than inflating tok/s.
    expect(withProviders?.outputRate).toBeNull();

    const withoutProviders = deriveAssistantTurnTelemetry({
      projection,
      sourceItemId: msgId,
      providers: [],
    });
    expect(withoutProviders?.effortLabel).toBe("Ultra");
  });

  it("omits local commands and unavailable token counters cleanly", () => {
    const runId = RunId.make("run-3");
    const attemptId = RunAttemptId.make("attempt-3");
    const turnLocal = ProviderTurnId.make("turn-local");
    const turnUnavailable = ProviderTurnId.make("turn-unavailable");
    const msgLocal = TurnItemId.make("msg-local");
    const msgUnavailable = TurnItemId.make("msg-unavailable");

    const projection = {
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          providerInstanceId: ANTIGRAVITY_INSTANCE,
          activeAttemptId: attemptId,
          modelSelection: {
            instanceId: ANTIGRAVITY_INSTANCE,
            model: "gemini-4-neon",
            options: [{ id: "thought_level", value: "none" }],
          },
        },
      ],
      attempts: [{ id: attemptId, runId, attemptOrdinal: 1 }],
      providerTurns: [
        {
          id: turnLocal,
          providerThreadId: ProviderThreadId.make("pt-3"),
          runAttemptId: attemptId,
          ordinal: 1,
          status: "completed",
          startedAt: at(1_000),
          completedAt: at(3_000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "complete",
            hasSubagents: false,
            localCommand: true,
            inputTokens: 100,
            outputTokens: 50,
          },
        },
        {
          id: turnUnavailable,
          providerThreadId: ProviderThreadId.make("pt-3"),
          runAttemptId: attemptId,
          ordinal: 2,
          status: "completed",
          startedAt: at(4_000),
          completedAt: at(9_000),
          turnTokenUsage: {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: false,
          },
        },
      ],
      turnItems: [
        {
          id: msgLocal,
          type: "assistant_message",
          status: "completed",
          runId,
          providerTurnId: turnLocal,
          startedAt: at(1_000),
          completedAt: at(3_000),
        },
        {
          id: msgUnavailable,
          type: "assistant_message",
          status: "completed",
          runId,
          providerTurnId: turnUnavailable,
          startedAt: at(4_000),
          completedAt: at(9_000),
        },
      ],
      visibleTurnItems: [],
    } as unknown as TurnTelemetryProjection;

    expect(
      deriveAssistantTurnTelemetry({
        projection,
        sourceItemId: msgLocal,
        providers: PROVIDERS,
      }),
    ).toBeNull();

    const unavailable = deriveAssistantTurnTelemetry({
      projection,
      sourceItemId: msgUnavailable,
      providers: PROVIDERS,
    });
    expect(unavailable).toMatchObject({
      modelLabel: "Gemini 4 Neon",
      effortLabel: null,
      outputRate: null,
      inputTokens: null,
      outputTokens: null,
      cacheHitPercent: null,
      durationMs: 5_000,
    });
  });
});
