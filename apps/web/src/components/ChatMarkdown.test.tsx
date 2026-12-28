import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { GTProvider, initializeGT } from "gt-react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock(import("~/state/clientHostEnvironment"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const isHost = Atom.make(false);
  return {
    ...actual,
    clientHostEnvironmentAtom: (() => isHost) as typeof actual.clientHostEnvironmentAtom,
  };
});

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useNavigate: (() => () => Promise.resolve()) as typeof actual.useNavigate,
  };
});

import ChatMarkdown from "./ChatMarkdown";

initializeGT({ defaultLocale: "en", locales: ["en"] });

const TEST_THREAD_REF = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};

function renderMarkdown(
  text: string,
  options?: { readonly threadRef?: typeof TEST_THREAD_REF | undefined },
): string {
  return renderToStaticMarkup(
    <GTProvider locale="en" translations={{}}>
      <ChatMarkdown cwd={undefined} text={text} threadRef={options?.threadRef} />
    </GTProvider>,
  );
}

describe("ChatMarkdown native swarm board links", () => {
  it("preserves sidecar://swarm/swarm_board links as interactive controls when threadRef is provided", () => {
    const html = renderMarkdown(
      "Track live progress in [Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false).",
      { threadRef: TEST_THREAD_REF },
    );

    expect(html).toContain("data-native-swarm-board-link");
    expect(html).toContain("<button");
    expect(html).toContain("Open the Swarm UI");
    expect(html).not.toContain('href=""');
  });

  it("renders a non-button fallback span when threadRef is omitted", () => {
    const html = renderMarkdown(
      "Track live progress in [Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false).",
    );

    expect(html).toContain("data-native-swarm-board-link");
    expect(html).toContain("<span");
    expect(html).not.toContain("<button");
    expect(html).toContain("Open the Swarm UI");
  });

  it("falls back to Open Swarm Board label when autolinked and still strips unrelated custom schemes", () => {
    const autolinkHtml = renderMarkdown("<sidecar://swarm/swarm_board/?auto_open=false>", {
      threadRef: TEST_THREAD_REF,
    });
    expect(autolinkHtml).toContain("data-native-swarm-board-link");
    expect(autolinkHtml).toContain("Open Swarm Board");

    const uppercaseHtml = renderMarkdown(
      "See [Swarm](SIDECAR://swarm/swarm_board/?auto_open=false).",
      { threadRef: TEST_THREAD_REF },
    );
    expect(uppercaseHtml).toContain("data-native-swarm-board-link");
    expect(uppercaseHtml).toContain("<button");
    expect(uppercaseHtml).toContain("Swarm");

    const unrelatedHtml = renderMarkdown(
      "Ignore [other](sidecar://other/panel) and [js](javascript:alert(1)).",
      { threadRef: TEST_THREAD_REF },
    );
    expect(unrelatedHtml).not.toContain("data-native-swarm-board-link");
    expect(unrelatedHtml).not.toContain("sidecar://other/panel");
    expect(unrelatedHtml).not.toContain("javascript:");
  });
});
