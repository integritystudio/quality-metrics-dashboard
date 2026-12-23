import { onTestFinished, vi } from 'vitest';

/**
 * Make every `setTimeout` fire at once instead of waiting, for the rest of the
 * calling test. CloudBackend retries a failed GET after a real 1-2 s backoff;
 * the retry still happens, only the wait goes. Its request timeout is an
 * `AbortSignal.timeout`, which these fakes leave alone.
 */
export function skipRetryBackoff(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.setTimerTickMode('nextTimerAsync');
  onTestFinished(() => { vi.useRealTimers(); });
}
