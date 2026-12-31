import { z } from "zod";

export const Environment = z.enum(["gray", "prod_advance", "prod"]);
export type Environment = z.infer<typeof Environment>;
export const AppName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
export const Branch = z.string().max(255).regex(/^[\p{L}\p{N}_][\p{L}\p{N}._/+@-]*$/u)
  .refine(s => !s.includes("..") && !s.endsWith("/") && !s.includes("//"));
export const Image = z.string().max(1024).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*|@sha256:[a-f0-9]{64})$/);
export const Pid = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/);
export const TaskId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,199}$/);
export const ProjectQuery = z.strictObject({ env: Environment, app: AppName });
const version = z.strictObject({
  branch: Branch,
  sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
});
export const GitUrl = z.string().max(1024).regex(/^(?:git@[\w.-]+:|(?:ssh:\/\/(?:git@)?|https?:\/\/)[\w.-]+(?::\d+)?\/)[\w.-]+(?:\/[\w.-]+)*$/);
const project = ProjectQuery.extend({
  git: GitUrl,
  platform: AppName,
  prod: AppName,
});
export type DpaasProject = z.infer<typeof project> & { branches: z.infer<typeof version>[] };

const start = project.extend({
  ...version.shape,
  id: z.uuid(),
  name: z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N}_][\p{L}\p{N} ._/-]*$/u),
  mode: z.enum(["package", "apply", "publish"]),
});
const follow = z.strictObject({
  action: z.enum(["apply", "publish", "refresh", "start", "confirm", "promote", "cancel"]),
  id: z.uuid(), revision: z.number().int().nonnegative(), pid: Pid.nullable(),
});
export const DpaasAction = z.union([
  start.extend({ action: z.literal("build") }), follow,
  follow.extend({ action: z.literal("attach"), ticket: Pid }),
]);
export type DpaasAction = z.infer<typeof DpaasAction>;

export const Release = start.extend({
  revision: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  phase: z.enum(["checking", "building", "packaged", "creating", "created", "approval", "ready", "publishing",
    "online", "confirmed", "cancelled", "failed", "uncertain"]),
  busy: z.boolean(),
  pending: z.enum(["build", "create", "start", "confirm", "promote", "cancel"]).nullable(),
  verified: z.boolean(),
  taskId: TaskId.optional(),
  linked: z.boolean().optional(),
  image: Image.nullable(),
  pid: Pid.nullable(),
  prePid: Pid.nullable(),
  error: z.string().max(500).nullable(),
});
export type Release = z.infer<typeof Release>;
export type Connection = "missing" | "setup" | "permissions" | "login" | "ready";
export type ReleaseBoard = { connection: Connection; releases: Release[] };

export class DpaasError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}
