import { frameChunk, oversized } from "../pi-vantage-nvim/frame-chunk.ts";

type Boundary = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

let at: Boundary = 0;
let large = false;

export function chunk(split: Boundary, long: boolean) {
  at = split;
  large = long;
}

export function splittingTheStreamDoesNotChangeCompleteFrames(): boolean {
  const input = large ? "ok\n12345\n" : "ab\n\nc\n";

  const [pending, first] = frameChunk(
    "",
    input.slice(0, at),
    4,
    (s) => s.length,
  );

  const [, second] = first.includes(oversized)
    ? ["", []]
    : frameChunk(pending, input.slice(at), 4, (s) => s.length);

  const output = [...first, ...second].map((line) =>
    line === oversized ? "oversized" : line
  );

  return output.join() === (large ? "ok,oversized" : "ab,c");
}
