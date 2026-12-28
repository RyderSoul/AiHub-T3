import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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
  const candidateWords = COMMON_AGY_CLI_LOCATIONS.map((location) =>
    location.startsWith("$HOME/")
      ? `"$HOME/${location.slice("$HOME/".length)}"`
      : quotePosixShellArg(location),
  ).join(" ");
  const initialResolve =
    trimmedCustom.length > 0
      ? `_a=$(command -v ${quotePosixShellArg(trimmedCustom)} 2>/dev/null || command -v agy 2>/dev/null)`
      : "_a=$(command -v agy 2>/dev/null)";

  return [
    `(${initialResolve}`,
    `[ -x "$_a" ] || for _c in ${candidateWords}; do [ -x "$_c" ] && _a="$_c" && break; done`,
    '[ -x "$_a" ] || _a=$(find "${T3CODE_HOME:-$HOME/.t3}/tools/antigravity-acp" "${T3CODE_HOME:-$HOME/.t3}/userdata/tools/antigravity-acp" -maxdepth 4 -type f \\( -name agy -o -name antigravity \\) 2>/dev/null | head -n 1)',
    'if [ -n "$_a" ] && [ -x "$_a" ]; then AGY_CLI_DISABLE_AUTO_UPDATE=true "$_a"; else echo \'Antigravity CLI (agy) was not found. Configure Settings -> Providers -> Antigravity.\'; fi)',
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
