import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";

const AGY_CLI_TERMINAL_ID_PREFIX = "agy-cli";
const AGY_CLI_TERMINAL_LABEL = "agy CLI";

export type AgyCliLaunchTarget = "auto" | "drawer" | "panel";
export type AgyCliLaunchHandler = (options?: { readonly target?: AgyCliLaunchTarget }) => void;

const registeredLaunchersByThreadKey = new Map<string, AgyCliLaunchHandler>();

const AGY_CLI_TERMINAL_ID_PATTERN =
  /^agy-cli(?:-(\d+))?(?:-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i;
const SAFE_POSIX_UNQUOTED_PATTERN = /^[A-Za-z0-9_./:-]+$/;

export const COMMON_AGY_CLI_LOCATIONS = [
  "$HOME/.antigravity/antigravity/bin/agy",
  "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
  "/opt/homebrew/bin/agy",
  "$HOME/.local/bin/agy",
  "/usr/local/bin/agy",
] as const;

/**
 * Quote a filesystem path or token safely for a POSIX shell command,
 * preserving leading `~/...` expansion via `"$HOME"`.
 */
export function quotePosixShellArg(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "''";
  if (trimmed === "~") return '"$HOME"';
  if (trimmed.startsWith("~/")) {
    const rest = trimmed.slice(2);
    if (rest.length === 0) return '"$HOME"';
    const quotedRest = SAFE_POSIX_UNQUOTED_PATTERN.test(rest)
      ? rest
      : `'${rest.replaceAll("'", `'"'"'`)}'`;
    return `"$HOME"/${quotedRest}`;
  }
  if (SAFE_POSIX_UNQUOTED_PATTERN.test(trimmed)) {
    return trimmed;
  }
  return `'${trimmed.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Extract a configured Antigravity `binaryPath` from user provider settings,
 * preferring the active/selected instance when available.
 */
export function extractAntigravityBinaryPath(
  providerInstances: UnifiedSettings["providerInstances"] | undefined,
  preferredInstanceId?: string | null,
): string | null {
  if (!providerInstances) return null;

  const entries = Object.entries(providerInstances).filter(
    ([, instance]) => instance.driver === "antigravity",
  );
  if (entries.length === 0) return null;

  const readPath = (instance: (typeof entries)[number][1]): string | null => {
    const config = instance.config;
    if (!config || typeof config !== "object" || !("binaryPath" in config)) return null;
    const raw = config.binaryPath;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  };

  if (preferredInstanceId) {
    const preferred = entries.find(([id]) => id === preferredInstanceId);
    const preferredPath = preferred ? readPath(preferred[1]) : null;
    if (preferredPath) return preferredPath;
  }

  for (const [, instance] of entries) {
    const configDisabled =
      instance.config && typeof instance.config === "object" && "enabled" in instance.config
        ? instance.config.enabled === false
        : false;
    if (instance.enabled !== false && !configDisabled) {
      const configured = readPath(instance);
      if (configured) return configured;
    }
  }

  for (const [, instance] of entries) {
    const configured = readPath(instance);
    if (configured) return configured;
  }

  return null;
}

/**
 * Build a clean POSIX shell command that resolves native `agy` CLI without
 * altering user shell configuration, launches it interactively (never `acp`),
 * and prints install guidance without exiting the PTY shell if absent.
 */
export function buildAgyCliLaunchCommand(customBinaryPath?: string | null): string {
  const trimmedCustom = customBinaryPath?.trim() ?? "";
  const customStep =
    trimmedCustom.length > 0
      ? [
          `_agy_custom=${quotePosixShellArg(trimmedCustom)}`,
          'if [ -x "$_agy_custom" ]; then AGY_BIN="$_agy_custom"; elif _agy_found=$(command -v "$_agy_custom" 2>/dev/null) && [ -x "$_agy_found" ]; then AGY_BIN="$_agy_found"; fi',
        ]
      : [];

  const commonCandidateWords = COMMON_AGY_CLI_LOCATIONS.map((location) =>
    location.startsWith("$HOME/")
      ? `"$HOME/${location.slice("$HOME/".length)}"`
      : quotePosixShellArg(location),
  ).join(" ");

  const notFoundLines = [
    "Antigravity CLI (agy) was not found in PATH or standard install locations.",
    "Checked:",
    ...(trimmedCustom.length > 0 ? [`  - Custom configured path: ${trimmedCustom}`] : []),
    "  - PATH (command -v agy)",
    ...COMMON_AGY_CLI_LOCATIONS.map((location) => `  - ${location}`),
    "  - T3 managed directory (${T3CODE_HOME:-$HOME/.t3}/tools/antigravity-acp)",
    "Install Antigravity (or enable the agy CLI in PATH / Settings -> Providers -> Antigravity) and re-run.",
  ]
    .map((line) => quotePosixShellArg(line))
    .join(" ");

  return [
    'AGY_BIN=""',
    ...customStep,
    'if [ -z "$AGY_BIN" ] && _agy_found=$(command -v agy 2>/dev/null) && [ -x "$_agy_found" ]; then AGY_BIN="$_agy_found"; fi',
    `if [ -z "$AGY_BIN" ]; then for _agy_cand in ${commonCandidateWords}; do if [ -x "$_agy_cand" ]; then AGY_BIN="$_agy_cand"; break; fi; done; fi`,
    'if [ -z "$AGY_BIN" ]; then _t3_base="${T3CODE_HOME:-$HOME/.t3}"; for _agy_root in "$_t3_base/tools/antigravity-acp" "$_t3_base/userdata/tools/antigravity-acp"; do if [ -d "$_agy_root" ]; then _agy_found=$(find "$_agy_root" -maxdepth 4 -type f \\( -name agy -o -name antigravity \\) 2>/dev/null | head -n 1); if [ -n "$_agy_found" ] && [ -x "$_agy_found" ]; then AGY_BIN="$_agy_found"; break; fi; fi; done; fi',
    `if [ -n "$AGY_BIN" ]; then AGY_CLI_DISABLE_AUTO_UPDATE=true "$AGY_BIN"; else printf '%s\\n' ${notFoundLines}; fi`,
  ].join("; ");
}

export function isAgyCliTerminalId(terminalId: string): boolean {
  return AGY_CLI_TERMINAL_ID_PATTERN.test(terminalId);
}

export function nextAgyCliTerminalId(existingIds: Iterable<string>, randomSuffix?: string): string {
  const taken = new Set(existingIds);
  const usedNumbers = new Set<number>();
  for (const id of taken) {
    const match = AGY_CLI_TERMINAL_ID_PATTERN.exec(id);
    if (!match) continue;
    usedNumbers.add(match[1] ? Number(match[1]) : 1);
  }
  let nextNumber = 1;
  while (usedNumbers.has(nextNumber)) {
    nextNumber += 1;
  }
  const baseId =
    nextNumber === 1 ? AGY_CLI_TERMINAL_ID_PREFIX : `${AGY_CLI_TERMINAL_ID_PREFIX}-${nextNumber}`;
  return randomSuffix ? `${baseId}-${randomSuffix}` : baseId;
}

export function resolveAgyCliTerminalLabel(terminalId: string, resolvedLabel: string): string {
  const match = AGY_CLI_TERMINAL_ID_PATTERN.exec(terminalId);
  if (!match) return resolvedLabel;
  const suffix = match[1];
  const baseTitle = suffix ? `${AGY_CLI_TERMINAL_LABEL} ${suffix}` : AGY_CLI_TERMINAL_LABEL;
  const normalized = resolvedLabel.trim();
  if (
    normalized.length === 0 ||
    normalized === terminalId ||
    /^(?:agy(?:\.exe)?|antigravity(?:\.exe)?)$/i.test(normalized)
  ) {
    return baseTitle;
  }
  return `${baseTitle} (${normalized})`;
}

export function registerAgyCliLauncher(
  threadRef: ScopedThreadRef,
  handler: AgyCliLaunchHandler,
): () => void {
  const key = scopedThreadKey(threadRef);
  registeredLaunchersByThreadKey.set(key, handler);
  return () => {
    if (registeredLaunchersByThreadKey.get(key) === handler) {
      registeredLaunchersByThreadKey.delete(key);
    }
  };
}

export function readRegisteredAgyCliLauncher(
  threadRef: ScopedThreadRef,
): AgyCliLaunchHandler | undefined {
  return registeredLaunchersByThreadKey.get(scopedThreadKey(threadRef));
}
