// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Tests hit a local mock HTTP server and test macOS ditto swapping.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import {
  installDebPackage,
  makeAiHubSelfUpdater,
  parseGitHubReleasesAtom,
  parseSimpleUpdateYaml,
  pickLatestGitHubRelease,
  readLinuxPackageType,
  resolveMacAppBundlePath,
  runDittoExtract,
  type GitHubReleaseRecord,
} from "./AiHubSelfUpdater.ts";
import {
  ElectronUpdaterCheckForUpdatesError,
  ElectronUpdaterDownloadUpdateError,
  ElectronUpdaterQuitAndInstallError,
} from "./ElectronUpdater.ts";

const TEST_ERROR_FACTORIES = {
  makeCheckError: (channel: string | null, cause: unknown) =>
    new ElectronUpdaterCheckForUpdatesError({ channel, cause }),
  makeDownloadError: (channel: string | null, cause: unknown) =>
    new ElectronUpdaterDownloadUpdateError({ channel, cause }),
  makeQuitError: ({
    channel,
    isSilent,
    isForceRunAfter,
    cause,
  }: {
    readonly channel: string | null;
    readonly isSilent: boolean;
    readonly isForceRunAfter: boolean;
    readonly cause: unknown;
  }) =>
    new ElectronUpdaterQuitAndInstallError({
      channel,
      isSilent,
      isForceRunAfter,
      cause,
    }),
};

function acquireTempDir(prefix: string): Effect.Effect<string, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix))),
    (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
}

function acquireHttpServer(
  handler: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void,
): Effect.Effect<string, never, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeHttp.createServer(handler);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        throw new Error("Expected numeric listening port.");
      }
      return { server, baseUrl: `http://127.0.0.1:${address.port}` };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ baseUrl }) => baseUrl));
}

async function createFakeAppBundle(
  parentDir: string,
  bundleName: string,
  version: string,
): Promise<string> {
  const appPath = NodePath.join(parentDir, bundleName);
  const contentsPath = NodePath.join(appPath, "Contents");
  await NodeFSP.mkdir(NodePath.join(contentsPath, "MacOS"), { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(contentsPath, "Info.plist"),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
</dict>
</plist>\n`,
    "utf-8",
  );
  await NodeFSP.writeFile(NodePath.join(contentsPath, "MacOS", "AiHub-T3"), "#!/bin/sh\n", {
    mode: 0o755,
  });
  return appPath;
}

describe("AiHubSelfUpdater helpers", () => {
  it("parses app-update.yml and multi-arch latest-mac.yml", () => {
    const appUpdate = parseSimpleUpdateYaml(`
provider: github
owner: RyderSoul
repo: AiHub-T3
releaseType: release
`);
    assert.equal(appUpdate.provider, "github");
    assert.equal(appUpdate.owner, "RyderSoul");
    assert.equal(appUpdate.repo, "AiHub-T3");

    const latestMac = parseSimpleUpdateYaml(`
version: 0.1.14-aihub.1
files:
  - url: AiHub-T3-0.1.14-aihub.1-arm64.zip
    sha512: abc123==
    size: 1024
  - url: AiHub-T3-0.1.14-aihub.1-x64.zip
    sha512: def456==
    size: 2048
path: AiHub-T3-0.1.14-aihub.1-arm64.zip
sha512: abc123==
releaseDate: '2026-12-01T08:00:00.000Z'
`);
    assert.equal(latestMac.version, "0.1.14-aihub.1");
    assert.equal(latestMac.releaseDate, "2026-12-01T08:00:00.000Z");
    assert.deepEqual(latestMac.files, [
      { url: "AiHub-T3-0.1.14-aihub.1-arm64.zip", sha512: "abc123==" },
      { url: "AiHub-T3-0.1.14-aihub.1-x64.zip", sha512: "def456==" },
    ]);
  });

  it("picks newer GitHub releases across aihub versions and skips drafts or wrong channels", () => {
    const releases: ReadonlyArray<GitHubReleaseRecord> = [
      {
        tag_name: "v0.1.14-aihub.3",
        draft: true,
        prerelease: false,
        assets: [
          {
            name: "AiHub-T3-0.1.14-aihub.3-arm64.zip",
            browser_download_url: "https://example.invalid/draft.zip",
          },
        ],
      },
      {
        tag_name: "v0.1.14-nightly.20261201.1",
        draft: false,
        prerelease: true,
        assets: [
          {
            name: "AiHub-T3-0.1.14-nightly.20261201.1-arm64.zip",
            browser_download_url: "https://example.invalid/nightly.zip",
          },
        ],
      },
      {
        tag_name: "v0.1.14-aihub.2",
        name: "AiHub-T3 v0.1.14-aihub.2",
        body: "- Fix header jitter",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "AiHub-T3-0.1.14-aihub.2-x64.zip",
            browser_download_url: "https://example.invalid/v2-x64.zip",
          },
          {
            name: "AiHub-T3-0.1.14-aihub.2-arm64.zip",
            browser_download_url: "https://example.invalid/v2-arm64.zip",
          },
        ],
      },
      {
        tag_name: "v0.1.14-aihub.1",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "AiHub-T3-0.1.14-aihub.1-arm64.zip",
            browser_download_url: "https://example.invalid/v1-arm64.zip",
          },
        ],
      },
    ];

    const fromBase = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.13",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "arm64",
    });
    assert.equal(fromBase?.version, "0.1.14-aihub.2");
    assert.equal(
      fromBase?.assets.zipAsset.browser_download_url,
      "https://example.invalid/v2-arm64.zip",
    );

    const fromAihub1 = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.14-aihub.1",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "arm64",
    });
    assert.equal(fromAihub1?.version, "0.1.14-aihub.2");

    const upToDate = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.14-aihub.2",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "arm64",
    });
    assert.isNull(upToDate);

    const allowDowngradePick = pickLatestGitHubRelease(releases, {
      currentVersion: "0.2.0",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: true,
      targetArch: "x64",
    });
    assert.equal(allowDowngradePick?.version, "0.1.14-aihub.2");
    assert.equal(
      allowDowngradePick?.assets.zipAsset.browser_download_url,
      "https://example.invalid/v2-x64.zip",
    );
  });

  it("resolves outermost macOS .app bundle paths and ignores non-bundle executables", () => {
    assert.equal(
      resolveMacAppBundlePath("/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3"),
      "/Applications/AiHub-T3.app",
    );
    assert.equal(
      resolveMacAppBundlePath(
        "/Applications/AiHub-T3.app/Contents/Frameworks/AiHub-T3 Helper.app/Contents/MacOS/AiHub-T3 Helper",
      ),
      "/Applications/AiHub-T3.app",
    );
    assert.isNull(resolveMacAppBundlePath("/Users/ryder/project/node_modules/.bin/electron"));
  });
});

describe("AiHubSelfUpdater check & download", () => {
  it.live("checks GitHub releases, downloads zip, and verifies SHA-256 checksum", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* acquireTempDir("aihub-updater-ok-");
        const archiveBytes = Buffer.from("PK\x03\x04mock-zip-payload-v2");
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const appUpdateYmlPath = NodePath.join(tempDir, "app-update.yml");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            appUpdateYmlPath,
            "provider: github\nowner: RyderSoul\nrepo: AiHub-T3\n",
            "utf-8",
          ),
        );

        const baseUrl = yield* acquireHttpServer((req, res) => {
          if (req.url === "/repos/RyderSoul/AiHub-T3/releases?per_page=20") {
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify([
                {
                  tag_name: "v0.1.14-aihub.1",
                  name: "AiHub-T3 v0.1.14-aihub.1",
                  body: "- Fixed bottom jitter",
                  draft: false,
                  prerelease: false,
                  published_at: "2026-12-01T08:00:00.000Z",
                  assets: [
                    {
                      name: "AiHub-T3-0.1.14-aihub.1-arm64.zip",
                      browser_download_url: "https://api.github.com/assets/release.zip",
                    },
                    {
                      name: "SHA256SUMS",
                      browser_download_url: "https://api.github.com/assets/SHA256SUMS",
                    },
                  ],
                },
              ]),
            );
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.end(`${sha256}  AiHub-T3-0.1.14-aihub.1-arm64.zip\n`);
            return;
          }
          if (req.url === "/assets/release.zip") {
            res.setHeader("content-length", String(archiveBytes.byteLength));
            res.end(archiveBytes);
            return;
          }
          res.statusCode = 404;
          res.end("not found");
        });

        const updater = makeAiHubSelfUpdater({
          currentVersion: "0.1.13",
          platform: "darwin",
          processArch: "arm64",
          runningUnderArm64Translation: false,
          execPath: "/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3",
          appUpdateYmlPath,
          updatesDir: NodePath.join(tempDir, "updates"),
          fetch: (input, init) => {
            const rewritten = input
              .replace("https://api.github.com", baseUrl)
              .replace("https://github.com", baseUrl);
            return globalThis.fetch(rewritten, init);
          },
          extractZip: async () => undefined,
          spawnHelper: () => undefined,
          exitApp: () => undefined,
          errors: TEST_ERROR_FACTORIES,
        });

        const events: Array<string> = [];
        let downloadedFile = "";
        yield* updater.on("checking-for-update", () => events.push("checking"));
        yield* updater.on("update-available", (info: unknown) =>
          events.push(`available:${(info as { version: string }).version}`),
        );
        yield* updater.on("download-progress", (p: unknown) =>
          events.push(`progress:${(p as { percent: number }).percent}`),
        );
        yield* updater.on("update-downloaded", (info: unknown) => {
          const typed = info as { version: string; downloadedFile: string };
          downloadedFile = typed.downloadedFile;
          events.push(`downloaded:${typed.version}`);
        });

        yield* updater.checkForUpdates(false);
        yield* updater.downloadUpdate;

        assert.include(events, "checking");
        assert.include(events, "available:0.1.14-aihub.1");
        assert.include(events, "progress:100");
        assert.include(events, "downloaded:0.1.14-aihub.1");
        const saved = yield* Effect.promise(() => NodeFSP.readFile(downloadedFile));
        assert.equal(saved.toString("utf8"), archiveBytes.toString("utf8"));
      }),
    ),
  );

  it.live("rejects corrupted downloads on SHA-256 mismatch and removes partial temp files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* acquireTempDir("aihub-updater-bad-");
        const archiveBytes = Buffer.from("corrupted-zip-data");
        const wrongSha256 = "0".repeat(64);
        const appUpdateYmlPath = NodePath.join(tempDir, "app-update.yml");
        const updatesDir = NodePath.join(tempDir, "updates");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            appUpdateYmlPath,
            "provider: github\nowner: RyderSoul\nrepo: AiHub-T3\n",
            "utf-8",
          ),
        );

        const baseUrl = yield* acquireHttpServer((req, res) => {
          if (req.url === "/repos/RyderSoul/AiHub-T3/releases?per_page=20") {
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify([
                {
                  tag_name: "v0.1.14-aihub.1",
                  draft: false,
                  prerelease: false,
                  assets: [
                    {
                      name: "AiHub-T3-0.1.14-aihub.1-arm64.zip",
                      browser_download_url: "https://api.github.com/assets/release.zip",
                    },
                    {
                      name: "SHA256SUMS",
                      browser_download_url: "https://api.github.com/assets/SHA256SUMS",
                    },
                  ],
                },
              ]),
            );
            return;
          }
          if (req.url === "/assets/SHA256SUMS") {
            res.end(`${wrongSha256}  AiHub-T3-0.1.14-aihub.1-arm64.zip\n`);
            return;
          }
          if (req.url === "/assets/release.zip") {
            res.end(archiveBytes);
            return;
          }
          res.statusCode = 404;
          res.end();
        });

        const updater = makeAiHubSelfUpdater({
          currentVersion: "0.1.13",
          platform: "darwin",
          processArch: "arm64",
          runningUnderArm64Translation: false,
          execPath: "/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3",
          appUpdateYmlPath,
          updatesDir,
          fetch: (input, init) => {
            const rewritten = input
              .replace("https://api.github.com", baseUrl)
              .replace("https://github.com", baseUrl);
            return globalThis.fetch(rewritten, init);
          },
          extractZip: async () => undefined,
          spawnHelper: () => undefined,
          exitApp: () => undefined,
          errors: TEST_ERROR_FACTORIES,
        });

        yield* updater.checkForUpdates(false);
        const failure = yield* Effect.flip(updater.downloadUpdate);

        assert.equal(failure._tag, "ElectronUpdaterDownloadUpdateError");
        const files = yield* Effect.promise(() =>
          NodeFSP.readdir(NodePath.join(updatesDir, "0.1.14-aihub.1")),
        );
        assert.deepEqual(files, []);
      }),
    ),
  );

  it.live("supports generic latest-mac.yml feeds with SHA-512 verification", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* acquireTempDir("aihub-updater-generic-");
        const archiveBytes = Buffer.from("generic-feed-zip-payload");
        const sha512 = NodeCrypto.createHash("sha512").update(archiveBytes).digest("base64");

        const baseUrl = yield* acquireHttpServer((req, res) => {
          if (req.url === "/latest-mac.yml") {
            res.end(`version: 0.1.14-aihub.2
files:
  - url: AiHub-T3-0.1.14-aihub.2-arm64.zip
    sha512: ${sha512}
path: AiHub-T3-0.1.14-aihub.2-arm64.zip
sha512: ${sha512}
`);
            return;
          }
          if (req.url === "/AiHub-T3-0.1.14-aihub.2-arm64.zip") {
            res.end(archiveBytes);
            return;
          }
          res.statusCode = 404;
          res.end();
        });

        const updater = makeAiHubSelfUpdater({
          currentVersion: "0.1.14-aihub.1",
          platform: "darwin",
          processArch: "arm64",
          runningUnderArm64Translation: false,
          execPath: "/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3",
          appUpdateYmlPath: NodePath.join(tempDir, "missing-app-update.yml"),
          updatesDir: NodePath.join(tempDir, "updates"),
          fetch: globalThis.fetch,
          extractZip: async () => undefined,
          spawnHelper: () => undefined,
          exitApp: () => undefined,
          errors: TEST_ERROR_FACTORIES,
        });

        let capturedVersion = "";
        yield* updater.on("update-downloaded", (info: unknown) => {
          capturedVersion = (info as { version: string }).version;
        });
        yield* updater.setFeedURL({ provider: "generic", url: baseUrl });
        yield* updater.checkForUpdates(false);
        yield* updater.downloadUpdate;

        assert.equal(capturedVersion, "0.1.14-aihub.2");
      }),
    ),
  );

  it("parses GitHub releases Atom entries and skips non-semver tags", () => {
    const entries = parseGitHubReleasesAtom(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <updated>2026-12-03T03:54:28Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/RyderSoul/AiHub-T3/releases/tag/v0.1.14-aihub.5"/>
    <title>AiHub-T3 v0.1.14-aihub.5</title>
    <content type="html">&lt;p&gt;Full &amp;amp; Notes&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/RyderSoul/AiHub-T3/releases/tag/not-a-version"/>
    <title>Invalid</title>
  </entry>
</feed>`);

    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.tagName, "v0.1.14-aihub.5");
    assert.equal(entries[0]?.version, "0.1.14-aihub.5");
    assert.equal(entries[0]?.title, "AiHub-T3 v0.1.14-aihub.5");
    assert.equal(entries[0]?.updatedAt, "2026-12-03T03:54:28Z");
    assert.equal(entries[0]?.contentHtml, "<p>Full &amp; Notes</p>");
  });

  it.live("checks GitHub latest-mac.yml directly without hitting rate-limited api.github.com", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* acquireTempDir("aihub-updater-gh-web-");
        const archiveBytes = Buffer.from("github-web-feed-zip-payload");
        const sha256 = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
        const sha512 = NodeCrypto.createHash("sha512").update(archiveBytes).digest("base64");
        const appUpdateYmlPath = NodePath.join(tempDir, "app-update.yml");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            appUpdateYmlPath,
            "provider: github\nowner: RyderSoul\nrepo: AiHub-T3\n",
            "utf-8",
          ),
        );

        let apiRequests = 0;
        const baseUrl = yield* acquireHttpServer((req, res) => {
          if (req.url === "/RyderSoul/AiHub-T3/releases/latest/download/latest-mac.yml") {
            res.end(`version: 0.1.14-aihub.5
files:
  - url: AiHub-T3-0.1.14-aihub.5-arm64.zip
    sha512: ${sha512}
path: AiHub-T3-0.1.14-aihub.5-arm64.zip
sha512: ${sha512}
releaseDate: '2026-12-03T03:53:58.676Z'
`);
            return;
          }
          if (req.url === "/RyderSoul/AiHub-T3/releases.atom") {
            res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <updated>2026-12-03T03:54:28Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/RyderSoul/AiHub-T3/releases/tag/v0.1.14-aihub.5"/>
    <title>AiHub-T3 v0.1.14-aihub.5</title>
    <content type="html">&lt;p&gt;Merged upstream updates&lt;/p&gt;</content>
  </entry>
</feed>`);
            return;
          }
          if (req.url === "/RyderSoul/AiHub-T3/releases/download/v0.1.14-aihub.5/SHA256SUMS") {
            res.end(`${sha256}  AiHub-T3-0.1.14-aihub.5-arm64.zip\n`);
            return;
          }
          if (
            req.url ===
            "/RyderSoul/AiHub-T3/releases/download/v0.1.14-aihub.5/AiHub-T3-0.1.14-aihub.5-arm64.zip"
          ) {
            res.setHeader("content-length", String(archiveBytes.byteLength));
            res.end(archiveBytes);
            return;
          }
          if (req.url?.startsWith("/repos/")) {
            apiRequests += 1;
            res.statusCode = 403;
            res.end('{"message":"API rate limit exceeded"}');
            return;
          }
          res.statusCode = 404;
          res.end();
        });

        const updater = makeAiHubSelfUpdater({
          currentVersion: "0.1.14-aihub.4",
          platform: "darwin",
          processArch: "arm64",
          runningUnderArm64Translation: false,
          execPath: "/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3",
          appUpdateYmlPath,
          updatesDir: NodePath.join(tempDir, "updates"),
          fetch: (input, init) => {
            const rewritten = input
              .replace("https://api.github.com", baseUrl)
              .replace("https://github.com", baseUrl);
            return globalThis.fetch(rewritten, init);
          },
          extractZip: async () => undefined,
          spawnHelper: () => undefined,
          exitApp: () => undefined,
          errors: TEST_ERROR_FACTORIES,
        });

        let availableVersion = "";
        let downloadedVersion = "";
        yield* updater.on("update-available", (info: unknown) => {
          availableVersion = (info as { version: string }).version;
        });
        yield* updater.on("update-downloaded", (info: unknown) => {
          downloadedVersion = (info as { version: string }).version;
        });

        yield* updater.checkForUpdates(false);
        yield* updater.downloadUpdate;

        assert.equal(apiRequests, 0);
        assert.equal(availableVersion, "0.1.14-aihub.5");
        assert.equal(downloadedVersion, "0.1.14-aihub.5");
      }),
    ),
  );

  it.live(
    "emits update-not-available from GitHub latest-mac.yml without calling api.github.com",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* acquireTempDir("aihub-updater-gh-uptodate-");
          const appUpdateYmlPath = NodePath.join(tempDir, "app-update.yml");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              appUpdateYmlPath,
              "provider: github\nowner: RyderSoul\nrepo: AiHub-T3\n",
              "utf-8",
            ),
          );

          let apiRequests = 0;
          const baseUrl = yield* acquireHttpServer((req, res) => {
            if (req.url === "/RyderSoul/AiHub-T3/releases/latest/download/latest-mac.yml") {
              res.end(
                "version: 0.1.14-aihub.5\npath: AiHub-T3-0.1.14-aihub.5-arm64.zip\nsha512: abc\n",
              );
              return;
            }
            if (req.url?.startsWith("/repos/")) {
              apiRequests += 1;
              res.statusCode = 403;
              res.end();
              return;
            }
            res.statusCode = 404;
            res.end();
          });

          const updater = makeAiHubSelfUpdater({
            currentVersion: "0.1.14-aihub.5",
            platform: "darwin",
            processArch: "arm64",
            runningUnderArm64Translation: false,
            execPath: "/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3",
            appUpdateYmlPath,
            updatesDir: NodePath.join(tempDir, "updates"),
            fetch: (input, init) =>
              globalThis.fetch(
                input
                  .replace("https://api.github.com", baseUrl)
                  .replace("https://github.com", baseUrl),
                init,
              ),
            extractZip: async () => undefined,
            spawnHelper: () => undefined,
            exitApp: () => undefined,
            errors: TEST_ERROR_FACTORIES,
          });

          let notAvailableCount = 0;
          yield* updater.on("update-not-available", () => {
            notAvailableCount += 1;
          });

          yield* updater.checkForUpdates(false);

          assert.equal(apiRequests, 0);
          assert.equal(notAvailableCount, 1);
        }),
      ),
  );

  it.live("resolves nightly GitHub releases via releases.atom without calling api.github.com", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* acquireTempDir("aihub-updater-gh-nightly-");
        const appUpdateYmlPath = NodePath.join(tempDir, "app-update.yml");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            appUpdateYmlPath,
            "provider: github\nowner: RyderSoul\nrepo: AiHub-T3\n",
            "utf-8",
          ),
        );

        let apiRequests = 0;
        const baseUrl = yield* acquireHttpServer((req, res) => {
          if (req.url === "/RyderSoul/AiHub-T3/releases.atom") {
            res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/RyderSoul/AiHub-T3/releases/tag/v0.1.14-nightly.20261203.100"/>
    <title>tag without release assets</title>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/RyderSoul/AiHub-T3/releases/tag/v0.1.14-nightly.20261202.90"/>
    <title>Nightly 90</title>
  </entry>
</feed>`);
            return;
          }
          if (
            req.url ===
            "/RyderSoul/AiHub-T3/releases/download/v0.1.14-nightly.20261202.90/nightly-mac.yml"
          ) {
            res.end(
              "version: 0.1.14-nightly.20261202.90\npath: AiHub-T3-0.1.14-nightly.20261202.90-arm64.zip\n",
            );
            return;
          }
          if (req.url?.startsWith("/repos/")) {
            apiRequests += 1;
            res.statusCode = 403;
            res.end();
            return;
          }
          res.statusCode = 404;
          res.end();
        });

        const updater = makeAiHubSelfUpdater({
          currentVersion: "0.1.14-nightly.20261201.10",
          platform: "darwin",
          processArch: "arm64",
          runningUnderArm64Translation: false,
          execPath: "/Applications/AiHub-T3.app/Contents/MacOS/AiHub-T3",
          appUpdateYmlPath,
          updatesDir: NodePath.join(tempDir, "updates"),
          fetch: (input, init) =>
            globalThis.fetch(
              input
                .replace("https://api.github.com", baseUrl)
                .replace("https://github.com", baseUrl),
              init,
            ),
          extractZip: async () => undefined,
          spawnHelper: () => undefined,
          exitApp: () => undefined,
          errors: TEST_ERROR_FACTORIES,
        });

        let availableVersion = "";
        yield* updater.on("update-available", (info: unknown) => {
          availableVersion = (info as { version: string }).version;
        });

        yield* updater.setChannel("nightly");
        yield* updater.setAllowPrerelease(true);
        yield* updater.checkForUpdates(false);

        assert.equal(apiRequests, 0);
        assert.equal(availableVersion, "0.1.14-nightly.20261202.90");
      }),
    ),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "AiHubSelfUpdater macOS atomic bundle swap",
  () => {
    it.live("extracts zip with ditto, swaps app bundle atomically, and cleans staging", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* acquireTempDir("aihub-swap-ok-");
          const appsDir = NodePath.join(tempDir, "Applications");
          const buildDir = NodePath.join(tempDir, "build");
          const updatesDir = NodePath.join(tempDir, "updates");
          yield* Effect.promise(() => NodeFSP.mkdir(appsDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(buildDir, { recursive: true }));

          const targetApp = yield* Effect.promise(() =>
            createFakeAppBundle(appsDir, "AiHub-T3.app", "0.1.13"),
          );
          const v2App = yield* Effect.promise(() =>
            createFakeAppBundle(buildDir, "AiHub-T3.app", "0.1.14-aihub.1"),
          );
          const zipPath = NodePath.join(buildDir, "AiHub-T3-0.1.14-aihub.1-arm64.zip");
          const dittoRes = NodeChildProcess.spawnSync("ditto", [
            "-ck",
            "--keepParent",
            v2App,
            zipPath,
          ]);
          assert.equal(dittoRes.status, 0, dittoRes.stderr?.toString());

          const launchedLog = NodePath.join(tempDir, "launched.txt");
          const fakeOpenPath = NodePath.join(tempDir, "fake-open.sh");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              fakeOpenPath,
              `#!/bin/sh\ncat "$1/Contents/Info.plist" > '${launchedLog}'\n`,
              { mode: 0o755 },
            ),
          );

          const deadChild = NodeChildProcess.spawnSync("/usr/bin/true");
          assert.isNumber(deadChild.pid);

          const baseUrl = yield* acquireHttpServer((req, res) => {
            if (req.url === "/latest-mac.yml") {
              res.end("version: 0.1.14-aihub.1\npath: AiHub-T3-0.1.14-aihub.1-arm64.zip\n");
              return;
            }
            if (req.url === "/AiHub-T3-0.1.14-aihub.1-arm64.zip") {
              NodeFSP.readFile(zipPath).then(
                (buf) => res.end(buf),
                () => {
                  res.statusCode = 500;
                  res.end();
                },
              );
              return;
            }
            res.statusCode = 404;
            res.end();
          });

          let exitedWith: number | null = null;
          const updater = makeAiHubSelfUpdater({
            currentVersion: "0.1.13",
            platform: "darwin",
            processArch: "arm64",
            runningUnderArm64Translation: false,
            execPath: NodePath.join(targetApp, "Contents", "MacOS", "AiHub-T3"),
            appUpdateYmlPath: NodePath.join(tempDir, "unused.yml"),
            updatesDir,
            fetch: globalThis.fetch,
            extractZip: runDittoExtract,
            spawnHelper: (scriptPath) => {
              const res = NodeChildProcess.spawnSync("/bin/sh", [scriptPath]);
              assert.equal(res.status, 0, res.stderr?.toString());
            },
            exitApp: (code) => {
              exitedWith = code;
            },
            currentPid: deadChild.pid,
            openCommand: [fakeOpenPath],
            macSignIdentity: null,
            errors: TEST_ERROR_FACTORIES,
          });

          yield* updater.setFeedURL({ provider: "generic", url: baseUrl });
          yield* updater.checkForUpdates(false);
          yield* updater.downloadUpdate;
          yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

          assert.equal(exitedWith, 0);
          const installedPlist = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(targetApp, "Contents", "Info.plist"), "utf-8"),
          );
          assert.include(installedPlist, "0.1.14-aihub.1");
          const launchedPlist = yield* Effect.promise(() => NodeFSP.readFile(launchedLog, "utf-8"));
          assert.include(launchedPlist, "0.1.14-aihub.1");
          const appDirEntries = yield* Effect.promise(() => NodeFSP.readdir(appsDir));
          assert.deepEqual(appDirEntries, ["AiHub-T3.app"]);
          const stagingEntries = (yield* Effect.promise(() => NodeFSP.readdir(updatesDir))).filter(
            (name) => name.startsWith("staging-"),
          );
          assert.deepEqual(stagingEntries, []);
        }),
      ),
    );

    it.live("rolls back to the backup app bundle if launching the replacement bundle fails", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* acquireTempDir("aihub-swap-rb-");
          const appsDir = NodePath.join(tempDir, "Applications");
          const buildDir = NodePath.join(tempDir, "build");
          const updatesDir = NodePath.join(tempDir, "updates");
          yield* Effect.promise(() => NodeFSP.mkdir(appsDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(buildDir, { recursive: true }));

          const targetApp = yield* Effect.promise(() =>
            createFakeAppBundle(appsDir, "AiHub-T3.app", "0.1.13"),
          );
          const v2App = yield* Effect.promise(() =>
            createFakeAppBundle(buildDir, "AiHub-T3.app", "0.1.14-aihub.1"),
          );
          const zipPath = NodePath.join(buildDir, "AiHub-T3-0.1.14-aihub.1-arm64.zip");
          const dittoRes = NodeChildProcess.spawnSync("ditto", [
            "-ck",
            "--keepParent",
            v2App,
            zipPath,
          ]);
          assert.equal(dittoRes.status, 0, dittoRes.stderr?.toString());

          const fakeOpenPath = NodePath.join(tempDir, "fake-open-fail-v2.sh");
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              fakeOpenPath,
              `#!/bin/sh
if grep -q "0.1.14-aihub.1" "$1/Contents/Info.plist"; then
  exit 1
fi
exit 0
`,
              { mode: 0o755 },
            ),
          );

          const deadChild = NodeChildProcess.spawnSync("/usr/bin/true");
          assert.isNumber(deadChild.pid);

          const baseUrl = yield* acquireHttpServer((req, res) => {
            if (req.url === "/latest-mac.yml") {
              res.end("version: 0.1.14-aihub.1\npath: AiHub-T3-0.1.14-aihub.1-arm64.zip\n");
              return;
            }
            if (req.url === "/AiHub-T3-0.1.14-aihub.1-arm64.zip") {
              NodeFSP.readFile(zipPath).then(
                (buf) => res.end(buf),
                () => {
                  res.statusCode = 500;
                  res.end();
                },
              );
              return;
            }
            res.statusCode = 404;
            res.end();
          });

          const updater = makeAiHubSelfUpdater({
            currentVersion: "0.1.13",
            platform: "darwin",
            processArch: "arm64",
            runningUnderArm64Translation: false,
            execPath: NodePath.join(targetApp, "Contents", "MacOS", "AiHub-T3"),
            appUpdateYmlPath: NodePath.join(tempDir, "unused.yml"),
            updatesDir,
            fetch: globalThis.fetch,
            extractZip: runDittoExtract,
            spawnHelper: (scriptPath) => {
              const res = NodeChildProcess.spawnSync("/bin/sh", [scriptPath]);
              assert.equal(res.status, 1);
            },
            exitApp: () => undefined,
            currentPid: deadChild.pid,
            openCommand: [fakeOpenPath],
            macSignIdentity: null,
            errors: TEST_ERROR_FACTORIES,
          });

          yield* updater.setFeedURL({ provider: "generic", url: baseUrl });
          yield* updater.checkForUpdates(false);
          yield* updater.downloadUpdate;
          yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

          const restoredPlist = yield* Effect.promise(() =>
            NodeFSP.readFile(NodePath.join(targetApp, "Contents", "Info.plist"), "utf-8"),
          );
          assert.include(restoredPlist, "0.1.13");
        }),
      ),
    );

    it.live("includes local certificate re-signing in the swap script unless disabled", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* acquireTempDir("aihub-swap-sign-");
          const appsDir = NodePath.join(tempDir, "Applications");
          const buildDir = NodePath.join(tempDir, "build");
          const updatesDir = NodePath.join(tempDir, "updates");
          yield* Effect.promise(() => NodeFSP.mkdir(appsDir, { recursive: true }));
          yield* Effect.promise(() => NodeFSP.mkdir(buildDir, { recursive: true }));

          const targetApp = yield* Effect.promise(() =>
            createFakeAppBundle(appsDir, "AiHub-T3.app", "0.1.13"),
          );
          const v2App = yield* Effect.promise(() =>
            createFakeAppBundle(buildDir, "AiHub-T3.app", "0.1.14-aihub.1"),
          );
          const zipPath = NodePath.join(buildDir, "AiHub-T3-0.1.14-aihub.1-arm64.zip");
          const dittoRes = NodeChildProcess.spawnSync("ditto", [
            "-ck",
            "--keepParent",
            v2App,
            zipPath,
          ]);
          assert.equal(dittoRes.status, 0, dittoRes.stderr?.toString());

          const baseUrl = yield* acquireHttpServer((req, res) => {
            if (req.url === "/latest-mac.yml") {
              res.end("version: 0.1.14-aihub.1\npath: AiHub-T3-0.1.14-aihub.1-arm64.zip\n");
              return;
            }
            if (req.url === "/AiHub-T3-0.1.14-aihub.1-arm64.zip") {
              NodeFSP.readFile(zipPath).then(
                (buf) => res.end(buf),
                () => {
                  res.statusCode = 500;
                  res.end();
                },
              );
              return;
            }
            res.statusCode = 404;
            res.end();
          });

          let defaultScriptContent = "";
          const defaultUpdater = makeAiHubSelfUpdater({
            currentVersion: "0.1.13",
            platform: "darwin",
            processArch: "arm64",
            runningUnderArm64Translation: false,
            execPath: NodePath.join(targetApp, "Contents", "MacOS", "AiHub-T3"),
            appUpdateYmlPath: NodePath.join(tempDir, "unused.yml"),
            updatesDir,
            fetch: globalThis.fetch,
            extractZip: runDittoExtract,
            spawnHelper: (scriptPath) => {
              defaultScriptContent = NodeFS.readFileSync(scriptPath, "utf8");
            },
            exitApp: () => undefined,
            errors: TEST_ERROR_FACTORIES,
          });

          yield* defaultUpdater.setFeedURL({ provider: "generic", url: baseUrl });
          yield* defaultUpdater.checkForUpdates(false);
          yield* defaultUpdater.downloadUpdate;
          yield* defaultUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

          assert.include(defaultScriptContent, "SIGN_IDENTITY='AiHub-T3 Local Signer'");
          assert.include(defaultScriptContent, "security find-identity -v -p codesigning");
          assert.include(defaultScriptContent, 'codesign --force --deep --sign "$SIGN_IDENTITY"');

          let disabledScriptContent = "";
          const disabledUpdater = makeAiHubSelfUpdater({
            currentVersion: "0.1.13",
            platform: "darwin",
            processArch: "arm64",
            runningUnderArm64Translation: false,
            execPath: NodePath.join(targetApp, "Contents", "MacOS", "AiHub-T3"),
            appUpdateYmlPath: NodePath.join(tempDir, "unused.yml"),
            updatesDir,
            fetch: globalThis.fetch,
            extractZip: runDittoExtract,
            spawnHelper: (scriptPath) => {
              disabledScriptContent = NodeFS.readFileSync(scriptPath, "utf8");
            },
            exitApp: () => undefined,
            macSignIdentity: null,
            errors: TEST_ERROR_FACTORIES,
          });

          yield* disabledUpdater.setFeedURL({ provider: "generic", url: baseUrl });
          yield* disabledUpdater.checkForUpdates(false);
          yield* disabledUpdater.downloadUpdate;
          yield* disabledUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

          assert.include(disabledScriptContent, "SIGN_IDENTITY=''");
        }),
      ),
    );
  },
);

describe("AiHubSelfUpdater Linux support", () => {
  it("picks Linux AppImage and .deb assets by architecture from GitHub releases", () => {
    const releases: ReadonlyArray<GitHubReleaseRecord> = [
      {
        tag_name: "v0.1.14-aihub.8",
        name: "AiHub-T3 v0.1.14-aihub.8",
        assets: [
          {
            name: "AiHub-T3-0.1.14-aihub.8-arm64.zip",
            browser_download_url: "https://example.invalid/mac-arm64.zip",
          },
          {
            name: "AiHub-T3-x86_64.AppImage",
            browser_download_url: "https://example.invalid/AiHub-T3-x86_64.AppImage",
          },
          {
            name: "AiHub-T3-arm64.AppImage",
            browser_download_url: "https://example.invalid/AiHub-T3-arm64.AppImage",
          },
          {
            name: "AiHub-T3-0.1.14-aihub.8-amd64.deb",
            browser_download_url: "https://example.invalid/AiHub-T3-0.1.14-aihub.8-amd64.deb",
          },
          {
            name: "AiHub-T3-0.1.14-aihub.8-arm64.deb",
            browser_download_url: "https://example.invalid/AiHub-T3-0.1.14-aihub.8-arm64.deb",
          },
          {
            name: "latest-linux.yml",
            browser_download_url: "https://example.invalid/latest-linux.yml",
          },
          {
            name: "latest-linux-arm64.yml",
            browser_download_url: "https://example.invalid/latest-linux-arm64.yml",
          },
          {
            name: "SHA256SUMS",
            browser_download_url: "https://example.invalid/SHA256SUMS",
          },
        ],
      },
    ];

    const appImageX64 = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.14-aihub.7",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "x64",
      platform: "linux",
      linuxPackageType: "appimage",
    });
    assert.equal(appImageX64?.assets.asset.name, "AiHub-T3-x86_64.AppImage");
    assert.equal(appImageX64?.assets.feedYamlAsset?.name, "latest-linux.yml");

    const appImageArm64 = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.14-aihub.7",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "arm64",
      platform: "linux",
      linuxPackageType: "appimage",
    });
    assert.equal(appImageArm64?.assets.asset.name, "AiHub-T3-arm64.AppImage");
    assert.equal(appImageArm64?.assets.feedYamlAsset?.name, "latest-linux-arm64.yml");

    const debX64 = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.14-aihub.7",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "x64",
      platform: "linux",
      linuxPackageType: "deb",
    });
    assert.equal(debX64?.assets.asset.name, "AiHub-T3-0.1.14-aihub.8-amd64.deb");
    assert.equal(debX64?.assets.feedYamlAsset?.name, "latest-linux.yml");

    const debArm64 = pickLatestGitHubRelease(releases, {
      currentVersion: "0.1.14-aihub.7",
      channel: "latest",
      allowPrerelease: false,
      allowDowngrade: false,
      targetArch: "arm64",
      platform: "linux",
      linuxPackageType: "deb",
    });
    assert.equal(debArm64?.assets.asset.name, "AiHub-T3-0.1.14-aihub.8-arm64.deb");
    assert.equal(debArm64?.assets.feedYamlAsset?.name, "latest-linux-arm64.yml");
  });

  it.effect("detects Linux package type from package-type marker or APPIMAGE", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* acquireTempDir("aihub-linux-pkgtype-");
        const debMarker = NodePath.join(tempDir, "package-type");
        assert.isNull(readLinuxPackageType(debMarker, null));
        assert.equal(readLinuxPackageType(debMarker, "/opt/AiHub-T3.AppImage"), "appimage");
        yield* Effect.promise(() => NodeFSP.writeFile(debMarker, "deb\n", "utf8"));
        assert.equal(readLinuxPackageType(debMarker, null), "deb");
      }),
    ),
  );

  it.effect(
    "downloads, verifies, swaps, and relaunches a Linux AppImage from latest-linux.yml",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* acquireTempDir("aihub-linux-appimage-");
          const appsDir = NodePath.join(tempDir, "apps");
          const updatesDir = NodePath.join(tempDir, "pending-updates");
          const targetAppImage = NodePath.join(appsDir, "AiHub-T3-x86_64.AppImage");
          const launchMarker = NodePath.join(tempDir, "relaunched.txt");
          yield* Effect.promise(() => NodeFSP.mkdir(appsDir, { recursive: true }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(targetAppImage, "#!/bin/sh\necho old\n", { mode: 0o755 }),
          );

          const newAppImageContent = `#!/bin/sh\nprintf 'v2:%s' "$APPIMAGE_SILENT_INSTALL" > '${launchMarker}'\n`;
          const appImageBuf = Buffer.from(newAppImageContent, "utf8");
          const appImageSha512 = NodeCrypto.createHash("sha512")
            .update(appImageBuf)
            .digest("base64");
          const debSha512 = NodeCrypto.createHash("sha512")
            .update("fake-deb-payload")
            .digest("base64");

          const baseUrl = yield* acquireHttpServer((req, res) => {
            if (req.url === "/latest-linux.yml") {
              res.end(
                [
                  "version: 0.1.14-aihub.8",
                  "files:",
                  "  - url: AiHub-T3-x86_64.AppImage",
                  `    sha512: ${appImageSha512}`,
                  "  - url: AiHub-T3-0.1.14-aihub.8-amd64.deb",
                  `    sha512: ${debSha512}`,
                  "path: AiHub-T3-x86_64.AppImage",
                  `sha512: ${appImageSha512}`,
                  "",
                ].join("\n"),
              );
              return;
            }
            if (req.url === "/AiHub-T3-x86_64.AppImage") {
              res.setHeader("content-length", String(appImageBuf.byteLength));
              res.end(appImageBuf);
              return;
            }
            res.statusCode = 404;
            res.end();
          });

          const deadChild = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]);
          assert.isNumber(deadChild.pid);
          const helperScripts: Array<string> = [];
          let exitedCode: number | null = null;

          const updater = makeAiHubSelfUpdater({
            currentVersion: "0.1.14-aihub.7",
            platform: "linux",
            processArch: "x64",
            runningUnderArm64Translation: false,
            execPath: "/tmp/.mount_AiHub/t3code",
            appUpdateYmlPath: NodePath.join(tempDir, "unused.yml"),
            updatesDir,
            appImagePath: targetAppImage,
            linuxPackageType: "appimage",
            currentPid: deadChild.pid,
            fetch: globalThis.fetch,
            extractZip: async () => undefined,
            spawnHelper: (scriptPath) => {
              helperScripts.push(scriptPath);
            },
            exitApp: (code) => {
              exitedCode = code;
            },
            errors: TEST_ERROR_FACTORIES,
          });

          yield* updater.setFeedURL({ provider: "generic", url: baseUrl });
          yield* updater.checkForUpdates(false);
          yield* updater.downloadUpdate;
          yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

          assert.equal(exitedCode, 0);
          assert.equal(helperScripts.length, 1);

          const scriptContent = yield* Effect.promise(() =>
            NodeFSP.readFile(helperScripts[0]!, "utf8"),
          );
          assert.include(scriptContent, "export APPIMAGE_SILENT_INSTALL=1");
          assert.include(scriptContent, "/proc/self/fd");

          const helperRes = NodeChildProcess.spawnSync("/bin/sh", [helperScripts[0]!], {
            encoding: "utf8",
          });
          assert.equal(helperRes.status, 0, helperRes.stderr);

          const installedBody = yield* Effect.promise(() =>
            NodeFSP.readFile(targetAppImage, "utf8"),
          );
          assert.equal(installedBody, newAppImageContent);
          assert.equal(yield* Effect.promise(() => NodeFSP.readFile(launchMarker, "utf8")), "v2:1");
          assert.isFalse(NodeFS.existsSync(`${targetAppImage}.bak`));
        }),
      ),
  );

  it.effect(
    "downloads, verifies, and installs a Linux .deb package using its own sha512 and relaunches",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tempDir = yield* acquireTempDir("aihub-linux-deb-");
          const updatesDir = NodePath.join(tempDir, "pending-updates");
          const fakeBinDir = NodePath.join(tempDir, "bin");
          const dpkgLog = NodePath.join(tempDir, "dpkg-args.txt");
          yield* Effect.promise(() => NodeFSP.mkdir(fakeBinDir, { recursive: true }));
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(fakeBinDir, "pkexec"),
              '#!/bin/sh\n[ "$1" = "--disable-internal-agent" ] && shift\nexec "$@"\n',
              { mode: 0o755 },
            ),
          );
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(fakeBinDir, "dpkg"),
              `#!/bin/sh\nprintf '%s' "$*" > '${dpkgLog}'\n`,
              { mode: 0o755 },
            ),
          );

          const debBytes = Buffer.from("fake-deb-v8-arm64", "utf8");
          const debSha512 = NodeCrypto.createHash("sha512").update(debBytes).digest("base64");
          const appImageSha512 = NodeCrypto.createHash("sha512")
            .update("different-appimage-bytes")
            .digest("base64");

          const baseUrl = yield* acquireHttpServer((req, res) => {
            if (req.url === "/latest-linux-arm64.yml") {
              res.end(
                [
                  "version: 0.1.14-aihub.8",
                  "files:",
                  "  - url: AiHub-T3-arm64.AppImage",
                  `    sha512: ${appImageSha512}`,
                  "  - url: AiHub-T3-0.1.14-aihub.8-arm64.deb",
                  `    sha512: ${debSha512}`,
                  "path: AiHub-T3-arm64.AppImage",
                  `sha512: ${appImageSha512}`,
                  "",
                ].join("\n"),
              );
              return;
            }
            if (req.url === "/AiHub-T3-0.1.14-aihub.8-arm64.deb") {
              res.setHeader("content-length", String(debBytes.byteLength));
              res.end(debBytes);
              return;
            }
            res.statusCode = 404;
            res.end();
          });

          let relaunched = 0;
          let exitedCode: number | null = null;
          const updater = makeAiHubSelfUpdater({
            currentVersion: "0.1.14-aihub.7",
            platform: "linux",
            processArch: "arm64",
            runningUnderArm64Translation: false,
            execPath: "/opt/AiHub-T3/t3code",
            appUpdateYmlPath: NodePath.join(tempDir, "unused.yml"),
            updatesDir,
            linuxPackageType: "deb",
            fetch: globalThis.fetch,
            extractZip: async () => undefined,
            spawnHelper: () => undefined,
            installDeb: (debPath) =>
              installDebPackage(debPath, { pathEnv: fakeBinDir, isRoot: false }),
            relaunchApp: () => {
              relaunched += 1;
            },
            exitApp: (code) => {
              exitedCode = code;
            },
            errors: TEST_ERROR_FACTORIES,
          });

          yield* updater.setFeedURL({ provider: "generic", url: baseUrl });
          yield* updater.checkForUpdates(false);
          yield* updater.downloadUpdate;
          yield* updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

          assert.equal(relaunched, 1);
          assert.equal(exitedCode, 0);
          const recorded = yield* Effect.promise(() => NodeFSP.readFile(dpkgLog, "utf8"));
          assert.equal(
            recorded,
            `-i ${NodePath.join(updatesDir, "0.1.14-aihub.8", "AiHub-T3-0.1.14-aihub.8-arm64.deb")}`,
          );
        }),
      ),
  );
});
