import type { BeforeAgentStartEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Context, DateTime, Effect, Exit, Layer, ManagedRuntime, Ref, Schema, Semaphore } from "effect";
import { rejection } from "./contracts.ts";
import { ReviewEvent } from "./events.ts";
import { runGit, workspaceRoot } from "./git.ts";
import { detailsOf, MESSAGE_TYPE, Review, reviewLayer, type PiPort, type ReviewOperations, type VantageDetails } from "./review.ts";
import { socketPath, startServer, type SocketError } from "./server.ts";
import { Snapshots, snapshotsLayer } from "./snapshots.ts";
import { replay } from "./store.ts";
import { TOOLS } from "./tools.ts";

export const ENTRY_TYPE = "vantage-review";
const encodeEvent = Schema.encodeEffect(ReviewEvent);

class Session extends Context.Service<Session, {
  review: ReviewOperations;
  snapshots: Snapshots["Service"];
}>()("vantage-nvim/Session") {}

function portFor(pi: ExtensionAPI, ctx: ExtensionContext, root: string): PiPort {
  return {
    sendMessage: (content, details) => Effect.sync(() => {
      pi.sendMessage<VantageDetails>({ customType: MESSAGE_TYPE, content, display: true, details }, { triggerTurn: true, deliverAs: "followUp" });
    }),
    inform: (content, details) => Effect.sync(() => {
      pi.sendMessage<VantageDetails>({ customType: MESSAGE_TYPE, content, display: true, details }, { triggerTurn: false, deliverAs: "nextTurn" });
    }),
    appendEntry: (event) => encodeEvent(event).pipe(
      Effect.catchTag("SchemaError", () => Effect.die(new Error("Cannot encode Vantage review event"))),
      Effect.map((encoded) => pi.appendEntry(ENTRY_TYPE, encoded)),
    ),
    activateTools: () => Effect.sync(() => pi.setActiveTools([...new Set([...pi.getActiveTools(), ...TOOLS.map((t) => t.name)])])),
    session: Effect.sync(() => ({ id: ctx.sessionManager.getSessionId(), name: pi.getSessionName() })),
    skills: Effect.sync(() => pi.getCommands().flatMap((c) => c.source === "skill" ? [{ name: c.name, description: c.description }] : [])),
    now: DateTime.now.pipe(Effect.map(DateTime.formatIso)),
    git: (args) => runGit(root, args),
  };
}

function sessionLayer(pi: ExtensionAPI, ctx: ExtensionContext) {
  return Layer.unwrap(Effect.gen(function* () {
    const root = yield* workspaceRoot(ctx.cwd);
    const port = portFor(pi, ctx, root);
    const session = yield* port.session;
    const entries = ctx.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === ENTRY_TYPE ? [entry.data] : []);
    const initial = replay(entries, session.id);

    const service = Effect.gen(function* () {
      const review = yield* Review;
      const snapshots = yield* Snapshots;
      yield* review.setBusy(!ctx.isIdle());
      yield* startServer({ socketPath: yield* socketPath(root), workspaceRoot: root, review: Effect.succeed(review), session: port.session });
      yield* snapshots.prune.pipe(Effect.catchTag("GitError", () => Effect.void), Effect.forkScoped);

      return Session.of({ review, snapshots });
    });

    return Layer.effect(Session, service).pipe(Layer.provide([reviewLayer(port, initial), snapshotsLayer(root)]));
  }));
}

function promptOf(event: BeforeAgentStartEvent): string {
  if (event.messageType === "user") {
    return event.prompt;
  }

  const { content } = event.message;

  return Array.isArray(content) ? (content.find((part) => part.type === "text")?.text ?? "") : content;
}

const status = Effect.fnUntraced(function*(ctx: ExtensionContext, review?: ReviewOperations) {
  const open = review ? (yield* review.state).threads.filter((t) => !t.resolved && t.status !== "cancelled").length : 0;
  ctx.ui.setStatus("vantage", `vantage · ${open} open`);
});

export default function piVantageNvim(pi: ExtensionAPI): void {
  const active = Ref.makeUnsafe<ManagedRuntime.ManagedRuntime<Session, SocketError> | undefined>(undefined);
  const prompt = Ref.makeUnsafe("");
  const lifecycle = Semaphore.makeUnsafe(1);
  const close = Ref.getAndSet(active, undefined).pipe(Effect.flatMap((runtime) => runtime?.disposeEffect ?? Effect.void));
  const current = () => Effect.runSync(Ref.get(active));

  pi.on("session_start", (_event, ctx) => Effect.runPromise(lifecycle.withPermit(Effect.gen(function* () {
    yield* close;

    // Print and RPC sessions must not advertise an editor endpoint.
    if (ctx.mode !== "tui") {
      return;
    }

    const runtime = ManagedRuntime.make(sessionLayer(pi, ctx));
    yield* runtime.contextEffect.pipe(
      Effect.flatMap((context) => status(ctx, Context.get(context, Session).review)),
      Effect.flatMap(() => Ref.set(active, runtime)),
      Effect.onExit((exit) => Exit.isFailure(exit) ? runtime.disposeEffect : Effect.void),
    );
  }))));

  pi.on("session_shutdown", () => Effect.runPromise(lifecycle.withPermit(close)));

  pi.on("before_agent_start", (event) => {
    Effect.runSync(Ref.set(prompt, promptOf(event)));
  });

  pi.on("agent_start", (_event, ctx) => {
    const label = Effect.runSync(Ref.getAndSet(prompt, ""));
    const runtime = current();

    if (!runtime) {
      return Effect.runPromise(status(ctx));
    }

    // Pi awaits this hook before the first model request can edit the tree.
    return runtime.runPromise(Effect.gen(function* () {
      const { review, snapshots } = yield* Session;
      yield* review.setBusy(true);
      yield* status(ctx, review);
      const start = yield* snapshots.take("vantage: before turn").pipe(Effect.catchTags({ GitError: () => Effect.void, ScratchIndexError: () => Effect.void }));

      if (start) {
        yield* review.turnStarted(start, label);
      }
    }));
  });

  pi.on("agent_end", (_event, ctx) => {
    const runtime = current();

    if (!runtime) {
      return Effect.runPromise(status(ctx));
    }

    return runtime.runPromise(Effect.gen(function* () {
      const { review, snapshots } = yield* Session;
      yield* review.setBusy(false);
      yield* status(ctx, review);
      const end = yield* snapshots.take("vantage: after turn").pipe(Effect.catchTags({ GitError: () => Effect.void, ScratchIndexError: () => Effect.void }));

      if (end) {
        yield* review.turnEnded(end);
      }
    }));
  });

  pi.on("message_start", (event) => current()?.runPromise(Session.pipe(
    Effect.flatMap(({ review }) => review.delivered(detailsOf(event.message))),
  )));

  pi.on("context", (event) => current()?.runPromise(Session.pipe(
    Effect.flatMap(({ review }) => review.rewriteContext(event.messages)),
    Effect.map((messages) => messages ? { messages } : undefined),
  )));

  for (const tool of TOOLS) {
    pi.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      defaultActive: tool.alwaysActive,
      executionMode: "sequential",
      execute(_id, params, signal, _onUpdate, ctx) {
        const runtime = current();

        if (!runtime) {
          return Effect.runPromise(rejection("invalid", "pi-vantage-nvim serves only the interactive Pi TUI"), { signal });
        }

        return runtime.runPromise(Effect.gen(function* () {
          const { review } = yield* Session;
          const text = yield* tool.run(review, params);
          yield* status(ctx, review);

          return { content: [{ type: "text" as const, text }], details: undefined };
        }), { signal });
      },
    });
  }
}
