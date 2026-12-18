import { Effect, Schema } from "effect";
import { Type, type TUnsafe } from "typebox";
import { CodeRef, PositiveLine, rejection, Side, UpdateAnchor, UpdateStatus, type ReviewError } from "./contracts.ts";
import type { ReviewOperations } from "./review.ts";

const described = (description: string) => Schema.String.annotate({ description });
const nonempty = Schema.String.check(Schema.isMinLength(1));
const Path = nonempty.annotate({ description: "Workspace-relative path." });
const DescribedSide = Side.annotate({ description: "current: added or unchanged lines. base: removed lines in a diff." });

const Reference = Schema.Struct({
  ...CodeRef.fields,
  path: Path,
  side: Schema.optionalKey(DescribedSide),
  note: Schema.optionalKey(described("Why this location matters, one line.")),
});

const Stop = Schema.Struct({
  ref: Reference,
  title: nonempty.annotate({ description: "A few words." }),
  note: nonempty.annotate({ description: "What to notice here and why it matters. One short paragraph." }),
});

const Answer = Schema.Struct({
  threadId: described("The thread named in the Vantage message, e.g. Q3, or a W/T id when a tour cannot be built."),
  text: nonempty.annotate({ description: "Markdown answer." }),
  refs: Schema.optionalKey(Schema.Array(Reference).annotate({ description: "Code locations the user should visit; Neovim can load them into quickfix." })),
});

const Update = Schema.Struct({
  updates: Schema.Array(Schema.Struct({
    requestId: described("e.g. R3"),
    status: UpdateStatus,
    reply: nonempty.annotate({ description: "One plain line: what changed, why not, or your question." }),
    anchor: Schema.optionalKey(Schema.Struct({
      ...UpdateAnchor.fields,
      path: Path,
      side: DescribedSide,
      text: Schema.optionalKey(described("The lines now, if you have them.")),
    }).annotate({ description: "Where the change now lives, when it moved." })),
  })).check(Schema.isMinLength(1)),
});

const tourFields = {
  title: nonempty,
  stops: Schema.Array(Stop).check(Schema.isBetweenLength(1, 100)),
};

const Walkthrough = Schema.Struct({
  requestId: Schema.optionalKey(described("The W id from the Vantage message. Omit when the user asked in Pi rather than from Neovim.")),
  ...tourFields,
  summary: nonempty.annotate({ description: "Two to four sentences: what the tour covers and the path it takes." }),
});

const DiffTour = Schema.Struct({
  requestId: Schema.optionalKey(described("The T id from the Vantage message. Omit when the user asked in Pi rather than from Neovim.")),
  ...tourFields,
  summary: nonempty.annotate({ description: "Two to four sentences: what changed and the path the tour takes." }),
  comparison: Schema.Struct({
    base: nonempty.annotate({ description: "Base commit or ref; resolved to a commit." }),
    target: nonempty.annotate({ description: '"worktree" for uncommitted work, or a commit or ref.' }),
  }),
});

const Annotate = Schema.Struct({
  annotateId: described("The A id from the Vantage message."),
  blocks: Schema.Array(Schema.Struct({ line: PositiveLine, text: nonempty.annotate({ description: "One to four sentences." }) })),
});

interface ReviewTool {
  name: string;
  label: string;
  description: string;
  parameters: TUnsafe<Schema.Json>;
  alwaysActive: boolean;
  run(review: ReviewOperations, params: Schema.Json): Effect.Effect<string, ReviewError>;
}

interface TypedTool<P extends Schema.ConstraintDecoder<unknown>> extends Omit<ReviewTool, "parameters" | "run"> {
  parameters: P;
  run(review: ReviewOperations, params: P["Type"]): Effect.Effect<string, ReviewError>;
}

function tool<P extends Schema.ConstraintDecoder<unknown>>(definition: TypedTool<P>): ReviewTool {
  const { schema, definitions } = Schema.toJsonSchemaDocument(definition.parameters);
  const decode = Schema.decodeUnknownEffect(definition.parameters);

  return {
    ...definition,
    // Pi requires TypeBox metadata; validation and the JSON Schema share one source.
    parameters: Type.Unsafe<Schema.Json>({ ...schema, $defs: definitions }),
    run: (review, params) => decode(params).pipe(
      Effect.mapError(() => rejection("invalid", `${definition.name}: parameters do not match the schema`)),
      Effect.flatMap((decoded) => definition.run(review, decoded)),
    ),
  };
}

export const TOOLS: readonly ReviewTool[] = [
  tool({
    name: "vantage_answer",
    label: "Vantage answer",
    description: "Answer a Vantage question (Q id) in its thread in Neovim. Also use it with a W or T id to explain why a requested tour cannot be built.",
    parameters: Answer,
    alwaysActive: false,
    run: (review, params) => review.answer(params),
  }),
  tool({
    name: "vantage_request_update",
    label: "Vantage request update",
    description: "After making a round of Vantage change requests, report every request of the round once: done, declined (with why) or needs-input (with your question).",
    parameters: Update,
    alwaysActive: false,
    run: (review, params) => review.requestUpdate(params),
  }),
  tool({
    name: "vantage_walkthrough",
    label: "Vantage walkthrough",
    description: "Publish an ordered walkthrough of code to the user's Neovim, replacing the previous one. Use it for a Vantage walkthrough request, or when the user asks you to walk them through code or your changes in their editor.",
    parameters: Walkthrough,
    alwaysActive: true,
    run: (review, params) => review.walkthrough(params),
  }),
  tool({
    name: "vantage_diff_tour",
    label: "Vantage diff tour",
    description: "Publish a guided tour of a git diff to the user's Neovim (opened in Diffview), replacing the previous one. Use it for a Vantage diff tour request, or when the user asks for a tour of changes in their editor.",
    parameters: DiffTour,
    alwaysActive: true,
    run: (review, params) => review.diffTour(params),
  }),
  tool({
    name: "vantage_annotate",
    label: "Vantage annotate",
    description: "Send annotation blocks for a Vantage annotate request (A id). Each block sits on one of the request's candidate lines; stay within its budget.",
    parameters: Annotate,
    alwaysActive: false,
    run: (review, params) => review.annotateReply(params),
  }),
];
