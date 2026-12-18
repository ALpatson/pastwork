/**
 * The lines of a JSONL log, decoded one at a time from the raw bytes. Decoding
 * the whole file first fails on logs over ~512 MB, the most V8 allows in one
 * string, and long Claude Code sessions do get that big.
 */
export function* bufferLines(buf: Buffer): Generator<string> {
  let start = 0;
  while (start < buf.length) {
    let end = buf.indexOf(0x0a, start);
    if (end === -1) end = buf.length;
    if (end > start) yield buf.toString("utf8", start, end);
    start = end + 1;
  }
}
