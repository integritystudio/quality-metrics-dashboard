import { onTestFinished, vi } from 'vitest';

/**
 * Captures `console.error` for the current test, for one that provokes a logged error. The returned
 * function gives what was logged so far as text; assert on it, so that an unexpected error is not hidden.
 */
export function captureConsoleErrors(): () => string {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  onTestFinished(() => { spy.mockRestore(); });
  return () => spy.mock.calls.flat().map(String).join(' ');
}
