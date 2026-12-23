import { onTestFinished, vi } from 'vitest';

function captureConsole(method: 'error' | 'warn'): () => string {
  const spy = vi.spyOn(console, method).mockImplementation(() => undefined);
  onTestFinished(() => { spy.mockRestore(); });
  return () => spy.mock.calls.flat().map(String).join(' ');
}

/**
 * Captures `console.error` for the current test, for one that provokes a logged error. The returned
 * function gives what was logged so far as text; assert on it, so that an unexpected error is not hidden.
 */
export const captureConsoleErrors = () => captureConsole('error');

/** {@link captureConsoleErrors} for `console.warn`, which is where CloudBackend logs a failed request. */
export const captureConsoleWarnings = () => captureConsole('warn');
