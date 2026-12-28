import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { mSource, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import { chooseLoadBalancedEnvironment } from "../load-balancing.ts";
import { projectHasReadyProvider, resolveNewThreadProject } from "./newThreadProject.ts";
import {
  buildProjectGroups,
  deriveLogicalProjectKeyFromSettings,
  deriveNonRepositoryGroupKey,
  derivePhysicalProjectKey,
  isRepositoryRootProject,
  isSubfolderOfRepositoryGroup,
  normalizeNonGitWorkspacePath,
  resolveGroupDefaultProject,
  resolveProjectDisplayTitle,
  resolveScratchProjectScopeKey,
  selectProjectGroupingSettings,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

const environmentId = EnvironmentId.make("environment");

describe("load balancing shared project machines", () => {
  const now = 100_000;
  const resources = {
    sampledAt: now,
    cpuUtilization: 0.2,
    cpuCount: 8,
    availableMemoryBytes: 8_000,
    totalMemoryBytes: 16_000,
  };

  it("compares three machines using free capacity and preference", () => {
    const candidates = [
      { environmentId: "busy", resources: { ...resources, cpuUtilization: 0.9 }, weight: 1 },
      { environmentId: "idle", resources, weight: 1 },
      { environmentId: "preferred", resources: { ...resources, cpuCount: 4 }, weight: 3 },
    ];
    expect(chooseLoadBalancedEnvironment(candidates, now)).toBe("preferred");
    expect(chooseLoadBalancedEnvironment(candidates.slice(0, 2), now)).toBe("idle");
  });

  it("rejects stale, unknown, excluded and saturated machines", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "stale",
            resources: { ...resources, sampledAt: now - 15_001 },
            weight: 1,
          },
          { environmentId: "unknown", resources: null, weight: 1 },
          {
            environmentId: "no-cpu-sample",
            resources: { ...resources, cpuUtilization: null },
            weight: 1,
          },
          { environmentId: "excluded", resources, weight: 0 },
          {
            environmentId: "cpu-full",
            resources: { ...resources, cpuUtilization: 0.95 },
            weight: 1,
          },
          {
            environmentId: "memory-full",
            resources: { ...resources, availableMemoryBytes: 100 },
            weight: 1,
          },
        ],
        now,
      ),
    ).toBeNull();
  });
});
const repositoryIdentity = {
  canonicalKey: "github.com/t3tools/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "upstream",
    remoteUrl: "https://github.com/t3tools/t3code.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "t3tools",
  name: "t3code",
  displayName: "T3 Code",
};

function makeProject(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function settings(
  mode: ProjectGroupingSettings["sidebarProjectGroupingMode"],
  overrides: ProjectGroupingSettings["sidebarProjectGroupingOverrides"] = {},
  sidebarGroupFoldersByPath?: boolean,
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: mode,
    sidebarProjectGroupingOverrides: overrides,
    ...(sidebarGroupFoldersByPath === undefined ? {} : { sidebarGroupFoldersByPath }),
  };
}

describe("buildProjectGroups", () => {
  it.each(["repository"] as const)(
    "coalesces scratch homes in %s mode without merging ordinary same-title projects",
    (mode) => {
      const remoteEnvironmentId = EnvironmentId.make("remote");
      const projects = [
        makeProject("scratch-local", "/local/scratch", {
          title: "No project",
          isScratch: true,
          repositoryIdentity: null,
        }),
        makeProject("scratch-remote", "/remote/scratch", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
        }),
        makeProject("scratch-duplicate", "/remote/scratch/", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
          repositoryIdentity: null,
          updatedAt: "2026-07-02T00:00:00.000Z",
        }),
        makeProject("ordinary", "/ordinary", { title: "No project" }),
        makeProject("reserved-collision", "/other", {
          title: "No project",
          repositoryIdentity: { ...repositoryIdentity, canonicalKey: "\0no-project" },
        }),
      ];
      const groups = buildProjectGroups({
        projects,
        groupScratchProjects: true,
        settings: settings(mode, { [derivePhysicalProjectKey(projects[0]!)]: "separate" }),
        preferredEnvironmentId: remoteEnvironmentId,
      });
      expect(groups).toHaveLength(3);
      const scratch = groups.find((group) => group.representative.isScratch)!;
      expect(scratch.label).toBe("No project");
      expect(scratch.representative.id).toBe(projects[2]?.id);
      expect(scratch.members).toHaveLength(2);
      expect(scratch.memberProjectRefs).toEqual(
        projects.slice(0, 3).map((project) => ({
          environmentId: project.environmentId,
          projectId: project.id,
        })),
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[1]!), projects)).toBe(
        scratch.key,
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[3]!), projects)).toBe(
        derivePhysicalProjectKey(projects[3]!),
      );
      expect(groups.filter((group) => !group.representative.isScratch)).toHaveLength(2);
    },
  );

  it("translates default scratch names in separate groups and keeps custom titles", () => {
    const bracketed: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    const groups = buildProjectGroups(
      {
        projects: [
          makeProject("scratch-default", "/scratch/a", {
            title: "No project",
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-named", "/scratch/b", {
            title: "Sketches",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-reset", "/scratch/c", {
            title: "No project",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
        ],
        settings: settings("repository"),
      },
      bracketed,
    );
    expect(groups.map((group) => group.label)).toEqual([
      "[No project]",
      "Sketches",
      "[No project]",
    ]);
  });

  it("preserves every physical clone as a selectable member in repository modes", () => {
    const projects = [
      makeProject("t3code", "/work/t3code"),
      makeProject("t3code-2", "/work/t3code-2"),
      makeProject("t3code-3", "/work/t3code-3"),
    ];

    for (const mode of ["repository", "repository_path"] as const) {
      const groups = buildProjectGroups({ projects, settings: settings(mode) });
      expect(groups).toHaveLength(1);
      expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
        "t3code",
        "t3code-2",
        "t3code-3",
      ]);
      expect(groups[0]?.memberProjectRefs).toHaveLength(3);
    }
  });

  it("represents a repository group by its root checkout, even when it was added last", () => {
    const remoteEnvironmentId = EnvironmentId.make("remote");
    const local = { ...repositoryIdentity, rootPath: "/work/workspace" };
    const remote = { ...repositoryIdentity, rootPath: "/srv/workspace" };
    const archivedTool = makeProject("old-tool", "/work/workspace/_archive/old-tool", {
      repositoryIdentity: local,
    });
    const app = makeProject("app-a", "/work/workspace/app-a", { repositoryIdentity: local });
    const remoteApp = makeProject("remote-app", "/srv/workspace/app-a", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const remoteRoot = makeProject("remote-root", "/srv/workspace", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const root = makeProject("workspace", "/work/workspace", { repositoryIdentity: local });
    const representativeOf = (
      projects: ReadonlyArray<EnvironmentProject>,
      preferredEnvironmentId: EnvironmentId | null = null,
    ) =>
      buildProjectGroups({ projects, settings: settings("repository"), preferredEnvironmentId })[0]
        ?.representative.id;

    expect(representativeOf([archivedTool, app, root])).toBe("workspace");
    expect(representativeOf([archivedTool, app, remoteApp, remoteRoot, root], environmentId)).toBe(
      "workspace",
    );
    expect(
      representativeOf([archivedTool, app, remoteApp, remoteRoot, root], remoteEnvironmentId),
    ).toBe("remote-root");
    // A local root is not worth leaving the current environment for.
    expect(representativeOf([archivedTool, root, remoteApp], remoteEnvironmentId)).toBe(
      "remote-app",
    );
    expect(representativeOf([archivedTool, app])).toBe("old-tool");

    const archivedRoot = { ...root, archivedAt: "2026-04-01T00:00:00.000Z" };
    expect(representativeOf([archivedRoot, app, remoteRoot])).toBe("remote-root");
    expect(representativeOf([archivedRoot, remoteApp], environmentId)).toBe("remote-app");
    expect(
      representativeOf(
        [archivedRoot, { ...remoteApp, archivedAt: "2026-04-01T00:00:00.000Z" }],
        environmentId,
      ),
    ).toBe("workspace");

    // A new thread with no current or last-used project starts from the first project's group.
    const all = [archivedTool, app, remoteApp, remoteRoot, root];
    expect(resolveGroupDefaultProject(archivedTool, all, settings("repository")).id).toBe(
      "workspace",
    );
    expect(resolveGroupDefaultProject(remoteApp, all, settings("repository")).id).toBe(
      "remote-root",
    );
    expect(resolveGroupDefaultProject(archivedTool, all, settings("separate")).id).toBe("old-tool");
  });

  it("moves a new thread off a machine only once none of its providers can run it", () => {
    const local = makeProject("local", "/work/demo", { repositoryIdentity });
    const remote = makeProject("remote", "/srv/demo", {
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    });
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const opensOn = (localProvider: ServerProvider, remoteConnected = true) =>
      resolveNewThreadProject({
        project: local,
        projects: [local, remote],
        settings: settings("repository"),
        hasReadyProvider: (project) =>
          project === local
            ? projectHasReadyProvider(true, { providers: [localProvider] }, project.id)
            : projectHasReadyProvider(remoteConnected, { providers: [provider] }, project.id),
      }).id;

    const disabled = { ...provider, enabled: false };
    expect(opensOn(provider)).toBe("local");
    expect(opensOn(disabled)).toBe("remote");
    expect(opensOn(disabled, false)).toBe("local");
    // A restarted server reports this until its first check finishes.
    const unchecked = { installed: false, status: "warning", auth: { status: "unknown" } } as const;
    expect(opensOn({ ...provider, ...unchecked })).toBe("local");
    // The check finished, but found no account to run a model on. Old models stay listed.
    const model = { slug: "old", name: "Old", isCustom: false, capabilities: null };
    const checked = { ...provider, ...unchecked, installed: true, version: "1.0.0" };
    expect(opensOn(checked)).toBe("remote");
    expect(opensOn({ ...checked, models: [model] })).toBe("remote");
    expect(opensOn({ ...checked, models: [model], modelsRetained: true })).toBe("local");
  });

  it("groups UNC checkouts against git's forward-slash UNC repository root", () => {
    const uncIdentity = {
      ...repositoryIdentity,
      rootPath: "//localhost/C$/work/workspace",
    };
    const root = makeProject("workspace", "\\\\localhost\\C$\\work\\workspace", {
      repositoryIdentity: uncIdentity,
    });
    const web = makeProject("web", "\\\\LOCALHOST\\C$\\WORK\\WORKSPACE\\apps\\web", {
      repositoryIdentity: uncIdentity,
    });
    const api = makeProject("api", "\\\\localhost\\C$\\work\\workspace\\apps\\api", {
      repositoryIdentity: uncIdentity,
    });

    const groups = buildProjectGroups({
      projects: [root, web, api],
      settings: settings("repository_path"),
    });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/t3tools/t3code",
      "github.com/t3tools/t3code::apps/web",
      "github.com/t3tools/t3code::apps/api",
    ]);
    expect(isRepositoryRootProject(root)).toBe(true);
    expect(isRepositoryRootProject(web)).toBe(false);
    expect(isSubfolderOfRepositoryGroup("github.com/t3tools/t3code", web)).toBe(true);
  });

  it("does not treat other shares, sibling folders or POSIX `//` roots as UNC repository members", () => {
    const uncIdentity = { ...repositoryIdentity, rootPath: "//localhost/C$/work/workspace" };
    const cases = [
      makeProject("other-share", "\\\\localhost\\D$\\work\\workspace\\apps\\web", {
        repositoryIdentity: uncIdentity,
      }),
      makeProject("sibling-prefix", "\\\\localhost\\C$\\work\\workspace-extra\\apps\\web", {
        repositoryIdentity: uncIdentity,
      }),
      makeProject("posix-double-slash", "/work/workspace/apps/web", {
        repositoryIdentity: { ...repositoryIdentity, rootPath: "//work/workspace" },
      }),
    ];
    for (const project of cases) {
      expect(isSubfolderOfRepositoryGroup("github.com/t3tools/t3code", project)).toBe(false);
    }
  });

  it("keeps a fork apart from its upstream checkout and labels it by its own remote", () => {
    const fork = makeProject("fork", "/work/t3code-fork", {
      repositoryIdentity: {
        ...repositoryIdentity,
        origin: {
          canonicalKey: "github.com/julius/t3code-fork",
          displayName: "julius/t3code-fork",
        },
      },
    });
    const forkWorktree = makeProject("fork-2", "/work/t3code-fork-2", {
      repositoryIdentity: fork.repositoryIdentity,
    });
    const projects = [makeProject("t3code", "/work/t3code"), fork, forkWorktree];

    const groups = buildProjectGroups({ projects, settings: settings("repository") });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/t3tools/t3code",
      "github.com/julius/t3code-fork",
    ]);
    expect(groups[1]?.members.map((member) => member.project.id)).toEqual(["fork", "fork-2"]);
    expect(groups[1]?.label).toBe("julius/t3code-fork");
  });

  it("applies a physical-project override without dropping its siblings", () => {
    const first = makeProject("t3code", "/work/t3code");
    const second = makeProject("t3code-2", "/work/t3code-2");
    const third = makeProject("t3code-3", "/work/t3code-3");
    const groups = buildProjectGroups({
      projects: [first, second, third],
      settings: settings("repository", {
        [derivePhysicalProjectKey(second)]: "separate",
      }),
    });

    expect(groups).toHaveLength(2);
    expect(groups.flatMap((group) => group.members.map((member) => member.project.id))).toEqual([
      "t3code",
      "t3code-3",
      "t3code-2",
    ]);
  });

  it("dedupes stale registrations at one physical path using the freshest project", () => {
    const stale = makeProject("stale", "/work/t3code", {
      repositoryIdentity: null,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresh = makeProject("fresh", "/work/t3code/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });

    const groups = buildProjectGroups({
      projects: [stale, fresh],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members).toHaveLength(1);
    expect(groups[0]?.representative.id).toBe("fresh");
    expect(groups[0]?.memberProjectRefs).toHaveLength(2);
  });
});

describe("project pins and archives", () => {
  const at = "2026-07-02T00:00:00.000Z";
  const remote = EnvironmentId.make("remote");
  const group = (...projects: EnvironmentProject[]) =>
    buildProjectGroups({ projects, settings: settings("repository") })[0]!;

  it("keeps a project visible while its machines disagree", () => {
    const local = makeProject("local", "/work/t3code");
    const other = makeProject("remote", "/work/t3code", { environmentId: remote });
    const partial = group({ ...local, pinnedAt: at, archivedAt: at }, other);
    expect(partial).toMatchObject({ pinned: true, archived: false });
    expect(group({ ...local, archivedAt: at }, { ...other, archivedAt: at }).archived).toBe(true);
  });
});

describe("non-Git cross-device project grouping", () => {
  const remoteEnvironmentId = EnvironmentId.make("remote");

  it("normalizes standard cross-platform home prefixes and rejects empty or NUL paths", () => {
    expect(normalizeNonGitWorkspacePath("/Users/alice/Documents/notes/")).toBe("~/Documents/notes");
    expect(normalizeNonGitWorkspacePath("/users/OTHER/Documents/notes")).toBe("~/Documents/notes");
    expect(normalizeNonGitWorkspacePath("/home/alice/Documents/notes")).toBe("~/Documents/notes");
    expect(normalizeNonGitWorkspacePath("/HOME/other/Documents/notes/")).toBe("~/Documents/notes");
    expect(normalizeNonGitWorkspacePath("C:\\Users\\Alice\\Documents\\notes\\")).toBe(
      "~/documents/notes",
    );
    expect(normalizeNonGitWorkspacePath("d:/Users/Other/Documents/notes")).toBe(
      "~/documents/notes",
    );
    expect(normalizeNonGitWorkspacePath("/Users/alice")).toBe("~");
    expect(normalizeNonGitWorkspacePath("/home/alice/")).toBe("~");
    expect(normalizeNonGitWorkspacePath("C:\\Users\\alice\\")).toBe("~");
    expect(normalizeNonGitWorkspacePath("/srv/ops/wiki/")).toBe("/srv/ops/wiki");
    expect(normalizeNonGitWorkspacePath("")).toBeNull();
    expect(normalizeNonGitWorkspacePath("   ")).toBeNull();
    expect(normalizeNonGitWorkspacePath("/Users/alice/\0bad")).toBeNull();
  });

  it("derives non-repository group keys with explicit groupKey priority", () => {
    expect(
      deriveNonRepositoryGroupKey(
        { workspaceRoot: "/Users/alice/Documents/notes", projectGroupKey: "  wiki  " },
        { groupFoldersByPath: true },
      ),
    ).toBe("group:wiki");
    expect(
      deriveNonRepositoryGroupKey(
        { workspaceRoot: "/Users/alice/Documents/notes", projectGroupKey: "bad\0key" },
        { groupFoldersByPath: true },
      ),
    ).toBe("path:~/Documents/notes");
    expect(
      deriveNonRepositoryGroupKey(
        { workspaceRoot: "/Users/alice/Documents/notes", projectGroupKey: null },
        { groupFoldersByPath: false },
      ),
    ).toBeNull();
    expect(
      deriveNonRepositoryGroupKey(
        { workspaceRoot: "/Users/alice/Documents/notes", isScratch: true, projectGroupKey: "wiki" },
        { groupFoldersByPath: true },
      ),
    ).toBeNull();
  });

  it("groups matching non-Git iCloud/synced folders across environments when sidebarGroupFoldersByPath is true", () => {
    const localNotes = makeProject("notes-local", "/Users/alice/Documents/notes", {
      title: "notes",
      repositoryIdentity: null,
    });
    const remoteNotes = makeProject("notes-remote", "/Users/other/Documents/notes", {
      environmentId: remoteEnvironmentId,
      title: "notes",
      repositoryIdentity: null,
    });

    const groups = buildProjectGroups({
      projects: [localNotes, remoteNotes],
      settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
      preferredEnvironmentId: environmentId,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("path:~/Documents/notes");
    expect(groups[0]?.label).toBe("notes");
    expect(groups[0]?.representative.id).toBe("notes-local");
    expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
      "notes-local",
      "notes-remote",
    ]);
  });

  it("keeps non-Git folders separate when sidebarGroupFoldersByPath is false or global mode is separate", () => {
    const localNotes = makeProject("notes-local", "/Users/alice/Documents/notes", {
      title: "notes",
      repositoryIdentity: null,
    });
    const remoteNotes = makeProject("notes-remote", "/Users/other/Documents/notes", {
      environmentId: remoteEnvironmentId,
      title: "notes",
      repositoryIdentity: null,
    });

    const byPathDisabled = buildProjectGroups({
      projects: [localNotes, remoteNotes],
      settings: settings("repository", {}, false),
    });
    expect(byPathDisabled).toHaveLength(2);

    const globalSeparate = buildProjectGroups({
      projects: [localNotes, remoteNotes],
      settings: settings("separate", {}, true),
    });
    expect(globalSeparate).toHaveLength(2);
  });

  it("splits one environment's non-Git folder out cleanly via per-checkout separate override", () => {
    const localNotes = makeProject("notes-local", "/Users/alice/Documents/notes", {
      title: "notes",
      repositoryIdentity: null,
    });
    const remoteNotes = makeProject("notes-remote", "/Users/other/Documents/notes", {
      environmentId: remoteEnvironmentId,
      title: "notes",
      repositoryIdentity: null,
    });
    const linuxNotes = makeProject("notes-linux", "/home/alice/Documents/notes", {
      environmentId: EnvironmentId.make("linux"),
      title: "notes",
      repositoryIdentity: null,
    });

    const groups = buildProjectGroups({
      projects: [localNotes, remoteNotes, linuxNotes],
      settings: settings(
        "repository",
        { [derivePhysicalProjectKey(remoteNotes)]: "separate" },
        true,
      ),
    });

    expect(groups).toHaveLength(2);
    const grouped = groups.find((group) => group.key === "path:~/Documents/notes");
    const split = groups.find((group) => group.key === derivePhysicalProjectKey(remoteNotes));
    expect(grouped?.members.map((member) => member.project.id)).toEqual([
      "notes-local",
      "notes-linux",
    ]);
    expect(split?.members.map((member) => member.project.id)).toEqual(["notes-remote"]);
  });

  it("unifies folders with completely different paths via explicit projectGroupKey even when sidebarGroupFoldersByPath is false", () => {
    const localWiki = makeProject("wiki-local", "/Users/alice/Documents/wiki", {
      title: "wiki",
      repositoryIdentity: null,
      projectGroupKey: "wiki",
    });
    const serverWiki = makeProject("wiki-server", "/srv/ops/wiki", {
      environmentId: remoteEnvironmentId,
      title: "wiki",
      repositoryIdentity: null,
      projectGroupKey: "wiki",
    });

    const groups = buildProjectGroups({
      projects: [localWiki, serverWiki],
      settings: settings("repository", {}, false),
      preferredEnvironmentId: environmentId,
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("group:wiki");
    expect(groups[0]?.label).toBe("wiki");
    expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
      "wiki-local",
      "wiki-server",
    ]);

    const renamedLocal = { ...localWiki, title: "Ops Wiki", hasCustomTitle: true };
    expect(
      resolveProjectDisplayTitle(
        serverWiki,
        [renamedLocal, serverWiki],
        settings("repository", {}, false),
      ),
    ).toBe("Ops Wiki");
  });

  it("preserves projectGroupKey from physical siblings when the freshest registration lacks it", () => {
    const olderWithKey = makeProject("old-wiki", "/srv/ops/wiki", {
      title: "wiki",
      repositoryIdentity: null,
      projectGroupKey: "wiki",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresherWithoutKey = makeProject("new-wiki", "/srv/ops/wiki/", {
      title: "wiki",
      repositoryIdentity: null,
      projectGroupKey: null,
      updatedAt: "2026-07-02T00:00:00.000Z",
    });
    const localWiki = makeProject("local-wiki", "/Users/alice/Documents/wiki", {
      title: "wiki",
      repositoryIdentity: null,
      projectGroupKey: "wiki",
    });

    const groups = buildProjectGroups({
      projects: [olderWithKey, fresherWithoutKey, localWiki],
      settings: settings("repository", {}, false),
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe("group:wiki");
    expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
      "new-wiki",
      "local-wiki",
    ]);
    expect(groups[0]?.memberProjectRefs).toHaveLength(3);
  });

  it("ensures repositoryIdentity takes precedence over projectGroupKey and path:", () => {
    const gitRepo = makeProject("git-repo", "/Users/alice/Documents/notes", {
      repositoryIdentity,
      projectGroupKey: "notes",
    });
    const nonGitSamePathAndKey = makeProject("non-git", "/Users/other/Documents/notes", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: null,
      projectGroupKey: "notes",
    });

    const groupedSettings = settings("repository", {}, true);
    expect(deriveLogicalProjectKeyFromSettings(gitRepo, groupedSettings)).toBe(
      repositoryIdentity.canonicalKey,
    );
    expect(deriveLogicalProjectKeyFromSettings(nonGitSamePathAndKey, groupedSettings)).toBe(
      "group:notes",
    );

    const groups = buildProjectGroups({
      projects: [gitRepo, nonGitSamePathAndKey],
      settings: groupedSettings,
    });
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.key)).toEqual([
      repositoryIdentity.canonicalKey,
      "group:notes",
    ]);
  });

  it("never merges isScratch projects via path: or group: when groupScratchProjects is false", () => {
    const localScratch = makeProject("scratch-local", "/Users/alice/.t3/scratch", {
      title: "No project",
      isScratch: true,
      repositoryIdentity: null,
      projectGroupKey: "scratch-sync",
    });
    const remoteScratch = makeProject("scratch-remote", "/Users/other/.t3/scratch", {
      environmentId: remoteEnvironmentId,
      title: "No project",
      isScratch: true,
      repositoryIdentity: null,
      projectGroupKey: "scratch-sync",
    });

    const groups = buildProjectGroups({
      projects: [localScratch, remoteScratch],
      groupScratchProjects: false,
      settings: settings("repository", {}, true),
    });

    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.key)).toEqual([
      derivePhysicalProjectKey(localScratch),
      derivePhysicalProjectKey(remoteScratch),
    ]);
  });
});
