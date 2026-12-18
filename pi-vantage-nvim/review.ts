// The extension's behavior with Pi behind a port: client actions in, events and
// agent messages out, reply tools validated and applied. index.ts wires Pi to it.
import { Context, Effect, HashMap, HashSet, Layer, Option, Ref, Result, Schema, Semaphore } from "effect";
import { rejection, type ReviewError } from "./contracts.ts";
import type { GitError } from "./git.ts";
import type { AnnotateRequest, ClientAction } from "./actions.ts";
import * as messages from "./messages.ts";
import type { ServerMessage } from "./protocol.ts";
import {
  changeOf,
  isOpen,
  prefixOf,
  threadOf,
  undeliveredFor,
} from "./state.ts";
import {
  type ChangeRequest,
  type CodeRef,
  type Iso,
  type RequestUpdate,
  type ReviewEvent,
  type ReviewState,
  type Thread,
  type ThreadId,
  type ThreadKind,
  type Tour,
  type TourRequest,
  type TourStop,
} from "./events.ts";
import { openStore } from "./store.ts";

export const MESSAGE_TYPE = "vantage";

export const DetailsSchema = Schema.Struct({
  messageId: Schema.optional(Schema.String),
  ids: Schema.Array(Schema.String),
  annotateId: Schema.optional(Schema.String),
});

/** Rides on every agent message so delivery and withdrawal can be traced back to threads. */
export type VantageDetails = typeof DetailsSchema.Type;

/** What an accepted action reports back to the client that sent it. */
export interface ActionResult {
  threadId?: ThreadId;
  annotateId?: `A${number}`;
}

/** Everything the review needs from Pi; tests supply a fake. */
export interface PiPort {
  /** Starts a turn when idle; queued after the current run otherwise. */
  sendMessage(content: string, details: VantageDetails): Effect.Effect<void>;
  /** Seen on the agent's next turn without starting one. */
  inform(content: string, details: VantageDetails): Effect.Effect<void>;
  appendEntry(event: ReviewEvent): Effect.Effect<void>;
  /** Switches on the reply tools that only make sense once Vantage has asked something. */
  activateTools(): Effect.Effect<void>;
  session: Effect.Effect<{ id: string; name?: string }>;
  skills: Effect.Effect<readonly { name: string; description?: string }[]>;
  now: Effect.Effect<Iso>;
  /** Runs git in the workspace and returns trimmed stdout; rejects on failure. */
  git(args: string[]): Effect.Effect<string, GitError>;
}

export interface Client {
  send(message: ServerMessage): Effect.Effect<void>;
}

interface PendingAnnotate {
  id: `A${number}`;
  client: Client;
  request: AnnotateRequest;
  /** The agent has seen the message, so cancelling needs a notice rather than a rewrite. */
  delivered: boolean;
}

/** A custom message as Pi hands it to a `context` handler. */
export interface ContextMessage {
  role: string;
  customType?: string;
  content?: unknown;
  details?: unknown;
}

/** A tour stop as the agent sends it; the side defaults to current code. */
type StopInput = { ref: CodeRef; title: string; note: string };

const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[^\0\n\\]+$/;

const checkRef = Effect.fnUntraced(function*(ref: CodeRef, label: string) {
  if (!SAFE_PATH.test(ref.path)) {
    return yield* rejection("invalid", `${label}: path must be workspace-relative without . or .. segments`);
  }

  if (ref.endLine < ref.startLine) {
    return yield* rejection("invalid", `${label}: endLine is before startLine`);
  }
});

/** The Vantage details on a transcript message, or undefined for every other message. */
const decodeDetails = Schema.decodeUnknownResult(DetailsSchema);
const isText = Schema.is(Schema.String);

export function detailsOf(message: ContextMessage): VantageDetails | undefined {
  if (message.role !== "custom" || message.customType !== MESSAGE_TYPE) {
    return undefined;
  }

  const { details } = message;

  return Result.getOrUndefined(decodeDetails(details));
}

function newId(state: ReviewState, kind: ThreadKind): ThreadId {
  const prefix = prefixOf(kind);

  return `${prefix}${state.nextId[prefix]}`;
}

function messageFor(thread: Thread): (state: ReviewState) => string {
  return (state) => {
    const current = Result.getOrThrow(threadOf(state, thread.id));

    switch (current.kind) {
      case "question": return messages.question(state, current);
      case "change": return messages.round(state, current.round ?? state.round, [current]);
      case "walkthrough": return messages.walkthrough(state, current);
      case "diffTour": return messages.diffTour(state, current);
    }
  };
}

function withdrawals(state: ReviewState, ids: ThreadId[]): ReviewEvent[] {
  const byMessage = new Map<string, ThreadId[]>();

  for (const id of ids) {
    for (const { messageId } of undeliveredFor(state, id)) {
      byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), id]);
    }
  }

  return [...byMessage].map(([messageId, withdrawn]) => ({ type: "message.withdrawn", messageId, ids: withdrawn }));
}

const prepareStops = Effect.fnUntraced(function*(stops: readonly StopInput[]) {
  if (!stops.length) {
    return yield* rejection("invalid", "a tour needs at least one stop");
  }

  return yield* Effect.forEach(stops, (stop, i) => checkRef(stop.ref, `stops[${i}].ref`).pipe(
    Effect.as({ ...stop, ref: { ...stop.ref, side: stop.ref.side ?? "current" } } satisfies TourStop),
  ));
});

const makeReview = Effect.fn("makeReview")(function*(port: PiPort, initial: ReviewState) {
  const clients = yield* Ref.make(HashSet.empty<Client>());
  const annotations = yield* Ref.make(HashMap.empty<string, PendingAnnotate>());
  const closedAnnotates = yield* Ref.make(HashMap.empty<string, "withdrawn" | "cancelled">());
  const nextAnnotate = yield* Ref.make(1);
  const activated = yield* Ref.make(false);
  const serial = yield* Semaphore.make(1);
  const broadcast = (message: ServerMessage) => Ref.get(clients).pipe(Effect.flatMap(Effect.forEach((client) => client.send(message), { discard: true })));
  const store = yield* openStore({ persist: (event) => port.appendEntry(event), broadcast: (state) => broadcast({ kind: "state", state }) }, initial);

  const activate = Effect.fnUntraced(function* () {
    if (!(yield* Ref.getAndSet(activated, true))) {
      yield* port.activateTools();
    }
  });

  const addClient = Effect.fnUntraced(function*(client: Client) {
    yield* Ref.update(clients, (current) => HashSet.add(current, client));
    yield* client.send({ kind: "state", state: yield* store.state });
  });

  const send = Effect.fnUntraced(function*(events: ReviewEvent[], ids: ThreadId[], build: (state: ReviewState) => string) {
    const messageId = `m${(yield* store.state).nextId.message}`;
    const state = (yield* store.dispatch(...events, { type: "message.queued", messageId, ids }));
    yield* activate();
    yield* port.sendMessage(build(state), { messageId, ids });
  });

  const handleAction = Effect.fnUntraced(function*(client: Client, action: ClientAction): Effect.fn.Return<ActionResult, ReviewError> {
    const at = (yield* port.now);

    switch (action.type) {
      case "ask":
      case "walkthrough":
      case "diffTour":
        return { threadId: (yield* create(action, at)) };
      case "request":
        return { threadId: (yield* request(action, at)) };
      case "edit":
        yield* store.dispatch({ type: "thread.edited", id: (yield* id(action.threadId)), text: action.text, at });

        return {};
      case "delete":
        yield* store.dispatch({ type: "thread.deleted", id: (yield* id(action.threadId)) });

        return {};
      case "followUp":
        yield* followUp(action.threadId, action.text, action.lens, at);

        return { threadId: (yield* id(action.threadId)) };
      case "sendRound":
        yield* sendRound(at);

        return {};
      case "recallRound":
        yield* recall(at);

        return {};
      case "cancel":
        yield* cancel((yield* id(action.threadId)), at);

        return {};
      case "resolve":
        yield* store.dispatch({ type: "thread.resolved", id: (yield* id(action.threadId)), resolved: action.resolved, at });

        return {};
      case "clearResolved":
        yield* store.dispatch({ type: "threads.clearResolved", at });

        return {};
      case "clearTours":
        yield* store.dispatch({ type: "tours.cleared", kind: action.kind, at });

        return {};
      case "setBase":
        yield* store.dispatch({ type: "base.set", base: action.base, at });

        return {};
      case "clearBase":
        yield* store.dispatch({ type: "base.cleared", at });

        return {};
      case "annotate":
        return { annotateId: (yield* annotate(client, action.request)) };
      case "cancelAnnotate":
        yield* cancelAnnotate(action.annotateId);

        return {};
    }
  });

  const id = Effect.fnUntraced(function*(threadId: string) {
    return (yield* Effect.fromResult(threadOf(yield* store.state, threadId))).id;
  });

  const create = Effect.fnUntraced(function*(action: Extract<ClientAction, { type: "ask" | "walkthrough" | "diffTour" }>, at: Iso) {
    const kind = action.type === "ask" ? "question" : action.type;
    const id = newId(yield* store.state, kind);
    const base = { id, messages: [{ role: "user" as const, text: action.text, at }], lens: action.lens, resolved: false, createdAt: at, updatedAt: at };
    let thread: Thread;

    if (action.type === "ask") {
      thread = { ...base, kind: "question", status: "sent", anchor: action.anchor, preset: action.preset };
    } else if (action.type === "walkthrough") {
      thread = { ...base, kind: "walkthrough", status: "sent", anchor: action.anchor };
    } else {
      thread = { ...base, kind: "diffTour", status: "sent", comparison: { base: action.base, target: action.target } };
    }

    yield* send([{ type: "thread.created", thread, at }], [id], messageFor(thread));

    return id;
  });

  const request = Effect.fnUntraced(function*(action: Extract<ClientAction, { type: "request" }>, at: Iso) {
    const id = newId(yield* store.state, "change");

    const thread: ChangeRequest = {
      id,
      kind: "change",
      status: "pending",
      anchor: action.anchor,
      messages: [{ role: "user", text: action.text, at }],
      lens: action.lens,
      resolved: false,
      createdAt: at,
      updatedAt: at,
    };

    const created: ReviewEvent = { type: "thread.created", thread, at };

    if (!action.sendNow) {
      yield* store.dispatch(created);

      return id;
    }

    const number = (yield* store.state).round + 1;
    yield* send([created, { type: "round.sent", round: number, ids: [id], at }], [id], (state) => messages.round(state, number, [Result.getOrThrow(changeOf(state, id))]));

    return id;
  });

  const followUp = Effect.fnUntraced(function*(threadId: string, text: string, lens: string | undefined, at: Iso) {
    const thread = (yield* Effect.fromResult(threadOf(yield* store.state, threadId)));
    const event: ReviewEvent = { type: "thread.followUp", id: thread.id, text, lens, at };

    if (thread.kind === "change") {
      yield* store.dispatch(event);

      return;
    }

    yield* send([event], [thread.id], messageFor(thread));
  });

  const sendRound = Effect.fnUntraced(function*(at: Iso) {
    const pending = (yield* store.state).threads.filter((t): t is ChangeRequest => t.kind === "change" && t.status === "pending");

    if (!pending.length) {
      return yield* rejection("invalid", "no pending change requests to send");
    }

    const ids = pending.map((t) => t.id);
    const number = (yield* store.state).round + 1;
    (yield* send([{ type: "round.sent", round: number, ids, at }], ids, (state) =>
      messages.round(
        state,
        number,
        ids.map((id) => Result.getOrThrow(changeOf(state, id))),
      ),
    ));
  });

  const recall = Effect.fnUntraced(function*(at: Iso) {
    const sent = (yield* store.state).threads.filter((t): t is ChangeRequest => t.kind === "change" && isOpen(t));

    if (!sent.length) {
      return yield* rejection("invalid", "no sent change requests to recall");
    }

    const working = sent.filter((t) => t.status === "working").map((t) => t.id);

    if (working.length) {
      return yield* rejection("busy-recall", `the agent already started ${working.join(", ")}; cancel instead`);
    }

    const ids = sent.map((t) => t.id);
    yield* store.dispatch({ type: "round.recalled", ids, at }, ...withdrawals(yield* store.state, ids));
  });

  const cancel = Effect.fnUntraced(function*(id: ThreadId, at: Iso) {
    const thread = (yield* Effect.fromResult(threadOf(yield* store.state, id)));
    const working = thread.status === "working";
    yield* store.dispatch({ type: "thread.cancelled", id, at }, ...withdrawals(yield* store.state, [id]));

    if (working) {
      yield* port.inform(messages.cancelled(id), { ids: [id] });
    }
  });

  const annotate = Effect.fnUntraced(function*(client: Client, request: AnnotateRequest) {
    const annotateId: `A${number}` = `A${yield* Ref.getAndUpdate(nextAnnotate, (n) => n + 1)}`;
    yield* Ref.update(annotations, (pending) => HashMap.set(pending, annotateId, { id: annotateId, client, request, delivered: false }));
    yield* activate();
    yield* port.sendMessage(messages.annotate({ annotateId, ...request }), { ids: [], annotateId });

    return annotateId;
  });

  const cancelAnnotate = Effect.fnUntraced(function*(annotateId: string) {
    const pending = HashMap.get(yield* Ref.get(annotations), annotateId);

    if (Option.isNone(pending)) {
      return;
    }

    yield* Ref.update(annotations, HashMap.remove(annotateId));

    if (pending.value.delivered) {
      yield* Ref.update(closedAnnotates, (closed) => HashMap.set(closed, annotateId, "cancelled"));
      yield* port.inform(messages.cancelled(annotateId), { ids: [], annotateId });

      return;
    }

    yield* Ref.update(closedAnnotates, (closed) => HashMap.set(closed, annotateId, "withdrawn"));
  });

  const setBusy = Effect.fnUntraced(function*(busy: boolean) {
    const session = (yield* port.session);
    yield* store.setAgent({ busy, sessionId: session.id, sessionName: session.name });
  });

  const turnStarted = Effect.fnUntraced(function*(start: string, prompt: string) {
    const n = ((yield* store.state).turns.at(-1)?.n ?? 0) + 1;
    const label = prompt.trim().split("\n", 1)[0].slice(0, 200);
    yield* store.dispatch({ type: "turn.started", turn: { n, prompt: label, start, startedAt: (yield* port.now) } });
  });

  const turnEnded = Effect.fnUntraced(function*(end: string) {
    const last = (yield* store.state).turns.at(-1);

    if (last && !last.end) {
      yield* store.dispatch({ type: "turn.ended", n: last.n, end, at: (yield* port.now) });
    }
  });

  const delivered = Effect.fnUntraced(function*(details: VantageDetails | undefined) {
    if (details?.annotateId) {
      yield* Ref.update(annotations, HashMap.modify(details.annotateId, (pending) => ({ ...pending, delivered: true })));
    }

    const messageId = details?.messageId;

    if (messageId && (yield* store.state).outbox.some((m) => m.messageId === messageId && !m.delivered)) {
      yield* store.dispatch({ type: "message.delivered", messageId, at: (yield* port.now) });
    }
  });

  const rewriteContext = Effect.fnUntraced(function*<M extends ContextMessage>(transcript: M[]) {
    const closed = yield* Ref.get(closedAnnotates);
    let changed = false;

    const rewritten = yield* Effect.forEach(transcript, Effect.fnUntraced(function*(message) {
      const details = detailsOf(message);

      if (details?.annotateId && Option.contains(HashMap.get(closed, details.annotateId), "withdrawn")) {
        changed = true;

        return { ...message, content: messages.withdrawnAll([details.annotateId]) };
      }

      if (details?.annotateId) {
        yield* delivered(details);
      }

      const outgoing = details?.messageId ? (yield* store.state).outbox.find((m) => m.messageId === details.messageId) : undefined;

      if (!outgoing) {
        return message;
      }

      yield* delivered(details);

      if (!outgoing.withdrawn.length) {
        return message;
      }

      changed = true;
      const all = outgoing.ids.every((id) => outgoing.withdrawn.includes(id));
      const original = isText(message.content) ? message.content : "";

      return { ...message, content: all ? messages.withdrawnAll(outgoing.withdrawn) : `${original}${messages.withdrawnNote(outgoing.withdrawn)}` };
    }));

    return changed ? rewritten : undefined;
  });

  const answer = Effect.fnUntraced(function*(params: { threadId: string; text: string; refs?: readonly CodeRef[] }) {
    const refs = params.refs ?? [];
    yield* Effect.forEach(refs, (ref, i) => checkRef(ref, `refs[${i}]`), { discard: true });
    const thread = (yield* Effect.fromResult(threadOf(yield* store.state, params.threadId)));
    yield* refuseCancelled(thread);
    yield* store.dispatch({ type: "answer.posted", id: thread.id, text: params.text, refs: [...refs], at: (yield* port.now) });

    return `Answered ${thread.id} in Neovim.`;
  });

  const refuseCancelled = Effect.fnUntraced(function*(thread: Thread) {
    if (thread.status === "cancelled") {
      return yield* rejection("bad-transition", `${thread.id} was cancelled by the user; leave it out`);
    }
  });

  const requestUpdate = Effect.fnUntraced(function*(params: { updates: readonly (Omit<RequestUpdate, "requestId"> & { requestId: string })[] }) {
    const state = yield* store.state;
    const touched = new Set<number>();

    const updates = yield* Effect.forEach(params.updates, Effect.fnUntraced(function*(update) {
      const request = yield* Effect.fromResult(changeOf(state, update.requestId));
      yield* refuseCancelled(request);

      if (request.round !== undefined) {
        touched.add(request.round);
      }

      if (update.anchor) {
        yield* checkRef(update.anchor, `${update.requestId}.anchor`);
      }

      return { ...update, requestId: request.id };
    }));

    const named = new Set<string>(updates.map((u) => u.requestId));
    const missing = state.threads.filter((t) => t.kind === "change" && isOpen(t) && t.round !== undefined && touched.has(t.round) && !named.has(t.id)).map((t) => t.id);

    if (missing.length) {
      return yield* rejection("invalid", `report every request of the round in one call; missing ${missing.join(", ")}`);
    }

    yield* store.dispatch({ type: "requests.updated", updates, at: yield* port.now });

    return `Updated ${updates.map((u) => `${u.requestId} ${u.status}`).join(", ")}.`;
  });

  const requestFor = Effect.fnUntraced(function*(requestId: string | undefined, kind: TourRequest["kind"]) {
    if (!requestId) {
      return undefined;
    }

    const request = (yield* Effect.fromResult(threadOf(yield* store.state, requestId)));
    yield* refuseCancelled(request);

    if (request.kind !== kind) {
      return yield* rejection("invalid", `${requestId} asked for a ${request.kind}`);
    }

    return request.id;
  });

  const publish = Effect.fnUntraced(function*(tour: Tour) {
    yield* store.dispatch({ type: "tour.published", tour, at: tour.createdAt });
    yield* broadcast({ kind: "published", tourId: tour.id, unrequested: !tour.requestId });

    return `Published ${tour.kind === "walkthrough" ? "walkthrough" : "diff tour"} "${tour.title}" with ${tour.stops.length} stops to Neovim.`;
  });

  const walkthrough = Effect.fnUntraced(function*(params: { requestId?: string; title: string; summary: string; stops: readonly StopInput[] }) {
    const requestId = (yield* requestFor(params.requestId, "walkthrough"));

    const tour: Tour = {
      id: `tour-${(yield* store.state).nextId.tour}`,
      kind: "walkthrough",
      title: params.title,
      summary: params.summary,
      stops: yield* prepareStops(params.stops),
      requestId,
      createdAt: (yield* port.now),
    };

    return (yield* publish(tour));
  });

  const commit = Effect.fnUntraced(function*(ref: string, label: string) {
    if (ref.startsWith("-")) {
      return yield* rejection("invalid", `${label}: not a commit`);
    }

    return yield* port.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).pipe(
      Effect.mapError(() => rejection("invalid", `${label}: ${ref} does not name a commit in this repository`)),
    );
  });

  const diffTour = Effect.fnUntraced(function*(params: { requestId?: string; title: string; summary: string; comparison: { base: string; target: string }; stops: readonly StopInput[] }): Effect.fn.Return<string, ReviewError> {
    const requestId = (yield* requestFor(params.requestId, "diffTour"));
    const stops = yield* prepareStops(params.stops);
    const base = (yield* commit(params.comparison.base, "comparison.base"));

    const target: NonNullable<Tour["comparison"]>["target"] =
      params.comparison.target === "worktree" ? { kind: "worktree", head: (yield* commit("HEAD", "HEAD")) } : { kind: "commit", commit: (yield* commit(params.comparison.target, "comparison.target")) };

    return yield* exclusive(Effect.gen(function* () {
      const tour: Tour = {
        id: `tour-${(yield* store.state).nextId.tour}`,
        kind: "diffTour",
        title: params.title,
        summary: params.summary,
        comparison: { base, target },
        stops,
        requestId,
        createdAt: (yield* port.now),
      };

      return (yield* publish(tour));
    }));
  });

  const annotateReply = Effect.fnUntraced(function*(params: { annotateId: string; blocks: readonly { line: number; text: string }[] }) {
    const pending = HashMap.get(yield* Ref.get(annotations), params.annotateId);

    if (Option.isNone(pending)) {
      if (HashMap.has(yield* Ref.get(closedAnnotates), params.annotateId)) {
        return yield* rejection("bad-transition", `${params.annotateId} was cancelled by the user; leave it out`);
      }

      return yield* rejection("unknown-id", `no open annotate request ${params.annotateId}`);
    }

    const candidates = new Set(pending.value.request.lines.map((l) => l.line));
    const outside = params.blocks.filter((b) => !candidates.has(b.line)).map((b) => b.line);

    if (outside.length) {
      return yield* rejection("invalid", `lines ${outside.join(", ")} are not candidate lines`);
    }

    if (params.blocks.length > pending.value.request.budget) {
      return yield* rejection("invalid", `at most ${pending.value.request.budget} blocks`);
    }

    yield* Ref.update(annotations, HashMap.remove(params.annotateId));
    const blocks = params.blocks.filter((b) => b.text.trim());
    yield* pending.value.client.send({ kind: "annotations", annotateId: pending.value.id, path: pending.value.request.path, blocks });

    return `Sent ${blocks.length} annotation${blocks.length === 1 ? "" : "s"} to Neovim.`;
  });

  const forgetClient = Effect.fnUntraced(function*(client: Client) {
    yield* Ref.update(clients, HashSet.remove(client));

    const ids: string[] = [];

    for (const [id, pending] of yield* Ref.get(annotations)) {
      if (pending.client === client) {
        ids.push(id);
      }
    }

    // Pi should see cancellations in the order it saw the requests.
    ids.sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)));
    yield* Effect.forEach(ids, cancelAnnotate, { discard: true });
  });

  const exclusive = <A, E>(operation: Effect.Effect<A, E>) => serial.withPermit(Effect.uninterruptible(operation));

  if (initial.threads.length) {
    yield* activate();
  }

  return {
    state: store.state,
    addClient: (client: Client) => exclusive(addClient(client)),
    forgetClient: (client: Client) => exclusive(forgetClient(client)),
    handleAction: (client: Client, action: ClientAction) => exclusive(handleAction(client, action)),
    skills: port.skills,
    setBusy: (busy: boolean) => exclusive(setBusy(busy)),
    turnStarted: (start: string, prompt: string) => exclusive(turnStarted(start, prompt)),
    turnEnded: (end: string) => exclusive(turnEnded(end)),
    delivered: (details: VantageDetails | undefined) => exclusive(delivered(details)),
    rewriteContext: <M extends ContextMessage>(transcript: M[]) => exclusive(rewriteContext(transcript)),
    answer: (params: Parameters<typeof answer>[0]) => exclusive(answer(params)),
    requestUpdate: (params: Parameters<typeof requestUpdate>[0]) => exclusive(requestUpdate(params)),
    walkthrough: (params: Parameters<typeof walkthrough>[0]) => exclusive(walkthrough(params)),
    diffTour,
    annotateReply: (params: Parameters<typeof annotateReply>[0]) => exclusive(annotateReply(params)),
  };
});

export type ReviewOperations = Effect.Success<ReturnType<typeof makeReview>>;

export class Review extends Context.Service<Review, ReviewOperations>()("vantage-nvim/Review") {}

export const reviewLayer = (port: PiPort, initial: ReviewState) => Layer.effect(Review, makeReview(port, initial));
