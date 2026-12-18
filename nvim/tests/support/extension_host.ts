import { Config, DateTime, Effect, Exit, Ref, Schema, Scope, Stream } from "effect";
import { rejection } from "../../../pi-vantage-nvim/contracts.ts";
import { runGit } from "../../../pi-vantage-nvim/git.ts";
import { DetailsSchema, Review, reviewLayer, type PiPort } from "../../../pi-vantage-nvim/review.ts";
import { socketPath, startServer } from "../../../pi-vantage-nvim/server.ts";
import { emptyState } from "../../../pi-vantage-nvim/state.ts";
import { TOOLS } from "../../../pi-vantage-nvim/tools.ts";

class FixtureInputError extends Schema.TaggedError<FixtureInputError>()("FixtureInputError", { message: Schema.String }) {}

const HostEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal("ready"), socket: Schema.String }),
  Schema.Struct({ event: Schema.Literal("message"), content: Schema.String, details: DetailsSchema, inform: Schema.Boolean }),
  Schema.Struct({ event: Schema.Literal("result"), op: Schema.String, ok: Schema.Literal(true), text: Schema.String }),
  Schema.Struct({ event: Schema.Literal("result"), op: Schema.String, ok: Schema.Literal(false), error: Schema.String }),
  Schema.Struct({ event: Schema.Literal("stopped") }),
]);

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ op: Schema.String, params: Schema.optional(Schema.Json) })));
const encode = Schema.encodeEffect(Schema.fromJsonString(HostEvent));

const emit = (event: typeof HostEvent.Type) => encode(event).pipe(
  Effect.orDie,
  Effect.map((line) => { process.stdout.write(`${line}\n`); }),
);

const main = Effect.gen(function* () {
  const workspace = yield* Schema.decodeUnknownEffect(Schema.NonEmptyString)(process.argv[2]);
  const sessionId = yield* Config.String("VANTAGE_TEST_SESSION").pipe(Config.withDefault("session-1"));
  const file = yield* socketPath(workspace);
  const outer = yield* Scope.Scope;

  const serve = Effect.fnUntraced(function*(id: string) {
    const port: PiPort = {
      sendMessage: (content, details) => emit({ event: "message", content, details, inform: false }),
      inform: (content, details) => emit({ event: "message", content, details, inform: true }),
      appendEntry: () => Effect.void,
      activateTools: () => Effect.void,
      session: Effect.succeed({ id, name: "test agent" }),
      skills: Effect.succeed([{ name: "tdd", description: "Test first" }]),
      now: DateTime.now.pipe(Effect.map(DateTime.formatIso)),
      git: (args) => runGit(workspace, args),
    };

    const scope = yield* Scope.fork(outer);
    const review = yield* Review.pipe(Effect.provide(reviewLayer(port, emptyState(id))));
    yield* Scope.provide(startServer({ socketPath: file, workspaceRoot: workspace, review: Effect.succeed(review), session: port.session }), scope);

    return { review, scope };
  });

  const active = yield* Ref.make(yield* serve(sessionId));

  const perform = Effect.fnUntraced(function*(op: string, params: Schema.Json | undefined) {
    const { review, scope } = yield* Ref.get(active);

    if (op === "busy") {
      yield* review.setBusy(params === true);

      return "ok";
    }

    if (op === "switchSession") {
      yield* Scope.close(scope, Exit.void);
      const next = String(params);
      yield* Ref.set(active, yield* serve(next));

      return next;
    }

    const name = `vantage_${op.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
    const tool = TOOLS.find((t) => t.name === name);

    if (!tool) {
      return yield* rejection("invalid", `unknown op ${op}`);
    }

    return yield* tool.run(review, params ?? null);
  });

  yield* emit({ event: "ready", socket: file });
  yield* Stream.fromAsyncIterable<Uint8Array, FixtureInputError>(process.stdin, () => new FixtureInputError({ message: "Could not read fixture commands" })).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEachWhile(Effect.fnUntraced(function*(line) {
      const command = yield* decode(line).pipe(Effect.catchTag("SchemaError", () => Effect.void));

      if (!command) {
        return true;
      }

      if (command.op === "stop") {
        const { scope } = yield* Ref.get(active);
        yield* Scope.close(scope, Exit.void);
        yield* emit({ event: "stopped" });

        return false;
      }

      yield* perform(command.op, command.params).pipe(
        Effect.flatMap((text) => emit({ event: "result", op: command.op, ok: true, text })),
        Effect.catchTags({
          ReviewError: (error) => emit({ event: "result", op: command.op, ok: false, error: error.message }),
          SocketError: (error) => emit({ event: "result", op: command.op, ok: false, error: error.message }),
        }),
      );

      return true;
    })),
  );
});

await Effect.runPromise(Effect.scoped(main));
