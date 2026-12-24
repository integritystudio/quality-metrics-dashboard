import type Anthropic from '@anthropic-ai/sdk';
import type { VendorBatchClient } from 'observability-toolkit-judge-provider/vendors';

/** Anthropic's Message Batches API, one function per endpoint, for a test to fake. */
export type BatchClient = {
  create: (params: { requests: Anthropic.Messages.BatchCreateParams.Request[] }) => Promise<Anthropic.Messages.MessageBatch>;
  retrieve: (batchId: string) => Promise<Anthropic.Messages.MessageBatch>;
  results: (batchId: string) => Promise<AsyncIterable<Anthropic.Messages.MessageBatchIndividualResponse>>;
  cancel: (batchId: string) => Promise<Anthropic.Messages.MessageBatch>;
};

const BATCH_PATH = /^\/v1\/messages\/batches(?:\/([^/]+)(?:\/(results|cancel))?)?$/;

/** `fake` behind the HTTP the batch adapter speaks; a rejection stands for a request that got no answer. */
export function batchApi(fake: BatchClient): VendorBatchClient {
  return {
    apiKey: 'sk-ant-test',
    fetchImpl: async (input, init) => {
      const [, batchId, action] = BATCH_PATH.exec(new URL(input as string).pathname) ?? [];
      if (batchId === undefined) return Response.json(await fake.create(JSON.parse(init?.body as string) as Parameters<BatchClient['create']>[0]));
      if (action === 'cancel') return Response.json(await fake.cancel(batchId));
      if (action !== 'results') return Response.json(await fake.retrieve(batchId));
      const lines: string[] = [];
      for await (const line of await fake.results(batchId)) lines.push(JSON.stringify(line));
      return new Response(lines.join('\n'));
    },
  };
}
