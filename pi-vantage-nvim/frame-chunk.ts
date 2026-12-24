export const oversized = Symbol("oversized frame");

export function frameChunk(
  pending: string,
  chunk: string,
  limit: number,
  byteLength: (line: string) => number,
): [string, (string | typeof oversized)[]] {
  const parts = (pending + chunk).split("\n");
  const partial = parts.pop() ?? "";
  const lines: (string | typeof oversized)[] = [];

  for (const line of parts) {
    if (byteLength(line) > limit) {
      return ["", [...lines, oversized]];
    }

    if (line.trim()) {
      lines.push(line);
    }
  }

  return byteLength(partial) > limit ? ["", [...lines, oversized]] : [partial, lines];
}
