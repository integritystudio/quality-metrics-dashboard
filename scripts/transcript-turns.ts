/**
 * Transcripts on this machine: where they are, and the turns read out of one. Node-only.
 */

import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createInterface } from 'node:readline';
import { createTurnExtractor, type TranscriptTurn } from 'observability-toolkit-turn-content';
import { HOME } from './evaluation-constants.js';
import type { Turn } from './judge-turns.js';

export const UUID_PREFIX_REGEX = /^[0-9a-f]{8}-/;

export type TranscriptInfo = {
  path: string;
  sessionId: string;
}

/**
 * Directories where session transcripts may exist, first match winning:
 * checked when a recorded path is missing, and scanned to find a session's
 * transcript by id.
 */
export const TRANSCRIPT_DIRS: readonly string[] = [
  join(HOME, '.claude', 'projects'),
  join(HOME, 'claude-tool-use', 'projects'),
  join(HOME, '.otel', 'projects'),
  // Root-level slug dirs (transcripts stored outside projects/ subdirectory)
  join(HOME, 'claude-tool-use'),
  join(HOME, '.otel'),
];

/** Try to resolve a missing transcript path by checking alternate directories */
export function resolveTranscriptPath(originalPath: string): string | null {
  if (existsSync(originalPath)) return originalPath;

  const projectsIdx = originalPath.indexOf('/projects/');
  if (projectsIdx === -1) return null;
  const suffix = originalPath.slice(projectsIdx + '/projects/'.length);

  for (const dir of TRANSCRIPT_DIRS) {
    const candidate = join(dir, suffix);
    if (candidate !== originalPath && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Transcripts found by listing `<dir>/<slug>/<sessionId>.jsonl` under each of
 * `dirs`, first directory winning. The cloud source uses it to find the
 * transcript of a session the cloud named.
 */
export function scanTranscriptDirs(dirs: readonly string[] = TRANSCRIPT_DIRS): TranscriptInfo[] {
  const seen = new Set<string>();
  const transcripts: TranscriptInfo[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let slugDirs: string[];
    try {
      slugDirs = readdirSync(dir);
    } catch {
      continue;
    }
    for (const slug of slugDirs) {
      const slugPath = join(dir, slug);
      let files: string[];
      try {
        files = readdirSync(slugPath);
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.jsonl')) continue;
        const sessionId = basename(f, '.jsonl');
        // Skip non-UUID filenames (memory files, etc.)
        if (!UUID_PREFIX_REGEX.test(sessionId)) continue;
        if (seen.has(sessionId)) continue;
        seen.add(sessionId);
        transcripts.push({ path: join(slugPath, f), sessionId });
      }
    }
  }
  return transcripts;
}

/** A line's parsed value, or undefined for a blank or unparseable line, which the extractor never sees. */
function parsedLine(line: string): unknown {
  if (!line.trim()) return undefined;
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Every turn of a whole transcript, through the shared extractor
 * (`observability-toolkit-turn-content`): a fork record drops the turns before
 * it, and turns that close on a line copied from another session are left out.
 * Streamed, so a large transcript is never held whole.
 */
export async function extractTurns(info: TranscriptInfo): Promise<Turn[]> {
  if (!existsSync(info.path)) return [];
  const extractor = createTurnExtractor(info.sessionId);
  const turns: TranscriptTurn[] = [];
  const lines = createInterface({ input: createReadStream(info.path, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    const value = parsedLine(line);
    if (value === undefined) continue;
    const event = extractor.push(value);
    // The extractor moves an emitted turn's `accountWindowEnd`, so copy turns only once all is read.
    if (event?.kind === 'turn') turns.push(event.turn);
    else if (event?.kind === 'fork-start') turns.length = 0;
  }
  // Anchoring (`anchorTurns`) gives each turn its own trace.
  return turns.map((turn) => ({ ...turn, traceId: '' }));
}
