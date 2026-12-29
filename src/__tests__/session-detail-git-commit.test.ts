import { describe, it, expect } from 'vitest';
import { extractGitCommit, type ExtractableSpan } from '../api/session-detail.js';
import { GIT_ATTRIBUTES } from '../lib/hook-attributes.js';

const GIT_COMMAND_ATTRIBUTE = GIT_ATTRIBUTES.COMMAND;

function spanWithCommand(command: string): ExtractableSpan {
  return { name: 'post-commit-review', attributes: { [GIT_COMMAND_ATTRIBUTE]: command } };
}

function spanWithStructuredAttrs(attrs: Record<string, string>): ExtractableSpan {
  return { name: 'post-commit-review', attributes: attrs };
}

describe('extractGitCommit', () => {
  describe('legacy path (no structured attrs)', () => {
    it('returns null without a command', () => {
      expect(extractGitCommit({ name: 'post-commit-review', attributes: {} })).toBeNull();
    });

    it('reads the file list up to the &&', () => {
      const span = spanWithCommand("git add a.ts b.ts && git commit -m 'x'");
      expect(extractGitCommit(span)?.files).toBe('a.ts b.ts');
    });

    it('keeps a 2>&1 redirect inside the file list', () => {
      const span = spanWithCommand("git add a.ts 2>&1 && git commit -m 'x'");
      expect(extractGitCommit(span)?.files).toBe('a.ts 2>&1');
    });

    it('parses the heredoc message into subject and body', () => {
      const command = "git add a.ts && git commit -F - <<'EOF'\nfix: subject\n\nbody line\nCo-Authored-By: x\nEOF";
      expect(extractGitCommit(spanWithCommand(command))).toEqual({ subject: 'fix: subject', body: 'body line', files: 'a.ts' });
    });
  });

  describe('structured attrs path (hooks ≥ 2.11.0)', () => {
    it('uses COMMIT_SUBJECT and COMMIT_FILES when both present', () => {
      const span = spanWithStructuredAttrs({
        [GIT_ATTRIBUTES.COMMIT_SUBJECT]: 'feat: add thing',
        [GIT_ATTRIBUTES.COMMIT_FILES]: JSON.stringify(['src/a.ts', 'src/b.ts']),
      });
      expect(extractGitCommit(span)).toEqual({ subject: 'feat: add thing', body: '', files: 'src/a.ts src/b.ts' });
    });

    it('reads the body from COMMIT_BODY', () => {
      const span = spanWithStructuredAttrs({
        [GIT_ATTRIBUTES.COMMIT_SUBJECT]: 'feat: add thing',
        [GIT_ATTRIBUTES.COMMIT_BODY]: 'why it was added',
      });
      expect(extractGitCommit(span)).toEqual({ subject: 'feat: add thing', body: 'why it was added', files: '' });
    });

    it('uses COMMIT_SUBJECT alone when COMMIT_FILES is absent', () => {
      const span = spanWithStructuredAttrs({
        [GIT_ATTRIBUTES.COMMIT_SUBJECT]: 'chore: bump version',
      });
      expect(extractGitCommit(span)).toEqual({ subject: 'chore: bump version', body: '', files: '' });
    });

    it('uses COMMIT_FILES alone when COMMIT_SUBJECT is absent', () => {
      const span = spanWithStructuredAttrs({
        [GIT_ATTRIBUTES.COMMIT_FILES]: JSON.stringify(['src/x.ts']),
      });
      expect(extractGitCommit(span)).toEqual({ subject: '', body: '', files: 'src/x.ts' });
    });

    it('returns empty files string when COMMIT_FILES is invalid JSON', () => {
      const span = spanWithStructuredAttrs({
        [GIT_ATTRIBUTES.COMMIT_SUBJECT]: 'fix: something',
        [GIT_ATTRIBUTES.COMMIT_FILES]: 'not json',
      });
      expect(extractGitCommit(span)).toEqual({ subject: 'fix: something', body: '', files: '' });
    });

    it('ignores a capped raw command when structured attrs are present', () => {
      const cappedCommand = "git add a.ts && git commit -F - <<'EOF'\nfeat: truncate";
      const span = spanWithStructuredAttrs({
        [GIT_ATTRIBUTES.COMMAND]: cappedCommand,
        [GIT_ATTRIBUTES.COMMIT_SUBJECT]: 'feat: real subject',
        [GIT_ATTRIBUTES.COMMIT_FILES]: JSON.stringify(['a.ts']),
      });
      expect(extractGitCommit(span)).toEqual({ subject: 'feat: real subject', body: '', files: 'a.ts' });
    });
  });
});
