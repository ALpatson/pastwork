import { describe, expect, it } from "vitest";

import { bufferLines } from "../src/adapters/lines.js";

describe("bufferLines", () => {
  it("splits on newlines, skips empty lines and keeps a last line with no newline", () => {
    const buf = Buffer.from('{"a":1}\n\n{"b":"café ✓"}\r\n{"c":3}', "utf8");
    expect([...bufferLines(buf)]).toEqual(['{"a":1}', '{"b":"café ✓"}\r', '{"c":3}']);
  });

  it("yields nothing for an empty file", () => {
    expect([...bufferLines(Buffer.alloc(0))]).toEqual([]);
  });
});
