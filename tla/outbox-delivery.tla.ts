import type { ChangeRequest, Outgoing } from "../pi-vantage-nvim/events.ts";
import {
  applyDelivery,
  applyWithdrawal,
  withdrawals,
} from "../pi-vantage-nvim/outbox.ts";

type Request = "R1" | "R2";

type Message = "m1" | "m2";

function request(id: Request): ChangeRequest {
  return {
    id,
    kind: "change",
    status: "pending",
    createdAt: "",
    updatedAt: "",
    resolved: false,
    messages: [],
  };
}

let threads = [request("R1"), request("R2")];
let outbox: Outgoing[] = [];
let round: 0 | 1 | 2 = 0;
let firstDelivery: Request[] = [];
let secondDelivery: Request[] = [];

export function send() {
  const pending = threads.filter((thread) => thread.status === "pending");

  if (round === 2 || !pending.length) {
    return;
  }

  round = round === 0 ? 1 : 2;

  threads = threads.map((thread) =>
    thread.status === "pending" ? { ...thread, round, status: "sent" } : thread
  );

  outbox.push({
    messageId: round === 1 ? "m1" : "m2",
    ids: pending.map((thread) => thread.id),
    delivered: false,
    withdrawn: [],
  });
}

function withdraw(ids: Request[]) {
  for (const event of withdrawals({ outbox }, ids)) {
    applyWithdrawal({ outbox }, event.messageId, event.ids);
  }
}

export function recall() {
  if (threads.some((thread) => thread.status === "working")) {
    return;
  }

  const ids: Request[] = [];

  for (const [index, thread] of threads.entries()) {
    if (thread.status === "sent") {
      ids.push(index === 0 ? "R1" : "R2");
      thread.status = "pending";
      delete thread.round;
    }
  }

  withdraw(ids);
}

export function cancel(id: Request) {
  const thread = threads.find((item) => item.id === id);

  if (thread && thread.status !== "cancelled") {
    thread.status = "cancelled";
    withdraw([id]);
  }
}

export function deliver(messageId: Message) {
  const message = outbox.find((item) => item.messageId === messageId);

  if (message && !message.delivered) {
    const visible = threads.flatMap((thread, index): Request[] =>
      thread.status === "sent" &&
        thread.round === (messageId === "m1" ? 1 : 2)
        ? [index === 0 ? "R1" : "R2"]
        : []
    );

    if (messageId === "m1") {
      firstDelivery = visible;
    } else {
      secondDelivery = visible;
    }
  }

  const state = { threads, outbox };
  applyDelivery(state, messageId, messageId);
  outbox = state.outbox;
}

export function onlyTheCurrentDeliveryCanStartWork(): boolean {
  return threads.every((thread, index) => {
    if (thread.status !== "working") {
      return true;
    }

    const id = index === 0 ? "R1" : "R2";

    return thread.round === 1
      ? firstDelivery.includes(id) && thread.updatedAt === "m1"
      : secondDelivery.includes(id) && thread.updatedAt === "m2";
  });
}
