import { Schema } from "effect";
import { AnnotateId, ErrorCode, ThreadId } from "./contracts.ts";
import { ReviewState } from "./events.ts";

export const PROTOCOL_VERSION = 1;

/** Maximum input frame size, excluding its newline delimiter. */
export const MAX_LINE_BYTES = 4 * 1024 * 1024;

const WireInteger = Schema.Number.check(Schema.makeFilter(Number.isInteger));
const Action = Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [Schema.Record(Schema.String, Schema.Json)]);

export const ClientEnvelope = Schema.Struct({
  v: Schema.Finite,
  kind: Schema.String,
  id: Schema.optional(WireInteger),
  workspaceRoot: Schema.optional(Schema.String),
  sessionId: Schema.optional(Schema.String),
  action: Schema.optional(Action),
});

export type ClientEnvelope = typeof ClientEnvelope.Type;

export const decodeEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientEnvelope));

const Block = Schema.Struct({ line: WireInteger, text: Schema.String });

export type Block = typeof Block.Type;

const Skill = Schema.Struct({ name: Schema.String, description: Schema.optional(Schema.String) });
const message = <T extends string, F extends Schema.Struct.Fields>(kind: T, fields: F) => Schema.Struct({ v: Schema.Literal(PROTOCOL_VERSION), kind: Schema.Literal(kind), ...fields });

const WireMessage = Schema.Union([
  message("probe", { sessionId: Schema.String, sessionName: Schema.optional(Schema.String), workspaceRoot: Schema.String, pid: WireInteger }),
  message("state", { state: ReviewState }),
  message("ack", { id: WireInteger, threadId: Schema.optional(ThreadId), annotateId: Schema.optional(AnnotateId) }),
  message("error", { id: Schema.optional(WireInteger), code: ErrorCode, message: Schema.String }),
  message("annotations", { annotateId: AnnotateId, path: Schema.String, blocks: Schema.Array(Block) }),
  message("annotateFailed", { annotateId: AnnotateId, reason: Schema.String }),
  message("skills", { id: WireInteger, skills: Schema.Array(Skill) }),
  message("published", { tourId: Schema.String, unrequested: Schema.Boolean }),
]);

export type WireMessage = typeof WireMessage.Type;

type Unversioned<T> = T extends WireMessage ? Omit<T, "v"> : never;

export type ServerMessage = Unversioned<WireMessage>;

const wire = Schema.fromJsonString(WireMessage);
export const decodeWire = Schema.decodeUnknownEffect(wire);
export const encodeWire = (message: ServerMessage) => Schema.encodeEffect(wire)({ v: PROTOCOL_VERSION, ...message });
