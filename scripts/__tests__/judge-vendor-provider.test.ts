import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliArgError } from '../cli-args.js';
import { judgeCallSlot } from '../judge-call-slot.js';
import { CONSOLIDATED_MAX_TOKENS } from '../judge-consolidated.js';
import { cliVendorApiKey, createVendorConsolidatedProvider } from '../judge-vendor-provider.js';
import type { JudgeTokenUsage } from '../judge-usage.js';

const MLX_MODEL = 'mlx/mlx-community/gemma-4-12B-it-qat-4bit';
const ATTEMPT_TIMEOUT_MS = 5_000;
const VERDICT = '{"relevance": {"reasoning": "on topic", "score": 4}}';

const USAGE = { prompt_tokens: 100, completion_tokens: 20 };

/** Answers every call with the verdict as the local runtime streams it, recording each request body. */
function verdictFetch(bodies: Array<Record<string, unknown>>): typeof fetch {
  return (_input, init) => {
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
    const events = [{ choices: [{ delta: { content: VERDICT } }] }, { choices: [], usage: USAGE }].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);
    return Promise.resolve(new Response(`${events.join('')}data: [DONE]\n\n`));
  };
}

describe('createVendorConsolidatedProvider', () => {
  let slotDir: string;

  beforeEach(() => {
    slotDir = mkdtempSync(join(tmpdir(), 'judge-vendor-slot-'));
  });

  afterEach(() => {
    rmSync(slotDir, { recursive: true, force: true });
  });

  it('sends the consolidated cap in the model slot and reports usage as the run totals it', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const usages: JudgeTokenUsage[] = [];
    const provider = createVendorConsolidatedProvider({
      vendor: 'mlx', model: MLX_MODEL, slot: judgeCallSlot(MLX_MODEL, ATTEMPT_TIMEOUT_MS, slotDir),
      fetchImpl: verdictFetch(bodies), onUsage: (u) => usages.push(u),
    });

    await expect(provider.generate('Judge this turn.')).resolves.toMatchObject({ text: VERDICT });
    expect(bodies[0]).toMatchObject({ max_tokens: CONSOLIDATED_MAX_TOKENS, stream: true });
    expect(usages).toEqual([{ inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 }]);
  });
});

describe('cliVendorApiKey', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses a keyed vendor with no key as a CLI error, before anything is spent', () => {
    vi.stubEnv('LLM_JUDGE_XAI_KEY', undefined);
    vi.stubEnv('XAI_API_KEY', undefined);
    expect(() => cliVendorApiKey('x_ai')).toThrow(CliArgError);
  });

  it('needs no key for a local runtime', () => {
    expect(cliVendorApiKey('ollama')).toEqual({ apiKey: '', source: 'none' });
  });
});
