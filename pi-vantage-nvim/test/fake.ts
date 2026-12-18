import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { DateTime, Effect } from "effect";
import type { ReviewError } from "../contracts.ts";
import type { ReviewEvent, ReviewState } from "../events.ts";
import { GitError } from "../git.ts";
import type { ServerMessage } from "../protocol.ts";
import { Review, reviewLayer, type Client, type PiPort, type VantageDetails } from "../review.ts";
import { emptyState } from "../state.ts";

export interface Sent {
  content: string;
  details: VantageDetails;
  inform: boolean;
}

export class FakePi implements PiPort {
  sent: Sent[] = [];
  entries: ReviewEvent[] = [];
  activations = 0;
  commits = new Map<string, string>([
    ["HEAD", "a".repeat(40)],
    ["main", "b".repeat(40)],
  ]);

  sendMessage(content: string, details: VantageDetails) {
    return Effect.sync(() => { this.sent.push({ content, details, inform: false }); });
  }
  inform(content: string, details: VantageDetails) {
    return Effect.sync(() => { this.sent.push({ content, details, inform: true }); });
  }
  appendEntry(event: ReviewEvent) {
    return Effect.sync(() => { this.entries.push(event); });
  }
  activateTools() {
    return Effect.sync(() => { this.activations += 1; });
  }
  session = Effect.succeed({ id: "session-1", name: "fixing uploads" });
  skills = Effect.succeed([{ name: "tdd", description: "Test first" }]);
  now = Effect.succeed(DateTime.formatIso(DateTime.makeUnsafe("2026-11-10T00:00:00.000Z")));
  git(args: string[]) {
    return Effect.suspend(() => {
      const ref = args.at(-1)?.replace(/\^\{commit\}$/, "") ?? "";
      const sha = this.commits.get(ref) ?? (/^[0-9a-f]{40}$/.test(ref) ? ref : undefined);

      return sha ? Effect.succeed(sha) : Effect.fail(new GitError({ message: "unknown ref" }));
    });
  }
  last(): Sent {
    const message = this.sent.at(-1);
    assert.ok(message, "expected a sent message");

    return message;
  }
}

export class FakeClient implements Client {
  received: ServerMessage[] = [];
  send(message: ServerMessage) {
    return Effect.sync(() => { this.received.push(message); });
  }
  lastState(): ReviewState {
    const last = this.received.findLast((message) => message.kind === "state");
    assert.ok(last?.kind === "state", "expected a state message");

    return last.state;
  }
}

export const setup = Effect.fnUntraced(function*(initial: ReviewState = emptyState("session-1")) {
  const pi = new FakePi();
  const review = yield* Review.pipe(Effect.provide(reviewLayer(pi, initial)));
  const client = new FakeClient();
  yield* review.addClient(client);

  return { pi, review, client };
});

export const tempDirectory = (prefix: string) => Effect.acquireRelease(
  Effect.promise(() => mkdtemp(prefix)),
  (directory) => Effect.promise(() => rm(directory, { force: true, recursive: true })),
);

export function testEffect<A, E>(name: string, task: Effect.Effect<A, E>) {
  return test(name, { timeout: 10_000 }, (context) => Effect.runPromise(Effect.asVoid(task), { signal: context.signal }));
}

export const expectReviewError = Effect.fnUntraced(function*<A>(task: Effect.Effect<A, ReviewError>, expected?: RegExp | { code: ReviewError["code"] }) {
  const error = yield* Effect.flip(task);
  assert.equal(error._tag, "ReviewError");

  if (expected instanceof RegExp) {
    assert.match(error.message, expected);
  } else if (expected) {
    assert.equal(error.code, expected.code);
  }
});

export const anchor = { path: "src/upload.ts", startLine: 40, endLine: 42, side: "current" as const, text: "if (retries > 3) {" };
