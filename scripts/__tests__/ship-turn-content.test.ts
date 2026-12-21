import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { startRecordingServer, inOrder, type RecordingServer } from './support/recording-server.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clientLevelRefusal, disabledCategoriesByAccount, formatPreview, formatPrivacyStatus, planLines, planShipment, sendPlan, type ShipmentPlan } from '../ship-turn-content.js';
import { CONTENT_LEVEL_POLICIES } from '../../../src/lib/privacy/content-level.js';
import { DENIED_PATH_PLACEHOLDER, EMPTY_REDACTION_CLIENT_CONFIG, loadRedactionClientConfig, toTurnContentRecord, turnRecordDigest, type TurnContentRecord } from 'observability-toolkit-turn-content/record';
import { REDACTION_MAX_INPUT_LENGTH } from 'observability-toolkit-turn-content/redaction';
import { turnFromRecord, turnsFromCloudRows } from '../judge-cloud-source.js';
import { turnKey, type Turn } from '../judge-turns.js';
import {
  TURNS_PATH,
  TURN_CONTENT_MAX_BATCH_SIZE,
  TURN_CONTENT_OPTED_OUT_CODE,
} from '../../../src/lib/core/obtool-contract.js';
import { REDACTION_PLACEHOLDERS } from '../../../src/lib/privacy/content-redaction.js';
import { REDACTION_RULESET_VERSION } from '../../../src/lib/privacy/redaction-patterns.js';
import { turnContentRecordSchema, type PrivacyStatus, type TurnToolPart } from '../../../src/lib/validation/api-schemas.js';
import { HttpStatus } from '../../src/lib/http-constants.js';
import { defined } from '../../src/__tests__/support/defined.js';
import { MAX_TOOL_ARGUMENTS_LENGTH } from 'observability-toolkit-turn-content';

const ACCOUNT = 'OBTOOL_API_KEY_SHIP_TEST';
const OTHER_ACCOUNT = 'OBTOOL_API_KEY_SHIP_OTHER';
const API_KEY = 'ship-test-key';
const OTHER_API_KEY = 'ship-other-key';
const SESSION_ID = '0a1b2c3d-1111-2222-3333-444455556666';
const TIMESTAMP = '2026-11-19T10:00:00.000Z';
const EMAIL = 'someone@example.com';
/** Characters after `ghp_` in a GitHub token the secret rule matches. */
const GITHUB_TOKEN_BODY_LENGTH = 36;

/** Where the fixture Reads read: the CLI withholds a result whose call path is gone, so each file is really there. */
const READ_DIR = mkdtempSync(join(tmpdir(), 'ship-turn-reads-'));

/** A file a fixture Read names, created so the CLI's existence check finds it. */
function readFile(i: number): string {
  const path = join(READ_DIR, `f${i}.ts`);
  writeFileSync(path, '');
  return path;
}

/** A Read call and its result for each text, as a transcript pairs them: a result with no call is withheld. */
function readParts(texts: readonly string[]): TurnToolPart[] {
  return texts.flatMap((response, i): TurnToolPart[] => [
    { type: 'tool_call', id: `toolu_read${i}`, name: 'Read', arguments: JSON.stringify({ file_path: readFile(i) }) },
    { type: 'tool_call_response', id: `toolu_read${i}`, response },
  ]);
}

/** An anchored turn whose tool results each come with their Read call, unless `overrides` names its own `toolParts`. */
function turn(overrides: Partial<Turn> = {}): Turn {
  const toolResults = overrides.toolResults ?? ['config read'];
  const toolParts = 'toolParts' in overrides ? overrides.toolParts : readParts(toolResults);
  const account = 'identityKeyRef' in overrides ? overrides.identityKeyRef : ACCOUNT;
  return {
    sessionId: SESSION_ID,
    traceId: '',
    timestamp: TIMESTAMP,
    userText: 'How do I configure the flush?',
    assistantText: 'Set the cron.',
    identityKeyRef: ACCOUNT,
    spanId: '0123456789abcdef',
    accountStamps: [account],
    ...overrides,
    toolResults,
    ...(toolParts.length > 0 && { toolParts }),
  };
}

const LAST_OFFSET_MS = 3;
const at = (i: number): string => new Date(Date.parse(TIMESTAMP) + i).toISOString();

/** The turn as anchoring leaves one no stamped span covers: no account at all. */
function unanchored({ identityKeyRef: _account, accountStamps: _stamps, ...rest }: Turn): Turn {
  return rest;
}

function record(t: Turn): TurnContentRecord {
  const result = toTurnContentRecord(t);
  if (!('record' in result)) throw new Error(`expected a record, got ${result.withheld}`);
  return result.record;
}

describe('toTurnContentRecord', () => {
  it('redacts every text field and builds a record the ingest schema accepts', () => {
    const shipped = record(turn({ userText: `mail ${EMAIL}`, toolResults: [`owner: ${EMAIL}`] }));

    expect(shipped.userText).toBe(`mail ${REDACTION_PLACEHOLDERS.email}`);
    expect(shipped.toolContext).toEqual([`owner: ${REDACTION_PLACEHOLDERS.email}`]);
    expect(shipped.redaction).toEqual({ version: REDACTION_RULESET_VERSION, changed: true });
    expect(shipped.turnKey).toBe(turnKey(turn()));
    expect(turnContentRecordSchema.safeParse(shipped).success).toBe(true);
  });

  it('reports an untouched turn as unchanged and leaves out an empty trace id', () => {
    const shipped = record(turn());

    expect(shipped.redaction.changed).toBe(false);
    expect(shipped).not.toHaveProperty('traceId');
    expect(shipped.spanId).toBe('0123456789abcdef');
  });

  it('redacts a tool call\'s arguments and result, keeps the tool context as it was, and leaves out tool parts a turn has none of', () => {
    const shipped = record(turn({
      toolResults: [`sent to ${EMAIL}`],
      toolParts: [
        { type: 'tool_call', id: 'toolu_1', name: 'Bash', arguments: JSON.stringify({ command: `mail ${EMAIL}` }) },
        { type: 'tool_call_response', id: 'toolu_1', response: `sent to ${EMAIL}`, isError: true },
      ],
    }));

    expect(shipped.toolContext).toEqual([`sent to ${REDACTION_PLACEHOLDERS.email}`]);
    expect(shipped.toolParts).toEqual([
      { type: 'tool_call', id: 'toolu_1', name: 'Bash', arguments: JSON.stringify({ command: `mail ${REDACTION_PLACEHOLDERS.email}` }) },
      { type: 'tool_call_response', id: 'toolu_1', response: `sent to ${REDACTION_PLACEHOLDERS.email}`, isError: true },
    ]);
    expect(turnContentRecordSchema.safeParse(shipped).success).toBe(true);
    expect(record(turn({ toolResults: [] }))).not.toHaveProperty('toolParts');
  });

  it('cuts a call\'s arguments to the judge\'s cap', () => {
    const shipped = record(turn({ toolParts: [{ type: 'tool_call', id: 'toolu_1', name: 'Write', arguments: JSON.stringify({ file_path: '/repo/a.ts', content: 'x'.repeat(MAX_TOOL_ARGUMENTS_LENGTH * 2) }) }] }));

    expect(shipped.toolParts?.[0]).toMatchObject({ arguments: expect.stringMatching(/truncated/) as string });
    expect((shipped.toolParts?.[0] as { arguments: string }).arguments.length).toBe(MAX_TOOL_ARGUMENTS_LENGTH);
  });

  it('withholds a turn whose redaction was truncated', () => {
    expect(toTurnContentRecord(turn({ toolResults: [], userText: 'x'.repeat(REDACTION_MAX_INPUT_LENGTH + 1) })))
      .toEqual({ withheld: 'incomplete-redaction' });
  });
});

describe('toTurnContentRecord with the client\'s redaction config', () => {
  const ENV_TEXT = 'API_TOKEN=abc123';
  const envRead = turn({
    toolResults: [ENV_TEXT],
    toolParts: [
      { type: 'tool_call', id: 'toolu_env', name: 'Read', arguments: JSON.stringify({ file_path: '/repo/.env' }) },
      { type: 'tool_call_response', id: 'toolu_env', response: ENV_TEXT },
    ],
  });

  it('withholds a result read from a denylisted file, by default, and keeps the call', () => {
    const result = toTurnContentRecord(envRead);
    if (!('record' in result)) throw new Error(`withheld: ${result.withheld}`);

    expect(result.deniedPathResults).toBe(1);
    expect(result.record.toolContext).toEqual([DENIED_PATH_PLACEHOLDER]);
    expect(result.record.toolParts?.[1]).toMatchObject({ response: DENIED_PATH_PLACEHOLDER });
    expect(result.record.toolParts?.[0]).toMatchObject({ name: 'Read' });
    expect(result.record.redaction.changed).toBe(true);
    expect(JSON.stringify(result.record)).not.toContain('abc123');
    expect(turnContentRecordSchema.safeParse(result.record).success).toBe(true);
  });

  it('applies the config\'s custom rules after the built-in ones', () => {
    const config = loadRedactionClientConfig({ customRules: [{ name: 'acme', pattern: 'ACME-\\d{6}', placeholder: '[ACME-ID]' }] });
    const shipped = toTurnContentRecord(turn({ userText: `see ACME-123456 and ${EMAIL}` }), { config });
    if (!('record' in shipped)) throw new Error(`withheld: ${shipped.withheld}`);

    expect(shipped.record.userText).toBe(`see [ACME-ID] and ${REDACTION_PLACEHOLDERS.email}`);
  });

  it('withholds a result whose call path is gone from disk, as a link removed since cannot be followed', () => {
    const goneRead = turn({
      toolResults: [ENV_TEXT],
      toolParts: [
        { type: 'tool_call', id: 'toolu_gone', name: 'Read', arguments: JSON.stringify({ file_path: join(READ_DIR, 'removed-link.txt') }) },
        { type: 'tool_call_response', id: 'toolu_gone', response: ENV_TEXT },
      ],
    });
    const kept = turn({ toolResults: [ENV_TEXT] });

    expect(planShipment([goneRead], new Map(), { [ACCOUNT]: API_KEY }).deniedPathResults).toBe(1);
    expect(planShipment([kept], new Map(), { [ACCOUNT]: API_KEY }).deniedPathResults).toBe(0);
  });

  it('counts denied results in the plan', () => {
    const plan = planShipment([envRead], new Map(), { [ACCOUNT]: API_KEY }, { config: EMPTY_REDACTION_CLIENT_CONFIG });
    expect(plan.deniedPathResults).toBe(1);
  });
});

describe('what a user can see of the redaction applied', () => {
  const SECRET_NAME = 'Jane';

  it('records which fields changed, showing only redacted text', () => {
    const result = toTurnContentRecord(turn({ userText: `${SECRET_NAME} wrote to ${EMAIL} yesterday`, toolResults: ['untouched'] }));
    if (!('record' in result)) throw new Error(`withheld: ${result.withheld}`);

    expect(result.changes).toEqual([{ field: 'userText', excerpt: `${SECRET_NAME} wrote to ${REDACTION_PLACEHOLDERS.email} yesterday` }]);
    expect(JSON.stringify(result.changes)).not.toContain(EMAIL);
  });

  it('stamps the client config\'s fingerprint on the record, and the ingest schema accepts it', () => {
    const config = loadRedactionClientConfig({ pathDenylist: ['secrets.yaml'] });
    const result = toTurnContentRecord(turn(), { config });
    if (!('record' in result)) throw new Error(`withheld: ${result.withheld}`);

    expect(result.record.redaction).toEqual({ version: REDACTION_RULESET_VERSION, changed: false, clientConfig: config.fingerprint });
    expect(turnContentRecordSchema.safeParse(result.record).success).toBe(true);
    expect(record(turn()).redaction).not.toHaveProperty('clientConfig');
  });

  it('previews up to the limit of changed turns, per field', () => {
    const plan = planShipment([
      turn({ timestamp: at(1), userText: `mail ${EMAIL}` }),
      turn({ timestamp: at(2) }),
      turn({ timestamp: at(LAST_OFFSET_MS), assistantText: `reply to ${EMAIL}` }),
    ], new Map(), { [ACCOUNT]: API_KEY });

    expect(formatPreview(plan, 1)).toEqual([
      'preview: 2 of 3 turns to send were changed by redaction; showing 1',
      `  turn ${turnKey(turn({ timestamp: at(1) }))}`,
      `    userText: mail ${REDACTION_PLACEHOLDERS.email}`,
    ]);
  });

  it('leaves the categories the org turned off, says so on the record, and still redacts the rest', () => {
    const result = toTurnContentRecord(turn({ userText: `mail ${EMAIL} from 10.0.0.1, key gh${'p_'}${'A'.repeat(GITHUB_TOKEN_BODY_LENGTH)}` }), { disabled: ['email'] });
    if (!('record' in result)) throw new Error(`withheld: ${result.withheld}`);

    expect(result.record.userText).toBe(`mail ${EMAIL} from ${REDACTION_PLACEHOLDERS.ipAddress}, key ${REDACTION_PLACEHOLDERS.secret}`);
    expect(result.record.redaction.disabledCategories).toEqual(['email']);
    expect(turnContentRecordSchema.safeParse(result.record).success).toBe(true);
  });

  it('turns categories off only for accounts whose status was read, and only disableable ones', () => {
    const base = { orgId: 'o', contentLevel: 'redacted' as const, description: '', storesTurnText: true, omitsFreeText: false, levelSetAt: null, turnContentOptedOut: false, rulesetVersion: REDACTION_RULESET_VERSION, disableableCategories: [], changes: [], levels: [] };
    const byAccount = disabledCategoriesByAccount(new Map<string, PrivacyStatus | { error: string }>([
      [ACCOUNT, { ...base, disabledCategories: ['ipAddress'] }],
      [OTHER_ACCOUNT, { error: 'HTTP 503' }],
      ['OBTOOL_API_KEY_NONE', { ...base, disabledCategories: [] }],
    ]));
    expect([...byAccount]).toEqual([[ACCOUNT, ['ipAddress']]]);
  });

  describe('content level', () => {
    const PLANNED_TURNS = 4;
    const status: PrivacyStatus = {
      orgId: 'org-1', contentLevel: 'redacted', description: CONTENT_LEVEL_POLICIES.redacted.description,
      storesTurnText: true, omitsFreeText: false, levelSetAt: null, turnContentOptedOut: false, rulesetVersion: REDACTION_RULESET_VERSION,
      disabledCategories: [], disableableCategories: [], changes: [], levels: [],
    };


    it('says each account\'s turns would be stored, or refused at metadata or when opted out', () => {
      expect(formatPrivacyStatus(ACCOUNT, PLANNED_TURNS, status)).toContain("content level 'redacted'");
      expect(formatPrivacyStatus(ACCOUNT, PLANNED_TURNS, status)).toContain(`${PLANNED_TURNS} turns would be stored`);
      expect(formatPrivacyStatus(ACCOUNT, PLANNED_TURNS, { ...status, contentLevel: 'metadata', storesTurnText: false })).toContain(`its ${PLANNED_TURNS} turns would be refused`);
      expect(formatPrivacyStatus(ACCOUNT, PLANNED_TURNS, { ...status, turnContentOptedOut: true })).toContain('opted out');
      expect(formatPrivacyStatus(ACCOUNT, PLANNED_TURNS, { error: 'HTTP 401' })).toContain('content level unknown (HTTP 401)');
    });

    it('sends nothing when the client\'s own level is metadata, set in the environment or only in settings.json', () => {
      const emptyDir = mkdtempSync(join(tmpdir(), 'claude-config-empty-'));
      expect(clientLevelRefusal({ CLAUDE_CONFIG_DIR: emptyDir })).toBeUndefined();
      expect(clientLevelRefusal({ CLAUDE_CONFIG_DIR: emptyDir, OBTOOL_CONTENT_LEVEL: 'redacted' })).toBeUndefined();
      expect(clientLevelRefusal({ CLAUDE_CONFIG_DIR: emptyDir, OBTOOL_CONTENT_LEVEL: 'metadata' })).toContain("'metadata' (from environment)");
      // A typo must not ship turns.
      expect(clientLevelRefusal({ CLAUDE_CONFIG_DIR: emptyDir, OBTOOL_CONTENT_LEVEL: 'of' })).toContain("'of' names no level");

      const configDir = mkdtempSync(join(tmpdir(), 'claude-config-'));
      writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OBTOOL_CONTENT_LEVEL: 'metadata' } }));
      expect(clientLevelRefusal({ CLAUDE_CONFIG_DIR: configDir })).toContain(join(configDir, 'settings.json'));
    });
  });
});

describe('planLines', () => {
  const env = { [ACCOUNT]: API_KEY };
  const sent = turn({ timestamp: at(1), userText: `mail ${EMAIL}` });
  const held = turn({ timestamp: at(2), identityKeyRef: OTHER_ACCOUNT });
  const ambiguous = turn({ timestamp: at(LAST_OFFSET_MS), accountStamps: [ACCOUNT, OTHER_ACCOUNT] });

  it('writes one line per turn in key order: account, span, outcome, and the digest of what it would send', () => {
    const lines = planLines([ambiguous, held, unanchored(turn({ timestamp: at(0) })), sent], new Map(), env);

    expect(lines).toEqual([
      { turnKey: turnKey(turn({ timestamp: at(0) })), spanId: '0123456789abcdef', outcome: 'no-account' },
      { turnKey: turnKey(sent), account: ACCOUNT, spanId: '0123456789abcdef', outcome: 'send', recordDigest: turnRecordDigest(record(sent)) },
      { turnKey: turnKey(held), account: OTHER_ACCOUNT, spanId: '0123456789abcdef', outcome: 'no-key' },
      { turnKey: turnKey(ambiguous), account: ACCOUNT, spanId: '0123456789abcdef', outcome: 'ambiguous-account' },
    ]);
  });

  it('plans a turn the cloud already holds as if it did not, and marks it', () => {
    const [line] = planLines([sent], new Map([[ACCOUNT, new Set([turnKey(sent)])]]), env);

    expect(line).toMatchObject({ outcome: 'send', inCloud: true, recordDigest: turnRecordDigest(record(sent)) });
  });

  it('carries no turn text', () => {
    expect(JSON.stringify(planLines([sent], new Map(), env))).not.toMatch(/mail|someone|configure/u);
  });
});

describe('planShipment', () => {
  const env = { [ACCOUNT]: API_KEY };

  it('sends a turn under its own account and skips one the cloud already holds', () => {
    const fresh = turn({ timestamp: at(1) });
    const shipped = turn({ timestamp: at(2) });

    const plan = planShipment([fresh, shipped], new Map([[ACCOUNT, new Set([turnKey(shipped)])]]), env);

    expect([...plan.byAccount.keys()]).toEqual([ACCOUNT]);
    expect(defined(plan.byAccount.get(ACCOUNT)).map((r) => r.turnKey)).toEqual([turnKey(fresh)]);
    expect(plan.inCloud).toBe(1);
  });

  it('never sends a turn without an account, and holds one whose key is not set here', () => {
    const plan = planShipment([
      unanchored(turn({ timestamp: at(1) })),
      turn({ identityKeyRef: null, timestamp: at(2) }),
      turn({ identityKeyRef: OTHER_ACCOUNT, timestamp: at(LAST_OFFSET_MS) }),
    ], new Map(), env);

    expect(plan.byAccount.size).toBe(0);
    expect(plan.withheld).toEqual({ 'no-account': 1, 'unmapped-account': 1 });
    expect(plan.heldForKey).toEqual({ [OTHER_ACCOUNT]: 1 });
  });

  it('never sends a turn whose window holds two accounts, even when its first account\'s key is set', () => {
    const plan = planShipment([turn({ accountStamps: [ACCOUNT, OTHER_ACCOUNT] })], new Map(), env);

    expect(plan.byAccount.size).toBe(0);
    expect(plan.withheld).toEqual({ 'ambiguous-account': 1 });
  });
});

describe('sendPlan', () => {
  let ingest: RecordingServer;
  const env = { [ACCOUNT]: API_KEY, [OTHER_ACCOUNT]: OTHER_API_KEY };

  beforeAll(async () => { ingest = await startRecordingServer(); });
  afterAll(async () => ingest.close());
  beforeEach(() => ingest.reset());

  const planOf = (byAccount: Array<[string, Turn[]]>): ShipmentPlan => ({
    byAccount: new Map(byAccount.map(([ref, turns]) => [ref, turns.map((t) => record(t))])),
    discovered: 0, inCloud: 0, withheld: {}, heldForKey: {}, deniedPathResults: 0, changes: new Map(),
  });

  it('posts each account its own turns as NDJSON with its key, in batches of the contract size', async () => {
    const many = Array.from({ length: TURN_CONTENT_MAX_BATCH_SIZE + 1 }, (_, i) => turn({ timestamp: at(i) }));

    const summary = await sendPlan(planOf([[ACCOUNT, many], [OTHER_ACCOUNT, [turn()]]]), ingest.url, env);

    expect(summary).toEqual({ sent: many.length + 1, optedOut: [] });
    expect(ingest.requests.map((r) => [r.path, r.headers.authorization, r.body.trim().split('\n').length])).toEqual([
      [TURNS_PATH, `Bearer ${API_KEY}`, TURN_CONTENT_MAX_BATCH_SIZE],
      [TURNS_PATH, `Bearer ${API_KEY}`, 1],
      [TURNS_PATH, `Bearer ${OTHER_API_KEY}`, 1],
    ]);
    expect(ingest.requests[0]?.headers['content-type']).toBe('application/x-ndjson');
  });

  it('records an opted-out org and moves on to the next account without failing', async () => {
    ingest.respondWith(inOrder(
      { status: HttpStatus.Forbidden, body: JSON.stringify({ code: TURN_CONTENT_OPTED_OUT_CODE }) },
      { status: HttpStatus.Ok, body: '{}' },
    ));

    const summary = await sendPlan(planOf([[ACCOUNT, [turn()]], [OTHER_ACCOUNT, [turn()]]]), ingest.url, env);

    expect(summary).toEqual({ sent: 1, optedOut: [ACCOUNT] });
  });

  it('stops at a refused batch and says why', async () => {
    ingest.respondWith(() => ({ status: HttpStatus.BadRequest, body: '{"error":"Validation failed"}' }));

    const summary = await sendPlan(planOf([[ACCOUNT, [turn()]]]), ingest.url, env);

    expect(summary.sent).toBe(0);
    expect(summary.failure).toMatch(/400/);
  });
});

describe('turnsFromCloudRows', () => {
  it('rebuilds each turn once, leaving account and span to anchoring, and counts rows whose text is gone', () => {
    const shipped = record(turn({ traceId: 'trace-1', responseId: 'msg_1' }));
    const row = { turnKey: shipped.turnKey, sessionId: SESSION_ID, redactionVersion: REDACTION_RULESET_VERSION };

    const { turns, withoutContent } = turnsFromCloudRows([
      { ...row, content: shipped },
      { ...row, content: shipped },
      { ...row, turnKey: 'gone', content: null },
    ]);

    expect(turns).toEqual([turnFromRecord(shipped)]);
    expect(turns[0]).toEqual({
      sessionId: SESSION_ID, traceId: 'trace-1', timestamp: TIMESTAMP,
      userText: shipped.userText, assistantText: shipped.assistantText, toolResults: shipped.toolContext, toolParts: shipped.toolParts, responseId: 'msg_1',
    });
    expect(withoutContent).toBe(1);
  });

  it('gives a turn back its tool parts', () => {
    const toolParts = [
      { type: 'tool_call' as const, id: 'toolu_1', name: 'Read', arguments: '{}' },
      { type: 'tool_call_response' as const, id: 'toolu_1', response: 'body' },
    ];
    const shipped = record(turn({ toolParts }));

    expect(turnFromRecord(shipped).toolParts).toEqual(toolParts);
  });
});
