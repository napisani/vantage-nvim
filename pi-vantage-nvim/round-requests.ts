import type { Thread } from "./events.ts";
import { isOpen } from "./thread-status.ts";

type RoundCandidate = Pick<Thread, "id" | "kind" | "status">;

export function pendingRoundIds(threads: readonly RoundCandidate[]) {
  return threads.flatMap((thread) => thread.kind === "change" && thread.status === "pending" ? [thread.id] : []);
}

export function recallRoundPlan(threads: readonly RoundCandidate[]) {
  const open = threads.filter((thread) => thread.kind === "change" && isOpen(thread));
  const working = open.flatMap((thread) => thread.status === "working" ? [thread.id] : []);

  if (working.length) {
    return { kind: "busy" as const, ids: working };
  }

  return open.length ? { kind: "recall" as const, ids: open.map((thread) => thread.id) } : { kind: "empty" as const };
}
