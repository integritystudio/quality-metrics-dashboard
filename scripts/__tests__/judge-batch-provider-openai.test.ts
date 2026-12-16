import { describe, expect, it } from 'vitest';
import { BatchWallClockExceededError, createBatchProvider, type BatchVendor } from '../judge-batch-provider.js';
import type { JudgeTokenUsage } from '../judge-usage.js';

const OPENAI: BatchVendor = 'openai';
const MODEL = 'gpt-5.5';
const MAX_TOKENS = 1024;
const VERDICT_MAX_TOKENS = 8192;
const FAST_MS = 5;
/** Long enough for the cancelled batch's next poll. */
const CANCEL_GRACE_MS = 100;
const BATCH_ID = 'batch_cli_1';
const INPUT_FILE_ID = 'file-in';
const OUTPUT_FILE_ID = 'file-out';
const USAGE = { prompt_tokens: 10, completion_tokens: 3 };
const BASE = { model: MODEL, maxTokens: MAX_TOKENS, vendor: OPENAI, pollIntervalMs: FAST_MS, idleFlushMs: FAST_MS };

type InputLine = { custom_id: string; body: { messages: Array<{ content: string }>; max_completion_tokens: number } };

/**
 * OpenAI's Files and Batch APIs, the network boundary: the batch ends on the poll after `pollsBeforeEnd`, or never,
 * and answers each request whose prompt `answers` accepts by echoing it.
 */
function fakeOpenAi({ pollsBeforeEnd = 1, endStatus = 'completed', answers = (): boolean => true, cutOff = (): boolean => false }: {
  pollsBeforeEnd?: number;
  endStatus?: string;
  answers?: (prompt: string) => boolean;
  /** Prompts whose reply stops at the token limit. */
  cutOff?: (prompt: string) => boolean;
} = {}): { fetchImpl: typeof fetch; inputs: InputLine[]; cancelled: () => boolean } {
  const inputs: InputLine[] = [];
  let polls = 0;
  let cancelled = false;
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    if (path === '/v1/files') {
      const text = await ((init?.body as FormData).get('file') as Blob).text();
      inputs.push(...text.split('\n').map((line) => JSON.parse(line) as InputLine));
      return Response.json({ id: INPUT_FILE_ID });
    }
    if (path === '/v1/batches') return Response.json({ id: BATCH_ID, status: 'validating' });
    if (path === `/v1/batches/${BATCH_ID}/cancel`) {
      cancelled = true;
      return Response.json({ id: BATCH_ID, status: 'cancelling' });
    }
    if (path === `/v1/batches/${BATCH_ID}`) {
      polls += 1;
      const status = cancelled ? 'cancelled' : (polls > pollsBeforeEnd ? endStatus : 'in_progress');
      return Response.json({ id: BATCH_ID, status, output_file_id: status === 'in_progress' ? null : OUTPUT_FILE_ID });
    }
    if (path === `/v1/files/${OUTPUT_FILE_ID}/content`) {
      const lines = inputs
        .filter((line) => answers(line.body.messages[0]?.content ?? ''))
        .map((line) => JSON.stringify({
          custom_id: line.custom_id,
          response: { status_code: 200, body: { choices: [{ message: { content: `echo ${line.body.messages[0]?.content ?? ''}` }, finish_reason: cutOff(line.body.messages[0]?.content ?? '') ? 'length' : 'stop' }], usage: USAGE } },
        }));
      return new Response(lines.join('\n'));
    }
    return new Response('', { status: 404 });
  };
  return { fetchImpl, inputs, cancelled: () => cancelled };
}

describe('createBatchProvider for OpenAI', () => {
  it('queues every call in one Batch API batch, each at its own cap, and settles each by its custom id', async () => {
    const { fetchImpl, inputs } = fakeOpenAi();
    const usages: JudgeTokenUsage[] = [];
    const provider = await createBatchProvider({ ...BASE, vendorClient: { apiKey: 'sk-test', fetchImpl }, onUsage: (u) => usages.push(u) });

    const steps = provider.generate('steps');
    const verdict = provider.generate('verdict', { maxTokens: VERDICT_MAX_TOKENS });
    await provider.flush();

    await expect(steps).resolves.toEqual({ text: 'echo steps' });
    await expect(verdict).resolves.toEqual({ text: 'echo verdict' });
    expect(inputs.map((line) => line.body.max_completion_tokens)).toEqual([MAX_TOKENS, VERDICT_MAX_TOKENS]);
    expect(usages).toEqual([
      { inputTokens: 10, outputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
      { inputTokens: 10, outputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
    ]);
  });

  it('adds what the batch billed beyond its verdicts, a cut-off reply included, to the run\'s usage', async () => {
    const { fetchImpl } = fakeOpenAi({ cutOff: (prompt) => prompt === 'cut' });
    const usages: JudgeTokenUsage[] = [];
    const provider = await createBatchProvider({ ...BASE, vendorClient: { apiKey: 'sk-test', fetchImpl }, onUsage: (u) => usages.push(u) });

    const kept = provider.generate('kept');
    const cut = provider.generate('cut').catch((error: unknown) => error);
    await provider.flush();

    await expect(kept).resolves.toEqual({ text: 'echo kept' });
    expect(await cut).toMatchObject({ message: expect.stringMatching(/cut off/) as unknown });
    const total = usages.reduce((sum, u) => ({ input: sum.input + u.inputTokens, output: sum.output + u.outputTokens }), { input: 0, output: 0 });
    expect(total).toEqual({ input: 2 * USAGE.prompt_tokens, output: 2 * USAGE.completion_tokens });
  });

  it('cancels a batch still running at the wall clock, keeps what it finished and abandons the rest', async () => {
    const { fetchImpl, cancelled } = fakeOpenAi({ pollsBeforeEnd: Number.POSITIVE_INFINITY, answers: (prompt) => prompt === 'kept' });
    const provider = await createBatchProvider({ ...BASE, wallClockMs: FAST_MS, cancelGraceMs: CANCEL_GRACE_MS, vendorClient: { apiKey: 'sk-test', fetchImpl } });

    const kept = provider.generate('kept');
    const lost = provider.generate('lost').catch((error: unknown) => error);
    const result = await provider.flush();

    expect(cancelled()).toBe(true);
    await expect(kept).resolves.toEqual({ text: 'echo kept' });
    expect(await lost).toBeInstanceOf(BatchWallClockExceededError);
    expect(result).toMatchObject({ settled: 1, abandoned: 1 });
  });

  it('needs a client for a run on a vendor other than Anthropic', async () => {
    await expect(createBatchProvider(BASE)).rejects.toThrow(/openai batch run needs its client/);
  });
});
