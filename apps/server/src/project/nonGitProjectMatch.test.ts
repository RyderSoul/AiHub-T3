import { assert, describe, it } from "@effect/vitest";

import { normalizeNonGitWorkspacePath, normalizeProjectGroupKey } from "./nonGitProjectMatch.ts";

describe("normalizeNonGitWorkspacePath", () => {
  it("normalizes macOS, Linux, and Windows home-relative paths to ~/", () => {
    assert.equal(
      normalizeNonGitWorkspacePath("/Users/alice/Documents/notes/"),
      "~/Documents/notes",
    );
    assert.equal(normalizeNonGitWorkspacePath("/home/bob/Documents/notes"), "~/Documents/notes");
    assert.equal(
      normalizeNonGitWorkspacePath("C:\\Users\\Charlie\\Documents\\notes\\"),
      "~/documents/notes",
    );
    assert.equal(normalizeNonGitWorkspacePath("/Users/alice"), "~");
  });

  it("keeps non-home paths normalized and rejects empty or NUL paths", () => {
    assert.equal(normalizeNonGitWorkspacePath("/srv/shared/notes/"), "/srv/shared/notes");
    assert.isNull(normalizeNonGitWorkspacePath(""));
    assert.isNull(normalizeNonGitWorkspacePath("   "));
    assert.isNull(normalizeNonGitWorkspacePath("/Users/alice/bad\0path"));
  });
});

describe("normalizeProjectGroupKey", () => {
  it("trims non-empty keys and rejects blank or NUL keys", () => {
    assert.equal(normalizeProjectGroupKey("  shared-notes  "), "shared-notes");
    assert.isNull(normalizeProjectGroupKey("   "));
    assert.isNull(normalizeProjectGroupKey(null));
    assert.isNull(normalizeProjectGroupKey(undefined));
    assert.isNull(normalizeProjectGroupKey("bad\0key"));
  });
});
