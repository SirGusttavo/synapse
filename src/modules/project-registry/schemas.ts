import { z } from "zod";

const MetadataScalarSchema = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

export const ProjectMetadataSchema = z
  .object({
    tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    stack: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    repositoryUrl: z.string().trim().max(500).nullable().optional(),
    defaultBranch: z.string().trim().min(1).max(128).nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
    extra: z
      .record(z.string().min(1).max(64), MetadataScalarSchema)
      .refine((obj) => Object.keys(obj).length <= 32, {
        message: "Project metadata.extra cannot exceed 32 keys",
      })
      .optional(),
  })
  .strict();

export const RegisterProjectInputSchema = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(120),
    rootPath: z.string().trim().min(1).max(1024),
    description: z.string().max(2000).optional().default(""),
    metadata: ProjectMetadataSchema.optional().default({}),
  })
  .strict();

export const UpdateProjectInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    status: z.enum(["ACTIVE", "INACTIVE", "ARCHIVED"]).optional(),
    metadata: ProjectMetadataSchema.optional(),
  })
  .strict();

export type RegisterProjectInput = z.input<typeof RegisterProjectInputSchema>;
export type UpdateProjectInput = z.input<typeof UpdateProjectInputSchema>;
