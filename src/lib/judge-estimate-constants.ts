/**
 * The judge cost estimate's measured figure, shared by `scripts/judge-usage.ts` and the browser's
 * `judge-model-options.ts`. This module imports nothing, so either side can load it.
 */

/**
 * Estimated output tokens per criterion scored, thinking included: the judge
 * thinks (JUDGE_THINKING at JUDGE_EFFORT) and answers with a short JSON verdict.
 * Consolidated calls on 20 tool turns averaged about 237 per criterion, steps
 * calls amortized (docs/hallucination-probes/, 2026-11-22); with thinking off
 * the same calls used about 110.
 */
export const EST_OUTPUT_TOKENS_PER_EVAL = 240;
