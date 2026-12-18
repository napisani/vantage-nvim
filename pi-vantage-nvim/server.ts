import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { Cause, Effect, Queue, Ref, Schema, Stream } from "effect";
import { decodeAction } from "./actions.ts";
import type { ErrorCode } from "./contracts.ts";
import { decodeEnvelope, encodeWire, MAX_LINE_BYTES, PROTOCOL_VERSION, type ClientEnvelope, type ServerMessage } from "./protocol.ts";
import type { Client, ReviewOperations } from "./review.ts";

export class SocketError extends Schema.TaggedError<SocketError>()("SocketError", { message: Schema.String }) {}

const io = <A>(message: string, run: () => A) => Effect.try({ try: run, catch: () => new SocketError({ message }) });
const realpath = (root: string) => io("Cannot resolve workspace", () => realpathSync(root));

export function socketDirectory(): string {
  // The platform temporary directory can exceed the Unix socket path limit.
  return `/tmp/vantage-pi-${process.getuid?.() ?? 0}`;
}

function ensurePrivateDirectory(directory: string) {
  return Effect.gen(function* () {
    const stat = yield* io("Cannot open Vantage socket directory", () => {
      mkdirSync(directory, { recursive: true, mode: 0o700 });

      return lstatSync(directory);
    });

    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      return yield* new SocketError({ message: `Vantage socket directory must be owner-only: ${directory}` });
    }
  });
}

export const workspacePrefix = (root: string) => realpath(root).pipe(
  Effect.map((canonical) => createHash("sha256").update(canonical).digest("hex").slice(0, 16)),
);

export const socketPath = (root: string, directory = socketDirectory(), pid = process.pid) => workspacePrefix(root).pipe(
  Effect.map((prefix) => join(directory, `${prefix}-${pid}.sock`)),
);

export interface ServerOptions {
  socketPath: string;
  workspaceRoot: string;
  review: Effect.Effect<ReviewOperations | undefined>;
  session: Effect.Effect<{ id: string; name?: string }>;
}

function listen(server: Server, path: string) {
  return Effect.callback<void, SocketError>((resume) => {
    const onError = () => resume(Effect.fail(new SocketError({ message: "Cannot listen on Vantage socket" })));
    server.once("error", onError);
    server.listen(path, () => {
      server.off("error", onError);
      resume(Effect.void);
    });

    return Effect.sync(() => { server.off("error", onError); });
  });
}

const oversized = Symbol("oversized frame");

export function frames(chunks: Stream.Stream<string, SocketError>): Stream.Stream<string | typeof oversized, SocketError> {
  return chunks.pipe(Stream.mapAccumArray<string, string, string | typeof oversized>(() => "", (pending, chunks) => {
    const output: (string | typeof oversized)[] = [];

    for (const chunk of chunks) {
      const parts = `${pending}${chunk}`.split("\n");
      pending = parts.pop() ?? "";

      for (const line of parts) {
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
          return ["", [...output, oversized]];
        }

        if (line.trim()) {
          output.push(line);
        }
      }

      if (Buffer.byteLength(pending) > MAX_LINE_BYTES) {
        return ["", [...output, oversized]];
      }
    }

    return [pending, output];
  }));
}

const serveConnection = Effect.fnUntraced(function*(socket: Socket, root: string, options: ServerOptions) {
  const send = (message: ServerMessage) => encodeWire(message).pipe(
    Effect.catchTag("SchemaError", () => Effect.die(new Error("Cannot encode Vantage socket message"))),
    Effect.map((line) => {
      if (!socket.destroyed && !socket.writableEnded) {
        socket.write(`${line}\n`);
      }
    }),
  );

  const client: Client = { send };
  const fail = (code: ErrorCode, message: string, id?: number) => send({ kind: "error", code, message, id });
  const attached = yield* Ref.make<ReviewOperations | undefined>(undefined);

  const handshake = Effect.fnUntraced(function*(envelope: ClientEnvelope) {
    const requested = envelope.workspaceRoot;
    const matches = requested !== undefined && (yield* realpath(requested).pipe(Effect.catchTag("SocketError", () => Effect.void))) === root;

    if (!matches) {
      yield* fail("workspace", `this Pi serves ${root}`);

      return false;
    }

    const session = yield* options.session;

    if (envelope.kind === "probe") {
      yield* send({ kind: "probe", sessionId: session.id, sessionName: session.name, workspaceRoot: root, pid: process.pid });

      return false;
    }

    if (envelope.kind !== "hello") {
      yield* fail("invalid", "expected probe or hello first");

      return false;
    }

    const review = yield* options.review;

    if (!review) {
      yield* fail("no-agent", "Pi has no active session");

      return false;
    }

    if (envelope.sessionId !== undefined && envelope.sessionId !== session.id) {
      yield* fail("session-changed", `Pi moved to session ${session.id}`);

      return false;
    }

    yield* Ref.set(attached, review);
    yield* review.addClient(client);

    return true;
  });

  const dispatch = Effect.fnUntraced(function*(review: ReviewOperations, envelope: ClientEnvelope) {
    const { id, action } = envelope;

    if (envelope.kind === "skills" && id !== undefined) {
      return yield* send({ kind: "skills", id, skills: yield* review.skills });
    }

    if (envelope.kind !== "action" || id === undefined || !action) {
      return yield* fail("invalid", "expected an action with an id", id);
    }

    yield* decodeAction(action).pipe(
      Effect.flatMap((decoded) => review.handleAction(client, decoded)),
      Effect.flatMap((result) => send({ kind: "ack", id, ...result })),
      Effect.catchTag("ReviewError", (error) => fail(error.code, error.message, id)),
    );
  });

  const receive = Effect.fnUntraced(function*(line: string | typeof oversized) {
    if (line === oversized) {
      yield* fail("invalid", "message too large");

      return false;
    }

    const envelope = yield* decodeEnvelope(line).pipe(Effect.catchTag("SchemaError", () => Effect.void));

    if (!envelope) {
      yield* fail("invalid", "expected a JSON message with v and kind");

      return true;
    }

    if (envelope.v !== PROTOCOL_VERSION) {
      yield* fail("version", `extension speaks protocol ${PROTOCOL_VERSION}, client sent ${String(envelope.v)}`);

      return false;
    }

    const review = yield* Ref.get(attached);

    if (!review) {
      return yield* handshake(envelope);
    }

    yield* dispatch(review, envelope);

    return true;
  });

  socket.setEncoding("utf8");
  const chunks = Stream.fromAsyncIterable<string, SocketError>(socket.iterator({ destroyOnReturn: false }), () => new SocketError({ message: "Vantage connection closed" }));
  yield* frames(chunks).pipe(
    Stream.runForEachWhile(receive),
    Effect.catchTag("SocketError", () => Effect.void),
    Effect.ensuring(Effect.gen(function* () {
      socket.destroySoon();
      const review = yield* Ref.get(attached);

      if (review) {
        yield* review.forgetClient(client);
      }
    })),
  );
});

/** The caller's scope owns the listener and every accepted connection. */
export const startServer = Effect.fn("startServer")(function*(options: ServerOptions) {
  yield* ensurePrivateDirectory(dirname(options.socketPath));
  const root = yield* realpath(options.workspaceRoot);
  const connections = yield* Queue.bounded<Socket, SocketError>(128);
  // Node can accept a socket before its consumer fiber starts.
  const open = new Set<Socket>();

  const server = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const listener = createServer((socket) => {
        socket.on("error", () => { socket.destroy(); });
        socket.once("close", () => { open.delete(socket); });
        open.add(socket);

        if (!Queue.offerUnsafe(connections, socket)) {
          socket.destroy();
        }
      });

      listener.on("error", () => {
        Queue.failCauseUnsafe(connections, Cause.fail(new SocketError({ message: "Vantage listener failed" })));
      });

      return listener;
    }),
    (listener) => Effect.callback<void>((resume) => {
      listener.close(() => resume(Effect.void));

      for (const socket of open) {
        socket.destroy();
      }
    }).pipe(Effect.ensuring(Queue.shutdown(connections))),
  );

  yield* listen(server, options.socketPath);
  // The owner-only directory already prevents access between listen and chmod.
  yield* io("Cannot set Vantage socket mode", () => chmodSync(options.socketPath, 0o600));
  yield* Queue.take(connections).pipe(
    Effect.flatMap((socket) => serveConnection(socket, root, options).pipe(
      Effect.tapCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("Vantage connection failed", cause)),
      Effect.forkScoped,
    )),
    Effect.forever,
    Effect.catchTag("SocketError", (error) => Effect.logError(error.message)),
    Effect.forkScoped,
  );
});
