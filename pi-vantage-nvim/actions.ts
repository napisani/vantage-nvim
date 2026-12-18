import { Effect, Option, Schema, SchemaIssue, Struct } from "effect";
import { Anchor, AnnotateId, Base, PositiveLine, Preset, rejection, ThreadId, TourKind } from "./contracts.ts";

const MaxText = Schema.String.check(Schema.isMaxCodePoints(20_000));
const Text = MaxText.check(Schema.isMinLength(1));
const Lens = Schema.optional(MaxText);
const Path = Schema.String.check(Schema.isBetweenCodePoints(1, 1024));
const AnchorInput = Schema.Struct({ ...Anchor.fields, path: Path, text: MaxText });

const AnnotateRequest = Schema.Struct({
  path: Path,
  scope: Schema.Literals(["line", "range", "visible", "buffer"]),
  lines: Schema.Array(Schema.Struct({ line: PositiveLine, text: MaxText })).check(Schema.isBetweenLength(1, 5000)),
  budget: PositiveLine.check(Schema.isLessThanOrEqualTo(100)),
  lens: Lens,
});

const action = <T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) => Schema.Struct({ type: Schema.Literal(type), ...fields });

const actions = {
  ask: action("ask", { anchor: Schema.optional(AnchorInput), text: Text, lens: Lens, preset: Schema.optional(Preset) }),
  request: action("request", { anchor: Schema.optional(AnchorInput), text: Text, lens: Lens, sendNow: Schema.optional(Schema.Boolean) }),
  edit: action("edit", { threadId: ThreadId, text: Text }),
  delete: action("delete", { threadId: ThreadId }),
  followUp: action("followUp", { threadId: ThreadId, text: Text, lens: Lens }),
  sendRound: action("sendRound", {}),
  recallRound: action("recallRound", {}),
  cancel: action("cancel", { threadId: ThreadId }),
  resolve: action("resolve", { threadId: ThreadId, resolved: Schema.Boolean }),
  clearResolved: action("clearResolved", {}),
  walkthrough: action("walkthrough", { anchor: Schema.optional(AnchorInput), text: Text, lens: Lens }),
  diffTour: action("diffTour", { text: Text, base: Schema.optional(Base.fields.ref), target: Schema.optional(Base.fields.ref), lens: Lens }),
  clearTours: action("clearTours", { kind: Schema.optional(TourKind) }),
  setBase: action("setBase", { base: Base }),
  clearBase: action("clearBase", {}),
  annotate: action("annotate", { request: AnnotateRequest }),
  cancelAnnotate: action("cancelAnnotate", { annotateId: AnnotateId }),
};

export type ClientAction = (typeof actions)[keyof typeof actions]["Type"];

export type AnnotateRequest = typeof AnnotateRequest.Type;

const decodeActionKind = Schema.decodeUnknownOption(Schema.Literals(Struct.keys(actions)));
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/** Decodes the selected action so an invalid field does not report unrelated variants. */
export const decodeAction = Effect.fn("decodeAction")(function*<A extends { readonly type: string }>(body: A) {
  const type = decodeActionKind(body.type);

  if (Option.isNone(type)) {
    return yield* rejection("invalid", `unknown action type "${body.type}"`);
  }

  const decoded = yield* Schema.decodeUnknownEffect(actions[type.value])(body).pipe(
    Effect.mapError(({ issue }) => {
      const first = formatIssue(issue).issues[0];
      const path = first?.path?.map(String).join(".");

      return rejection("invalid", path ? `"${path}" is invalid` : "action is invalid");
    }),
  );

  if (!("text" in decoded)) {
    return decoded;
  }

  const text = decoded.text.trim();

  if (!text) {
    return yield* rejection("invalid", "text is empty");
  }

  return "lens" in decoded ? { ...decoded, text, lens: decoded.lens?.trim() || undefined } : { ...decoded, text };
});
