import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useComposerDraftStore } from "../composerDraftStore";
import { useDiffPanelStore } from "../diffPanelStore";
import { releaseComposerDraftUploads } from "./composerDraftUploads";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { clearThreadPreviewState } from "../previewStateStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useSidebarPendingFileDropStore } from "../sidebarPendingFileDropStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { removeThreadDetailsExpanded } from "../threadDetailsExpandedStore";

function clearDeletedThreadPanelState(ref: ScopedThreadRef): void {
  clearThreadPreviewState(ref);
  useRightPanelStore.getState().removeThread(ref);
  useDiffPanelStore.getState().removeThread(ref);
  usePreviewMiniPlayerStore.getState().removeThread(ref);
  removeThreadDetailsExpanded(ref);
}

/**
 * Purges all client-side draft, terminal UI, preview, panel, and pending-drop caches
 * associated with a deleted thread reference.
 */
export function purgeDeletedThreadClientState(
  ref: ScopedThreadRef,
  overrides?: {
    readonly clearDraftThread?: (ref: ScopedThreadRef) => void;
    readonly clearTerminalUiState?: ((ref: ScopedThreadRef) => void) | null;
  },
): void {
  releaseComposerDraftUploads(ref);
  (overrides?.clearDraftThread ?? useComposerDraftStore.getState().clearDraftThread)(ref);
  if (overrides?.clearTerminalUiState !== null) {
    (overrides?.clearTerminalUiState ?? useTerminalUiStateStore.getState().clearTerminalUiState)(
      ref,
    );
  }
  clearDeletedThreadPanelState(ref);
  useSidebarPendingFileDropStore.getState().clearPendingFileDropsForThread(ref);
}
