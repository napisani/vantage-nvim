import { pendingRoundIds, recallRoundPlan } from "../pi-vantage-nvim/round-requests.ts";

const firstId: `R${number}` = "R1";
const secondId: `R${number}` = "R2";

type RequestStatus = "pending" | "sent" | "working" | "done";

let first: RequestStatus = "pending";
let second: RequestStatus = "pending";

export function snapshot(a: RequestStatus, b: RequestStatus) {
  first = a;
  second = b;
}

export function SendingSelectsPendingChangesOnly(): boolean {
  const ids = pendingRoundIds([
    { id: firstId, kind: "change", status: first },
    { id: secondId, kind: "change", status: second },
    { id: "Q1", kind: "question", status: "sent" },
  ]);

  return ids.includes(firstId) === (first === "pending") && ids.includes(secondId) === (second === "pending") && !ids.includes("Q1");
}

export function RecallIsAllOrNothingWhenAnAgentHasStarted(): boolean {
  const plan = recallRoundPlan([
    { id: firstId, kind: "change", status: first },
    { id: secondId, kind: "change", status: second },
    { id: "Q1", kind: "question", status: "working" },
  ]);

  if (first === "working" || second === "working") {
    return plan.kind === "busy" && plan.ids.includes(firstId) === (first === "working") && plan.ids.includes(secondId) === (second === "working");
  }

  if (first !== "sent" && second !== "sent") {
    return plan.kind === "empty";
  }

  return plan.kind === "recall" && plan.ids.includes(firstId) === (first === "sent") && plan.ids.includes(secondId) === (second === "sent");
}
