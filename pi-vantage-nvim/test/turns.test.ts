import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { runGit } from "../git.ts";
import { Snapshots, snapshotsLayer, SNAPSHOT_REFS, SNAPSHOT_TTL_DAYS } from "../snapshots.ts";
import { emptyState, MAX_TURNS, reduce } from "../state.ts";
import { setup, tempDirectory, testEffect } from "./fake.ts";

const sha = (char: string) => char.repeat(40);

testEffect("a turn starts running and ends with its snapshot", Effect.gen(function* () {
  const { review, client } = yield* setup();
  yield* review.turnStarted(sha("1"), "  fix the upload retry\nwith backoff");
  assert.deepEqual(client.lastState().turns, [{ n: 1, prompt: "fix the upload retry", start: sha("1"), startedAt: client.lastState().turns[0].startedAt }]);
  yield* review.turnEnded(sha("2"));
  const [turn] = client.lastState().turns;
  assert.equal(turn.end, sha("2"));
  assert.ok(turn.endedAt);
  yield* review.turnStarted(sha("2"), "next");
  assert.deepEqual(client.lastState().turns.map((t) => [t.n, t.end ?? null]), [[1, sha("2")], [2, null]]);
}));

testEffect("ending with no running turn changes nothing", Effect.gen(function* () {
  const { review, pi } = yield* setup();
  yield* review.turnEnded(sha("2"));
  assert.equal(pi.entries.length, 0);
}));

testEffect("turns are trimmed to the newest MAX_TURNS and numbers keep counting", Effect.sync(() => {
  let state = emptyState();

  for (let n = 1; n <= MAX_TURNS + 2; n++) {
    state = Result.getOrThrow(reduce(state, { type: "turn.started", turn: { n, prompt: `p${n}`, start: sha("a"), startedAt: "" } }));
    state = Result.getOrThrow(reduce(state, { type: "turn.ended", n, end: sha("b"), at: "" }));
  }

  assert.equal(state.turns.length, MAX_TURNS);
  assert.equal(state.turns[0].n, 3);
  assert.ok(Result.isFailure(reduce(state, { type: "turn.started", turn: { n: 3, prompt: "", start: sha("a"), startedAt: "" } })));
  assert.ok(Result.isFailure(reduce(state, { type: "turn.ended", n: 3, end: sha("b"), at: "" })));
}));

const repo = Effect.gen(function* () {
  const root = yield* tempDirectory(join(tmpdir(), "vantage-turns-"));
  const git = (...args: string[]) => runGit(root, args);
  const write = (name: string, text: string) => Effect.promise(() => writeFile(join(root, name), text));
  yield* git("init", "-q");
  yield* git("config", "user.email", "t@example.com");
  yield* git("config", "user.name", "t");
  yield* write("tracked.txt", "one\n");
  yield* write(".gitignore", "ignored.txt\n");
  yield* git("add", ".");
  yield* git("commit", "-qm", "init");

  return { root, git, write };
});

testEffect("a snapshot captures tracked and untracked files without touching the index", Effect.scoped(Effect.gen(function* () {
  const { root, git, write } = yield* repo;
  yield* write("tracked.txt", "two\n");
  yield* write("new.txt", "new\n");
  yield* write("ignored.txt", "ignored fixture\n");
  const statusBefore = yield* git("status", "--porcelain");
  const snapshots = yield* Snapshots.pipe(Effect.provide(snapshotsLayer(root)));
  const before = yield* snapshots.take("vantage: before turn");

  assert.equal(yield* git("show", `${before}:tracked.txt`), "two");
  assert.equal(yield* git("show", `${before}:new.txt`), "new");
  assert.ok(yield* Effect.flip(git("show", `${before}:ignored.txt`)));
  assert.equal(yield* git("rev-parse", `${before}^`), yield* git("rev-parse", "HEAD"));
  assert.equal(yield* git("rev-parse", `${SNAPSHOT_REFS}/${before}`), before);
  assert.equal(yield* git("status", "--porcelain"), statusBefore);

  assert.equal(yield* snapshots.take("vantage: after turn"), before, "an unchanged tree reuses the snapshot");
  yield* write("new.txt", "changed\n");
  const after = yield* snapshots.take("vantage: after turn");
  assert.notEqual(after, before);
  assert.equal(yield* git("diff", "--name-only", before, after), "new.txt");
})));

testEffect("prune deletes only snapshot refs past their age", Effect.scoped(Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.gen(function* () {
    const { root, git } = yield* repo;
    const snapshots = yield* Snapshots.pipe(Effect.provide(snapshotsLayer(root)));
    const kept = yield* snapshots.take("vantage: before turn");
    yield* TestClock.setTime(now + (SNAPSHOT_TTL_DAYS - 1) * 24 * 60 * 60 * 1000);
    yield* snapshots.prune;
    assert.equal(yield* git("for-each-ref", "--format=%(objectname)", SNAPSHOT_REFS), kept);
    yield* TestClock.setTime(now + (SNAPSHOT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000);
    yield* snapshots.prune;
    assert.equal(yield* git("for-each-ref", SNAPSHOT_REFS), "");
    assert.ok(yield* git("rev-parse", "HEAD"));
  }).pipe(Effect.provide(TestClock.layer()));
})));
