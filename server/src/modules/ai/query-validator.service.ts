import { z } from 'zod';

export const ALLOWED_METRICS = [
  'team_runs',
  'team_wickets',
  'legal_balls',
  'overs',
  'run_rate',
  'top_scorer',
  'player_runs',
  'most_boundaries',
  'bowler_wickets',
  'current_lineup',
] as const;

export const ALLOWED_INNINGS = ['current', '1', '2', 'both'] as const;

export const RANKING_METRICS = new Set<AskMetric>(['top_scorer', 'most_boundaries']);
export const PLAYER_METRICS = new Set<AskMetric>(['player_runs', 'bowler_wickets']);

export type AskMetric = (typeof ALLOWED_METRICS)[number];
export type AskInnings = (typeof ALLOWED_INNINGS)[number];

const unsupportedPlanSchema = z
  .object({
    supported: z.literal(false),
  })
  .strict();

const supportedPlanSchema = z
  .object({
    supported: z.literal(true),
    metric: z.enum(ALLOWED_METRICS),
    innings: z.enum(ALLOWED_INNINGS),
    playerName: z.string().trim().min(1).max(80).nullable(),
    limit: z.number().int().min(1).max(5),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const needsPlayer = PLAYER_METRICS.has(plan.metric);
    if (needsPlayer && plan.playerName === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['playerName'],
        message: `playerName is required for ${plan.metric}`,
      });
    }
    if (!needsPlayer && plan.playerName !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['playerName'],
        message: `playerName must be null for ${plan.metric}`,
      });
    }

    const isRanking = RANKING_METRICS.has(plan.metric);
    if (!isRanking && plan.limit !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['limit'],
        message: `limit must be 1 for non-ranking metric ${plan.metric}`,
      });
    }
  });

export const queryPlanSchema = z.union([unsupportedPlanSchema, supportedPlanSchema]);

export type QueryPlan = z.infer<typeof queryPlanSchema>;
export type SupportedQueryPlan = Extract<QueryPlan, { supported: true }>;

export function validateQueryPlan(raw: unknown): { ok: true; plan: QueryPlan } | { ok: false; error: string } {
  const parsed = queryPlanSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((issue) => issue.message).join('; '),
    };
  }
  return { ok: true, plan: parsed.data };
}
