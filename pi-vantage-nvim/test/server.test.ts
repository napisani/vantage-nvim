import assert from "node:assert/strict";
import { mkdir, realpath, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Exit, Fiber, Schema, Scope, Stream } from "effect";
import { runGit, workspaceRoot } from "../git.ts";
import { decodeWire, MAX_LINE_BYTES, PROTOCOL_VERSION, type WireMessage } from "../protocol.ts";
import { Review, reviewLayer } from "../review.ts";
import { SocketError, socketPath, startServer, workspacePrefix } from "../server.ts";
import { emptyState } from "../state.ts";
import { FakePi, tempDirectory, testEffect } from "./fake.ts";

const serve = Effect.gen(function* () {
  const workspace = yield* tempDirectory(join(tmpdir(), "vantage-ws-"));
  const directory = yield* tempDirectory("/tmp/vantage-test-");
  const sessionId = "session-1";
  const review = yield* Review.pipe(Effect.provide(reviewLayer(new FakePi(), emptyState(sessionId))));
  const file = yield* socketPath(workspace, directory);
  const scope = yield* Scope.fork(yield* Scope.Scope);
  yield* Scope.provide(startServer({
    socketPath: file,
    workspaceRoot: workspace,
    review: Effect.succeed(review),
    session: Effect.succeed({ id: sessionId, name: "uploads" }),
  }), scope);

  return { file, workspace, close: Scope.close(scope, Exit.void) };
});

const lineJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const connect = (file: string) => Effect.acquireRelease(
  Effect.sync(() => createConnection(file).setEncoding("utf8")),
  (socket) => Effect.sync(() => { socket.destroy(); }),
);

/** Reads complete frames until the requested count or EOF. */
const talkRaw = Effect.fnUntraced(function*(file: string, chunks: readonly string[], count: number) {
  const socket = yield* connect(file);

  for (const chunk of chunks) {
    yield* Effect.callback<void, SocketError>((resume) => {
      socket.write(chunk, (error) => resume(error ? Effect.fail(new SocketError({ message: "fixture socket write failed" })) : Effect.void));
    });
  }

  return yield* Stream.fromAsyncIterable<string, SocketError>(socket, () => new SocketError({ message: "fixture socket lost" })).pipe(
    Stream.splitLines,
    Stream.mapEffect((line) => decodeWire(line)),
    Stream.take(count),
    Stream.runCollect,
  );
}, Effect.scoped);

const talk = (file: string, lines: readonly Schema.Json[], count: number) => talkRaw(file, [lines.map((line) => lineJson(line)).join("\n") + "\n"], count);
const errorOf = (reply: WireMessage | undefined) => reply?.kind === "error" ? reply.code : undefined;

testEffect("socket names carry the workspace hash and the pid, and the socket is owner-only", Effect.scoped(Effect.gen(function* () {
  const { file, workspace, close } = yield* serve;
  assert.equal(basename(file), `${yield* workspacePrefix(workspace)}-${process.pid}.sock`);
  assert.equal((yield* Effect.promise(() => stat(file))).mode & 0o777, 0o600);
  yield* close;
  assert.equal(existsSync(file), false);
})));

testEffect("a probe returns the session and closes", Effect.scoped(Effect.gen(function* () {
  const { file, workspace } = yield* serve;
  const replies = yield* talk(file, [{ v: 1, kind: "probe", workspaceRoot: workspace }], 2);
  assert.deepEqual(replies, [{ v: 1, kind: "probe", sessionId: "session-1", sessionName: "uploads", workspaceRoot: yield* Effect.promise(() => realpath(workspace)), pid: process.pid }]);
})));

testEffect("version and workspace mismatches are refused", Effect.scoped(Effect.gen(function* () {
  const { file, workspace } = yield* serve;
  const [version] = yield* talk(file, [{ v: 2, kind: "hello", workspaceRoot: workspace }], 1);
  assert.equal(errorOf(version), "version");
  const [other] = yield* talk(file, [{ v: 1, kind: "hello", workspaceRoot: tmpdir() }], 1);
  assert.equal(errorOf(other), "workspace");
  const [session] = yield* talk(file, [{ v: 1, kind: "hello", workspaceRoot: workspace, sessionId: "older" }], 1);
  assert.equal(errorOf(session), "session-changed");
})));

testEffect("hello returns state; actions are acked and broadcast; rejected actions return errors", Effect.scoped(Effect.gen(function* () {
  const { file, workspace } = yield* serve;

  const replies = yield* talk(file, [
    { v: 1, kind: "hello", workspaceRoot: workspace },
    { v: 1, kind: "action", id: 1, action: { type: "ask", text: "why?" } },
    { v: 1, kind: "action", id: 2, action: { type: "cancel", threadId: "Q7" } },
    { v: 1, kind: "skills", id: 3 },
  ], 5);

  assert.deepEqual(replies.map((reply) => reply.kind), ["state", "state", "ack", "error", "skills"]);
  assert.deepEqual(replies[2], { v: 1, kind: "ack", id: 1, threadId: "Q1" });
  assert.ok(replies.every((reply) => reply.v === PROTOCOL_VERSION));
  assert.equal(errorOf(replies[3]), "unknown-id");
  assert.equal(replies[3]?.kind === "error" && replies[3].id, 2);
  assert.deepEqual(replies[4]?.kind === "skills" && replies[4].skills, [{ name: "tdd", description: "Test first" }]);
})));

testEffect("bad frames are recoverable, but oversized frames close the connection", Effect.scoped(Effect.gen(function* () {
  const { file, workspace } = yield* serve;
  const hello = lineJson({ v: 1, kind: "hello", workspaceRoot: workspace });
  const replies = yield* talkRaw(file, ["not json\n", hello.slice(0, 5), hello.slice(5) + "\n"], 2);
  assert.deepEqual(replies.map((reply) => reply.kind), ["error", "state"]);
  const oversized = yield* talkRaw(file, [" ".repeat(MAX_LINE_BYTES + 1) + "\n"], 2);
  assert.deepEqual(oversized, [{ v: 1, kind: "error", code: "invalid", message: "message too large" }]);
})));

testEffect("session shutdown closes connected clients and removes the socket", Effect.scoped(Effect.gen(function* () {
  const { file, workspace, close } = yield* serve;
  const socket = yield* connect(file);

  const first = yield* Effect.callback<string>((resume) => {
    socket.once("data", (chunk: string) => resume(Effect.succeed(chunk)));
    socket.write(lineJson({ v: 1, kind: "hello", workspaceRoot: workspace }) + "\n");
  });

  assert.equal((yield* decodeWire(first.trim())).kind, "state");

  const closed = yield* Effect.forkChild(Effect.callback<void>((resume) => {
    socket.once("close", () => resume(Effect.void));
  }), { startImmediately: true });

  yield* close;
  yield* Fiber.join(closed);
  assert.equal(existsSync(file), false);
})));

testEffect("a Pi started in a subdirectory serves the git root Neovim resolves", Effect.scoped(Effect.gen(function* () {
  const workspace = yield* tempDirectory(join(tmpdir(), "vantage-root-"));
  yield* runGit(workspace, ["init", "-q"]);
  const sub = join(workspace, "pkg", "inner");
  yield* Effect.promise(() => mkdir(sub, { recursive: true }));
  assert.equal(yield* workspaceRoot(sub), yield* workspaceRoot(workspace));
  assert.equal(yield* workspaceRoot("/"), "/");
})));
