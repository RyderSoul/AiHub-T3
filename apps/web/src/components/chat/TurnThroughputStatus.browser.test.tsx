import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { TurnThroughput, TurnThroughputTrigger } from "./TurnThroughputStatus";

function fixture() {
  const at = (n: number) => DateTime.makeUnsafe(n);
  return {
    runs: [
      {
        id: "run",
        ordinal: 1,
        activeAttemptId: "attempt",
        providerInstanceId: "codex",
        modelSelection: { model: "gpt-6-astra" },
        status: "running",
        requestedAt: at(0),
        startedAt: at(0),
        completedAt: null,
      },
    ],
    attempts: [],
    providerTurns: [
      {
        id: "turn",
        runAttemptId: "attempt",
        ordinal: 1,
        status: "running",
        startedAt: at(0),
        completedAt: null,
        turnTokenUsage: { usageStatus: "partial", outputTokens: 100 },
        tokenUsage: { updatedAt: new Date(9000).toISOString() },
      },
    ],
    turnItems: [],
  } as unknown as ThreadStructure;
}

it("updates locally, suspends while hidden/disconnected and tears down its clock", async () => {
  using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const p = fixture();
  await using screen = await render(<TurnThroughput projection={p} disconnected />, {
    router: false,
  });
  using _timers = fakeTimers();
  vi.setSystemTime(10000);
  await screen.rerender(<TurnThroughput projection={p} />);
  const text = () => screen.container.textContent;
  expect(text()).toContain("10.0 tok/s");
  await act(() => {
    vi.advanceTimersByTime(10000);
  });
  expect(text()).toContain("5.0 tok/s");
  await act(() => {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(vi.getTimerCount()).toBe(0);
  await act(() => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(vi.getTimerCount()).toBe(1);
  await screen.rerender(<TurnThroughput projection={p} disconnected />);
  expect(text()).not.toContain("5.0 tok/s");
  expect(text()).toContain("Usage data is stale");
  expect(text()).toContain("Disconnected");
  expect(vi.getTimerCount()).toBe(0);
  await screen.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("retains a finished round without a collapse timer so details stay available", async () => {
  const at = (n: number) => DateTime.makeUnsafe(n);
  const p = fixture();
  const done = {
    ...p,
    runs: p.runs.map((r) => ({ ...r, status: "completed" as const, completedAt: at(10000) })),
    providerTurns: p.providerTurns.map((t) => ({
      ...t,
      status: "completed" as const,
      completedAt: at(10000),
      turnTokenUsage: { usageStatus: "complete" as const, outputTokens: 100 },
    })),
  } as unknown as ThreadStructure;
  await using screen = await render(<TurnThroughput projection={done} />, { router: false });
  using _timers = fakeTimers();
  vi.setSystemTime(20000);
  expect(screen.container.textContent).toContain("10.0 tok/s");
  expect(screen.container.textContent).toContain("Completed");
  await act(() => {
    vi.advanceTimersByTime(2 * 60 * 1000);
  });
  expect(screen.container.textContent).toContain("10.0 tok/s");
  expect(vi.getTimerCount()).toBe(0);
  await screen.unmount();
  vi.setSystemTime(10_000_000);
  await using reopened = await render(<TurnThroughput projection={done} />, { router: false });
  expect(reopened.container.textContent).toContain("10.0 tok/s");
  expect(vi.getTimerCount()).toBe(0);
});

it("opens details popover from compact trigger pill", async () => {
  const at = (n: number) => DateTime.makeUnsafe(n);
  const p = fixture();
  const done = {
    ...p,
    runs: p.runs.map((r) => ({ ...r, status: "completed" as const, completedAt: at(10000) })),
    providerTurns: p.providerTurns.map((t) => ({
      ...t,
      status: "completed" as const,
      completedAt: at(10000),
      turnTokenUsage: { usageStatus: "complete" as const, outputTokens: 100 },
    })),
  } as unknown as ThreadStructure;

  await using _screen = await render(
    <TurnThroughputTrigger
      environmentId={EnvironmentId.make("env-1")}
      threadId={ThreadId.make("thread-1")}
      projection={done}
    />,
    { router: false },
  );

  const trigger = page.getByRole("button", { name: "Current turn usage" });
  await expect.element(trigger).toHaveTextContent("10.0 tok/s");
  await trigger.click();
  await expect
    .element(
      page.getByText(
        "Includes thinking, tool calls, and network waits. Main task only. Usage reports may be delayed.",
      ),
    )
    .toBeVisible();
});
