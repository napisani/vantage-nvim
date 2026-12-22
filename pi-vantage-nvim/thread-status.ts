import type { Thread } from "./events.ts";

/** Statuses where the agent owes nothing and the user has nothing queued. */
const SETTLED = new Set(["answered", "done", "declined", "needs-input", "failed", "cancelled"]);

export function isOpen(thread: Pick<Thread, "status">): boolean {
  return thread.status === "sent" || thread.status === "working";
}

export function isSettled(thread: Thread): boolean {
  return SETTLED.has(thread.status);
}
