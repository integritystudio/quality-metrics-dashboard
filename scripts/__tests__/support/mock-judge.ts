/** A scripted LLM for the judge: answers each prompt kind G-Eval and QAG send with a fixed reply. */

import { LLMJudge } from '../../../../src/lib/judge/llm-judge-config.js';
import type { LLMProvider } from 'observability-toolkit-judge-provider';

// G-Eval makes 1 call per criterion: evaluation scoring (1-5 scale).
// QAG makes 2 calls: (1) statement extraction (JSON array), (2) verdict per statement.
/** What every G-Eval prompt opens with. Its fixed steps use words the QAG prompts are told apart by. */
const GEVAL_PROMPT_PREFIX = 'You are evaluating:';
const MOCK_GEVAL_SCORE = 4;
const JUDGE_TIMEOUT_MS = 5000;

export function mockResponse(prompt: string): { text: string } {
  if (prompt.startsWith(GEVAL_PROMPT_PREFIX)) return { text: String(MOCK_GEVAL_SCORE) };
  if (prompt.includes('statements') || prompt.includes('claims')) return { text: JSON.stringify(['The response is correct.']) };
  if (prompt.includes('verdict') || prompt.includes('supported')) return { text: 'yes' };
  return { text: String(MOCK_GEVAL_SCORE) };
}

export function createMockLLM(): LLMProvider {
  return { generate: (prompt: string) => Promise.resolve(mockResponse(prompt)) };
}

export const judgeOver = (llm: LLMProvider): LLMJudge => new LLMJudge(llm, { timeoutMs: JUDGE_TIMEOUT_MS, maxRetries: 0 });
