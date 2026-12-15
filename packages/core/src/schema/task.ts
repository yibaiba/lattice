import { z } from 'zod';
import { ModelFamilySchema, RigorSchema } from './config.js';

export const RoleSchema = z.enum([
  'architect',
  'implementer',
  'reviewer',
  'verifier',
  'merger',
  'admin',
]);
export type Role = z.infer<typeof RoleSchema>;

export const TaskStatusSchema = z.enum([
  'draft',
  'open',
  'ready',
  'claimed',
  'in_progress',
  'gated',
  'reviewing',
  'verifying',
  'rework',
  'escalated',
  'audit_pending',
  'merge_ready',
  'done',
  'merged',
  'archived',
  'cancelled',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const StepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  done: z.boolean().default(false),
  completedAt: z.string().optional(),
  commitSha: z.string().optional(),
});
export type TaskStep = z.infer<typeof StepSchema>;

export const AcceptanceCriterionSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  kind: z.enum(['functional', 'security', 'invariant']).default('functional'),
  verify: z.string().optional(),
  baselineCmd: z.string().optional(),
  baselinePassCount: z.number().int().nonnegative().optional(),
});
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;

export const RoleContextManifestSchema = z
  .object({
    common: z.array(z.string()).default([]),
    implement: z.array(z.string()).default([]),
    review: z.array(z.string()).default([]),
    debug: z.array(z.string()).default([]),
  })
  .default({});
export type RoleContextManifest = z.infer<typeof RoleContextManifestSchema>;

export const ChangeFrontmatterSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  rigor: RigorSchema.default('L1'),
  domain: z.string().optional(),
  dependsOn: z.array(z.string()).default([]),
  allow: z.array(z.string()).default([]),
  deny: z.array(z.string()).default([]),
  strictBoundary: z.boolean().default(false),
  allowRules: z.array(z.string()).default([]),
  context: RoleContextManifestSchema,
  steps: z.array(StepSchema).default([]),
  acs: z.array(AcceptanceCriterionSchema).default([]),
});
export type ChangeFrontmatter = z.infer<typeof ChangeFrontmatterSchema>;

export const FindingSeveritySchema = z.enum(['blocker', 'major', 'minor', 'nit']);
export type FindingSeverity = z.infer<typeof FindingSeveritySchema>;

export const VerdictFindingSchema = z.object({
  severity: FindingSeveritySchema,
  message: z.string().min(1),
  acId: z.string().optional(),
  rule: z.string().optional(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
});
export type VerdictFinding = z.infer<typeof VerdictFindingSchema>;

export const VerdictRecordSchema = z.object({
  verificationSource: z.enum(['independent', 'automatic', 'legacy']).optional(),
  id: z.string().min(1),
  taskId: z.string().min(1),
  kind: z.enum(['review', 'verify']),
  decision: z.enum(['approve', 'reject']),
  actor: z.string().min(1),
  role: RoleSchema,
  modelFamily: ModelFamilySchema.default('other'),
  headSha: z.string().min(1),
  round: z.number().int().positive(),
  summary: z.string().default(''),
  findings: z.array(VerdictFindingSchema).default([]),
  createdAt: z.string(),
});
export type VerdictRecord = z.infer<typeof VerdictRecordSchema>;

export const GateIssueSchema = z.object({
  gate: z.string().min(1),
  ruleId: z.string().min(1),
  severity: z.enum(['block', 'warn']),
  message: z.string().min(1),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  logRunId: z.string().optional(),
});
export type GateIssue = z.infer<typeof GateIssueSchema>;

export const AcCheckResultSchema = z.object({
  acId: z.string().min(1),
  passed: z.boolean(),
  mode: z.enum(['command', 'manual']),
  exitCode: z.number().int().optional(),
  logRunId: z.string().optional(),
  evidence: z.string().optional(),
});
export type AcCheckResult = z.infer<typeof AcCheckResultSchema>;

export const AuditableEscapeSchema = z.object({
  ruleId: z.string().min(1),
  file: z.string().min(1),
  line: z.number().int().positive(),
  reason: z.string().min(1),
});
export type AuditableEscape = z.infer<typeof AuditableEscapeSchema>;

export const GateMutationSummarySchema = z.object({
  testedCount: z.number().int().nonnegative(),
  killedCount: z.number().int().nonnegative(),
  survivedCount: z.number().int().nonnegative(),
  killScore: z.number().nonnegative(),
  sandboxStrategy: z.enum(['worktree', 'copy']).optional(),
  skippedReason: z.string().optional(),
});
export type GateMutationSummary = z.infer<typeof GateMutationSummarySchema>;

export const GateReportSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().optional(),
  headSha: z.string().min(1),
  baseRef: z.string().min(1),
  passed: z.boolean(),
  issues: z.array(GateIssueSchema).default([]),
  acResults: z.array(AcCheckResultSchema).default([]),
  escapes: z.array(AuditableEscapeSchema).default([]),
  touchedFiles: z.array(z.string()).default([]),
  mutation: GateMutationSummarySchema.optional(),
  durationMs: z.number().nonnegative(),
  createdAt: z.string(),
});
export type GateReport = z.infer<typeof GateReportSchema>;

export const DeliverySchema = z.enum(['implementation', 'research', 'verification']);
export interface TaskRecord {
  leaseId?: string | null;
  delivery?: z.infer<typeof DeliverySchema>;
  id: string;
  title: string;
  rigor: z.infer<typeof RigorSchema>;
  status: TaskStatus;
  domain: string | null;
  branch: string | null;
  worktreePath: string | null;
  baseSha: string | null;
  headSha: string | null;
  specPath: string | null;
  specHash: string | null;
  allowGlobs: string[];
  denyGlobs: string[];
  strictBoundary: boolean;
  allowRules: string[];
  dependsOn: string[];
  steps: TaskStep[];
  acs: AcceptanceCriterion[];
  context: RoleContextManifest;
  assignee: string | null;
  assigneeModel: z.infer<typeof ModelFamilySchema> | null;
  claimExpiresAt: string | null;
  lastHeartbeatAt: string | null;
  lastImplementer: string | null;
  lastImplementerModel: z.infer<typeof ModelFamilySchema> | null;
  rejectCount: number;
  directPush: boolean;
  lastGateSha: string | null;
  lastGatePassed: boolean;
  integrated?: boolean;
  createdAt: string;
  updatedAt: string;
}
