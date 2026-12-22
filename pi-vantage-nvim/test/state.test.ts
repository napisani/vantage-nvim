import assert from "node:assert/strict";
import { test } from "node:test";
import { Result, Schema } from "effect";
import legacy from "./fixtures/review-v1.json" with { type: "json" };
import { emptyState, reduce } from "../state.ts";
import { ReviewState, type QuestionThread, type ReviewEvent, type ThreadId } from "../events.ts";
import { replay } from "../store.ts";

const apply = (state: ReviewState, event: ReviewEvent) => Result.getOrThrow(reduce(state, event));

const at = "2026-11-10T00:00:00.000Z";

function question(state: ReviewState): ReviewState {
  const thread: QuestionThread = {
    id: "Q1",
    kind: "question",
    status: "sent",
    messages: [{ role: "user", text: "why?", at }],
    resolved: false,
    createdAt: at,
    updatedAt: at,
  };

  return apply(state, { type: "thread.created", thread, at });
}

test("creating a thread adds it, bumps the revision and the next id", () => {
  const state = question(emptyState());
  assert.equal(state.revision, 1);
  assert.equal(state.threads[0].status, "sent");
  assert.equal(state.nextId.Q, 2);
});

test("reduce leaves the input untouched", () => {
  const before = emptyState();
  question(before);
  assert.equal(before.threads.length, 0);
  assert.equal(before.revision, 0);
});

test("a follow-up reopens an answered question but not a sent one", () => {
  let state = question(emptyState());
  assert.equal(Result.isFailure(reduce(state, { type: "thread.followUp", id: "Q1", text: "more", at })), true);
  state = apply(state, { type: "answer.posted", id: "Q1", text: "because", refs: [], at });
  assert.equal(state.threads[0].status, "answered");
  state = apply(state, { type: "thread.resolved", id: "Q1", resolved: true, at });
  state = apply(state, { type: "thread.followUp", id: "Q1", text: "more", at });
  assert.equal(state.threads[0].status, "sent");
  assert.equal(state.threads[0].resolved, false);
  assert.deepEqual(
    state.threads[0].messages.map((m) => m.role),
    ["user", "agent", "user"],
  );
});

test("a change request moves pending, sent, working, done; a follow-up returns it to pending", () => {
  let state = apply(emptyState(), {
    type: "thread.created",
    thread: { id: "R1", kind: "change", status: "pending", messages: [{ role: "user", text: "fix", at }], resolved: false, createdAt: at, updatedAt: at },
    at,
  });

  state = apply(state, { type: "thread.edited", id: "R1", text: "fix it better", at });
  assert.equal(state.threads[0].messages[0].text, "fix it better");
  state = apply(state, { type: "round.sent", round: 1, ids: ["R1"], at });
  assert.match(Result.getOrThrow(Result.flip(reduce(state, { type: "thread.edited", id: "R1", text: "x", at }))).message, /only pending/);
  state = apply(state, { type: "message.queued", messageId: "m1", ids: ["R1"] });
  state = apply(state, { type: "message.delivered", messageId: "m1", at });
  assert.equal(state.threads[0].status, "working");
  assert.equal(state.outbox.length, 0);
  state = apply(state, {
    type: "requests.updated",
    updates: [{ requestId: "R1", status: "declined", reply: "breaks callers", anchor: { path: "src/a.ts", startLine: 3, endLine: 4, side: "current" } }],
    at,
  });
  assert.equal(state.threads[0].status, "declined");
  assert.equal(state.threads[0].anchor?.path, "src/a.ts");
  state = apply(state, { type: "thread.followUp", id: "R1", text: "do it anyway", at });
  assert.equal(state.threads[0].status, "pending");
});

test("a rejected batch never advances the revision or applies its earlier updates", () => {
  const batches: ThreadId[][] = [["R1", "R9"], ["R9", "R1"], ["R1", "R1"]];

  for (const ids of batches) {
    const state = apply(emptyState(), {
      type: "thread.created",
      thread: { id: "R1", kind: "change", status: "sent", messages: [{ role: "user", text: "fix", at }], resolved: false, createdAt: at, updatedAt: at },
      at,
    });

    const prior = structuredClone(state);

    const event: ReviewEvent = {
      type: "requests.updated",
      updates: ids.map((requestId) => ({ requestId, status: "declined", reply: "not needed" })),
      at,
    };

    assert.equal(Result.isFailure(reduce(state, event)), true);
    assert.deepEqual(state, prior);
  }
});

test("recall moves only sent requests back to pending", () => {
  let state = apply(emptyState(), {
    type: "thread.created",
    thread: { id: "R1", kind: "change", status: "pending", messages: [{ role: "user", text: "fix", at }], resolved: false, createdAt: at, updatedAt: at },
    at,
  });

  state = apply(state, { type: "round.sent", round: 1, ids: ["R1"], at });
  state = apply(state, { type: "round.recalled", ids: ["R1"], at });
  assert.equal(state.threads[0].status, "pending");
  assert.equal(state.threads[0].kind === "change" && state.threads[0].round, undefined);
});

test("a withdrawn id stays sent-not-working when its message is delivered", () => {
  let state = question(emptyState());
  state = apply(state, { type: "message.queued", messageId: "m1", ids: ["Q1"] });
  state = apply(state, { type: "thread.cancelled", id: "Q1", at });
  state = apply(state, { type: "message.withdrawn", messageId: "m1", ids: ["Q1"] });
  state = apply(state, { type: "message.delivered", messageId: "m1", at });
  assert.equal(state.threads[0].status, "cancelled");
  assert.deepEqual(state.outbox[0].withdrawn, ["Q1"]);
});

test("publishing a tour completes its request and keeps one tour per kind", () => {
  let state = apply(emptyState(), {
    type: "thread.created",
    thread: { id: "W1", kind: "walkthrough", status: "sent", messages: [{ role: "user", text: "tour", at }], resolved: false, createdAt: at, updatedAt: at },
    at,
  });

  const stop = { ref: { path: "a.ts", startLine: 1, endLine: 2, side: "current" as const }, title: "t", note: "n" };
  state = apply(state, { type: "tour.published", tour: { id: "tour-1", kind: "walkthrough", title: "A", summary: "s", stops: [stop], requestId: "W1", createdAt: at }, at });
  state = apply(state, { type: "tour.published", tour: { id: "tour-2", kind: "walkthrough", title: "B", summary: "s", stops: [stop], createdAt: at }, at });
  assert.equal(state.threads[0].status, "done");
  assert.deepEqual(
    state.tours.map((t) => t.id),
    ["tour-2"],
  );
  assert.equal(state.nextId.tour, 3);
});

test("replay rebuilds the same state and skips events the reducer rejects", () => {
  const events = [
    { type: "base.set" as const, base: { ref: "main", mergeBase: "c".repeat(40), target: { kind: "worktree" as const } }, at },
    { type: "thread.deleted" as const, id: "R9" as const },
    { type: "thread.created", thread: null },
    { type: "future.event", data: "ignored" },
    { type: "base.cleared" as const, at },
  ];

  const state = replay(events, "s");
  assert.equal(state.base, null);
  assert.equal(state.revision, 2);
  assert.equal(state.agent.sessionId, "s");
});

test("bounded reducer traces preserve counters and match session replay after rejected events", () => {
  const start: ReviewEvent = {
    type: "thread.created",
    thread: { id: "R4", kind: "change", status: "pending", messages: [{ role: "user", text: "fix", at }], resolved: false, createdAt: at, updatedAt: at },
    at,
  };

  const events: ReviewEvent[] = [
    start,
    { type: "thread.edited", id: "R4", text: "revise", at },
    { type: "round.sent", round: 2, ids: ["R4"], at },
    { type: "round.recalled", ids: ["R4"], at },
    { type: "thread.cancelled", id: "R4", at },
    { type: "thread.deleted", id: "R4" },
    { type: "message.queued", messageId: "m3", ids: ["R4"] },
    { type: "message.delivered", messageId: "m3", at },
    { type: "requests.updated", updates: [{ requestId: "R4", status: "done", reply: "fixed" }], at },
  ];

  function explore(state: ReviewState, history: ReviewEvent[], remaining: number, choices: readonly ReviewEvent[]) {
    if (remaining === 0) {
      assert.deepEqual(replay(history, "fixture"), state);

      return;
    }

    for (const event of choices) {
      const result = reduce(state, event);
      const next = Result.isSuccess(result) ? result.success : state;

      assert.equal(next.revision, state.revision + Number(Result.isSuccess(result)));
      assert.ok(next.nextId.R >= state.nextId.R && next.nextId.message >= state.nextId.message);
      assert.ok(next.round >= state.round);

      if (Result.isSuccess(result) && event.type === "round.recalled") {
        const thread = next.threads.find((t) => t.id === "R4");

        assert.ok(thread?.kind === "change" && thread.status === "pending" && thread.round === undefined);
      }

      explore(next, [...history, event], remaining - 1, choices);
    }
  }

  explore(apply(emptyState("fixture"), start), [start], 3, events);

  const navigation: ReviewEvent[] = [
    { type: "thread.created", thread: { id: "Q1", kind: "question", status: "sent", messages: [{ role: "user", text: "why?", at }], resolved: false, createdAt: at, updatedAt: at }, at },
    { type: "thread.followUp", id: "Q1", text: "more", at },
    { type: "thread.resolved", id: "Q1", resolved: true, at },
    { type: "threads.clearResolved", at },
    { type: "message.withdrawn", messageId: "m3", ids: ["R4"] },
    { type: "answer.posted", id: "Q1", text: "because", refs: [], at },
    { type: "tour.published", tour: { id: "tour-1", kind: "walkthrough", title: "Tour", summary: "summary", stops: [], createdAt: at }, at },
    { type: "tours.cleared", kind: "walkthrough", at },
    { type: "base.set", base: { ref: "main", mergeBase: "c".repeat(40), target: { kind: "worktree" } }, at },
    { type: "base.cleared", at },
    { type: "turn.started", turn: { n: 1, prompt: "review", start: "a".repeat(40), startedAt: at } },
    { type: "turn.ended", n: 1, end: "b".repeat(40), at },
  ];

  explore(emptyState("fixture"), [], 3, navigation);
});

test("session entries from the pre-Effect extension replay to the same review", () => {
  // Pi omits undefined optional values when persisting the session log.
  const encoded = Schema.encodeSync(Schema.fromJsonString(ReviewState))(replay(legacy.entries, "session-1"));
  const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(encoded);
  assert.deepEqual(json, legacy.state);
});
