import { describe, expect, it } from "vitest";
import { LfLineSplitter } from "../src/acp/framing.js";

describe("LfLineSplitter", () => {
  it("splits lines across partial UTF-8 chunks and strips CRLF", () => {
    const splitter = new LfLineSplitter();
    expect(splitter.push('{"a":1}\r\n{"b":')).toEqual(['{"a":1}']);
    expect(splitter.push('"héllo"}\n\n{"c":3}')).toEqual(['{"b":"héllo"}']);
    expect(splitter.flush()).toEqual(['{"c":3}']);
  });

  it("preserves U+2028 and U+2029 inside JSON strings without splitting", () => {
    const splitter = new LfLineSplitter();
    const payload = JSON.stringify({ text: "before\u2028middle\u2029after" });
    // Force raw unescaped U+2028 / U+2029 to verify LF-only splitting
    const raw = `{"text":"before\u2028middle\u2029after"}\n`;
    expect(splitter.push(raw)).toEqual(['{"text":"before\u2028middle\u2029after"}']);
    expect(splitter.push(payload + "\n")).toEqual([payload]);
  });

  it("handles multibyte UTF-8 characters split across chunks", () => {
    const splitter = new LfLineSplitter();
    const buf = Buffer.from('{"emoji":"👓"}\n', "utf8");
    const part1 = buf.subarray(0, 12);
    const part2 = buf.subarray(12);
    expect(splitter.push(part1)).toEqual([]);
    expect(splitter.push(part2)).toEqual(['{"emoji":"👓"}']);
  });
});
