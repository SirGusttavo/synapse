import { z } from "zod";

export const MEMORY_CATEGORIES = [
  "PROJECT_OVERVIEW",
  "PROJECT_STRUCTURE",
  "TECHNICAL_DECISIONS",
  "CURRENT_STATE",
  "ACTIVE_WORK",
  "COMPLETED_WORK",
  "KNOWN_ISSUES",
  "USER_INSTRUCTIONS",
] as const;

export const MemoryCategorySchema = z.enum(MEMORY_CATEGORIES);

export const MemoryOriginSchema = z.enum(["OBSERVED", "INFERRED", "USER_PROVIDED"]);

export const CreateMemoryInputSchema = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128),
    workId: z.string().trim().min(1).max(128).nullable().optional(),
    category: MemoryCategorySchema,
    title: z.string().trim().min(1).max(200),
    content: z.string().trim().min(1).max(12_000),
    origin: MemoryOriginSchema,
    sourceRef: z.string().trim().min(1).max(400),
    metadata: z.record(z.string().min(1).max(64), z.unknown()).optional().default({}),
  })
  .strict();

export const UpdateMemoryInputSchema = z
  .object({
    category: MemoryCategorySchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    content: z.string().trim().min(1).max(12_000).optional(),
    origin: MemoryOriginSchema.optional(),
    sourceRef: z.string().trim().min(1).max(400).optional(),
    metadata: z.record(z.string().min(1).max(64), z.unknown()).optional(),
  })
  .strict();

export type CreateMemoryInput = z.input<typeof CreateMemoryInputSchema>;
export type UpdateMemoryInput = z.input<typeof UpdateMemoryInputSchema>;
