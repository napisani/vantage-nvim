import { Schema } from "effect";

export const Side = Schema.Literals(["current", "base"]);
export const ThreadId = Schema.TemplateLiteral([Schema.Literals(["Q", "R", "W", "T"]), Schema.Number]).check(Schema.isPattern(/^[QRWT][0-9]+$/));
export const AnnotateId = Schema.TemplateLiteral(["A", Schema.Number]).check(Schema.isPattern(/^A[0-9]+$/));
export const PositiveLine = Schema.Number.check(Schema.makeFilter(Number.isInteger, { title: "integer", jsonSchema: { type: "integer" } }), Schema.isGreaterThanOrEqualTo(1));

export const CodeRef = Schema.Struct({
  path: Schema.String,
  startLine: PositiveLine,
  endLine: PositiveLine,
  side: Schema.optional(Side),
  note: Schema.optional(Schema.String),
});

export const Anchor = Schema.Struct({ ...CodeRef.fields, side: Side, text: Schema.String }).mapFields(({ note: _note, ...fields }) => fields);
export const Commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}([0-9a-f]{24})?$/));

export const Base = Schema.Struct({
  ref: Schema.String.check(Schema.isBetweenCodePoints(1, 256)),
  mergeBase: Commit,
  target: Schema.Union([Schema.Struct({ kind: Schema.Literal("worktree") }), Schema.Struct({ kind: Schema.Literal("commit"), commit: Commit })]),
});

export const Preset = Schema.Literals(["explain", "search"]);
export const TourKind = Schema.Literals(["walkthrough", "diffTour"]);
export const UpdateStatus = Schema.Literals(["done", "declined", "needs-input"]);
export const UpdateAnchor = Schema.Struct({ ...Anchor.fields, text: Schema.optional(Anchor.fields.text) });

const ReviewErrorCode = Schema.Literals(["unknown-id", "bad-transition", "invalid", "busy-recall"]);
export const ErrorCode = Schema.Union([ReviewErrorCode, Schema.Literals(["version", "workspace", "session-changed", "no-agent"])]);

export type ErrorCode = typeof ErrorCode.Type;

/** A rejected request, not a defect in the extension. */
export class ReviewError extends Schema.TaggedError<ReviewError>()("ReviewError", {
  code: ReviewErrorCode,
  message: Schema.String,
}) {}

export const rejection = (code: ReviewError["code"], message: string) => new ReviewError({ code, message });
