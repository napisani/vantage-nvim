import assert from "node:assert/strict";
import { StringDecoder } from "node:string_decoder";
import { test } from "node:test";
import { frameChunk, oversized } from "../frame-chunk.ts";

test("the socket framer bounds UTF-8 bytes and stops at the first oversized line", () => {
  const wire = Buffer.from("ok\né🪿\nend\n");

  for (const limit of [5, 6]) {
    for (let split = 0; split <= wire.length; split++) {
      const decoder = new StringDecoder("utf8");
      const [pending, first] = frameChunk("", decoder.write(wire.subarray(0, split)), limit, Buffer.byteLength);

      const [, rest] = first.includes(oversized)
        ? ["", []]
        : frameChunk(pending, decoder.end(wire.subarray(split)), limit, Buffer.byteLength);

      assert.deepEqual([...first, ...rest], limit === 5 ? ["ok", oversized] : ["ok", "é🪿", "end"]);
    }
  }
});
