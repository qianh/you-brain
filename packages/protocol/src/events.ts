import { z } from "zod";

import { IsoTimestampSchema } from "./formats.js";
import {
  MemoryAddedDataSchema,
  MemoryDisputedDataSchema,
  MemoryEditedDataSchema,
  MemoryPinnedDataSchema,
  MemoryRetiredDataSchema,
  MemorySupersededDataSchema,
} from "./memory.js";
import { SessionKeySchema } from "./session.js";
import {
  EventActorSchema,
  ReminderActionSchema,
  TopicStatusSchema,
  TodoStatusSchema,
} from "./status.js";
import { ulid, UlidSchema } from "./ulid.js";
import { PROTOCOL_VERSION } from "./version.js";

const IdSchema = z.string().min(1);

export const SessionRefinedDataSchema = z.object({
  sessionKey: SessionKeySchema,
  fileId: IdSchema,
  source: z.string().min(1),
  title: z.string(),
  summary: z.string(),
  refinedUpTo: z.int().nonnegative(),
});

export const TopicCreatedDataSchema = z.object({
  topicId: IdSchema,
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)),
});

export const TopicAssignedDataSchema = z.object({
  topicId: IdSchema,
  sessionKey: SessionKeySchema,
});

export const TopicUnassignedDataSchema = TopicAssignedDataSchema;

export const TopicRenamedDataSchema = z.object({
  topicId: IdSchema,
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  /** Absent means the user. `auto` is bookkeeping: it does not count as activity on the topic. */
  by: EventActorSchema.optional(),
});

export const TopicStatusChangedDataSchema = z.object({
  topicId: IdSchema,
  status: TopicStatusSchema,
  by: EventActorSchema,
});

export const TopicMergedDataSchema = z.object({
  fromTopicId: IdSchema,
  intoTopicId: IdSchema,
  /** Absent means the user. `auto` is bookkeeping: it does not count as activity on the topic. */
  by: EventActorSchema.optional(),
});

export const TopicSummaryRewrittenDataSchema = z.object({
  topicId: IdSchema,
  summary: z.string(),
  nextStep: z.string(),
});

export const ConclusionAddedDataSchema = z.object({
  conclusionId: IdSchema,
  topicId: IdSchema,
  text: z.string().min(1),
  sessionKey: SessionKeySchema,
  occurredAt: IsoTimestampSchema.optional(),
});

export const TodoAddedDataSchema = z.object({
  todoId: IdSchema,
  topicId: IdSchema,
  text: z.string().min(1),
  sessionKey: SessionKeySchema,
  confidence: z.number().min(0).max(1),
  occurredAt: IsoTimestampSchema.optional(),
});

export const TodoStatusChangedDataSchema = z.object({
  todoId: IdSchema,
  status: TodoStatusSchema,
  by: EventActorSchema,
});

export const PortraitCorrectionDataSchema = z.object({
  correctionId: IdSchema,
  variant: z.string().min(1),
  section: z.string().min(1),
  text: z.string().min(1),
});

export const PortraitCorrectionAppliedDataSchema = z.object({
  correctionId: IdSchema,
  snapshot: z.string().min(1),
});

export const ReminderIssuedDataSchema = z.object({
  reminderId: IdSchema,
  kind: z.string().min(1),
  topicId: IdSchema.nullable(),
  text: z.string().min(1),
  /** The session the reminder was drawn from. Older events and reminders with no single source leave it out. */
  sessionKey: SessionKeySchema.optional(),
  recall: z.object({
    grade: z.enum(["important", "normal"]),
    highlight: z.string().min(1).optional(),
  }).optional(),
  digestConclusions: z.object({
    ids: z.array(IdSchema).max(60),
    total: z.number().int().nonnegative(),
    incomplete: z.literal(true).optional(),
    followUps: z.object({
      todoIds: z.array(IdSchema),
      topicIds: z.array(IdSchema).max(5),
    }).optional(),
    /** 「昨天定下的」各行所在话题，顺序与正文一致。 */
    decided: z.object({
      topicIds: z.array(IdSchema).max(5),
    }).optional(),
  }).optional(),
});

export const ReminderActionDataSchema = z.object({
  reminderId: IdSchema,
  topicId: IdSchema.nullable(),
  action: ReminderActionSchema,
  until: IsoTimestampSchema.nullable(),
});

function eventSchema<const T extends string, D extends z.ZodType>(
  type: T,
  data: D,
) {
  return z.object({
    v: z.literal(PROTOCOL_VERSION),
    id: UlidSchema,
    ts: IsoTimestampSchema,
    device: IdSchema,
    seq: z.int().nonnegative(),
    type: z.literal(type),
    data,
  });
}

export const EventSchema = z.discriminatedUnion("type", [
  eventSchema("session.refined", SessionRefinedDataSchema),
  eventSchema("topic.created", TopicCreatedDataSchema),
  eventSchema("topic.assigned", TopicAssignedDataSchema),
  eventSchema("topic.unassigned", TopicUnassignedDataSchema),
  eventSchema("topic.renamed", TopicRenamedDataSchema),
  eventSchema("topic.status_changed", TopicStatusChangedDataSchema),
  eventSchema("topic.merged", TopicMergedDataSchema),
  eventSchema("topic.summary_rewritten", TopicSummaryRewrittenDataSchema),
  eventSchema("conclusion.added", ConclusionAddedDataSchema),
  eventSchema("todo.added", TodoAddedDataSchema),
  eventSchema("todo.status_changed", TodoStatusChangedDataSchema),
  eventSchema("portrait.correction", PortraitCorrectionDataSchema),
  eventSchema("portrait.correction_applied", PortraitCorrectionAppliedDataSchema),
  eventSchema("reminder.issued", ReminderIssuedDataSchema),
  eventSchema("reminder.action", ReminderActionDataSchema),
  eventSchema("memory.added", MemoryAddedDataSchema),
  eventSchema("memory.superseded", MemorySupersededDataSchema),
  eventSchema("memory.disputed", MemoryDisputedDataSchema),
  eventSchema("memory.edited", MemoryEditedDataSchema),
  eventSchema("memory.retired", MemoryRetiredDataSchema),
  eventSchema("memory.pinned", MemoryPinnedDataSchema),
]);

export type Event = z.infer<typeof EventSchema>;
export type EventType = Event["type"];
export type EventOf<T extends EventType> = Extract<Event, { type: T }>;

export const EVENT_TYPES = [
  "session.refined",
  "topic.created",
  "topic.assigned",
  "topic.unassigned",
  "topic.renamed",
  "topic.status_changed",
  "topic.merged",
  "topic.summary_rewritten",
  "conclusion.added",
  "todo.added",
  "todo.status_changed",
  "portrait.correction",
  "portrait.correction_applied",
  "reminder.issued",
  "reminder.action",
  "memory.added",
  "memory.superseded",
  "memory.disputed",
  "memory.edited",
  "memory.retired",
  "memory.pinned",
] as const satisfies readonly EventType[];

/** Written only once every device declares MEMORY_EVENTS_FEATURE (see memory.ts). */
export const MEMORY_EVENT_TYPES = [
  "memory.added",
  "memory.superseded",
  "memory.disputed",
  "memory.edited",
  "memory.retired",
  "memory.pinned",
] as const satisfies readonly EventType[];

type ListedEvent = (typeof EVENT_TYPES)[number];
type EventsCovered = Exclude<EventType, ListedEvent> extends never
  ? Exclude<ListedEvent, EventType> extends never
    ? true
    : never
  : never;
const EVENTS_COVERED: EventsCovered = true;
void EVENTS_COVERED;

export function parseEvent(input: unknown): Event {
  const value = typeof input === "string" ? JSON.parse(input) : input;
  return EventSchema.parse(value);
}

export function createEvent<T extends EventType>(input: {
  type: T;
  data: EventOf<T>["data"];
  device: string;
  ts: string;
  seq: number;
  id?: string;
}): EventOf<T> {
  return parseEvent({
    v: PROTOCOL_VERSION,
    id: input.id ?? ulid(),
    ts: input.ts,
    device: input.device,
    seq: input.seq,
    type: input.type,
    data: input.data,
  }) as EventOf<T>;
}
