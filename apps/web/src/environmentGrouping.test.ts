import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import {
  buildPhysicalToLogicalProjectKeyMap,
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  filterSidebarProjectScopeKeysByEnvironment,
  resolveSidebarProjectScope,
} from "./sidebarProjectGrouping";
import type { Project } from "./types";

const primaryEnvironmentId = EnvironmentId.make("env-primary");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared-repo.git",
  },
};
const defaultGroupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.make("project-1"),
    environmentId: primaryEnvironmentId,
    title: "shared-repo",
    workspaceRoot: "/tmp/shared-repo",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("environment grouping", () => {
  it("reuses a grouping index only for the same project snapshot and grouping inputs", () => {
    const projects = [
      makeProject({ repositoryIdentity }),
      makeProject({ repositoryIdentity, environmentId: remoteEnvironmentId }),
    ];
    const input = { projects, settings: defaultGroupingSettings, primaryEnvironmentId };
    const initial = buildPhysicalToLogicalProjectKeyMap(input);
    expect(new Set(initial.values()).size).toBe(1);
    expect(buildPhysicalToLogicalProjectKeyMap({ ...input, settings: { ...input.settings } })).toBe(
      initial,
    );
    const split = buildPhysicalToLogicalProjectKeyMap({
      ...input,
      settings: { ...input.settings, sidebarProjectGroupingMode: "separate" },
    });
    expect(new Set(split.values()).size).toBe(2);
    expect(
      buildPhysicalToLogicalProjectKeyMap({ ...input, projects: projects.slice(0, 1) }).size,
    ).toBe(1);
    const current = buildPhysicalToLogicalProjectKeyMap(input);
    const differentOptions = {
      ...input,
      settings: { ...input.settings, sidebarProjectGroupingOverrides: {} },
    };
    const changed = buildPhysicalToLogicalProjectKeyMap(differentOptions);
    expect(changed).not.toBe(current);
    expect(
      buildPhysicalToLogicalProjectKeyMap({ ...differentOptions, primaryEnvironmentId: null }),
    ).not.toBe(changed);
  });

  it("keeps the project when switching hosts through an empty selection", () => {
    const input = {
      projects: [
        makeProject({ repositoryIdentity }),
        makeProject({ environmentId: remoteEnvironmentId, repositoryIdentity }),
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    };
    const environmentIds = [primaryEnvironmentId, remoteEnvironmentId];
    const groups = buildSidebarProjectSnapshots({
      ...input,
      excludedEnvironmentIds: new Set([remoteEnvironmentId]),
    });
    const keys = [groups[0]!.projectKey];
    const change = { groups, keys, environmentIds, settings: defaultGroupingSettings };
    expect(
      filterSidebarProjectScopeKeysByEnvironment({
        ...change,
        excludedEnvironmentIds: new Set([primaryEnvironmentId]),
      }),
    ).toEqual([]);
    const empty = new Set(environmentIds);
    const saved = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      excludedEnvironmentIds: empty,
    });
    expect(saved).toEqual(keys);
    const hidden = buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: empty });
    const remoteOnly = new Set([primaryEnvironmentId]);
    const restored = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      groups: hidden,
      keys: saved,
      excludedEnvironmentIds: remoteOnly,
    });
    const scope = resolveSidebarProjectScope({
      groups: buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: remoteOnly }),
      keys: restored,
    });
    expect(scope.projectScopeKeys).toEqual(keys);
    expect(scope.scopedProjectKeys).toEqual(new Set(["env-remote:project-1"]));
  });

  it("dedupes stale project rows before logical grouping", () => {
    const staleWithoutRepositoryIdentity = makeProject({
      id: ProjectId.make("project-stale"),
      repositoryIdentity: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const canonical = makeProject({
      id: ProjectId.make("project-canonical"),
      repositoryIdentity,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [staleWithoutRepositoryIdentity, canonical, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.projectKey).toBe(repositoryIdentity.canonicalKey);
    expect(snapshots[0]?.memberProjects.map((project) => project.id)).toEqual([
      canonical.id,
      remote.id,
    ]);
    expect(snapshots[0]?.memberProjectRefs).toEqual([
      {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
      { environmentId: primaryEnvironmentId, projectId: canonical.id },
      { environmentId: remoteEnvironmentId, projectId: remote.id },
    ]);

    const [pickerEntry] = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
    });
    expect(pickerEntry?.isPreferred).toBe(true);
    expect(pickerEntry?.targetProject.id).toBe(canonical.id);
  });

  it("keeps the current environment when available and falls back otherwise", () => {
    const currentPrimary = makeProject({ repositoryIdentity });
    const currentRemote = makeProject({
      id: ProjectId.make("current-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const destinationRepositoryIdentity = {
      canonicalKey: "github.com/example/destination",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/destination.git",
      },
    };
    const destinationPrimary = makeProject({
      id: ProjectId.make("destination-primary"),
      title: "destination",
      workspaceRoot: "/tmp/destination",
      repositoryIdentity: destinationRepositoryIdentity,
    });
    const destinationRemoteIdentity = {
      ...destinationRepositoryIdentity,
      rootPath: "/remote/destination",
    };
    const destinationRemoteSubfolder = makeProject({
      id: ProjectId.make("destination-remote-subfolder"),
      environmentId: remoteEnvironmentId,
      title: "destination-app",
      workspaceRoot: "/remote/destination/app",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const destinationRemote = makeProject({
      id: ProjectId.make("destination-remote"),
      environmentId: remoteEnvironmentId,
      title: "destination",
      workspaceRoot: "/remote/destination",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const fallbackPrimary = makeProject({
      id: ProjectId.make("fallback-primary"),
      title: "fallback",
      workspaceRoot: "/tmp/fallback",
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [
        currentPrimary,
        currentRemote,
        destinationPrimary,
        destinationRemoteSubfolder,
        destinationRemote,
        fallbackPrimary,
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const entries = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: currentRemote.id,
      },
    });
    const destination = entries.find(
      (entry) => entry.group.projectKey === destinationRepositoryIdentity.canonicalKey,
    );
    const fallback = entries.find((entry) => entry.group.displayName === "fallback");

    expect(destination?.targetProject).toMatchObject({
      environmentId: remoteEnvironmentId,
      id: destinationRemote.id,
    });
    expect(fallback?.targetProject).toMatchObject({
      environmentId: primaryEnvironmentId,
      id: fallbackPrimary.id,
    });
  });

  it("groups non-Git iCloud-synced folders across environments by normalized path", () => {
    const localNotes = makeProject({
      id: ProjectId.make("notes-local"),
      title: "notes",
      workspaceRoot: "/Users/alice/Documents/notes",
      repositoryIdentity: null,
    });
    const remoteNotes = makeProject({
      id: ProjectId.make("notes-remote"),
      environmentId: remoteEnvironmentId,
      title: "notes",
      workspaceRoot: "/Users/bob/Documents/notes",
      repositoryIdentity: null,
    });
    const localWiki = makeProject({
      id: ProjectId.make("wiki-local"),
      title: "wiki",
      workspaceRoot: "/Users/alice/Documents/wiki",
      repositoryIdentity: null,
    });
    const remoteWiki = makeProject({
      id: ProjectId.make("wiki-remote"),
      environmentId: remoteEnvironmentId,
      title: "wiki",
      workspaceRoot: "/Users/bob/Documents/wiki",
      repositoryIdentity: null,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [localNotes, remoteNotes, localWiki, remoteWiki],
      settings: { ...defaultGroupingSettings, sidebarGroupFoldersByPath: true },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "Remote Host" : "Local Host",
    });

    expect(snapshots).toHaveLength(2);
    const notesGroup = snapshots.find((group) => group.projectKey === "path:~/Documents/notes");
    const wikiGroup = snapshots.find((group) => group.projectKey === "path:~/Documents/wiki");

    expect(notesGroup).toMatchObject({
      projectKey: "path:~/Documents/notes",
      displayName: "notes",
      groupedProjectCount: 2,
      environmentPresence: "mixed",
      remoteEnvironmentLabels: ["Remote Host"],
    });
    expect(notesGroup?.memberProjects.map((project) => project.id)).toEqual([
      localNotes.id,
      remoteNotes.id,
    ]);

    expect(wikiGroup).toMatchObject({
      projectKey: "path:~/Documents/wiki",
      displayName: "wiki",
      groupedProjectCount: 2,
      environmentPresence: "mixed",
      remoteEnvironmentLabels: ["Remote Host"],
    });
    expect(wikiGroup?.memberProjects.map((project) => project.id)).toEqual([
      localWiki.id,
      remoteWiki.id,
    ]);

    const pickerEntriesForRemoteNotes = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: remoteNotes.id,
      },
    });
    expect(pickerEntriesForRemoteNotes[0]).toMatchObject({
      isPreferred: true,
      group: { projectKey: "path:~/Documents/notes" },
      targetProject: { environmentId: remoteEnvironmentId, id: remoteNotes.id },
    });
    expect(pickerEntriesForRemoteNotes[1]).toMatchObject({
      isPreferred: false,
      group: { projectKey: "path:~/Documents/wiki" },
      targetProject: { environmentId: remoteEnvironmentId, id: remoteWiki.id },
    });

    const pickerEntriesForLocalWiki = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: localWiki.id,
      },
    });
    expect(pickerEntriesForLocalWiki[0]).toMatchObject({
      isPreferred: true,
      group: { projectKey: "path:~/Documents/wiki" },
      targetProject: { environmentId: primaryEnvironmentId, id: localWiki.id },
    });
    expect(pickerEntriesForLocalWiki[1]).toMatchObject({
      isPreferred: false,
      group: { projectKey: "path:~/Documents/notes" },
      targetProject: { environmentId: primaryEnvironmentId, id: localNotes.id },
    });
  });

  it("separates non-Git folders when sidebarGroupFoldersByPath is false while explicit projectGroupKey still groups them", () => {
    const localNotes = makeProject({
      id: ProjectId.make("notes-local"),
      title: "notes",
      workspaceRoot: "/Users/alice/Documents/notes",
      repositoryIdentity: null,
    });
    const remoteNotes = makeProject({
      id: ProjectId.make("notes-remote"),
      environmentId: remoteEnvironmentId,
      title: "notes",
      workspaceRoot: "/Users/bob/Documents/notes",
      repositoryIdentity: null,
    });
    const localLinked = makeProject({
      id: ProjectId.make("linked-local"),
      title: "ops",
      workspaceRoot: "/Users/alice/notes/ops",
      repositoryIdentity: null,
      projectGroupKey: "ops-shared",
    });
    const remoteLinked = makeProject({
      id: ProjectId.make("linked-remote"),
      environmentId: remoteEnvironmentId,
      title: "ops",
      workspaceRoot: "/srv/ops/shared-folder",
      repositoryIdentity: null,
      projectGroupKey: "ops-shared",
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [localNotes, remoteNotes, localLinked, remoteLinked],
      settings: { ...defaultGroupingSettings, sidebarGroupFoldersByPath: false },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "Remote Host" : "Local Host",
    });

    expect(snapshots).toHaveLength(3);
    expect(snapshots.find((group) => group.id === localNotes.id)).toMatchObject({
      groupedProjectCount: 1,
      environmentPresence: "local-only",
    });
    expect(snapshots.find((group) => group.id === remoteNotes.id)).toMatchObject({
      groupedProjectCount: 1,
      environmentPresence: "remote-only",
    });
    const linkedGroup = snapshots.find((group) => group.projectKey === "group:ops-shared");
    expect(linkedGroup).toMatchObject({
      projectKey: "group:ops-shared",
      groupedProjectCount: 2,
      environmentPresence: "mixed",
    });
    expect(linkedGroup?.memberProjects.map((project) => project.id)).toEqual([
      localLinked.id,
      remoteLinked.id,
    ]);
  });

  it("allows per-checkout separate override on non-Git multi-machine groups", () => {
    const localNotes = makeProject({
      id: ProjectId.make("notes-local"),
      title: "notes",
      workspaceRoot: "/Users/alice/Documents/notes",
      repositoryIdentity: null,
    });
    const remoteNotes = makeProject({
      id: ProjectId.make("notes-remote"),
      environmentId: remoteEnvironmentId,
      title: "notes",
      workspaceRoot: "/Users/bob/Documents/notes",
      repositoryIdentity: null,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [localNotes, remoteNotes],
      settings: {
        sidebarProjectGroupingMode: "repository",
        sidebarProjectGroupingOverrides: {
          [derivePhysicalProjectKey(remoteNotes)]: "separate",
        },
        sidebarGroupFoldersByPath: true,
      },
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "Remote Host" : "Local Host",
    });

    expect(snapshots).toHaveLength(2);
    expect(snapshots.map((group) => group.groupedProjectCount)).toEqual([1, 1]);
  });
});
