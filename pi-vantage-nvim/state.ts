import { Match, Result } from "effect";
import { rejection } from "./contracts.ts";
import { applyDelivery, applyWithdrawal } from "./outbox.ts";
import { isOpen, isSettled } from "./thread-status.ts";
import type { Iso, RequestUpdate, ReviewEvent, ReviewState, Thread, ThreadKind } from "./events.ts";

/** Turns kept in state; older snapshots stay in git until their refs expire. */
export const MAX_TURNS = 50;


export function emptyState(sessionId = ""): ReviewState {
  return {
    version: 1,
    revision: 0,
    base: null,
    threads: [],
    tours: [],
    nextId: { Q: 1, R: 1, W: 1, T: 1, tour: 1, message: 1 },
    round: 0,
    outbox: [],
    turns: [],
    agent: { busy: false, sessionId },
  };
}

const PREFIX = { question: "Q", change: "R", walkthrough: "W", diffTour: "T" } as const satisfies Record<ThreadKind, string>;

export function prefixOf(kind: ThreadKind): "Q" | "R" | "W" | "T" {
  return PREFIX[kind];
}

export const threadOf = (state: ReviewState, id: string) => Result.gen(function* () {
  const thread = state.threads.find((t) => t.id === id);

  if (!thread) {
    return yield* Result.fail(rejection("unknown-id", `no thread ${id}`));
  }

  return thread;
});


export const changeOf = (state: ReviewState, id: string) => Result.gen(function* () {
  const thread = (yield* threadOf(state, id));

  if (thread.kind !== "change") {
    return yield* Result.fail(rejection("invalid", `${id} is not a change request`));
  }

  return thread;
});

const lastUserMessage = (thread: Thread) => Result.gen(function* () {
  const message = thread.messages.findLast((m) => m.role === "user");

  if (!message) {
    return yield* Result.fail(rejection("invalid", `${thread.id} has no user message`));
  }

  return message;
});

const followUp = (thread: Thread, text: string, lens: string | undefined, at: Iso) => Result.gen(function* () {
  if (!isSettled(thread)) {
    return yield* Result.fail(rejection("bad-transition", `${thread.id} is ${thread.status}; ${thread.status === "pending" ? "edit it instead" : "wait for the agent's reply"}`));
  }

  thread.messages.push({ role: "user", text, at });
  thread.lens = lens;
  thread.resolved = false;
  thread.updatedAt = at;

  if (thread.kind === "change") {
    thread.status = "pending";
    delete thread.round;
  } else {
    thread.status = "sent";
  }
});

const cancel = (thread: Thread, at: Iso) => Result.gen(function* () {
  if (isSettled(thread)) {
    return yield* Result.fail(rejection("bad-transition", `${thread.id} is already ${thread.status}`));
  }

  thread.status = "cancelled";
  thread.updatedAt = at;
});

const applyUpdate = (state: ReviewState, update: RequestUpdate, at: Iso) => Result.gen(function* () {
  const request = (yield* changeOf(state, update.requestId));

  if (!isOpen(request)) {
    return yield* Result.fail(rejection("bad-transition", `${request.id} is ${request.status}, not waiting for an update`));
  }

  request.status = update.status;
  request.messages.push({ role: "agent", text: update.reply, at });
  request.updatedAt = at;

  if (update.anchor) {
    request.anchor = { ...update.anchor, text: update.anchor.text ?? request.anchor?.text ?? "" };
  }
});

const postAnswer = (state: ReviewState, event: Extract<ReviewEvent, { type: "answer.posted" }>) => Result.gen(function* () {
  const thread = (yield* threadOf(state, event.id));

  if (thread.kind === "change") {
    return yield* Result.fail(rejection("invalid", `${thread.id} is a change request; report it with vantage_request_update`));
  }

  if (!isOpen(thread)) {
    return yield* Result.fail(rejection("bad-transition", `${thread.id} is ${thread.status}, not waiting for an answer`));
  }

  thread.messages.push({ role: "agent", text: event.text, at: event.at, refs: event.refs.length ? event.refs : undefined });
  thread.status = thread.kind === "question" ? "answered" : "failed";
  thread.updatedAt = event.at;
});

const publishTour = (state: ReviewState, event: Extract<ReviewEvent, { type: "tour.published" }>) => Result.gen(function* () {
  const { tour } = event;

  if (tour.requestId) {
    const request = (yield* threadOf(state, tour.requestId));

    if (request.kind !== tour.kind) {
      return yield* Result.fail(rejection("invalid", `${request.id} asked for a ${request.kind}, not a ${tour.kind}`));
    }

    if (!isOpen(request)) {
      return yield* Result.fail(rejection("bad-transition", `${request.id} is ${request.status}, not waiting for a tour`));
    }

    request.status = "done";
    request.tourId = tour.id;
    request.messages.push({ role: "agent", text: `Published "${tour.title}" (${tour.stops.length} stops).`, at: event.at });
    request.updatedAt = event.at;
  }

  state.tours = [...state.tours.filter((t) => t.kind !== tour.kind), tour];
  state.nextId.tour = Math.max(state.nextId.tour, Number(tour.id.replace(/^tour-/, "")) + 1);
});


const applied = Result.succeed(undefined);

const applyEvent = (state: ReviewState, event: ReviewEvent) => Match.value(event).pipe(Match.discriminatorsExhaustive("type")({
  "thread.created": (e) => Result.gen(function* () {
    const { thread } = e;

    if (state.threads.some((t) => t.id === thread.id)) {
      return yield* Result.fail(rejection("invalid", `${thread.id} already exists`));
    }

    state.threads.push(thread);
    const prefix = prefixOf(thread.kind);
    state.nextId[prefix] = Math.max(state.nextId[prefix], Number(thread.id.slice(1)) + 1);
  }),
  "thread.followUp": (e) => Result.gen(function* () {
    yield* followUp((yield* threadOf(state, e.id)), e.text, e.lens, e.at);
  }),
  "thread.edited": (e) => Result.gen(function* () {
    const request = (yield* changeOf(state, e.id));

    if (request.status !== "pending") {
      return yield* Result.fail(rejection("bad-transition", `${e.id} is ${request.status}; only pending requests can be edited`));
    }

    (yield* lastUserMessage(request)).text = e.text;
    request.updatedAt = e.at;
  }),
  "thread.deleted": (e) => Result.gen(function* () {
    const request = (yield* changeOf(state, e.id));

    if (request.status !== "pending") {
      return yield* Result.fail(rejection("bad-transition", `${e.id} is ${request.status}; only pending requests can be deleted`));
    }

    state.threads = state.threads.filter((t) => t.id !== e.id);
  }),
  "thread.resolved": (e) => Result.gen(function* () {
    const thread = (yield* threadOf(state, e.id));
    thread.resolved = e.resolved;
    thread.updatedAt = e.at;
  }),
  "threads.clearResolved": () => {
    state.threads = state.threads.filter((t) => !t.resolved);

    return applied;
  },
  "round.sent": (e) => Result.gen(function* () {
    for (const id of e.ids) {
      const request = (yield* changeOf(state, id));

      if (request.status !== "pending") {
        return yield* Result.fail(rejection("bad-transition", `${id} is ${request.status}, not pending`));
      }

      request.status = "sent";
      request.round = e.round;
      request.updatedAt = e.at;
    }

    state.round = Math.max(state.round, e.round);
  }),
  "round.recalled": (e) => Result.gen(function* () {
    for (const id of e.ids) {
      const request = (yield* changeOf(state, id));

      if (request.status !== "sent") {
        return yield* Result.fail(rejection("busy-recall", `${id} is ${request.status}; only requests the agent has not started can be recalled`));
      }

      request.status = "pending";
      delete request.round;
      request.updatedAt = e.at;
    }
  }),
  "thread.cancelled": (e) => Result.gen(function* () {
    yield* cancel((yield* threadOf(state, e.id)), e.at);
  }),
  "message.queued": (e) => {
    state.outbox.push({ messageId: e.messageId, ids: e.ids, delivered: false, withdrawn: [] });
    state.nextId.message = Math.max(state.nextId.message, Number(e.messageId.replace(/^m/, "")) + 1);

    return applied;
  },
  "message.delivered": (e) => {
    applyDelivery(state, e.messageId, e.at);

    return applied;
  },
  "message.withdrawn": (e) => {
    applyWithdrawal(state, e.messageId, e.ids);

    return applied;
  },
  "answer.posted": (e) => Result.gen(function* () {
    yield* postAnswer(state, e);
  }),
  "requests.updated": (e) => Result.gen(function* () {
    for (const update of e.updates) {
      yield* applyUpdate(state, update, e.at);
    }
  }),
  "tour.published": (e) => Result.gen(function* () {
    yield* publishTour(state, e);
  }),
  "tours.cleared": (e) => {
    state.tours = e.kind ? state.tours.filter((t) => t.kind !== e.kind) : [];

    return applied;
  },
  "base.set": (e) => {
    state.base = e.base;

    return applied;
  },
  "base.cleared": () => {
    state.base = null;

    return applied;
  },
  "turn.started": (e) => Result.gen(function* () {
    const { turn } = e;
    const last = state.turns.at(-1);

    if (last && turn.n <= last.n) {
      return yield* Result.fail(rejection("invalid", `turn ${turn.n} is not after turn ${last.n}`));
    }

    state.turns = [...state.turns, turn].slice(-MAX_TURNS);
  }),
  "turn.ended": (e) => Result.gen(function* () {
    const turn = state.turns.find((t) => t.n === e.n);

    if (!turn || turn.end) {
      return yield* Result.fail(rejection("bad-transition", `turn ${e.n} is not running`));
    }

    turn.end = e.end;
    turn.endedAt = e.at;
  }),
}));

/** Applies a single event without mutating the input state or event. */
export const reduce = (state: ReviewState, event: ReviewEvent) => Result.gen(function* () {
  const next = structuredClone(state);
  yield* applyEvent(next, structuredClone(event));
  next.revision = state.revision + 1;

  return next;
});
