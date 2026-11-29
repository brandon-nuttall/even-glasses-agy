/**
 * Strict LF-only line splitter for NDJSON / JSON-RPC over stdio.
 *
 * Intentionally avoids `node:readline`, which splits on U+2028 and U+2029
 * (characters that are valid unescaped inside JSON strings in some encoders
 * and can corrupt JSON-RPC frames).
 */
export class LfLineSplitter {
  private chunks: Buffer[] = [];
  private carry = "";

  push(chunk: Buffer | string): string[] {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buf.length === 0) return [];

    const lines: string[] = [];
    let start = 0;

    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        const slice = buf.subarray(start, i);
        let line = this.chunks.length > 0
          ? Buffer.concat([...this.chunks, slice]).toString("utf8")
          : this.carry + slice.toString("utf8");

        if (this.chunks.length > 0 && this.carry) {
          line = this.carry + line;
        }
        this.chunks = [];
        this.carry = "";

        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        if (line.length > 0) {
          lines.push(line);
        }
        start = i + 1;
      }
    }

    if (start < buf.length) {
      this.chunks.push(Buffer.from(buf.subarray(start)));
    }

    return lines;
  }

  flush(): string[] {
    if (this.chunks.length === 0 && !this.carry) return [];
    let line = this.carry + Buffer.concat(this.chunks).toString("utf8");
    this.chunks = [];
    this.carry = "";
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    return line.length > 0 ? [line] : [];
  }

  reset(): void {
    this.chunks = [];
    this.carry = "";
  }
}
