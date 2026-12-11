import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { T3ProjectFile } from "./t3ProjectFile.ts";

const decodeT3ProjectFile = Schema.decodeUnknownSync(T3ProjectFile);

describe("T3ProjectFile", () => {
  it("accepts optional groupKey and trims surrounding whitespace", () => {
    expect(decodeT3ProjectFile({})).toEqual({});
    expect(decodeT3ProjectFile({ groupKey: "  shared-notes  " })).toEqual({
      groupKey: "shared-notes",
    });
  });

  it("rejects blank or overlong groupKey values", () => {
    expect(() => decodeT3ProjectFile({ groupKey: "" })).toThrow();
    expect(() => decodeT3ProjectFile({ groupKey: "   " })).toThrow();
    expect(() => decodeT3ProjectFile({ groupKey: "a".repeat(129) })).toThrow();
    expect(decodeT3ProjectFile({ groupKey: "a".repeat(128) }).groupKey).toHaveLength(128);
  });
});
