import { describe, expect, it } from "vite-plus/test";
import type { UnifiedSettings } from "@t3tools/contracts/settings";

import {
  COMMON_AGY_CLI_LOCATIONS,
  buildAgyCliLaunchCommand,
  extractAntigravityBinaryPath,
  isAgyCliTerminalId,
  nextAgyCliTerminalId,
  quotePosixShellArg,
  resolveAgyCliTerminalLabel,
} from "./launchAgyCliTerminal";

describe("quotePosixShellArg", () => {
  it("keeps simple safe paths unquoted and safely quotes spaces and single quotes", () => {
    expect(quotePosixShellArg("/opt/homebrew/bin/agy")).toBe("/opt/homebrew/bin/agy");
    expect(quotePosixShellArg("/Applications/My Apps/agy")).toBe("'/Applications/My Apps/agy'");
    expect(quotePosixShellArg("/tmp/o'brien/agy")).toBe("'/tmp/o'\"'\"'brien/agy'");
  });

  it("preserves tilde expansion via $HOME", () => {
    expect(quotePosixShellArg("~/.local/bin/agy")).toBe('"$HOME"/.local/bin/agy');
    expect(quotePosixShellArg("~/My Tools/agy")).toBe("\"$HOME\"/'My Tools/agy'");
    expect(quotePosixShellArg("~")).toBe('"$HOME"');
  });
});

describe("buildAgyCliLaunchCommand", () => {
  it("resolves PATH, all common locations, T3 managed dir, and launches interactively without acp", () => {
    const command = buildAgyCliLaunchCommand();

    expect(command).toContain("command -v agy");
    for (const candidate of COMMON_AGY_CLI_LOCATIONS) {
      if (candidate.startsWith("$HOME/")) {
        expect(command).toContain(`"$HOME/${candidate.slice("$HOME/".length)}"`);
      } else {
        expect(command).toContain(candidate);
      }
    }
    expect(command).toContain("antigravity-acp");
    expect(command).toContain('AGY_CLI_DISABLE_AUTO_UPDATE=true "$_a"');
    expect(command).not.toMatch(/["'\s]acp(?:["'\s]|$)/);
    expect(command).not.toContain("exit 1");
    expect(command).toContain("Antigravity CLI (agy) was not found");
  });

  it("checks a custom Antigravity binaryPath first when provided", () => {
    const command = buildAgyCliLaunchCommand("/custom/Antigravity App/bin/agy");

    const customIndex = command.indexOf("'/custom/Antigravity App/bin/agy'");
    const pathIndex = command.indexOf("command -v agy");
    expect(customIndex).toBeGreaterThan(-1);
    expect(pathIndex).toBeGreaterThan(customIndex);
  });

  it("stays well below macOS PTY MAX_CANON (1024 bytes) to prevent input truncation", () => {
    const defaultBytes = new TextEncoder().encode(buildAgyCliLaunchCommand()).length;
    const customBytes = new TextEncoder().encode(
      buildAgyCliLaunchCommand("/custom/Antigravity App/bin/agy"),
    ).length;

    expect(defaultBytes).toBeLessThan(700);
    expect(customBytes).toBeLessThan(800);
  });
});

describe("extractAntigravityBinaryPath", () => {
  it("prefers the selected instance and falls back to enabled antigravity instances", () => {
    const instances = {
      "ag-disabled": {
        driver: "antigravity",
        displayName: "Disabled",
        enabled: false,
        config: { binaryPath: "/opt/disabled/agy" },
      },
      "ag-default": {
        driver: "antigravity",
        displayName: "Antigravity",
        enabled: true,
        config: { binaryPath: " /opt/default/agy " },
      },
      "ag-work": {
        driver: "antigravity",
        displayName: "Work",
        enabled: true,
        config: { binaryPath: "/opt/work/agy" },
      },
    } as unknown as UnifiedSettings["providerInstances"];

    expect(extractAntigravityBinaryPath(instances, "ag-work")).toBe("/opt/work/agy");
    expect(extractAntigravityBinaryPath(instances, null)).toBe("/opt/default/agy");
    expect(extractAntigravityBinaryPath(undefined, null)).toBeNull();
  });
});

describe("agy CLI terminal ID and label helpers", () => {
  it("allocates sequential agy-cli terminal ids and resolves readable labels", () => {
    const sampleUuid = "123e4567-e89b-12d3-a456-426614174000";
    expect(nextAgyCliTerminalId(["term-1"])).toBe("agy-cli");
    expect(nextAgyCliTerminalId(["term-1", "agy-cli"])).toBe("agy-cli-2");
    expect(nextAgyCliTerminalId(["term-1", `agy-cli-${sampleUuid}`])).toBe("agy-cli-2");
    expect(nextAgyCliTerminalId(["term-1"], sampleUuid)).toBe(`agy-cli-${sampleUuid}`);
    expect(isAgyCliTerminalId("agy-cli")).toBe(true);
    expect(isAgyCliTerminalId("agy-cli-2")).toBe(true);
    expect(isAgyCliTerminalId(`agy-cli-${sampleUuid}`)).toBe(true);
    expect(isAgyCliTerminalId("term-1")).toBe(false);

    expect(resolveAgyCliTerminalLabel("agy-cli", "agy-cli")).toBe("agy CLI");
    expect(resolveAgyCliTerminalLabel("agy-cli", "agy")).toBe("agy CLI");
    expect(resolveAgyCliTerminalLabel(`agy-cli-${sampleUuid}`, `agy-cli-${sampleUuid}`)).toBe(
      "agy CLI",
    );
    expect(resolveAgyCliTerminalLabel("agy-cli-2", "agy-cli-2")).toBe("agy CLI 2");
    expect(resolveAgyCliTerminalLabel("agy-cli", "zsh")).toBe("agy CLI (zsh)");
    expect(resolveAgyCliTerminalLabel("term-1", "Terminal 1")).toBe("Terminal 1");
  });
});
