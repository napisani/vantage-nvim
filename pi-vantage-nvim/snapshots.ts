import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Context, Effect, Layer, Ref, Schema, Semaphore } from "effect";
import { runGit } from "./git.ts";

export const SNAPSHOT_REFS = "refs/vantage/snapshots";
export const SNAPSHOT_TTL_DAYS = 30;

// Repositories may not have a user configured.
const IDENTITY = {
  GIT_AUTHOR_NAME: "vantage",
  GIT_AUTHOR_EMAIL: "vantage@localhost",
  GIT_COMMITTER_NAME: "vantage",
  GIT_COMMITTER_EMAIL: "vantage@localhost",
};

class ScratchIndexError extends Schema.TaggedError<ScratchIndexError>()("ScratchIndexError", { operation: Schema.String }) {}

const makeSnapshots = Effect.fnUntraced(function*(root: string) {
  const last = yield* Ref.make<{ tree: string; commit: string } | undefined>(undefined);
  const serial = yield* Semaphore.make(1);
  const git = (args: readonly string[], env?: NodeJS.ProcessEnv) => runGit(root, args, { env, maxBuffer: 64 * 1024 * 1024 });

  const take = Effect.fn("Snapshots.take")(function*(message: string) {
    const dir = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => mkdtemp(join(tmpdir(), "vantage-snapshot-")), catch: () => new ScratchIndexError({ operation: "create" }) }),
      (scratch) => Effect.tryPromise({ try: () => rm(scratch, { recursive: true, force: true }), catch: () => new ScratchIndexError({ operation: "remove" }) }).pipe(
        Effect.catchTag("ScratchIndexError", (error) => Effect.logWarning("Could not remove Vantage scratch directory", error.operation)),
      ),
    );

    const index = join(dir, "index");
    const real = yield* git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    // Reusing the stat cache avoids rehashing unchanged files.
    yield* Effect.tryPromise({ try: () => copyFile(real, index), catch: () => new ScratchIndexError({ operation: "copy" }) }).pipe(
      Effect.uninterruptible,
      Effect.catchTag("ScratchIndexError", () => Effect.void),
    );

    const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: index };
    yield* git(["add", "--all"], env).pipe(Effect.catchTag("GitError", () => Effect.gen(function* () {
      // The stat cache of a split or sparse index can depend on sibling files.
      yield* Effect.tryPromise({ try: () => rm(index, { force: true }), catch: () => new ScratchIndexError({ operation: "reset" }) }).pipe(Effect.uninterruptible);
      yield* git(["add", "--all"], env);
    })));

    const tree = yield* git(["write-tree"], env);
    const previous = yield* Ref.get(last);

    if (previous?.tree === tree) {
      return previous.commit;
    }

    const head = yield* git(["rev-parse", "--verify", "--quiet", "HEAD"]).pipe(
      Effect.catchTag("GitError", (error) => error.exitCode === 1 ? Effect.succeed("") : Effect.fail(error)),
    );

    const commit = yield* git(["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], env);
    yield* git(["update-ref", `${SNAPSHOT_REFS}/${commit}`, commit]);
    yield* Ref.set(last, { tree, commit });

    return commit;
  }, Effect.scoped, Semaphore.withPermit(serial));

  const prune = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const listing = yield* git(["for-each-ref", "--format=%(refname) %(committerdate:unix)", SNAPSHOT_REFS]);
    const cutoff = now / 1000 - SNAPSHOT_TTL_DAYS * 24 * 60 * 60;
    const stale = listing.split("\n").map((line) => line.split(" ")).filter(([ref, date]) => ref && Number(date) < cutoff);

    if (stale.length) {
      yield* runGit(root, ["update-ref", "--stdin"], { input: stale.map(([ref]) => `delete ${ref}\n`).join("") });
    }
  }).pipe(Semaphore.withPermit(serial));

  return { take, prune };
});

export class Snapshots extends Context.Service<Snapshots, Effect.Success<ReturnType<typeof makeSnapshots>>>()("vantage-nvim/Snapshots") {}

export const snapshotsLayer = (root: string) => Layer.effect(Snapshots, makeSnapshots(root));
