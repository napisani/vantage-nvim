import type { Iso, Outgoing, ReviewEvent, ReviewState, ThreadId } from "./events.ts";

type Outbox = Pick<ReviewState, "outbox">;

/** Outgoing messages that still carry the given thread, undelivered. */
export function undeliveredFor(state: Pick<ReviewState, "outbox">, id: ThreadId): Outgoing[] {
  return state.outbox.filter((m) => !m.delivered && m.ids.includes(id) && !m.withdrawn.includes(id));
}

function outgoingOf(state: Outbox, messageId: string): Outgoing | undefined {
  return state.outbox.find((m) => m.messageId === messageId);
}

/** Delivered messages matter only while they carry a withdrawal the agent must keep seeing. */
function pruneOutbox(state: Outbox): void {
  state.outbox = state.outbox.filter((m) => !m.delivered || m.withdrawn.length > 0);
}

export function withdrawals(state: Outbox, ids: readonly ThreadId[]): Extract<ReviewEvent, { type: "message.withdrawn" }>[] {
  const byMessage = new Map<string, ThreadId[]>();

  for (const id of ids) {
    for (const { messageId } of undeliveredFor(state, id)) {
      byMessage.set(messageId, [...(byMessage.get(messageId) ?? []), id]);
    }
  }

  return [...byMessage].map(([messageId, withdrawn]) => ({ type: "message.withdrawn", messageId, ids: withdrawn }));
}

export function applyDelivery(state: Pick<ReviewState, "outbox" | "threads">, messageId: string, at: Iso): void {
  const message = outgoingOf(state, messageId);

  if (!message || message.delivered) {
    return;
  }

  message.delivered = true;

  for (const id of message.ids) {
    const thread = state.threads.find((t) => t.id === id);

    if (thread && thread.status === "sent" && !message.withdrawn.includes(id)) {
      thread.status = "working";
      thread.updatedAt = at;
    }
  }

  pruneOutbox(state);
}

export function applyWithdrawal(state: Outbox, messageId: string, ids: readonly ThreadId[]): void {
  const message = outgoingOf(state, messageId);

  if (message && !message.delivered) {
    message.withdrawn = [...new Set([...message.withdrawn, ...ids])];
  }
}
