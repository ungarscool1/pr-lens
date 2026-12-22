import { z } from 'zod';
import { Category, Risk, Severity } from '../shared/review';

/** Bump on any change a reader could trip over. Readers refuse a version they do not know. */
export const REPORT_SCHEMA = 'pr-lens.review/v1';
/** Bump when the rules or analyzers would say something else about the same commits. */
export const RULESET = 'deterministic.v1';

const Sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

export const ReportFinding = z.strictObject({
  /** Stable across pushes while the anchored text, path and category stay the same. */
  id: z.string().max(64),
  rule: z.string().max(64),
  /** 1 is the first to look at. */
  rank: z.number().int().positive(),
  score: z.number().nonnegative(),
  severity: Severity,
  confidence: z.number().min(0).max(1),
  category: Category,
  path: z.string().max(4096),
  /** Lines of the head commit for RIGHT, of the merge base for LEFT. */
  anchor: z.strictObject({
    side: z.enum(['LEFT', 'RIGHT']),
    start_line: z.number().int().positive(),
    end_line: z.number().int().positive(),
    line_id: z.string().max(32),
  }),
  title: z.string().max(200),
  body: z.string().max(2000),
});
export type ReportFinding = z.infer<typeof ReportFinding>;

export const Report = z.strictObject({
  schema: z.literal(REPORT_SCHEMA),
  tool: z.strictObject({ name: z.string(), version: z.string(), ruleset: z.string() }),
  /** `deterministic`: no model was called and no credential was read. The only mode of v1. */
  mode: z.literal('deterministic'),
  base_sha: Sha.nullable(),
  head_sha: Sha.nullable(),
  /** `partial`: usable, but `errors` says what was left out. `failed`: no findings. */
  status: z.enum(['complete', 'partial', 'failed']),
  summary: z.string().max(2000),
  files: z.array(z.strictObject({ path: z.string(), risk: Risk, reason: z.string().max(200) })),
  findings: z.array(ReportFinding),
  /** Findings ranked below the cap and left out. */
  omitted_findings: z.number().int().nonnegative(),
  errors: z.array(z.strictObject({ code: z.string().max(64), message: z.string().max(500) })),
});
export type Report = z.infer<typeof Report>;
