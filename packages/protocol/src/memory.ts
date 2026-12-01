import { z } from "zod";

import { IsoTimestampSchema } from "./formats.js";
import { SessionKeySchema } from "./session.js";
import { EventActorSchema } from "./status.js";

/**
 * Memory items (docs/记忆系统设计.md 第 4 节).
 *
 * Refining's conclusions are memory items too: a `conclusion.added` is read as an item of
 * kind `decision` whose memoryId is the conclusionId, so `memory.superseded` and the others
 * can point at either. Devices older than the `memory-events-v1` feature skip these lines
 * for good, so they are only written once every device declares the feature (第 13 节).
 */

export const MEMORY_EVENTS_FEATURE = "memory-events-v1";

/** Every protocol feature this build understands; written into its DeviceRecord.features. */
export const PROTOCOL_FEATURES = [MEMORY_EVENTS_FEATURE] as const;

export const MEMORY_KINDS = ["decision", "fact", "preference", "lesson", "event", "todo", "reference"] as const;
export const MemoryKindSchema = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MEMORY_SCOPE_TYPES = ["global", "project", "topic", "person", "system"] as const;
export const MemoryScopeSchema = z.object({
  type: z.enum(MEMORY_SCOPE_TYPES),
  id: z.string().min(1).optional(),
});
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MEMORY_ORIGINS = ["refine", "agent", "user", "import", "dream"] as const;
export const MemoryOriginSchema = z.enum(MEMORY_ORIGINS);

export const MemoryEvidenceSchema = z.object({
  sessionKey: SessionKeySchema,
  /** Words that can be found in that session's transcript. */
  quote: z.string().min(1).max(500),
  ts: IsoTimestampSchema,
});

const MemoryIdSchema = z.string().min(1);

export const MemoryAddedDataSchema = z.object({
  memoryId: MemoryIdSchema,
  kind: MemoryKindSchema,
  scope: MemoryScopeSchema,
  text: z.string().min(1).max(1_000),
  evidence: z.array(MemoryEvidenceSchema).max(10),
  /** When it became true: the source session's time, not when it was written down. */
  validFrom: IsoTimestampSchema,
  /** Only for things with a known end, such as an event or a deadline. */
  validUntil: IsoTimestampSchema.optional(),
  confidence: z.enum(["high", "low"]),
  origin: MemoryOriginSchema,
  sensitivity: z.enum(["normal", "sensitive"]).optional(),
});

export const MemorySupersededDataSchema = z.object({
  memoryId: MemoryIdSchema,
  /** The item that replaces it. */
  by: MemoryIdSchema,
  reason: z.string().max(300).optional(),
  actor: EventActorSchema,
});

export const MemoryDisputedDataSchema = z.object({
  memoryId: MemoryIdSchema,
  against: z.array(MemoryIdSchema).min(1).max(10),
  note: z.string().max(300),
});

export const MemoryEditedDataSchema = z.object({
  memoryId: MemoryIdSchema,
  text: z.string().min(1).max(1_000),
});

export const MemoryRetiredDataSchema = z.object({
  memoryId: MemoryIdSchema,
  reason: z.string().max(300),
  actor: EventActorSchema,
});

export const MemoryPinnedDataSchema = z.object({
  memoryId: MemoryIdSchema,
  pinned: z.boolean(),
});
