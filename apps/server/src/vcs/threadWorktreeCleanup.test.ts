// oxlint-disable effecttsgo/node-builtin-import -- spawns git in isolated temp repositories for test setup.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";

import { cleanupDeletedThreadWorktreeAndGitState } from "./threadWorktreeCleanup.ts";

function runGit(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  }).trim();
}

const initRepo = Effect.fn("ThreadWorktreeCleanupTest.initRepo")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  const repo = path.join(root, "repo");
  yield* fs.makeDirectory(repo, { recursive: true });
  runGit(repo, ["init", "-b", "main"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "user.name", "Test User"]);
  yield* fs.writeFileString(path.join(repo, "tracked.txt"), "initial\n");
  runGit(repo, ["add", "tracked.txt"]);
  runGit(repo, ["commit", "-m", "initial"]);
  return { root, repo, fs, path };
});

it.layer(Layer.mergeAll(NodeServices.layer))("threadWorktreeCleanup", (it) => {
  it.effect(
    "removes dirty worktree with untracked and locked files, deletes temp branch, and purges thread refs",
    () =>
      Effect.gen(function* () {
        const { root, repo, fs, path } = yield* initRepo();
        const threadId = ThreadId.make("thread-dirty-worktree-cleanup");
        const scopeId = "scope-dirty-worktree-cleanup";
        const runId = "run-dirty-worktree-cleanup";
        const branch = "t3code/deadbeef";
        const worktreePath = path.join(root, "worktrees", "dirty-wt");
        runGit(repo, ["worktree", "add", "-b", branch, worktreePath]);
        runGit(repo, ["worktree", "lock", worktreePath]);

        // Make the worktree dirty: modified tracked file + untracked nested files.
        yield* fs.writeFileString(path.join(worktreePath, "tracked.txt"), "modified dirty\n");
        yield* fs.makeDirectory(path.join(worktreePath, "untracked-dir"), { recursive: true });
        yield* fs.writeFileString(
          path.join(worktreePath, "untracked-dir", "notes.txt"),
          "untracked content\n",
        );

        const headCommit = runGit(repo, ["rev-parse", "HEAD"]);
        const scopeKey = NodeCrypto.createHash("sha256").update(scopeId).digest("hex").slice(0, 32);
        const ownedRefs = [
          `refs/t3/checkpoints/${Base64Url.encode(threadId)}/turn/1`,
          `refs/t3/orchestration-v2/checkpoints/${Base64Url.encode(scopeKey)}/ordinal/0`,
          `refs/t3/review-guide/${runId}/base`,
          `refs/t3code/${threadId}/state`,
        ];
        const unrelatedRef = `refs/t3/checkpoints/${Base64Url.encode("thread:other")}/turn/1`;
        for (const ref of [...ownedRefs, unrelatedRef]) {
          runGit(repo, ["update-ref", ref, headCommit]);
        }

        const result = yield* cleanupDeletedThreadWorktreeAndGitState({
          threadId,
          worktreePath,
          branch,
          projectWorkspaceRoot: repo,
          scopeIds: [scopeId],
          runIds: [runId],
        });

        assert.isTrue(result.removedWorktree);
        assert.equal(result.removedBranch, branch);
        assert.equal(result.removedRefCount, ownedRefs.length);
        assert.isFalse(yield* fs.exists(worktreePath));
        assert.equal(
          runGit(repo, ["worktree", "list", "--porcelain"]).includes(worktreePath),
          false,
        );
        assert.equal(runGit(repo, ["branch", "--list", branch]), "");
        const remainingT3Refs = runGit(repo, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3/",
          "refs/t3code/",
        ])
          .split(/\r?\n/)
          .filter(Boolean);
        assert.deepEqual(remainingT3Refs, [unrelatedRef]);
      }),
  );

  it.effect(
    "preserves worktree and branch still referenced by another thread or checked out elsewhere",
    () =>
      Effect.gen(function* () {
        const { root, repo, fs, path } = yield* initRepo();
        const threadId = ThreadId.make("thread:shared-worktree");
        const branch = "t3code/shared123";
        const worktreePath = path.join(root, "worktrees", "shared-wt");
        runGit(repo, ["worktree", "add", "-b", branch, worktreePath]);

        const result = yield* cleanupDeletedThreadWorktreeAndGitState({
          threadId,
          worktreePath,
          branch,
          projectWorkspaceRoot: repo,
          scopeIds: [],
          runIds: [],
          preservedWorktreePaths: [worktreePath],
          preservedBranches: [branch],
        });

        assert.isFalse(result.removedWorktree);
        assert.isNull(result.removedBranch);
        assert.isTrue(yield* fs.exists(worktreePath));
        assert.include(runGit(repo, ["branch", "--list", branch]), branch);
      }),
  );

  it.effect("falls back to recursive directory removal when worktree metadata is corrupted", () =>
    Effect.gen(function* () {
      const { root, repo, fs, path } = yield* initRepo();
      const threadId = ThreadId.make("thread-broken-wt");
      const worktreePath = path.join(root, "worktrees", "broken-wt");
      yield* fs.makeDirectory(worktreePath, { recursive: true });
      yield* fs.writeFileString(
        path.join(worktreePath, ".git"),
        "gitdir: /nonexistent/admin/dir\n",
      );
      yield* fs.writeFileString(path.join(worktreePath, "leftover.txt"), "data");

      const result = yield* cleanupDeletedThreadWorktreeAndGitState({
        threadId,
        worktreePath,
        branch: null,
        projectWorkspaceRoot: repo,
        scopeIds: [],
        runIds: [],
      });

      assert.isTrue(result.removedWorktree);
      assert.isFalse(yield* fs.exists(worktreePath));
    }),
  );

  it.effect(
    "never deletes protected main branch even if attached to a thread without a worktree",
    () =>
      Effect.gen(function* () {
        const { repo } = yield* initRepo();
        const result = yield* cleanupDeletedThreadWorktreeAndGitState({
          threadId: ThreadId.make("thread:main-branch"),
          worktreePath: repo,
          branch: "main",
          projectWorkspaceRoot: repo,
          scopeIds: [],
          runIds: [],
        });

        assert.isFalse(result.removedWorktree);
        assert.isNull(result.removedBranch);
        assert.include(runGit(repo, ["branch", "--list", "main"]), "main");
      }),
  );
});
