import { execFile } from "node:child_process";
import { Deferred, Effect, Schema } from "effect";

export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  exitCode: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  message: Schema.String,
}) {}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  input?: string;
}

/** argv is passed without a shell; stderr and arguments may contain workspace data. */
export const runGit = (cwd: string, args: readonly string[], options?: GitOptions): Effect.Effect<string, GitError> =>
  Effect.callback((resume, signal) => {
    const closed = Deferred.makeUnsafe<void>();

    const child = execFile("git", ["-C", cwd, ...args], {
      env: options?.env,
      maxBuffer: options?.maxBuffer,
      signal,
      encoding: "utf8",
    }, (error, stdout) => {
      resume(error
        ? Effect.fail(new GitError({ exitCode: error.code ?? undefined, message: "Git command failed" }))
        : Effect.succeed(stdout.trim()));
    });

    child.once("close", () => { Deferred.doneUnsafe(closed, Effect.void); });

    if (options?.input !== undefined && child.stdin) {
      // execFile already reports subprocess failures through its callback.
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input);
    }

    // AbortSignal stops Git; scratch-index cleanup must wait for it to exit.
    return Deferred.await(closed);
  });

export const workspaceRoot = (cwd: string) => runGit(cwd, ["rev-parse", "--show-toplevel"]).pipe(
  Effect.map((root) => root || cwd),
  Effect.catchTag("GitError", () => Effect.succeed(cwd)),
);
