/**
 * KV choke-point guard (P8, org-scoped-multi-tenancy.md § Guards/tests).
 *
 * Isolation is code-enforced (no storage-layer RLS), so the guard asserts the
 * shape of the code itself: every KV read in the worker must flow through
 * getKv (org-prefixed, with the home-org-only fallback) or getGlobalKv
 * (explicit allowlist). A raw `kv.get(...)` added to a route silently leaks
 * whatever key it names to every org — this test makes that a CI failure.
 *
 * Mutation-proven: adding `await c.env.DASHBOARD.get('dashboard:7d', 'json')`
 * to any route fails the first assertion.
 *
 * The scan covers every worker module, not just index.ts, so a route moved into its own
 * file (admin-routes.ts) cannot carry a raw KV read out from under the guard.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerDir = join(dirname(fileURLToPath(import.meta.url)), '..');
// Recursive: a route placed in a future worker/routes/ must not escape the scan. Test files are
// excluded — their KV doubles would inflate every count the assertions below rest on.
const workerModules = readdirSync(workerDir, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts') && !name.includes('__tests__'))
  .toSorted();
const workerSource = workerModules
  .map((name) => readFileSync(join(workerDir, name), 'utf8'))
  .join('\n');
/** Where `orgPrefixedKey` is defined, outside the scanned directory. */
const contractSource = readFileSync(join(workerDir, '../../dist/lib/dashboard/worker-contract.js'), 'utf8');

describe('KV choke point (worker module source scan)', () => {
  it('scans every worker module and no test file', () => {
    expect(workerModules).toContain('index.ts');
    expect(workerModules).toContain('admin-routes.ts');
    expect(workerModules.filter((name) => name.includes('.test.'))).toEqual([]);
  });

  it('exactly one raw kv.get exists — inside readKvEnvelope', () => {
    const rawGets = workerSource.match(/\bkv\.get\(/g) ?? [];
    expect(rawGets).toHaveLength(1);
    // And it sits inside readKvEnvelope, not a route handler.
    const envelopeSignature = 'async function readKvEnvelope';
    const envelopeStart = workerSource.indexOf(envelopeSignature);
    const envelopeBody = workerSource.slice(
      envelopeStart,
      workerSource.indexOf('function', envelopeStart + envelopeSignature.length),
    );
    expect(envelopeBody).toContain('kv.get(');
  });

  it('no route reads the DASHBOARD binding directly', () => {
    expect(workerSource).not.toMatch(/DASHBOARD\s*\.\s*get\(/);
    expect(workerSource).not.toMatch(/DASHBOARD\s*\.\s*getWithMetadata\(/);
    expect(workerSource).not.toMatch(/DASHBOARD\s*\.\s*list\(/);
  });

  it('every getGlobalKv call site uses an allowlisted literal key', () => {
    // Call sites (skip the function definition itself).
    const callSites = [...workerSource.matchAll(/getGlobalKv[<>\w]*\(\s*[\w.]+\s*,\s*'([^']+)'\s*\)/g)];
    expect(callSites.length).toBeGreaterThan(0);
    for (const m of callSites) {
      expect(['system:lastSync']).toContain(m[1]);
    }
  });

  it('only orgPrefixedKey builds the org prefix, and getKv reads through it', () => {
    const prefixBuilder = /`org:\$\{/g;
    expect(workerSource.match(prefixBuilder) ?? []).toHaveLength(0);
    expect(contractSource.match(prefixBuilder) ?? []).toHaveLength(1);
    expect(workerSource).toContain('readKvEnvelope<T>(kv, orgPrefixedKey(orgId, key))');
  });
});
