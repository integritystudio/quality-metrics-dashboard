/** File and module helpers for `scripts/`. Node-only. */

import { existsSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

/** Structural schema interface compatible with both Zod v3 and Zod v4 schemas. */
type ParseableSchema<T> = {
  safeParse: (data: unknown) => { success: true; data: T } | { success: false; error: { message: string } };
}

/**
 * Stream lines from a file with Zod schema validation.
 * Yields validated entries, silently skips invalid lines.
 */
export async function* streamJsonlWithValidation<T>(
  filePath: string,
  schema: ParseableSchema<T>
): AsyncGenerator<T> {
  if (!existsSync(filePath)) return;

  const stream = createReadStream(filePath, 'utf-8');
  const rl = createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;

    try {
      const parsed = JSON.parse(line) as unknown;
      const result = schema.safeParse(parsed);
      if (result.success) {
        yield result.data;
      }
      // Silently skip validation failures
    } catch {
      // Silently skip JSON parse errors
    }
  }
}

/**
 * `import.meta.dirname` is typed `string` by @types/node but is undefined under
 * runners that transform modules without a file URL (e.g. vitest). Check it at
 * runtime so the result is honestly `string | undefined` — a plain annotation
 * gets flow-narrowed back to `string` and an assertion hides the check.
 */
export function importMetaDirname(meta: { dirname?: unknown }): string | undefined {
  return typeof meta.dirname === 'string' ? meta.dirname : undefined;
}
