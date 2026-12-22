import assert from "node:assert/strict";
import { Deferred, Effect, Fiber } from "effect";
import { decodeAction } from "../actions.ts";
import { MESSAGE_TYPE, Review, reviewLayer } from "../review.ts";
import { emptyState } from "../state.ts";
import { anchor, expectReviewError, FakeClient, FakePi, setup, testEffect } from "./fake.ts";

testEffect("ask creates Q1, wakes the agent once with the question, and activates reply tools", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  const result = (yield* review.handleAction(client, (yield* decodeAction({ type: "ask", anchor, text: "  why retried?  ", lens: "explain for a learner" }))));
  assert.equal(result.threadId, "Q1");
  assert.equal(pi.sent.length, 1);
  const message = pi.last();
  assert.match(message.content, /^Vantage · question Q1 about src\/upload\.ts:40-42 \(current code\)/);
  assert.match(message.content, /Lens \(from the user, frames how to answer\): explain for a learner/);
  assert.match(message.content, /\| if \(retries > 3\) \{/);
  assert.match(message.content, /Question: why retried\?/);
  assert.match(message.content, /vantage_answer \(threadId "Q1"\)/);
  assert.match(message.content, /do not edit files/);
  assert.deepEqual(message.details, { messageId: "m1", ids: ["Q1"] });
  assert.equal(pi.activations, 1);
  assert.equal(client.lastState().threads[0].status, "sent");
  assert.deepEqual(
    pi.entries.map((e) => e.type),
    ["thread.created", "message.queued"],
  );
}));

testEffect("a search preset asks for ranked locations as refs", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "where are uploads retried", preset: "search" })));
  const message = pi.last();
  assert.match(message.content, /^Vantage · search Q1 about the workspace as a whole/);
  assert.match(message.content, /Query: where are uploads retried/);
  assert.match(message.content, /by meaning/);
  assert.match(message.content, /vantage_answer \(threadId "Q1"\)/);
}));

testEffect("questions name the review base diff when one is set", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "setBase", base: { ref: "main", mergeBase: "c".repeat(40), target: { kind: "worktree" } } })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "what changed?" })));
  assert.match(pi.last().content, /about the workspace as a whole/);
  assert.match(pi.last().content, new RegExp(`Diff: git diff ${"c".repeat(40)}`));
}));

testEffect("a vantage_answer settles the question; a second one is refused", Effect.gen(function* () {
  const { review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "why?" })));
  yield* review.answer({ threadId: "Q1", text: "Because.", refs: [{ path: "src/a.ts", startLine: 1, endLine: 3 }] });
  const thread = client.lastState().threads[0];
  assert.equal(thread.status, "answered");
  assert.deepEqual(thread.messages.at(-1)?.refs, [{ path: "src/a.ts", startLine: 1, endLine: 3 }]);
  yield* expectReviewError(review.answer({ threadId: "Q1", text: "again" }), /not waiting/);
  yield* expectReviewError(review.answer({ threadId: "Q9", text: "x" }));
}));

testEffect("answer refs must stay inside the workspace", Effect.gen(function* () {
  const { review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "why?" })));
  yield* expectReviewError(review.answer({ threadId: "Q1", text: "x", refs: [{ path: "../etc/passwd", startLine: 1, endLine: 1 }] }), /workspace-relative/);
  yield* expectReviewError(review.answer({ threadId: "Q1", text: "x", refs: [{ path: "/abs.ts", startLine: 1, endLine: 1 }] }), /workspace-relative/);
}));

testEffect("change requests queue silently, then one round message lists them all", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", anchor, text: "use backoff" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "rename the module" })));
  assert.equal(pi.sent.length, 0);
  yield* review.handleAction(client, (yield* decodeAction({ type: "sendRound" })));
  assert.equal(pi.sent.length, 1);
  const { content, details } = pi.last();
  assert.match(content, /^Vantage · change requests, round 1/);
  assert.match(content, /- R1 at src\/upload\.ts:40-42 \(current code\) · the lines read: "if \(retries > 3\) \{"/);
  assert.match(content, /- R2 at the workspace as a whole/);
  assert.match(content, /vantage_request_update once/);
  assert.deepEqual(details.ids, ["R1", "R2"]);
  yield* expectReviewError(review.handleAction(client, yield* decodeAction({ type: "sendRound" })), /no pending/);
}));

testEffect("request now sends only the new request as its own round", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "queued" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "urgent", sendNow: true })));
  assert.deepEqual(pi.last().details.ids, ["R2"]);
  const statuses = client.lastState().threads.map((t) => [t.id, t.status]);
  assert.deepEqual(statuses, [
    ["R1", "pending"],
    ["R2", "sent"],
  ]);
}));

testEffect("a request update must cover every open request of the round", Effect.gen(function* () {
  const { review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "a" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "b" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "sendRound" })));
  yield* expectReviewError(review.requestUpdate({ updates: [{ requestId: "R1", status: "done", reply: "ok" }] }), /missing R2/);
  yield* review.requestUpdate({
    updates: [
      { requestId: "R1", status: "done", reply: "ok" },
      { requestId: "R2", status: "needs-input", reply: "which module?" },
    ],
  });
  assert.deepEqual(
    client.lastState().threads.map((t) => t.status),
    ["done", "needs-input"],
  );
}));

testEffect("cancelling a queued request withdraws it from the message before the agent sees it", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "a" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "b" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "sendRound" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "cancel", threadId: "R2" })));
  assert.equal(pi.sent.length, 1, "no inform for a request the agent has not seen");
  const transcript = [{ role: "custom", customType: MESSAGE_TYPE, content: pi.last().content, details: pi.last().details }];
  const rewritten = (yield* review.rewriteContext(transcript));
  assert.ok(rewritten);
  assert.match(String(rewritten[0].content), /The user withdrew R2 before you saw this message/);
  const state = client.lastState();
  assert.equal(state.threads[0].status, "working");
  assert.equal(state.threads[1].status, "cancelled");
  // A later model call sees the same rewrite.
  assert.match(String((yield* review.rewriteContext(transcript))?.[0].content), /withdrew R2/);
  // The round no longer needs R2 in its report.
  yield* review.requestUpdate({ updates: [{ requestId: "R1", status: "done", reply: "ok" }] });
  yield* expectReviewError(review.requestUpdate({ updates: [{ requestId: "R2", status: "done", reply: "ok" }] }), /cancelled by the user/);
}));

testEffect("withdrawing every request replaces the message", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "why?" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "cancel", threadId: "Q1" })));
  const rewritten = (yield* review.rewriteContext([{ role: "custom", customType: MESSAGE_TYPE, content: pi.last().content, details: pi.last().details }]));
  assert.equal(rewritten?.[0].content, "Vantage · Q1 withdrawn by the user before you saw it; ignore it.");
}));

testEffect("cancelling a request the agent is working on informs it on its next turn", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "why?" })));
  yield* review.delivered(pi.last().details);
  assert.equal(client.lastState().threads[0].status, "working");
  yield* review.handleAction(client, (yield* decodeAction({ type: "cancel", threadId: "Q1" })));
  assert.equal(pi.last().inform, true);
  assert.match(pi.last().content, /Q1 cancelled by the user/);
}));

testEffect("recall pulls back a sent round before the agent starts and refuses after", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "request", text: "a" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "sendRound" })));
  yield* review.handleAction(client, (yield* decodeAction({ type: "recallRound" })));
  assert.equal(client.lastState().threads[0].status, "pending");
  yield* review.handleAction(client, (yield* decodeAction({ type: "sendRound" })));
  yield* review.delivered(pi.last().details);
  yield* expectReviewError(review.handleAction(client, yield* decodeAction({ type: "recallRound" })), { code: "busy-recall" });
}));

testEffect("a working request prevents partial recall of another sent round", Effect.gen(function* () {
  const { pi, review, client } = yield* setup();
  yield* review.handleAction(client, yield* decodeAction({ type: "request", text: "first", sendNow: true }));
  yield* review.delivered(pi.last().details);
  yield* review.handleAction(client, yield* decodeAction({ type: "request", text: "second", sendNow: true }));
  yield* review.handleAction(client, yield* decodeAction({ type: "request", text: "keep pending" }));

  const before = client.lastState();

  yield* expectReviewError(review.handleAction(client, yield* decodeAction({ type: "recallRound" })), { code: "busy-recall" });
  assert.equal(client.lastState().revision, before.revision);
  assert.deepEqual(client.lastState().threads.map((thread) => thread.status), ["working", "sent", "pending"]);

  yield* review.handleAction(client, yield* decodeAction({ type: "cancel", threadId: "R1" }));
  yield* review.handleAction(client, yield* decodeAction({ type: "recallRound" }));
  assert.deepEqual(client.lastState().threads.map((thread) => thread.status), ["cancelled", "pending", "pending"]);
}));

testEffect("late delivery of a recalled round cannot start its replacement requests", Effect.gen(function* () {
  const { pi, review, client } = yield* setup();
  yield* review.handleAction(client, yield* decodeAction({ type: "request", text: "first" }));
  yield* review.handleAction(client, yield* decodeAction({ type: "request", text: "second" }));
  yield* review.handleAction(client, yield* decodeAction({ type: "sendRound" }));
  const recalled = pi.last();

  yield* review.handleAction(client, yield* decodeAction({ type: "recallRound" }));
  yield* review.handleAction(client, yield* decodeAction({ type: "sendRound" }));
  const replacement = pi.last();

  yield* review.handleAction(client, yield* decodeAction({ type: "cancel", threadId: "R2" }));
  yield* review.delivered(recalled.details);
  yield* review.delivered(recalled.details);
  assert.deepEqual(client.lastState().threads.map((thread) => thread.status), ["sent", "cancelled"]);

  yield* review.delivered(replacement.details);
  assert.deepEqual(client.lastState().threads.map((thread) => thread.status), ["working", "cancelled"]);
}));

testEffect("walkthrough requests publish tours; an unrequested tour is flagged", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "walkthrough", text: "how does upload work?" })));
  assert.match(pi.last().content, /vantage_walkthrough \(requestId "W1"\)/);
  const stops = [{ ref: { path: "src/upload.ts", startLine: 1, endLine: 4, side: "current" as const }, title: "Entry", note: "Starts here." }];
  yield* review.walkthrough({ requestId: "W1", title: "Upload", summary: "s", stops });
  yield* review.walkthrough({ title: "Mine", summary: "s", stops });
  const published = client.received.filter((m) => m.kind === "published");
  assert.deepEqual(
    published.map((m) => m.kind === "published" && m.unrequested),
    [false, true],
  );
  const state = client.lastState();
  assert.equal(state.threads[0].status, "done");
  assert.equal(state.tours.length, 1);
  assert.equal(state.tours[0].title, "Mine");
}));

testEffect("diff tours resolve commits and reject unknown ones", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "diffTour", text: "tour it", base: "main" })));
  assert.match(pi.last().content, /Compare main against the working tree, as the user asked/);
  const stops = [{ ref: { path: "a.ts", startLine: 1, endLine: 1, side: "base" as const }, title: "t", note: "n" }];
  yield* expectReviewError(review.diffTour({ requestId: "T1", title: "x", summary: "s", comparison: { base: "nope", target: "worktree" }, stops }), /does not name a commit/);
  (yield* review.diffTour({ requestId: "T1", title: "x", summary: "s", comparison: { base: "main", target: "worktree" }, stops }));
  const tour = client.lastState().tours[0];
  assert.deepEqual(tour.comparison, { base: "b".repeat(40), target: { kind: "worktree", head: "a".repeat(40) } });
}));

testEffect("interrupting a diff tour cancels Git and does not publish a tour", Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const stopped = yield* Deferred.make<void>();
  const pi = new FakePi();
  pi.git = () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never), Effect.ensuring(Deferred.succeed(stopped, undefined)));
  const review = yield* Review.pipe(Effect.provide(reviewLayer(pi, emptyState())));

  const fiber = yield* Effect.forkChild(review.diffTour({
    title: "Fixture", summary: "Fixture", comparison: { base: "main", target: "worktree" },
    stops: [{ ref: { path: "a.ts", startLine: 1, endLine: 1 }, title: "Entry", note: "Starts here." }],
  }));

  yield* Deferred.await(started);
  yield* Fiber.interrupt(fiber);
  yield* Deferred.await(stopped);
  assert.deepEqual((yield* review.state).tours, []);
  assert.deepEqual(pi.entries, []);
}));

testEffect("a tour that cannot be built is reported with vantage_answer", Effect.gen(function* () {
  const { review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "diffTour", text: "tour it" })));
  yield* review.answer({ threadId: "T1", text: "There are no changes against HEAD." });
  assert.equal(client.lastState().threads[0].status, "failed");
}));

testEffect("annotate replies go only to the requesting client and respect the candidates and budget", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  const other = new FakeClient();
  yield* review.addClient(other);

  const lines = [
    { line: 3, text: "local x = 1" },
    { line: 5, text: "return x" },
  ];

  const { annotateId } = (yield* review.handleAction(client, (yield* decodeAction({ type: "annotate", request: { path: "a.lua", scope: "buffer", lines, budget: 1 } }))));
  assert.equal(annotateId, "A1");
  assert.match(pi.last().content, /annotate A1 in a\.lua/);
  assert.match(pi.last().content, /at most 1 annotations/);
  yield* expectReviewError(review.annotateReply({ annotateId: "A1", blocks: [{ line: 4, text: "x" }] }), /not candidate lines/);
  yield* expectReviewError(review.annotateReply({
        annotateId: "A1",
        blocks: [
          { line: 3, text: "x" },
          { line: 5, text: "y" },
        ],
      }), /at most 1/);
  yield* review.annotateReply({ annotateId: "A1", blocks: [{ line: 3, text: "Sets x." }] });
  assert.deepEqual(client.received.at(-1), { kind: "annotations", annotateId: "A1", path: "a.lua", blocks: [{ line: 3, text: "Sets x." }] });
  assert.equal(
    other.received.filter((m) => m.kind === "annotations").length,
    0,
  );
  assert.equal(client.lastState().threads.length, 0, "annotations stay out of review state");
  yield* expectReviewError(review.annotateReply({ annotateId: "A1", blocks: [] }), /no open annotate request/);
}));

testEffect("cancelling an annotate request the agent has not seen withdraws its message", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  const request = { path: "a.lua", scope: "line" as const, lines: [{ line: 1, text: "x" }], budget: 1 };
  yield* review.handleAction(client, (yield* decodeAction({ type: "annotate", request })));
  const sent = pi.last();
  yield* review.handleAction(client, (yield* decodeAction({ type: "cancelAnnotate", annotateId: "A1" })));
  const transcript = [{ role: "custom", customType: MESSAGE_TYPE, content: sent.content, details: sent.details }];
  assert.equal((yield* review.rewriteContext(transcript))?.[0].content, "Vantage · A1 withdrawn by the user before you saw it; ignore it.");
  yield* expectReviewError(review.annotateReply({ annotateId: "A1", blocks: [] }), /A1 was cancelled by the user/);
  assert.equal(pi.sent.length, 1, "no notice for a message the agent never saw");
}));

testEffect("cancelling an annotate request the agent is working on sends a stop notice", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  const request = { path: "a.lua", scope: "line" as const, lines: [{ line: 1, text: "x" }], budget: 1 };
  yield* review.handleAction(client, (yield* decodeAction({ type: "annotate", request })));
  yield* review.delivered(pi.last().details);
  yield* review.handleAction(client, (yield* decodeAction({ type: "cancelAnnotate", annotateId: "A1" })));
  assert.equal(pi.last().inform, true);
  assert.match(pi.last().content, /A1 cancelled by the user/);
  // Cancelling again, or a request already answered, is a no-op.
  yield* review.handleAction(client, (yield* decodeAction({ type: "cancelAnnotate", annotateId: "A1" })));
  assert.equal(pi.sent.length, 2);
}));

testEffect("a closed connection cancels its annotate requests", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  const request = { path: "a.lua", scope: "line" as const, lines: [{ line: 1, text: "x" }], budget: 1 };
  yield* review.handleAction(client, (yield* decodeAction({ type: "annotate", request })));
  const sent = pi.last();
  yield* review.forgetClient(client);
  assert.match(String((yield* review.rewriteContext([{ role: "custom", customType: MESSAGE_TYPE, content: sent.content, details: sent.details }]))?.[0].content), /A1 withdrawn/);
}));

testEffect("disconnect notifies Pi about delivered annotations in request order", Effect.gen(function* () {
  const { pi, review, client } = yield* setup();
  const action = yield* decodeAction({ type: "annotate", request: { path: "a.lua", scope: "line", lines: [{ line: 1, text: "x" }], budget: 1 } });

  for (let i = 0; i < 12; i++) {
    yield* review.handleAction(client, action);
    yield* review.delivered(pi.last().details);
  }

  yield* review.forgetClient(client);
  const cancelled = pi.sent.filter((message) => message.inform).map((message) => message.details.annotateId);
  assert.deepEqual(cancelled, Array.from({ length: 12 }, (_, i) => `A${i + 1}`));
}));

testEffect("a duplicate update does not persist or broadcast part of the batch", Effect.gen(function* () {
  const { pi, review, client } = yield* setup();
  yield* review.handleAction(client, yield* decodeAction({ type: "request", text: "fix", sendNow: true }));
  const before = client.lastState();
  const entries = pi.entries.length;
  const update = { requestId: "R1", status: "done", reply: "Fixed." } as const;
  yield* expectReviewError(review.requestUpdate({ updates: [update, update] }), /not waiting/);
  assert.equal(pi.entries.length, entries);
  assert.equal(client.lastState(), before);
  assert.equal(yield* review.state, before);
}));

testEffect("decodeAction rejects unknown types, missing fields and blank text", Effect.gen(function* () {
  yield* expectReviewError(decodeAction({ type: "nope" }), /unknown action type/);
  yield* expectReviewError(decodeAction({ type: "ask" }));
  yield* expectReviewError(decodeAction({ type: "ask", text: "   " }), /text is empty/);
  yield* expectReviewError(decodeAction({ type: "cancel", threadId: "X1" }));
}));

testEffect("resolve hides a thread and clear removes resolved ones", Effect.gen(function* () {
  const { review, client } = (yield* setup());
  yield* review.handleAction(client, (yield* decodeAction({ type: "ask", text: "why?" })));
  yield* review.answer({ threadId: "Q1", text: "because" });
  yield* review.handleAction(client, (yield* decodeAction({ type: "resolve", threadId: "Q1", resolved: true })));
  assert.equal(client.lastState().threads[0].resolved, true);
  yield* review.handleAction(client, (yield* decodeAction({ type: "clearResolved" })));
  assert.equal(client.lastState().threads.length, 0);
}));

testEffect("busy state reaches clients without entering the session log", Effect.gen(function* () {
  const { pi, review, client } = (yield* setup());
  yield* review.setBusy(true);
  assert.equal(client.lastState().agent.busy, true);
  assert.equal(client.lastState().agent.sessionName, "fixing uploads");
  assert.equal(pi.entries.length, 0);
}));
