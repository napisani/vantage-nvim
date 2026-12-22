type Status = "pending" | "sent" | "working" | "done" | "cancelled";

type Delivery = "none" | "queued" | "delivered" | "withdrawn";

let status: Status = "pending";
let delivery: Delivery = "none";

export function sendRound() {
  if (status !== "pending") {
    return;
  }

  status = "sent";
  delivery = "queued";
}

export function deliverRound() {
  if (delivery !== "queued") {
    return;
  }

  delivery = "delivered";

  if (status === "sent") {
    status = "working";
  }
}

export function recallRound() {
  if (status !== "sent" || delivery !== "queued") {
    return;
  }

  status = "pending";
  delivery = "withdrawn";
}

export function finishReview() {
  if (status === "working") {
    status = "done";
  }
}

export function cancelReview() {
  if (status === "pending" || status === "sent" || status === "working") {
    status = "cancelled";

    if (delivery === "queued") {
      delivery = "withdrawn";
    }
  }
}

export function noUndeliveredWorkingRequest(): boolean {
  return (status !== "working" && status !== "done") ||
    delivery === "delivered";
}

export function onlySentRequestsCanBeDelivered(): boolean {
  return delivery !== "queued" || status === "sent";
}
