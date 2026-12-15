import { z } from 'zod';
import { RoleSchema } from './task.js';

export const StreamEventTypeSchema = z.enum([
  'task.created',
  'task.claimed',
  'task.worktree_bound',
  'task.released',
  'task.step_done',
  'task.transitioned',
  'task.gated',
  'task.submitted',
  'task.verdict',
  'task.spec_updated',
  'task.archived',
  'task.cancelled',
  'memory.session',
  'memory.state',
  'memory.lesson',
  'memory.lesson_hit',
  'memory.superseded',
]);
export type StreamEventType = z.infer<typeof StreamEventTypeSchema>;

export const StreamEventSchema = z.object({
  origin: z
    .object({
      source: z.string().min(1),
      seq: z.number().int().positive(),
      parent: z.string().nullable(),
    })
    .optional(),
  eventId: z.string().min(1),
  ts: z.string().min(1),
  type: StreamEventTypeSchema,
  taskId: z.string().optional(),
  actor: z.string().min(1),
  role: RoleSchema.default('implementer'),
  payload: z.record(z.unknown()),
});
export type StreamEvent = z.infer<typeof StreamEventSchema>;

export const SessionMemorySchema = z.object({
  id: z.string().min(1),
  actor: z.string().min(1),
  branch: z.string().default(''),
  taskId: z.string().optional(),
  topicKey: z.string().optional(),
  summary: z.string().min(1),
  decisions: z.array(z.string()).default([]),
  openLoops: z.array(z.string()).default([]),
  nextStep: z.string().default(''),
  createdAt: z.string(),
  supersededBy: z.string().optional(),
});
export type SessionMemory = z.infer<typeof SessionMemorySchema>;

export const LessonRecordSchema = z.object({
  id: z.string().min(1),
  topicKey: z.string().optional(),
  pathGlobs: z.array(z.string()).default(['**/*']),
  errorFingerprint: z.string().optional(),
  trigger: z.string().min(1),
  rule: z.string().min(1),
  fixPattern: z.string().default(''),
  scope: z.enum(['repo', 'global']).default('repo'),
  hitCount: z.number().int().nonnegative().default(0),
  lastHitAt: z.string().optional(),
  createdAt: z.string(),
  supersededBy: z.string().optional(),
});
export type LessonRecord = z.infer<typeof LessonRecordSchema>;

export const LivingSpecFrontmatterSchema = z.object({
  domain: z.string().min(1),
  tracks: z.array(z.string()).default([]),
  verifiedAtSha: z.string().optional(),
  staleThresholdCommits: z.number().int().positive().default(10),
});
export type LivingSpecFrontmatter = z.infer<typeof LivingSpecFrontmatterSchema>;
