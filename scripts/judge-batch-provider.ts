/**
 * Batch provider for the judge's `--batch` runs: the batch API of whichever vendor the run's judge is, through its
 * adapter in the shared registry (`VENDOR_REGISTRY[vendor].batchAdapter`).
 *
 * The scheduled run has nobody waiting on it, so its calls go through the
 * vendor's batch API, at its catalog batch price. `generate()` queues a request and returns
 * a promise; `flush()` ships the queue, polls the batch to `ended`, and settles
 * every promise by `custom_id`, since the results file is not in request order.
 *
 * The judge library chains calls (steps, then scores; QAG extracts, asks, then
 * answers), each issued only once the previous resolves, so `flush()` drains in
 * rounds: after a batch settles it waits one idle window for the continuations
 * to enqueue, ships them as the next batch, and returns once a window passes
 * empty. Every `generate()` arms the same idle auto-flush, so a caller that
 * awaits one call before issuing the next cannot hang the run.
 *
 * At the wall clock a batch still processing is cancelled; what it had already
 * answered is settled and the rest abandoned. That is the run's deadline, not a
 * failure: `flush()` resolves with every result that came back
 * (JUDGE-BATCH-WALLCLOCK-ABORTS-RUN).
 */

import type Anthropic from '@anthropic-ai/sdk';
import type {
  BatchLLMProvider as SharedBatchLLMProvider,
  GenerateOptions,
  GenerateResult,
} from 'observability-toolkit-judge-provider';
import {
  anthropicSdkBatchClient, createVendorSpecs, REMOTE_JUDGE_VENDORS, VENDOR_REGISTRY,
  type VendorBatchAdapter, type VendorBatchClient, type VendorBatchFailure,
} from 'observability-toolkit-judge-provider/vendors';
import { withoutCache, type JudgeTokenUsage } from './judge-usage.js';
import { TIME_MS, DURATION_MS } from '../../src/lib/core/units.js';
import { createJudgeAnthropicClient, judgeRequestSettings } from './judge-anthropic-client.js';
import { resolveWorkingJudgeApiKey } from './judge-credentials.js';
import { sleep } from './sleep.js';

type MessageParams = Anthropic.Messages.MessageCreateParamsNonStreaming;

/** Polling cadence while a batch is `in_progress`. */
// eslint-disable-next-line local/no-magic-numbers-ignore-bitwise -- the multiplier is the named constant's value
export const BATCH_POLL_INTERVAL_MS = 25 * TIME_MS.SECOND;
/** Quiet time after the last `generate()` before the queue ships on its own. */
const BATCH_IDLE_FLUSH_MS = DURATION_MS.FIVE_SECONDS;
/**
 * How long the run may keep batches open, measured from the first submission.
 * Every batch in the run shares it: the judge's own per-call timeout is sized
 * to cover it, so a call is bounded by the run, not by the batch it lands in.
 */
export const BATCH_WALL_CLOCK_MS = DURATION_MS.THREE_HOURS;
/**
 * How long a batch cancelled at the wall clock gets to reach `ended`, which is
 * when the results of the requests it had already answered become readable.
 * The API finishes the requests it cannot interrupt before it ends the batch,
 * and documents no limit on how long that takes; this is the limit. Past it
 * the batch's results go unread and every open request is abandoned.
 */
export const BATCH_CANCEL_GRACE_MS = DURATION_MS.TEN_MINUTES;
/** Requests per batch each API accepts: Message Batches 100,000; OpenAI's 50,000; xAI throttles a batch past 100,000. */
const MAX_REQUESTS_PER_BATCH = { anthropic: 100_000, openai: 50_000, x_ai: 100_000 } as const;
const CUSTOM_ID_PREFIX = 'judge';
const LOG_PREFIX = '[judge-batch]';

/**
 * Why a queued request never became a message. The first three are the API's
 * own result types; `missing` is a request the results file never mentioned,
 * rejected so that no promise can wait forever.
 */
export type BatchFailureKind = VendorBatchFailure;

/** One batch item the API answered without a message; the judge counts it as a failed evaluation. */
export class BatchRequestFailedError extends Error {
  constructor(readonly customId: string, readonly kind: BatchFailureKind, detail?: string) {
    super(`Batch request ${customId} ${kind}${detail ? `: ${detail}` : ''}`);
    this.name = 'BatchRequestFailedError';
  }
}

/**
 * The run's wall clock ran out with a batch still processing. The batch was
 * cancelled and the run is over: every request left unanswered rejects with
 * this, and so does every later `generate()`.
 */
export class BatchWallClockExceededError extends Error {
  /**
   * Requests rejected with this error: the ones the cancelled batch never
   * answered, and any queued behind it. Counted once the batch's own results
   * have been settled.
   */
  abandoned = 0;
  constructor(readonly batchId: string, wallClockMs: number) {
    super(`Message batch ${batchId} still processing at the ${wallClockMs}ms wall clock; cancelled`);
    this.name = 'BatchWallClockExceededError';
  }
}

/**
 * What `flush()` reports once every promise is settled. For a normal run
 * `settled` and `abandoned` are zero — they count only the requests
 * {@link closeAtWallClock} force-settled or discarded. `overrun` is set when
 * the run was ended by the wall clock so callers can inspect it without
 * consulting the `console.warn` output.
 */
export type FlushResult = {
  settled: number;
  abandoned: number;
  overrun?: BatchWallClockExceededError;
}

/** The vendors whose batches this provider runs (`VENDOR_REGISTRY` `batches`). */
export type BatchVendor = keyof typeof MAX_REQUESTS_PER_BATCH;

function isBatchVendor(vendor: string): vendor is BatchVendor {
  return Object.hasOwn(MAX_REQUESTS_PER_BATCH, vendor);
}

/** A run's vendor and client options for `provider`'s judge: none for Anthropic, whose default client is built here. */
export function batchVendorOptions(provider: string, apiKey: string): Pick<BatchProviderOptions, 'vendor' | 'vendorClient'> {
  return isBatchVendor(provider) && provider !== REMOTE_JUDGE_VENDORS.ANTHROPIC ? { vendor: provider, vendorClient: { apiKey } } : {};
}

export type BatchProviderOptions = {
  model: string;
  maxTokens: number;
  /** Anthropic when absent. */
  vendor?: BatchVendor;
  /** The vendor's key, and a fetch to send with. Anthropic's defaults to an SDK client on the judge's API key; any other vendor needs it. */
  vendorClient?: VendorBatchClient;
  pollIntervalMs?: number;
  idleFlushMs?: number;
  wallClockMs?: number;
  /** How long a batch cancelled at the wall clock gets to end; `BATCH_CANCEL_GRACE_MS` when absent. */
  cancelGraceMs?: number;
  /** Receives each succeeded result's `usage`, so batch runs feed the same totals as the sync provider. */
  onUsage?: (usage: JudgeTokenUsage) => void;
}

/**
 * The shared batch contract, with `generate()` taking {@link BatchGenerateOptions}.
 * `flush()` ships everything queued and settles every promise handed out, in as
 * many rounds as it takes; running out of wall clock does not reject it (the
 * abandoned promises settle with {@link BatchWallClockExceededError}) and its
 * {@link FlushResult} carries the wall-clock stats. `failure` is set by
 * whichever flush hit it, including the idle auto-flush nobody awaits; the wall
 * clock is a deadline, not a failure, and never sets it.
 */
export type BatchLLMProvider = SharedBatchLLMProvider<FlushResult> & {
  generate: (prompt: string, options?: BatchGenerateOptions) => Promise<GenerateResult>;
};

/**
 * Drain a batch whose requests `inFlight` already issued: flush, then wait for every turn. Each turn comes back
 * with what was scored (a wall-clock overrun settles the rest as failures); only a provider `failure` throws.
 */
export async function settleBatchedTurns<T>(provider: BatchLLMProvider, inFlight: ReadonlyArray<Promise<T>>): Promise<T[]> {
  await provider.flush();
  const perTurn = await Promise.all(inFlight);
  if (provider.failure) throw provider.failure;
  return perTurn;
}

/** `generate()` options: `LLMProvider`'s, with `jsonSchema` narrowed to the SDK's schema type. `maxTokens` falls back to the provider's. */
export type BatchGenerateOptions = GenerateOptions & {
  jsonSchema?: Anthropic.Messages.JSONOutputFormat['schema'];
};

/** The judge's thinking and output settings, with `jsonSchema` as `output_config.format` when present. */
export function toRequestSettings(options?: BatchGenerateOptions): Pick<MessageParams, 'thinking' | 'output_config'> {
  return judgeRequestSettings(options?.jsonSchema);
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

type Pending = {
  resolve: (result: GenerateResult) => void;
  reject: (error: Error) => void;
}

/** One `generate()` waiting for its batch. */
type QueuedCall = { customId: string; prompt: string; options?: BatchGenerateOptions | undefined };

/** A batch as the provider follows it: ended once its results can be read. */
type BatchStatus = { id: string; ended: boolean };

/** One request's outcome in an ended batch. */
type BatchOutcome = { customId: string } & (
  | { text: string; usage?: JudgeTokenUsage }
  | { failure: Exclude<BatchFailureKind, 'missing'>; detail?: string }
);

/** One vendor's batch API, as the provider drives it. */
type BatchBackend = {
  maxRequests: number;
  create: (calls: readonly QueuedCall[]) => Promise<BatchStatus>;
  retrieve: (batchId: string) => Promise<BatchStatus>;
  /** Read once the batch has ended; may throw while it is iterated. */
  results: (batchId: string) => Iterable<BatchOutcome>;
  /**
   * What the ended batch billed beyond its outcomes' own usage (cut-off, empty or failed replies), for the run's
   * totals.
   */
  unattributedUsage: (batchId: string) => JudgeTokenUsage | undefined;
  cancel: (batchId: string) => Promise<BatchStatus>;
};

/**
 * A vendor's batch API through its registry adapter. Its results come back with the poll that sees the batch end, so
 * `retrieve` keeps them for `results`; each batch's custom ids are kept to map the adapter's indexes back. A request's
 * cap is the call's `maxTokens`. Anthropic's bodies carry the judge's thinking, effort and enforced schema; elsewhere
 * the schema is asked for in the prompt only (`enforcesReplySchema` false).
 */
function adapterBackend(
  vendor: BatchVendor,
  adapter: VendorBatchAdapter,
  client: VendorBatchClient,
  options: BatchProviderOptions,
): BatchBackend {
  const spec = createVendorSpecs({ maxTokens: options.maxTokens, anthropicThinking: 'disabled' })[vendor];
  const bodyOf = ({ prompt, options: call }: QueuedCall): object => (vendor === REMOTE_JUDGE_VENDORS.ANTHROPIC
    ? {
      model: options.model,
      max_tokens: call?.maxTokens ?? options.maxTokens,
      messages: [{ role: 'user', content: prompt }],
      ...toRequestSettings(call),
    } satisfies MessageParams
    : spec.body(spec.wireModel(options.model), prompt, { maxTokens: call?.maxTokens }));
  const customIds = new Map<string, readonly string[]>();
  const ended = new Map<string, BatchOutcome[]>();
  const unattributed = new Map<string, JudgeTokenUsage>();
  /** Batches this provider cancelled: a request one never answered was not run, as Anthropic's `canceled` line says. */
  const cancelledByUs = new Set<string>();
  const retrieve = async (batchId: string): Promise<BatchStatus> => {
    const ids = customIds.get(batchId) ?? [];
    const state = await adapter.poll(client, batchId, ids.length, spec.parse);
    if (state.status === 'failed') {
      ended.set(batchId, ids.map((customId): BatchOutcome => ({ customId, failure: 'errored', detail: state.error })));
      return { id: batchId, ended: true };
    }
    if (state.status !== 'complete') return { id: batchId, ended: false };
    ended.set(batchId, state.results.flatMap((result): BatchOutcome[] => {
      const customId = ids[result.index] ?? '';
      if (!('error' in result)) return [{ customId, text: result.text, ...(result.usage && { usage: withoutCache(result.usage) }) }];
      // The judge reads what a cut-off reply completed; its tokens are in the batch's unattributed usage.
      if (result.partialText !== undefined) return [{ customId, text: result.partialText }];
      // Left out, so the provider settles it as `missing`, or abandons it at the wall clock.
      if (result.failure === 'missing') return [];
      return [{ customId, failure: result.failure ?? (cancelledByUs.has(batchId) ? 'canceled' : 'errored'), detail: result.error }];
    }));
    const attributed = state.results.reduce((total, result) => ({
      inputTokens: total.inputTokens + ('text' in result ? result.usage?.inputTokens ?? 0 : 0),
      outputTokens: total.outputTokens + ('text' in result ? result.usage?.outputTokens ?? 0 : 0),
    }), { inputTokens: 0, outputTokens: 0 });
    const rest = {
      inputTokens: Math.max(0, state.usage.inputTokens - attributed.inputTokens),
      outputTokens: Math.max(0, state.usage.outputTokens - attributed.outputTokens),
    };
    if (rest.inputTokens + rest.outputTokens > 0) unattributed.set(batchId, withoutCache(rest));
    return { id: batchId, ended: true };
  };
  return {
    maxRequests: MAX_REQUESTS_PER_BATCH[vendor],
    create: async (calls): Promise<BatchStatus> => {
      const batchId = await adapter.queue(client, calls.map((call) => bodyOf(call)));
      customIds.set(batchId, calls.map((call) => call.customId));
      return { id: batchId, ended: false };
    },
    retrieve,
    results: (batchId) => ended.get(batchId) ?? [],
    unattributedUsage: (batchId) => unattributed.get(batchId),
    cancel: async (batchId): Promise<BatchStatus> => {
      await adapter.cancel(client, batchId);
      cancelledByUs.add(batchId);
      // Not read here: a poll lost right after the cancel would pass for a failed cancel.
      return { id: batchId, ended: false };
    },
  };
}

class VendorBatchProvider implements BatchLLMProvider {
  failure: Error | undefined;
  /** Set when the wall clock runs out; from then on the run takes no new requests. */
  private overrun: BatchWallClockExceededError | undefined;
  private readonly pending = new Map<string, Pending>();
  private queued: QueuedCall[] = [];
  private sequence = 0;
  private draining: Promise<FlushResult> | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private startedAt: number | undefined;
  private readonly pollIntervalMs: number;
  private readonly idleFlushMs: number;
  private readonly wallClockMs: number;
  private readonly cancelGraceMs: number;

  constructor(private readonly backend: BatchBackend, private readonly options: BatchProviderOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? BATCH_POLL_INTERVAL_MS;
    this.idleFlushMs = options.idleFlushMs ?? BATCH_IDLE_FLUSH_MS;
    this.wallClockMs = options.wallClockMs ?? BATCH_WALL_CLOCK_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? BATCH_CANCEL_GRACE_MS;
  }

  async generate(prompt: string, options?: BatchGenerateOptions): Promise<GenerateResult> {
    const over = this.failure ?? this.overrun;
    if (over) return Promise.reject(over);
    const customId = `${CUSTOM_ID_PREFIX}-${++this.sequence}`;
    const promise = new Promise<GenerateResult>((resolve, reject) => {
      this.pending.set(customId, { resolve, reject });
    });
    this.queued.push({ customId, prompt, options });
    this.armIdleFlush();
    return promise;
  }

  async flush(): Promise<FlushResult> {
    this.disarmIdleFlush();
    if (this.failure) return Promise.reject(this.failure);
    this.draining ??= this.drain().finally(() => {
      this.draining = undefined;
    });
    return this.draining;
  }

  private async drain(): Promise<FlushResult> {
    try {
      let requests = await this.awaitQueued();
      // The rounds are sequential by construction: the next batch's requests are
      // the continuations this one's results enqueue, so they do not exist yet.
      while (requests.length > 0) {
        // eslint-disable-next-line no-await-in-loop -- sequential rounds, see above
        const result = await this.runBatch(requests);
        if (result) return result;
        // eslint-disable-next-line no-await-in-loop -- sequential rounds, see above
        requests = await this.awaitQueued();
      }
      return { settled: 0, abandoned: 0 };
    } catch (error) {
      // Whatever went wrong, nothing may be left waiting. Running out of wall
      // clock does not come through here: that path settles every promise
      // itself and returns.
      this.abandon(toError(error));
      throw error;
    }
  }

  /**
   * One idle window, then whatever is queued. Calls issued but not yet awaited
   * land in this window — the first phase of every criterion at the start, the
   * next phase's calls after a batch settles.
   */
  private async awaitQueued(): Promise<QueuedCall[]> {
    await sleep(this.idleFlushMs);
    return this.queued.splice(0, this.backend.maxRequests);
  }

  private async runBatch(requests: QueuedCall[]): Promise<FlushResult | undefined> {
    this.startedAt ??= Date.now();
    let batch: BatchStatus;
    try {
      batch = await this.backend.create(requests);
    } catch (error) {
      // The API refused the whole batch (auth, billing, a bad request): its
      // items fail with the API's own message so the judge's failure classes
      // count them, and the run carries on.
      this.rejectAll(requests, toError(error));
      return undefined;
    }
    while (!batch.ended) {
      if (Date.now() - this.startedAt >= this.wallClockMs) {
        return this.closeAtWallClock(batch.id);
      }
      // eslint-disable-next-line no-await-in-loop -- a poll reports the state the interval before it waited for
      batch = await this.pollAfterInterval(batch);
    }
    try {
      for (const outcome of this.backend.results(batch.id)) {
        this.settleOne(outcome);
      }
      this.reportUnattributed(batch.id);
    } catch (error) {
      this.rejectAll(requests, toError(error));
      return undefined;
    }
    // The API writes one line per request; a request without one must not wait forever.
    for (const { customId } of requests) {
      this.takePending(customId)?.reject(new BatchRequestFailedError(customId, 'missing'));
    }
    return undefined;
  }

  private settleOne(outcome: BatchOutcome): void {
    const pending = this.takePending(outcome.customId);
    if (!pending) return;
    // Guard: if onUsage throws, the entry is already removed from
    // pending. Without this catch the promise would never settle.
    try {
      if ('text' in outcome) {
        if (outcome.usage) this.options.onUsage?.(outcome.usage);
        pending.resolve({ text: outcome.text });
        return;
      }
      pending.reject(new BatchRequestFailedError(outcome.customId, outcome.failure, outcome.detail));
    } catch (err) {
      pending.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /** Adds what the batch billed beyond its settled replies to the run's totals. */
  private reportUnattributed(batchId: string): void {
    const usage = this.backend.unattributedUsage(batchId);
    if (usage) this.options.onUsage?.(usage);
  }

  /** One polling interval, then the batch as the API now reports it. */
  private async pollAfterInterval(batch: BatchStatus): Promise<BatchStatus> {
    await sleep(this.pollIntervalMs);
    return this.poll(batch);
  }

  /** The batch as the API now reports it. A poll lost to the network returns the last state seen. */
  private async poll(batch: BatchStatus): Promise<BatchStatus> {
    try {
      return await this.backend.retrieve(batch.id);
    } catch (error) {
      // The batch is still running server-side; a poll lost to the network
      // is simply retried next tick, and the wall clock bounds how long.
      console.warn(`${LOG_PREFIX} poll of ${batch.id} failed: ${toError(error).message}`);
      return batch;
    }
  }

  /**
   * The wall clock ran out with `batchId` still processing: cancel it, settle
   * what it had already answered, and abandon the rest. That ends the run
   * without failing it, so the caller keeps every result that came back.
   */
  private async closeAtWallClock(batchId: string): Promise<FlushResult> {
    const overrun = new BatchWallClockExceededError(batchId, this.wallClockMs);
    // Recorded first, so a call that follows from a result settled below is
    // refused instead of queued for a batch that will never ship.
    this.overrun = overrun;
    const open = this.pending.size;
    if (await this.cancelAndAwaitEnd(batchId)) this.settleAnswered(batchId);
    const settled = open - this.pending.size;
    overrun.abandoned = this.rejectOpen(overrun);
    console.warn(`${LOG_PREFIX} ${overrun.message}; settled ${settled} results it had already produced, abandoned ${overrun.abandoned} requests`);
    return { settled, abandoned: overrun.abandoned, overrun };
  }

  /**
   * Cancels the batch and waits for the cancellation to finish. The results of
   * a cancelled batch are readable only once it reaches `ended`; true when it
   * got there within the grace.
   */
  private async cancelAndAwaitEnd(batchId: string): Promise<boolean> {
    let batch: BatchStatus;
    try {
      batch = await this.backend.cancel(batchId);
    } catch (error) {
      console.warn(`${LOG_PREFIX} cancel of ${batchId} failed: ${toError(error).message}`);
      return false;
    }
    const deadline = Date.now() + this.cancelGraceMs;
    while (!batch.ended && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop -- a poll reports the state the interval before it waited for
      batch = await this.pollAfterInterval(batch);
    }
    if (batch.ended) return true;
    console.warn(`${LOG_PREFIX} ${batchId} had not ended ${this.cancelGraceMs}ms after the cancel; its results go unread`);
    return false;
  }

  /**
   * Settles the lines a cancelled batch answered: a message, or the API's own
   * error. A `canceled` line is a request it never ran, and never billed; that
   * one stays open, to be abandoned with the rest.
   */
  private settleAnswered(batchId: string): void {
    try {
      for (const outcome of this.backend.results(batchId)) {
        if (!('failure' in outcome) || outcome.failure === 'errored') this.settleOne(outcome);
      }
      this.reportUnattributed(batchId);
    } catch (error) {
      console.warn(`${LOG_PREFIX} results of ${batchId} could not be read: ${toError(error).message}`);
    }
  }

  /** Fails the run: every open promise rejects with `error`, and so does every later call. */
  private abandon(error: Error): void {
    this.failure ??= error;
    this.rejectOpen(error);
  }

  /** Rejects every open promise with `error` and drops the queue. Returns how many promises that was. */
  private rejectOpen(error: Error): number {
    this.disarmIdleFlush();
    this.queued = [];
    const open = this.pending.size;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    return open;
  }

  private rejectAll(requests: readonly QueuedCall[], error: Error): void {
    for (const { customId } of requests) this.takePending(customId)?.reject(error);
  }

  private takePending(customId: string): Pending | undefined {
    const pending = this.pending.get(customId);
    this.pending.delete(customId);
    return pending;
  }

  private armIdleFlush(): void {
    this.disarmIdleFlush();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      // A failure here is recorded on `failure` and rejects every open promise,
      // so there is nothing left for this unawaited path to report.
      void this.flush().catch(() => undefined);
    }, this.idleFlushMs);
  }

  private disarmIdleFlush(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}

async function createAnthropicBatchClient(): Promise<VendorBatchClient> {
  return anthropicSdkBatchClient(await createJudgeAnthropicClient({ apiKey: (await resolveWorkingJudgeApiKey())?.apiKey }));
}

export async function createBatchProvider(options: BatchProviderOptions): Promise<BatchLLMProvider> {
  const { vendor = REMOTE_JUDGE_VENDORS.ANTHROPIC } = options;
  const adapter = VENDOR_REGISTRY[vendor].batchAdapter;
  if (!adapter) throw new Error(`${vendor} has no batch adapter`);
  const client = options.vendorClient ?? (vendor === REMOTE_JUDGE_VENDORS.ANTHROPIC ? await createAnthropicBatchClient() : undefined);
  if (!client) throw new Error(`a ${vendor} batch run needs its client (key and fetch)`);
  return new VendorBatchProvider(adapterBackend(vendor, adapter, client, options), options);
}
