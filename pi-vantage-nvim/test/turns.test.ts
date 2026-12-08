import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Snapshots, SNAPSHOT_REFS, SNAPSHOT_TTL_DAYS } from "../snapshots.ts";
import { emptyState, MAX_TURNS, reduce, ReviewError } from "../state.ts";
import { setup } from "./fake.ts";

const sha = (char: string) => char.repeat(40);

test("a turn starts running and ends with its snapshot", () => {
  const { review, client } = setup();
  review.turnStarted(sha("1"), "  fix the upload retry\nwith backoff");
  assert.deepEqual(client.lastState().turns, [{ n: 1, prompt: "fix the upload retry", start: sha("1"), startedAt: client.lastState().turns[0].startedAt }]);
  review.turnEnded(sha("2"));
  const [turn] = client.lastState().turns;
  assert.equal(turn.end, sha("2"));
  assert.ok(turn.endedAt);
  review.turnStarted(sha("2"), "next");
  assert.deepEqual(
    client.lastState().turns.map((t) => [t.n, t.end ?? null]),
    [
      [1, sha("2")],
      [2, null],
    ],
  );
});

test("ending with no running turn changes nothing", () => {
  const { review, pi } = setup();
  review.turnEnded(sha("2"));
  assert.equal(pi.entries.length, 0);
});

test("turns are trimmed to the newest MAX_TURNS and numbers keep counting", () => {
  let state = emptyState();
  for (let n = 1; n <= MAX_TURNS + 2; n++) {
    state = reduce(state, { type: "turn.started", turn: { n, prompt: `p${n}`, start: sha("a"), startedAt: "" } });
    state = reduce(state, { type: "turn.ended", n, end: sha("b"), at: "" });
  }
  assert.equal(state.turns.length, MAX_TURNS);
  assert.equal(state.turns[0].n, 3);
  assert.throws(() => reduce(state, { type: "turn.started", turn: { n: 3, prompt: "", start: sha("a"), startedAt: "" } }), ReviewError);
  assert.throws(() => reduce(state, { type: "turn.ended", n: 3, end: sha("b"), at: "" }), ReviewError);
});

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "vantage-turns-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  writeFileSync(join(root, "tracked.txt"), "one\n");
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
  git("add", ".");
  git("commit", "-qm", "init");
  return root;
}

const out = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

test("a snapshot captures tracked and untracked files without touching the index", async () => {
  const root = repo();
  try {
    writeFileSync(join(root, "tracked.txt"), "two\n");
    writeFileSync(join(root, "new.txt"), "new\n");
    writeFileSync(join(root, "ignored.txt"), "secret\n");
    const statusBefore = out(root, "status", "--porcelain");
    const snapshots = new Snapshots(root);
    const before = await snapshots.take("vantage: before turn");

    assert.equal(out(root, "show", `${before}:tracked.txt`), "two");
    assert.equal(out(root, "show", `${before}:new.txt`), "new");
    assert.throws(() => out(root, "show", `${before}:ignored.txt`));
    assert.equal(out(root, "rev-parse", `${before}^`), out(root, "rev-parse", "HEAD"));
    assert.equal(out(root, "rev-parse", `${SNAPSHOT_REFS}/${before}`), before);
    assert.equal(out(root, "status", "--porcelain"), statusBefore);

    assert.equal(await snapshots.take("vantage: after turn"), before, "an unchanged tree reuses the snapshot");
    writeFileSync(join(root, "new.txt"), "changed\n");
    const after = await snapshots.take("vantage: after turn");
    assert.notEqual(after, before);
    assert.equal(out(root, "diff", "--name-only", before, after), "new.txt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prune deletes only snapshot refs past their age", async () => {
  const root = repo();
  try {
    const snapshots = new Snapshots(root);
    const kept = await snapshots.take("vantage: before turn");
    await snapshots.prune(Date.now() + (SNAPSHOT_TTL_DAYS - 1) * 24 * 60 * 60 * 1000);
    assert.equal(out(root, "for-each-ref", "--format=%(objectname)", SNAPSHOT_REFS), kept);
    await snapshots.prune(Date.now() + (SNAPSHOT_TTL_DAYS + 1) * 24 * 60 * 60 * 1000);
    assert.equal(out(root, "for-each-ref", SNAPSHOT_REFS), "");
    assert.ok(out(root, "rev-parse", "HEAD"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
