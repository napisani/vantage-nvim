import { access, cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schema } from "effect";

class PackageError extends Schema.TaggedError<PackageError>()("PackageError", { message: Schema.String }) {}

const file = <A>(message: string, tryOperation: () => Promise<A>) => Effect.tryPromise({
  try: tryOperation,
  catch: () => new PackageError({ message }),
});

function extensionSourceFilter(source: string) {
  return !source.endsWith(".test.ts") && !source.includes(`${sep}test${sep}`) && !source.endsWith(`${sep}test`);
}

const build = Effect.gen(function* () {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const output = join(root, ".plugin-dist");
  const required = ["plugin", "lua", "syntax", "pi-vantage-nvim", "README.md", "package.json", "package-lock.json"];
  yield* file("Could not clear .plugin-dist", () => rm(output, { recursive: true, force: true }));
  yield* file("Could not create .plugin-dist", () => mkdir(output, { recursive: true }));

  const copy = (entry: string) => file(`Could not copy ${entry} into .plugin-dist`, () => cp(join(root, entry), join(output, entry), {
    recursive: true,
    filter: entry === "pi-vantage-nvim" ? extensionSourceFilter : undefined,
  }));

  yield* Effect.forEach(required, copy, { discard: true });
  const hasLicense = yield* file("Could not access LICENSE", () => access(join(root, "LICENSE"))).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));

  if (hasLicense) {
    yield* copy("LICENSE");
  }

  yield* Effect.sync(() => { process.stdout.write(`Built plugin package at ${relative(root, output)}\n`); });
});

await Effect.runPromise(build.pipe(Effect.catchTag("PackageError", (error) => Effect.sync(() => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}))));
