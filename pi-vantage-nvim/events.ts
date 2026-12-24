import { Schema, Struct } from "effect";
import type { AnnotateId as AnnotateIdSchema} from "./contracts.ts";
import { Anchor, Base, CodeRef, Preset, Side, ThreadId, TourKind, UpdateAnchor, UpdateStatus } from "./contracts.ts";

const mutable = <F extends Schema.Struct.Fields>(fields: F) => Schema.Struct(Struct.map(fields, Schema.mutableKey));

const Iso = Schema.String;
const Integer = Schema.Int;
const Ids = Schema.mutable(Schema.Array(ThreadId));
const At = { at: Iso };
const Id = { id: ThreadId };
const Text = { text: Schema.String };
const Lens = { lens: Schema.optional(Schema.String) };
const MessageId = { messageId: Schema.String.check(Schema.isPattern(/^m[0-9]+$/)) };
const Refs = Schema.mutable(Schema.Array(CodeRef));

const Message = mutable({
  role: Schema.Literals(["user", "agent"]), ...Text, ...At, refs: Schema.optional(Refs),
});

const thread = {
  ...Id,
  anchor: Schema.optional(Anchor),
  messages: Schema.mutable(Schema.Array(Message)),
  ...Lens,
  resolved: Schema.Boolean,
  createdAt: Iso,
  updatedAt: Iso,
};

const Question = mutable({
  ...thread,
  kind: Schema.Literal("question"),
  status: Schema.Literals(["sent", "working", "answered", "cancelled"]),
  preset: Schema.optional(Preset),
});

const ChangeRequest = mutable({
  ...thread,
  kind: Schema.Literal("change"),
  status: Schema.Literals(["pending", "sent", "working", "done", "declined", "needs-input", "cancelled"]),
  round: Schema.optional(Integer),
});

const TourRequest = mutable({
  ...thread,
  kind: TourKind,
  status: Schema.Literals(["sent", "working", "done", "failed", "cancelled"]),
  comparison: Schema.optional(Schema.Struct({ base: Schema.optional(Schema.String), target: Schema.optional(Schema.String) })),
  tourId: Schema.optional(Schema.String),
});

const Thread = Schema.Union([Question, ChangeRequest, TourRequest]);

const TourStop = Schema.Struct({
  ref: Schema.Struct({ ...CodeRef.fields, side: Side }), title: Schema.String, note: Schema.String,
});

const Tour = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^tour-[0-9]+$/)),
  kind: TourKind,
  title: Schema.String,
  summary: Schema.String,
  comparison: Schema.optional(Schema.Struct({
    base: Schema.String,
    target: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("worktree"), head: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("commit"), commit: Schema.String }),
    ]),
  })),
  stops: Schema.Array(TourStop),
  requestId: Schema.optional(ThreadId),
  createdAt: Iso,
});

const Turn = mutable({
  n: Integer,
  prompt: Schema.String,
  start: Schema.String,
  startedAt: Iso,
  end: Schema.optional(Schema.String),
  endedAt: Schema.optional(Iso),
});

const RequestUpdate = Schema.Struct({
  requestId: ThreadId,
  status: UpdateStatus,
  reply: Schema.String,
  anchor: Schema.optional(UpdateAnchor),
});

const event = <T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) => Schema.Struct({ type: Schema.Literal(type), ...fields });

export const ReviewEvent = Schema.Union([
  event("thread.created", { thread: Thread, ...At }),
  event("thread.followUp", { ...Id, ...Text, ...Lens, ...At }),
  event("thread.edited", { ...Id, ...Text, ...At }),
  event("thread.deleted", Id),
  event("thread.resolved", { ...Id, resolved: Schema.Boolean, ...At }),
  event("threads.clearResolved", At),
  event("round.sent", { round: Integer, ids: Ids, ...At }),
  event("round.recalled", { ids: Ids, ...At }),
  event("thread.cancelled", { ...Id, ...At }),
  event("message.queued", { ...MessageId, ids: Ids }),
  event("message.delivered", { ...MessageId, ...At }),
  event("message.withdrawn", { ...MessageId, ids: Ids }),
  event("answer.posted", { ...Id, ...Text, refs: Refs, ...At }),
  event("requests.updated", { updates: Schema.Array(RequestUpdate), ...At }),
  event("tour.published", { tour: Tour, ...At }),
  event("tours.cleared", { kind: Schema.optional(TourKind), ...At }),
  event("base.set", { base: Base, ...At }),
  event("base.cleared", At),
  event("turn.started", { turn: Turn }),
  event("turn.ended", { n: Integer, end: Schema.String, ...At }),
]);

const Outgoing = mutable({ ...MessageId, ids: Ids, delivered: Schema.Boolean, withdrawn: Ids });
export const Agent = Schema.Struct({ busy: Schema.Boolean, sessionId: Schema.String, sessionName: Schema.optional(Schema.String) });

export const ReviewState = mutable({
  version: Schema.Literal(1),
  revision: Integer,
  base: Schema.NullOr(Base),
  threads: Schema.mutable(Schema.Array(Thread)),
  tours: Schema.mutable(Schema.Array(Tour)),
  nextId: mutable({ Q: Integer, R: Integer, W: Integer, T: Integer, tour: Integer, message: Integer }),
  round: Integer,
  outbox: Schema.mutable(Schema.Array(Outgoing)),
  turns: Schema.mutable(Schema.Array(Turn)),
  agent: Agent,
});

export type ReviewEvent = typeof ReviewEvent.Type;

export type ReviewState = typeof ReviewState.Type;

export type Outgoing = typeof Outgoing.Type;

export type Thread = typeof Thread.Type;

export type ThreadKind = Thread["kind"];

export type ChangeRequest = typeof ChangeRequest.Type;

export type QuestionThread = typeof Question.Type;

export type TourRequest = typeof TourRequest.Type;

export type Tour = typeof Tour.Type;

export type TourStop = typeof TourStop.Type;

export type RequestUpdate = typeof RequestUpdate.Type;

export type Message = typeof Message.Type;

export type Iso = typeof Iso.Type;

export type ThreadId = typeof ThreadId.Type;

export type AnnotateId = typeof AnnotateIdSchema.Type;

export type CodeRef = typeof CodeRef.Type;

export type Anchor = typeof Anchor.Type;

export type ReviewBase = typeof Base.Type;
