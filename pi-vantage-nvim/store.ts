import { Effect, Ref, Result, Schema } from "effect";
import { ReviewEvent, type ReviewState } from "./events.ts";
import { emptyState, reduce } from "./state.ts";

interface StoreHooks {
  persist(event: ReviewEvent): Effect.Effect<void>;
  broadcast(state: ReviewState): Effect.Effect<void>;
}

/** Batch validation precedes persistence; callers serialize changes to the store. */
export const openStore = Effect.fnUntraced(function*(hooks: StoreHooks, initial: ReviewState) {
  const state = yield* Ref.make(initial);

  const dispatch = Effect.fnUntraced(function*(...events: ReviewEvent[]) {
    const current = yield* Ref.get(state);
    let next = current;

    for (const event of events) {
      next = yield* Effect.fromResult(reduce(next, event));
    }

    if (events.length) {
      yield* Ref.set(state, next);
      yield* Effect.forEach(events, hooks.persist, { discard: true });
      yield* hooks.broadcast(next);
    }

    return next;
  });

  const setAgent = Effect.fnUntraced(function*(agent: ReviewState["agent"]) {
    const current = yield* Ref.get(state);

    if (current.agent.busy !== agent.busy || current.agent.sessionId !== agent.sessionId || current.agent.sessionName !== agent.sessionName) {
      const next = { ...current, agent, revision: current.revision + 1 };
      yield* Ref.set(state, next);
      yield* hooks.broadcast(next);
    }
  });

  return { state: Ref.get(state), dispatch, setAgent };
});

const decodeEvent = Schema.decodeUnknownResult(ReviewEvent);

/** Unknown or rejected session entries must not discard the rest of the review. */
export function replay<A>(entries: Iterable<A>, sessionId: string): ReviewState {
  let state = emptyState(sessionId);

  for (const entry of entries) {
    const event = decodeEvent(entry);

    if (Result.isSuccess(event)) {
      const next = reduce(state, event.success);

      if (Result.isSuccess(next)) {
        state = next.success;
      }
    }
  }

  return state;
}
