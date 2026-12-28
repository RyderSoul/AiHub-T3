import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CSSProperties } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

import { render, stubGlobal } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";
import {
  PanelLayoutControls,
  ThreadPanelHeaderControl,
  WorkspaceTitlebarControls,
} from "./PanelLayoutControls";

function header(title: string) {
  return (
    <>
      <ChatHeader
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("opens the thread menu on a desktop title click without waiting", async () => {
  openMenu.mockClear();
  using _bridge = stubGlobal("desktopBridge", {});
  await using screen = await render(header("New thread"));
  await screen.getByRole("button", { name: "Thread actions for New thread" }).click();
  expect(openMenu).toHaveBeenCalledOnce();
});

it("keeps the Escape that cancels a rename from also reaching window shortcuts", async () => {
  persisted.title = "New thread";
  await using screen = await render(header(persisted.title));
  const titleButton = screen.getByRole("button", { name: "Thread actions for New thread" });
  await titleButton.dblClick();
  const input = screen.getByRole("textbox", { name: "Thread title" });
  await input.fill("Unsaved title");

  // The thread find bar closes from a window keydown listener that skips handled events.
  const windowEscapes: boolean[] = [];
  const recordEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape") windowEscapes.push(event.defaultPrevented);
  };
  window.addEventListener("keydown", recordEscape);
  using _listener = {
    [Symbol.dispose]: () => window.removeEventListener("keydown", recordEscape),
  };
  await userEvent.keyboard("{Escape}");

  await expect.element(input).not.toBeInTheDocument();
  await expect.element(titleButton).toHaveFocus();
  expect(persisted.title).toBe("New thread");
  expect(windowEscapes).not.toContain(false);
});

it("keeps trailing header capsules clear of titlebar controls including agy CLI", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };
  const layoutVars = {
    "--workspace-topbar-height": "48px",
    "--workspace-controls-top": "0px",
    "--workspace-controls-right": "12px",
  } as CSSProperties;
  const controlProps = {
    terminalAvailable: true,
    terminalOpen: false,
    terminalShortcutLabel: null,
    agyCliAvailable: true,
    onLaunchAgyCli: () => {},
    threadPanelOpen: false,
    threadPanelPresentation: "inline" as const,
    threadPanelShortcutLabel: null,
    rightPanelAvailable: true,
    rightPanelOpen: false,
    rightPanelShortcutLabel: null,
    onToggleTerminal: () => {},
    onToggleThreadPanel: () => {},
    onToggleRightPanel: () => {},
  };

  await using closedScreen = await render(
    <div style={layoutVars}>
      <WorkspaceTitlebarControls
        showMaximizeControl
        rightPanelOpen={false}
        animationsActive={false}
        maximized={false}
        onToggleMaximized={() => {}}
        maximizeShortcutLabel={null}
      >
        <PanelLayoutControls {...controlProps} showThreadPanelControl />
      </WorkspaceTitlebarControls>
      <header className="fixed inset-x-0 top-0 flex h-[var(--workspace-topbar-height)] items-center px-3 sm:px-5">
        <ChatHeader
          activeThreadEnvironmentId={EnvironmentId.make("environment")}
          activeThreadId={ThreadId.make("thread")}
          activeThreadTitle="Long thread title for header geometry check"
          isServerThread
          activeProject={null}
          originTitle={null}
          originDescription={null}
          onOpenOrigin={() => {}}
          rightPanelOpen={false}
          onNewThreadInProject={() => {}}
          trailingSlot={
            <>
              <span>146k / 1m · 14%</span>
              <span>Quota 94%</span>
            </>
          }
        />
      </header>
    </div>,
  );

  const closedTrailing = closedScreen.container.querySelector("[data-chat-header-trailing]");
  const closedControls = closedScreen.container.querySelector("[data-panel-layout-controls]");
  expect(closedTrailing).not.toBeNull();
  expect(closedControls).not.toBeNull();
  expect(closedTrailing!.getBoundingClientRect().right).toBeLessThanOrEqual(
    closedControls!.getBoundingClientRect().left,
  );

  await closedScreen.unmount();

  await using openScreen = await render(
    <div style={layoutVars}>
      <header className="relative flex h-[var(--workspace-topbar-height)] w-full items-center px-3 sm:px-5">
        <ThreadPanelHeaderControl {...controlProps} rightPanelOpen />
        <ChatHeader
          activeThreadEnvironmentId={EnvironmentId.make("environment")}
          activeThreadId={ThreadId.make("thread")}
          activeThreadTitle="Long thread title for header geometry check"
          isServerThread
          activeProject={null}
          originTitle={null}
          originDescription={null}
          onOpenOrigin={() => {}}
          rightPanelOpen
          onNewThreadInProject={() => {}}
          trailingSlot={
            <>
              <span>146k / 1m · 14%</span>
              <span>Quota 94%</span>
            </>
          }
        />
      </header>
    </div>,
  );

  const openTrailing = openScreen.container.querySelector("[data-chat-header-trailing]");
  const openControls = openScreen.container.querySelector("[data-panel-layout-controls]");
  expect(openTrailing).not.toBeNull();
  expect(openControls).not.toBeNull();
  expect(openTrailing!.getBoundingClientRect().right).toBeLessThanOrEqual(
    openControls!.getBoundingClientRect().left,
  );
});

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});
