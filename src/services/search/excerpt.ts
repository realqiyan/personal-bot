/** All offsets here refer to the source, even when lowercasing expanded a character. */
export function sourceOffset(source: string, lower: string, offset: number): number {
  if (source.length === lower.length) return offset;
  let folded = 0, index = 0;
  for (const ch of source) {
    folded += ch.toLowerCase().length;
    if (folded > offset) break;
    index += ch.length;
  }
  return index;
}

/** Keep the matched span in view, leaving some space for what precedes it. */
export function excerpt(text: string, limit: number, offset = 0, width = 0) {
  if (text.length <= limit) return { text, clipped: false };
  const before = Math.min(Math.floor(limit / 4), Math.max(0, limit - width));
  const start = Math.max(0, Math.min(offset - before, text.length - limit));
  const end = start + limit;
  const part = text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "").trim();
  return { text: (start ? "…" : "") + part + (end < text.length ? "…" : ""), clipped: true };
}
