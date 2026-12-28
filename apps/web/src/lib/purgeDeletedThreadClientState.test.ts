import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import {
  applyPreviewServerSnapshot,
  readThreadPreviewState,
  rememberPreviewUrl,
  resetPreviewStateForTests,
} from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { purgeDeletedThreadClientState } from "./purgeDeletedThreadClientState";

describe("purgeDeletedThreadClientState", () => {
  it("clears drafts, terminals, preview state, right/diff panels, mini-player, and pending drops for the deleted thread only", () => {
    resetPreviewStateForTests();
    const environmentId = EnvironmentId.make("env-client-purge");
    const deletedRef = { environmentId, threadId: ThreadId.make("thread-deleted") };
    const liveRef = { environmentId, threadId: ThreadId.make("thread-live") };
    const deletedKey = scopedThreadKey(deletedRef);
    const liveKey = scopedThreadKey(liveRef);

    for (const ref of [deletedRef, liveRef]) {
      useComposerDraftStore.getState().setPrompt(ref, `prompt-${ref.threadId}`);
      useTerminalUiStateStore.getState().setTerminalOpen(ref, true);
      useTerminalUiStateStore.getState().splitTerminal(ref, `split-${ref.threadId}`);
      useRightPanelStore.getState().show(ref);
      useDiffPanelStore.getState().selectGitScope(ref, "branch");
      usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab-1"));
      applyPreviewServerSnapshot(ref, {
        tabId: "tab-1",
        status: "ready",
        updatedAt: "2026-06-01T00:00:00.000Z",
        navStatus: { _tag: "Idle" },
      } as never);
      rememberPreviewUrl(ref, `https://example.test/${ref.threadId}`);
      useSidebarPendingFileDropStore.getState().queuePendingFileDrop({
        target: ref,
        files: [],
      });
    }

    purgeDeletedThreadClientState(deletedRef);

    expect(useComposerDraftStore.getState().draftsByThreadKey[deletedKey]).toBeUndefined();
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[deletedKey],
    ).toBeUndefined();
    expect(useRightPanelStore.getState().byThreadKey[deletedKey]).toBeUndefined();
    expect(useDiffPanelStore.getState().byThreadKey[deletedKey]).toBeUndefined();
    expect(usePreviewMiniPlayerStore.getState().byThreadKey[deletedKey]).toBeUndefined();
    expect(readThreadPreviewState(deletedRef).recentlySeenUrls).toEqual([]);
    expect(
      useSidebarPendingFileDropStore
        .getState()
        .pending.some(
          (entry) =>
            typeof entry.target !== "string" && entry.target.threadId === deletedRef.threadId,
        ),
    ).toBe(false);

    expect(useComposerDraftStore.getState().draftsByThreadKey[liveKey]?.prompt).toBe(
      "prompt-thread-live",
    );
    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[liveKey]?.terminalOpen,
    ).toBe(true);
    expect(useRightPanelStore.getState().byThreadKey[liveKey]).toBeDefined();
    expect(useDiffPanelStore.getState().byThreadKey[liveKey]).toBeDefined();
    expect(usePreviewMiniPlayerStore.getState().byThreadKey[liveKey]).toBeDefined();
    expect(readThreadPreviewState(liveRef).recentlySeenUrls).toEqual([
      "https://example.test/thread-live",
    ]);
    expect(
      useSidebarPendingFileDropStore
        .getState()
        .pending.some(
          (entry) => typeof entry.target !== "string" && entry.target.threadId === liveRef.threadId,
        ),
    ).toBe(true);

    purgeDeletedThreadClientState(liveRef);
    resetPreviewStateForTests();
  });
});
