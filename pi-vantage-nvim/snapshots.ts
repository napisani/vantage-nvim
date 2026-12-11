// Working-tree snapshots for turn diffs: a commit of every tracked and
// untracked, non-ignored file, built in a scratch index so the user's index,
// HEAD and stash are never touched.
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const SNAPSHOT_REFS = "refs/vantage/snapshots";
/** Snapshot refs older than this are deleted so their objects can be collected. */
export const SNAPSHOT_TTL_DAYS = 30;

// A fixed identity, so snapshots work in repositories with no user configured.
const IDENTITY = {
  GIT_AUTHOR_NAME: "vantage",
  GIT_AUTHOR_EMAIL: "vantage@localhost",
  GIT_COMMITTER_NAME: "vantage",
  GIT_COMMITTER_EMAIL: "vantage@localhost",
};

async function git(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run("git", ["-C", root, ...args], { env: env ?? process.env, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

export class Snapshots {
  readonly #root: string;
  /** The last snapshot, reused when the tree has not changed. */
  #last: { tree: string; commit: string } | undefined;

  constructor(root: string) {
    this.#root = root;
  }

  /** Commits the working tree as it is now and pins it under SNAPSHOT_REFS. */
  async take(message: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "vantage-snapshot-"));
    try {
      const index = join(dir, "index");
      // Starting from the real index keeps its stat cache, so unchanged files are not rehashed.
      const real = await git(this.#root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
      await copyFile(real, index).catch(() => undefined);
      const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: index };
      await git(this.#root, ["add", "--all"], env).catch(async () => {
        // A copied split or sparse index can be unreadable on its own; an empty one always works.
        await rm(index, { force: true });
        await git(this.#root, ["add", "--all"], env);
      });
      const tree = await git(this.#root, ["write-tree"], env);
      if (this.#last?.tree === tree) {
        return this.#last.commit;
      }
      const head = await git(this.#root, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => "");
      const commit = await git(this.#root, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", message], env);
      await git(this.#root, ["update-ref", `${SNAPSHOT_REFS}/${commit}`, commit]);
      this.#last = { tree, commit };
      return commit;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Deletes snapshot refs older than SNAPSHOT_TTL_DAYS, from any session. */
  async prune(now = Date.now()): Promise<void> {
    const listing = await git(this.#root, ["for-each-ref", "--format=%(refname) %(committerdate:unix)", SNAPSHOT_REFS]);
    const cutoff = now / 1000 - SNAPSHOT_TTL_DAYS * 24 * 60 * 60;
    const stale = listing
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([ref, date]) => ref && Number(date) < cutoff)
      .map(([ref]) => `delete ${ref}\n`);
    if (stale.length) {
      await new Promise<void>((resolve, reject) => {
        const child = execFile("git", ["-C", this.#root, "update-ref", "--stdin"], (error) => (error ? reject(error) : resolve()));
        child.stdin?.end(stale.join(""));
      });
    }
  }
}
