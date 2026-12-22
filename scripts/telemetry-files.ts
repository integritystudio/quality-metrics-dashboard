/**
 * Dated JSONL files under the telemetry directory: their names, and the
 * read-only trace-file walk. `trace-coverage` compares local spans with the cloud
 * through it, and `ship-turn-content` reads the account stamps written here; the
 * evaluation producers read the cloud instead.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeUnknown } from '../../src/lib/core/describe-unknown.js';
import { TIME_MS } from '../../src/lib/core/units.js';

export const LOGS_FILE_PREFIX = 'logs';
export const TRACES_FILE_PREFIX = 'traces';
const JSONL_EXTENSION = '.jsonl';

export function datedJsonlName(prefix: string, date: string): string {
  return `${prefix}-${date}${JSONL_EXTENSION}`;
}

export const TRACE_FILE_PATTERN = /^traces-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function fileInWindow(file: string, pattern: RegExp, windowDays: number, nowMs: number): boolean {
  const date = pattern.exec(file)?.[1];
  if (date === undefined) return false;
  return Date.parse(`${date}T23:59:59.999Z`) >= nowMs - windowDays * TIME_MS.DAY;
}
/** Every parseable line of the trace files `files` (names under `dir`). */
export function* traceFileRecords(
  dir: string,
  files: readonly string[],
  onReadError?: (file: string, err: unknown) => void,
): Generator {
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(join(dir, file), 'utf8');
    } catch (err) {
      onReadError?.(file, err);
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      // `unknown`, not a cast to Record: JSON.parse returns whatever the line
      // held, and a bare JSON string would make `'x' in span` throw below.
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      yield parsed;
    }
  }
}

/**
 * The hooks' span records on this machine for `dates`. `onMissing` is told the days with no file, since
 * their accounts are then the cloud's word alone; a file that is there but cannot be read throws.
 */
export function* localSpanRecords(dir: string, dates: ReadonlySet<string>, onMissing: (files: readonly string[]) => void): Generator {
  const files = [...dates].toSorted().map((date) => datedJsonlName(TRACES_FILE_PREFIX, date));
  const present = files.filter((file) => existsSync(join(dir, file)));
  const missing = files.filter((file) => !present.includes(file));
  if (missing.length > 0) onMissing(missing);
  yield* traceFileRecords(dir, present, (file, err) => {
    throw new Error(`cannot read local account stamps from ${file}: ${describeUnknown(err)}`);
  });
}
