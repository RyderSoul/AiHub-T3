import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import type { toastManager } from "./ui/toast";

const { add, update, openExternal, commands, checkStarred } = vi.hoisted(() => ({
  add: vi.fn<typeof toastManager.add>(),
  update: vi.fn<typeof toastManager.update>(),
  openExternal: vi.fn(async (_url: string) => {}),
  commands: { checkStarred: {}, star: {} },
  checkStarred: vi.fn(),
}));
vi.mock("./ui/toast", () => ({ toastManager: { add, update, close: vi.fn() } }));
vi.mock("../localApi", () => ({ readLocalApi: () => ({ shell: { openExternal } }) }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("../state/sourceControl", () => ({ sourceControlEnvironment: commands }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async () => {
    checkStarred();
    return { _tag: "Success", value: false };
  },
}));

describe("recordPromptSent", () => {
  it("is a no-op and never queries GitHub or opens a star prompt", async () => {
    add.mockReset();
    update.mockReset();
    openExternal.mockClear();
    checkStarred.mockClear();

    const { recordPromptSent } = await import("./GitHubStarPrompt");
    for (let i = 0; i < 10; i++) {
      await recordPromptSent(EnvironmentId.make("environment-1"));
    }

    expect(checkStarred).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
  });
});
