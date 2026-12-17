import { describe, expect, it } from "vitest";

import type { FileChange } from "../src/adapters/types.js";
import { applyPatch, applyReplace, rebuildFiles } from "../src/rebuild.js";

describe("applyPatch", () => {
  const original = "a\nb\nc\nd\ne\n";

  it("replaces a line in the middle", () => {
    const out = applyPatch(original, [
      { oldStart: 2, oldLines: 3, newStart: 2, newLines: 3, lines: [" b", "-c", "+C", " d"] },
    ]);
    expect(out).toBe("a\nb\nC\nd\ne\n");
  });

  it("applies two hunks and keeps the lines between them", () => {
    const out = applyPatch(original, [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" a", "+a2"] },
      { oldStart: 5, oldLines: 1, newStart: 6, newLines: 1, lines: ["-e", "+E"] },
    ]);
    expect(out).toBe("a\na2\nb\nc\nd\nE\n");
  });

  it("builds a file from empty", () => {
    const out = applyPatch("", [
      { oldStart: 1, oldLines: 0, newStart: 1, newLines: 2, lines: ["+x", "+y"] },
    ]);
    expect(out).toBe("x\ny\n");
  });

  it("respects a missing newline at the end of the new file", () => {
    const out = applyPatch("a\nb\n", [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-b", "+B", "\\ No newline at end of file"] },
    ]);
    expect(out).toBe("a\nB");
  });

  it("keeps a missing newline when the hunk does not reach the end", () => {
    const out = applyPatch("a\nb\nc", [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+A"] },
    ]);
    expect(out).toBe("A\nb\nc");
  });

  it("refuses a patch whose context does not match", () => {
    const out = applyPatch(original, [
      { oldStart: 2, oldLines: 1, newStart: 2, newLines: 1, lines: ["-zzz", "+C"] },
    ]);
    expect(out).toBeNull();
  });
});

describe("applyReplace", () => {
  it("replaces the first match only", () => {
    expect(applyReplace("x x", { oldString: "x", newString: "y", replaceAll: false })).toBe("y x");
  });
  it("replaces all matches", () => {
    expect(applyReplace("x x", { oldString: "x", newString: "y", replaceAll: true })).toBe("y y");
  });
  it("does not treat $ in the new text as a pattern", () => {
    expect(applyReplace("a", { oldString: "a", newString: "$&$&", replaceAll: false })).toBe("$&$&");
  });
  it("returns null when the old text is missing", () => {
    expect(applyReplace("abc", { oldString: "zz", newString: "y", replaceAll: false })).toBeNull();
  });
});

function change(p: Partial<FileChange> & { ts: string }): FileChange {
  return {
    kind: "file_change",
    uuid: p.ts,
    sidechain: false,
    tool: "Edit",
    path: "/r/a.ts",
    before: null,
    after: null,
    patch: null,
    replace: null,
    userModified: false,
    ...p,
  };
}

describe("rebuildFiles", () => {
  it("follows a Write with an Edit that only has a replacement", () => {
    const [file] = rebuildFiles([
      change({ ts: "1", tool: "Write", after: "const a = 1;\n" }),
      change({ ts: "2", replace: { oldString: "1", newString: "2", replaceAll: false } }),
    ]);
    expect(file).toMatchObject({ content: "const a = 2;\n", complete: true, created: true, changes: 2 });
  });

  it("marks a file incomplete when an edit cannot be applied", () => {
    const [file] = rebuildFiles([
      change({ ts: "1", tool: "Write", after: "x\n" }),
      change({ ts: "2", replace: { oldString: "nope", newString: "y", replaceAll: false } }),
    ]);
    expect(file).toMatchObject({ content: null, complete: false });
  });

  it("recovers when a later edit carries the whole original", () => {
    const [file] = rebuildFiles([
      change({ ts: "1", replace: { oldString: "nope", newString: "y", replaceAll: false } }),
      change({
        ts: "2",
        before: "a\n",
        patch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }],
      }),
    ]);
    expect(file).toMatchObject({ content: "b\n", complete: true, created: false });
  });

  it("keeps files apart and sorted by path", () => {
    const files = rebuildFiles([
      change({ ts: "1", tool: "Write", path: "/r/z.ts", after: "z" }),
      change({ ts: "2", tool: "Write", path: "/r/a.ts", after: "a" }),
    ]);
    expect(files.map((f) => f.path)).toEqual(["/r/a.ts", "/r/z.ts"]);
  });
});
