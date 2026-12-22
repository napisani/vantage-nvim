import { isOpen, isSettled } from "../pi-vantage-nvim/thread-status.ts";
import { undeliveredFor } from "../pi-vantage-nvim/outbox.ts";
import type { Outgoing, Thread } from "../pi-vantage-nvim/events.ts";

type Status =
  | "pending"
  | "sent"
  | "working"
  | "done"
  | "declined"
  | "needs-input"
  | "cancelled";

let status: Status = "pending";
let delivered = false;
let withdrawn = false;
let includes = true;

export function observe(
  next: Status,
  sent: boolean,
  removed: boolean,
  matches: boolean,
) {
  status = next;
  delivered = sent;
  withdrawn = removed;
  includes = matches;
}

export function distinguishesEditableOpenAndSettledWork(): boolean {
  const thread: Thread = {
    id: "R1",
    kind: "change",
    status,
    messages: [],
    resolved: false,
    createdAt: "",
    updatedAt: "",
  };

  return isOpen(thread) === ["sent", "working"].includes(status) &&
    isSettled(thread) ===
      ["done", "declined", "needs-input", "cancelled"].includes(status);
}

export function onlyMatchingOutstandingMessagesCanBeWithdrawn(): boolean {
  const state = {
    outbox: [{
      messageId: "m1",
      ids: includes ? ["R1"] : ["R2"],
      delivered,
      withdrawn: withdrawn ? ["R1"] : [],
    }],
  } satisfies { outbox: Outgoing[] };

  return (undeliveredFor(state, "R1").length === 1) ===
    (includes && !delivered && !withdrawn);
}
