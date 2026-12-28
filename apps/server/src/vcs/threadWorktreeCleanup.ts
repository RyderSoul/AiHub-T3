// oxlint-disable effecttsgo/node-builtin-import -- Fallback worktree removal invokes git and fs directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { isFilesystemRoot } from "../worktreesDirectory.ts";
import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const GIT_REF_LIST_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const GIT_COMMAND_TIMEOUT_MS = 30_000;
const PROTECTED_LOCAL_BRANCHES = new Set(["main", "master", "develop", "trunk", "head"]);

export interface ThreadGitCleanupTarget {
  readonly threadId: ThreadId;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly projectWorkspaceRoot: string | null;
  readonly scopeIds: ReadonlyArray<string>;
  readonly runIds: ReadonlyArray<string>;
  readonly scopeCwds?: ReadonlyArray<string>;
  readonly preservedWorktreePaths?: ReadonlyArray<string>;
  readonly preservedBranches?: ReadonlyArray<string>;
  readonly preservedScopeIds?: ReadonlyArray<string>;
}

export interface ThreadGitCleanupResult {
  readonly removedWorktree: boolean;
  readonly removedBranch: string | null;
  readonly removedRefCount: number;
}

interface GitExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function normalizeComparisonPath(value: string, isWindows: boolean): string {
  const normalized = value.replace(/[\\/]+$/, "") || value;
  return isWindows ? normalized.toLowerCase() : normalized;
}

function resolveComparisonKeys(
  rawPaths: ReadonlyArray<string>,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  isWindows: boolean,
) {
  return Effect.forEach(rawPaths, (rawPath) =>
    Effect.gen(function* () {
      const resolved = path.resolve(rawPath);
      const keys = [normalizeComparisonPath(resolved, isWindows)];
      const real = yield* fileSystem.realPath(resolved).pipe(Effect.option);
      if (Option.isSome(real)) {
        keys.push(normalizeComparisonPath(real.value, isWindows));
      }
      return keys;
    }),
  ).pipe(Effect.map((lists) => new Set(lists.flat())));
}

const runGitWithFallback = Effect.fnUntraced(function* (
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: string,
) {
  const gitOption = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  if (Option.isSome(gitOption)) {
    const result = yield* gitOption.value
      .execute({
        operation,
        cwd,
        args,
        allowNonZeroExit: true,
        timeoutMs: GIT_COMMAND_TIMEOUT_MS,
        maxOutputBytes: GIT_REF_LIST_MAX_OUTPUT_BYTES,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(Effect.option);
    if (Option.isSome(result)) {
      return {
        exitCode: Number(result.value.exitCode ?? 1),
        stdout: result.value.stdout,
        stderr: result.value.stderr,
      } satisfies GitExecResult;
    }
  }

  return yield* Effect.tryPromise({
    try: () =>
      new Promise<GitExecResult>((resolve) => {
        const child = NodeChildProcess.execFile(
          "git",
          [...args],
          {
            cwd,
            timeout: GIT_COMMAND_TIMEOUT_MS,
            maxBuffer: GIT_REF_LIST_MAX_OUTPUT_BYTES,
            env: {
              ...process.env,
              GIT_TERMINAL_PROMPT: "0",
              GCM_INTERACTIVE: "never",
            },
          },
          (error, stdout, stderr) => {
            const code =
              error && "code" in error && typeof error.code === "number"
                ? error.code
                : error
                  ? 1
                  : 0;
            resolve({ exitCode: code, stdout, stderr });
          },
        );
        if (stdin !== undefined) {
          child.stdin?.end(stdin);
        } else {
          child.stdin?.end();
        }
      }),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed((): GitExecResult => ({ exitCode: 1, stdout: "", stderr: "" })));
});

const resolveGitCommonDir = Effect.fn("ThreadWorktreeCleanup.resolveGitCommonDir")(function* (
  cwd: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => false)))) {
    return null;
  }
  const result = yield* runGitWithFallback("ThreadWorktreeCleanup.gitCommonDir", cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (result.exitCode !== 0) return null;
  const raw = result.stdout.trim();
  if (raw.length === 0) return null;
  const resolved = path.resolve(cwd, raw);
  return yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
});

const listCheckedOutBranches = Effect.fn("ThreadWorktreeCleanup.listCheckedOutBranches")(function* (
  cwd: string,
) {
  const result = yield* runGitWithFallback("ThreadWorktreeCleanup.listWorktreeBranches", cwd, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  const branches = new Set<string>();
  if (result.exitCode !== 0) return branches;
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.startsWith("branch ")) continue;
    const refName = line.slice("branch ".length).trim();
    branches.add(refName.replace(/^refs\/heads\//, ""));
  }
  return branches;
});

const listSubmoduleCwds = Effect.fn("ThreadWorktreeCleanup.listSubmoduleCwds")(function* (
  cwd: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => false)))) {
    return [] as ReadonlyArray<string>;
  }
  const result = yield* runGitWithFallback("ThreadWorktreeCleanup.listSubmodules", cwd, [
    "submodule",
    "--quiet",
    "foreach",
    "--recursive",
    "pwd",
  ]);
  if (result.exitCode !== 0) return [] as ReadonlyArray<string>;
  const subdirs = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => path.resolve(cwd, line));
  return yield* Effect.filter(subdirs, (dir) =>
    fileSystem.exists(dir).pipe(Effect.orElseSucceed(() => false)),
  );
});

/**
 * Force-removes a worktree directory even when dirty, locked, or holding untracked files.
 * Unregisters it from Git first when `repoCwd` is available, then falls back to recursive `rm`
 * and runs `git worktree prune` so no stale administrative entry remains.
 */
export const forceRemoveWorktreeDirectory = Effect.fn(
  "ThreadWorktreeCleanup.forceRemoveWorktreeDirectory",
)(function* (input: { readonly worktreePath: string; readonly repoCwd: string | null }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.resolve(input.worktreePath);
  if (isFilesystemRoot(target, path)) {
    return false;
  }

  const existedBefore = yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const taskFoldersOption = yield* Effect.serviceOption(TaskFolders.TaskFolders);
  if (Option.isSome(taskFoldersOption)) {
    const taskFolder = yield* taskFoldersOption.value
      .find(target)
      .pipe(Effect.orElseSucceed(() => null));
    if (taskFolder !== null) {
      yield* taskFoldersOption.value
        .remove({
          root: taskFolder.root,
          force: true,
          forget: true,
          projectCommands: "request-not-permitted",
        })
        .pipe(Effect.ignoreCause());
    }
  }

  const gitOption = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
  if (input.repoCwd !== null) {
    if (Option.isSome(gitOption)) {
      yield* Effect.suspend(() =>
        gitOption.value.removeWorktree({ cwd: input.repoCwd!, path: target, force: true }),
      ).pipe(Effect.ignoreCause());
    }
    if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
      yield* runGitWithFallback("ThreadWorktreeCleanup.forceRemoveWorktree", input.repoCwd, [
        "-c",
        "status.showUntrackedFiles=normal",
        "worktree",
        "remove",
        "--force",
        "--force",
        "--",
        target,
      ]);
    }
  }

  if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
    yield* fileSystem.remove(target, { recursive: true, force: true }).pipe(
      Effect.catch(() =>
        Effect.tryPromise({
          try: () => NodeFSP.rm(target, { recursive: true, force: true, maxRetries: 3 }),
          catch: () => undefined,
        }),
      ),
      Effect.ignoreCause(),
    );
    if (yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false))) {
      yield* Effect.tryPromise({
        try: () => NodeFSP.rm(target, { recursive: true, force: true, maxRetries: 3 }),
        catch: () => undefined,
      }).pipe(Effect.ignoreCause());
    }
  }

  if (input.repoCwd !== null) {
    yield* runGitWithFallback("ThreadWorktreeCleanup.pruneWorktrees", input.repoCwd, [
      "worktree",
      "prune",
      "--expire",
      "now",
    ]);
    if (Option.isSome(gitOption)) {
      yield* gitOption.value
        .pruneWorktrees({ cwd: input.repoCwd, path: target })
        .pipe(Effect.ignoreCause());
      yield* gitOption.value.invalidateRefs(input.repoCwd).pipe(Effect.ignoreCause());
    }
  }

  const existsAfter = yield* fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
  return existedBefore && !existsAfter;
});

function buildCheckpointScopePrefixes(scopeId: string): ReadonlyArray<string> {
  const scopeKey = NodeCrypto.createHash("sha256").update(scopeId).digest("hex").slice(0, 32);
  return [
    `refs/t3/orchestration-v2/checkpoints/${Base64Url.encode(scopeKey)}/`,
    `refs/t3/orchestration-v2/checkpoints/${Base64Url.encode(scopeId)}/`,
    `refs/t3/orchestration-v2/checkpoints/${scopeId}/`,
  ];
}

function buildThreadRefPrefixes(target: ThreadGitCleanupTarget): {
  readonly exactPrefixes: ReadonlyArray<string>;
  readonly checkpointPrefixes: ReadonlyArray<string>;
  readonly matchTokens: ReadonlySet<string>;
} {
  const encodedThreadId = Base64Url.encode(target.threadId);
  const preservedScopes = new Set(target.preservedScopeIds ?? []);
  const ownedScopeIds = target.scopeIds.filter((scopeId) => !preservedScopes.has(scopeId));
  const scopePrefixes = ownedScopeIds.flatMap(buildCheckpointScopePrefixes);
  const v1CheckpointPrefixes = [
    `refs/t3/checkpoints/${encodedThreadId}/`,
    `refs/t3/checkpoints/${target.threadId}/`,
  ];
  const reviewGuidePrefixes = target.runIds.map((runId) => `refs/t3/review-guide/${runId}/`);
  const t3codePrefixes = [
    `refs/t3code/${target.threadId}/`,
    `refs/t3code/${encodedThreadId}/`,
    ...target.runIds.flatMap((runId) => [
      `refs/t3code/${runId}/`,
      `refs/t3code/review-guide/${runId}/`,
    ]),
    ...ownedScopeIds.map((scopeId) => `refs/t3code/${scopeId}/`),
  ];

  const matchTokens = new Set<string>([
    target.threadId,
    encodedThreadId,
    ...target.runIds,
    ...ownedScopeIds,
  ]);

  return {
    exactPrefixes: [
      ...v1CheckpointPrefixes,
      ...scopePrefixes,
      ...reviewGuidePrefixes,
      ...t3codePrefixes,
    ],
    checkpointPrefixes: [...v1CheckpointPrefixes, ...scopePrefixes],
    matchTokens,
  };
}

function isOwnedT3CodeRef(refName: string, matchTokens: ReadonlySet<string>): boolean {
  if (!refName.startsWith("refs/t3code/")) return false;
  const suffix = refName.slice("refs/t3code/".length);
  const segments = suffix.split("/");
  return segments.some((segment) => matchTokens.has(segment));
}

const cleanupRefsInRepository = Effect.fn("ThreadWorktreeCleanup.cleanupRefsInRepository")(
  function* (input: {
    readonly cwd: string;
    readonly gitCommonDir: string;
    readonly target: ThreadGitCleanupTarget;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { exactPrefixes, checkpointPrefixes, matchTokens } = buildThreadRefPrefixes(input.target);

    yield* CheckpointCaptureIndex.removeForScopes(
      fileSystem,
      path,
      input.gitCommonDir,
      checkpointPrefixes,
    );

    const listed = yield* runGitWithFallback("ThreadWorktreeCleanup.listThreadRefs", input.cwd, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/t3/checkpoints/",
      "refs/t3/orchestration-v2/checkpoints/",
      "refs/t3/review-guide/",
      "refs/t3code/",
    ]);
    if (listed.exitCode !== 0) return 0;

    const refs = listed.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((ref) => {
        if (ref.length === 0) return false;
        if (exactPrefixes.some((prefix) => ref.startsWith(prefix))) return true;
        return isOwnedT3CodeRef(ref, matchTokens);
      });
    if (refs.length === 0) return 0;

    const updated = yield* runGitWithFallback(
      "ThreadWorktreeCleanup.deleteThreadRefs",
      input.cwd,
      ["update-ref", "--no-deref", "-z", "--stdin"],
      refs.map((ref) => `delete ${ref}\0\0`).join(""),
    );
    if (updated.exitCode !== 0) return 0;
    const gitOption = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
    if (Option.isSome(gitOption)) {
      yield* gitOption.value.invalidateRefs(input.cwd).pipe(Effect.ignore);
    }
    return refs.length;
  },
);

const deleteThreadBranchIfSafe = Effect.fn("ThreadWorktreeCleanup.deleteThreadBranchIfSafe")(
  function* (input: { readonly repoCwd: string; readonly target: ThreadGitCleanupTarget }) {
    const rawBranch = input.target.branch?.trim();
    if (!rawBranch) return null;
    const branchName = rawBranch.replace(/^refs\/heads\//, "");
    if (branchName.length === 0 || PROTECTED_LOCAL_BRANCHES.has(branchName.toLowerCase())) {
      return null;
    }
    const hadIsolatedWorktree = input.target.worktreePath !== null;
    const isTemporary = isTemporaryWorktreeBranch(branchName);
    if (!hadIsolatedWorktree && !isTemporary) {
      return null;
    }

    const preserved = new Set(
      (input.target.preservedBranches ?? []).map((b) => b.trim().replace(/^refs\/heads\//, "")),
    );
    if (preserved.has(branchName)) {
      return null;
    }

    const branchExists = yield* runGitWithFallback(
      "ThreadWorktreeCleanup.checkBranchExists",
      input.repoCwd,
      ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
    );
    if (branchExists.exitCode !== 0) return null;

    const originHead = yield* runGitWithFallback(
      "ThreadWorktreeCleanup.checkOriginHead",
      input.repoCwd,
      ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    );
    if (originHead.exitCode === 0) {
      const originDefault = originHead.stdout
        .trim()
        .replace(/^refs\/remotes\/origin\//, "")
        .toLowerCase();
      if (originDefault.length > 0 && branchName.toLowerCase() === originDefault) {
        return null;
      }
    }

    const checkedOut = yield* listCheckedOutBranches(input.repoCwd);
    if (checkedOut.has(branchName)) {
      return null;
    }

    if (!isTemporary) {
      const hasUpstream = yield* runGitWithFallback(
        "ThreadWorktreeCleanup.checkUpstream",
        input.repoCwd,
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branchName}@{upstream}`],
      );
      if (hasUpstream.exitCode === 0 && hasUpstream.stdout.trim().length > 0) {
        return null;
      }
    }

    const gitOption = yield* Effect.serviceOption(GitVcsDriver.GitVcsDriver);
    if (Option.isSome(gitOption)) {
      const deleted = yield* gitOption.value
        .deleteLocalBranch({ cwd: input.repoCwd, refName: branchName, force: true })
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
      if (deleted) return branchName;
    }

    const deleted = yield* runGitWithFallback("ThreadWorktreeCleanup.deleteBranch", input.repoCwd, [
      "branch",
      "-D",
      "--",
      branchName,
    ]);
    return deleted.exitCode === 0 ? branchName : null;
  },
);

/**
 * Cleans up a deleted thread's isolated Git worktree (even when dirty or holding untracked
 * files), prunes stale Git worktree metadata, safely deletes its local worktree/temporary branch
 * when no longer attached elsewhere, and deletes thread-owned `refs/t3/*` and `refs/t3code/*`
 * refs plus checkpoint capture indexes. Best-effort: never fails thread deletion on git errors.
 */
export const cleanupDeletedThreadWorktreeAndGitState = Effect.fn(
  "ThreadWorktreeCleanup.cleanupDeletedThreadWorktreeAndGitState",
)(function* (
  target: ThreadGitCleanupTarget,
): Effect.fn.Return<ThreadGitCleanupResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows.pipe(Effect.orElseSucceed(() => false));

  const repositories = new Map<string, { readonly cwd: string; readonly commonDir: string }>();
  const registerRepository = Effect.fnUntraced(function* (cwd: string | null | undefined) {
    if (!cwd) return;
    const resolved = path.resolve(cwd);
    const commonDir = yield* resolveGitCommonDir(resolved, fileSystem, path);
    if (commonDir === null) return;
    if (!repositories.has(commonDir)) {
      repositories.set(commonDir, { cwd: resolved, commonDir });
    }
  });

  // Probe project workspace root first so `repoCwd` survives after `worktreePath` removal.
  yield* registerRepository(target.projectWorkspaceRoot);
  if (target.worktreePath !== null) {
    const submodules = yield* listSubmoduleCwds(target.worktreePath, fileSystem, path);
    for (const submoduleCwd of submodules) {
      yield* registerRepository(submoduleCwd);
    }
    yield* registerRepository(target.worktreePath);
  }
  for (const scopeCwd of target.scopeCwds ?? []) {
    yield* registerRepository(scopeCwd);
  }

  let removedWorktree = false;
  if (target.worktreePath !== null) {
    const resolvedWorktree = path.resolve(target.worktreePath);
    const resolvedProjectRoot =
      target.projectWorkspaceRoot !== null ? path.resolve(target.projectWorkspaceRoot) : null;
    const preservedKeys = yield* resolveComparisonKeys(
      target.preservedWorktreePaths ?? [],
      fileSystem,
      path,
      isWindows,
    );
    const targetKeys = yield* resolveComparisonKeys(
      [resolvedWorktree],
      fileSystem,
      path,
      isWindows,
    );
    const isPreserved = [...targetKeys].some((key) => preservedKeys.has(key));
    const overlapsProjectRoot =
      resolvedProjectRoot !== null &&
      (normalizeComparisonPath(resolvedWorktree, isWindows) ===
        normalizeComparisonPath(resolvedProjectRoot, isWindows) ||
        isWithinRoot(path, resolvedProjectRoot, resolvedWorktree));

    if (!isPreserved && !overlapsProjectRoot && !isFilesystemRoot(resolvedWorktree, path)) {
      const primaryRepoCwd =
        target.projectWorkspaceRoot !== null &&
        (yield* resolveGitCommonDir(target.projectWorkspaceRoot, fileSystem, path)) !== null
          ? path.resolve(target.projectWorkspaceRoot)
          : ([...repositories.values()][0]?.cwd ?? null);
      // If `primaryRepoCwd` pointed to the worktree itself, derive repo root from commonDir's parent.
      const commonDirForWorktree = yield* resolveGitCommonDir(resolvedWorktree, fileSystem, path);
      const repoCwd =
        primaryRepoCwd !== null &&
        normalizeComparisonPath(primaryRepoCwd, isWindows) !==
          normalizeComparisonPath(resolvedWorktree, isWindows)
          ? primaryRepoCwd
          : commonDirForWorktree !== null
            ? path.basename(commonDirForWorktree) === ".git"
              ? path.dirname(commonDirForWorktree)
              : commonDirForWorktree
            : null;
      const safeRepoCwd =
        repoCwd !== null &&
        normalizeComparisonPath(repoCwd, isWindows) !==
          normalizeComparisonPath(resolvedWorktree, isWindows) &&
        (yield* fileSystem.exists(repoCwd).pipe(Effect.orElseSucceed(() => false)))
          ? repoCwd
          : null;

      removedWorktree = yield* forceRemoveWorktreeDirectory({
        worktreePath: resolvedWorktree,
        repoCwd: safeRepoCwd,
      });

      // Replace dead worktree cwds in repository map with surviving repo root before branch/ref cleanup.
      for (const [commonDir, entry] of repositories) {
        if (
          normalizeComparisonPath(entry.cwd, isWindows) ===
            normalizeComparisonPath(resolvedWorktree, isWindows) ||
          isWithinRoot(path, entry.cwd, resolvedWorktree)
        ) {
          const fallbackCwd =
            safeRepoCwd ??
            (path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir);
          if (yield* fileSystem.exists(fallbackCwd).pipe(Effect.orElseSucceed(() => false))) {
            repositories.set(commonDir, { cwd: fallbackCwd, commonDir });
          } else {
            repositories.delete(commonDir);
          }
        }
      }
    }
  }

  let removedBranch: string | null = null;
  let removedRefCount = 0;
  for (const { cwd, commonDir } of repositories.values()) {
    if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => false)))) continue;
    if (removedBranch === null) {
      removedBranch = yield* deleteThreadBranchIfSafe({ repoCwd: cwd, target }).pipe(
        Effect.orElseSucceed(() => null),
      );
    }
    removedRefCount += yield* cleanupRefsInRepository({
      cwd,
      gitCommonDir: commonDir,
      target,
    }).pipe(Effect.orElseSucceed(() => 0));
  }

  return {
    removedWorktree,
    removedBranch,
    removedRefCount,
  };
});
