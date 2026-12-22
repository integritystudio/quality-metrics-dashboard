import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { localSpanRecords } from '../telemetry-files.js';
import { useTempDir } from './support/temp-dir.js';
import { writeJsonl } from './support/transcripts.js';

const DAY = '2026-12-20';
const NEXT_DAY = '2026-12-21';
const traces = (date: string): string => `traces-${date}.jsonl`;

describe('localSpanRecords', () => {
  const dir = useTempDir('telemetry-files-');

  it('reads the files of the days asked for, and names one that has no file', () => {
    const missing: Array<readonly string[]> = [];
    writeJsonl(join(dir(), traces(NEXT_DAY)), [{ spanId: 'wanted' }]);
    writeJsonl(join(dir(), traces('2026-12-19')), [{ spanId: 'other day' }]);

    expect([...localSpanRecords(dir(), new Set([NEXT_DAY, DAY]), (files) => missing.push(files))]).toEqual([{ spanId: 'wanted' }]);
    expect(missing).toEqual([[traces(DAY)]]);
  });

  it('reads the days in order and reports nothing missing when each has a file', () => {
    const missing: Array<readonly string[]> = [];
    writeJsonl(join(dir(), traces(DAY)), [{ spanId: 'first' }]);
    writeJsonl(join(dir(), traces(NEXT_DAY)), [{ spanId: 'second' }]);

    expect([...localSpanRecords(dir(), new Set([NEXT_DAY, DAY]), (files) => missing.push(files))]).toEqual([{ spanId: 'first' }, { spanId: 'second' }]);
    expect(missing).toEqual([]);
  });

  it('throws on a file that is there but cannot be read', () => {
    mkdirSync(join(dir(), traces(DAY)));

    expect(() => [...localSpanRecords(dir(), new Set([DAY]), () => undefined)]).toThrow(`cannot read local account stamps from ${traces(DAY)}`);
  });
});
