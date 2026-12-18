/**
 * JudgeSettingsPage against the real useApiQuery + react-query + apiFetch stack. Substituted:
 * `useAuth`, `window.confirm`, and `fetch`, backed by an in-memory fake of `/api/admin/judge`
 * that keeps the config a save writes, so the page's refetch shows what the worker would.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { JudgeSettingsPage } from '../pages/JudgeSettingsPage.js';
import { JUDGE_CONFIG_API_PATH, type JudgeConfig } from '../lib/validation/judge-config-schemas.js';
import { TEST_ACCESS_TOKEN, makeQueryWrapper } from './support/query-harness.js';
import { CONTENT_TYPE_HEADER, ContentType, HttpStatus } from '../lib/http-constants.js';
import { MODEL_PRICING, MODEL_PRICING_METADATA } from 'observability-toolkit-model-catalog';
import { formatJudgePriceDate, formatJudgeRequestEstimate, listJudgeModelGroups } from '../lib/judge-model-options.js';

const MS_PER_DAY = 86_400_000;

function fail(what: string): never {
  throw new Error(`${what} is not offered`);
}

const getAccessToken = () => Promise.resolve(TEST_ACCESS_TOKEN);

vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ session: null, getAccessToken }),
}));

const PROVIDER_KEY = 'sk-ant-org-provider-key';
const KEY_PREVIEW = 'sk-...-key';
const MODEL = 'claude-haiku-5-5';
const UPDATED_AT = '2026-11-22T10:00:00.000000+00:00';
const FORBIDDEN_MESSAGE = 'Only an org owner or admin may change the judge';

type Sent = { method: string; body: unknown };

const UNCONFIGURED: JudgeConfig = { configured: false };

function startFakeWorker({ initial = UNCONFIGURED, refuseWith }: { initial?: JudgeConfig; refuseWith?: number } = {}) {
  let config: JudgeConfig = initial;
  const sent: Sent[] = [];
  const json = (body: unknown, status: number = HttpStatus.Ok) => new Response(JSON.stringify(body), { status, headers: { [CONTENT_TYPE_HEADER]: ContentType.Json } });

  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url !== JUDGE_CONFIG_API_PATH) return Promise.resolve(json({ error: 'not found' }, HttpStatus.NotFound));
    if (method === 'GET') return Promise.resolve(json(config));
    sent.push({ method, body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined });
    if (refuseWith) return Promise.resolve(json({ error: FORBIDDEN_MESSAGE }, refuseWith));
    if (method === 'PUT') {
      const { provider, model } = sent.at(-1)?.body as { provider: 'anthropic' | 'openai' | 'grok'; model: string };
      config = { configured: true, provider, model, keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT };
      return Promise.resolve(json(config));
    }
    config = { configured: false };
    return Promise.resolve(new Response(null, { status: HttpStatus.NoContent }));
  });
  return { sent };
}

function renderPage() {
  const { wrapper } = makeQueryWrapper();
  return render(<JudgeSettingsPage />, { wrapper });
}

const keyInput = () => screen.getByLabelText(/API key$/);
const queryKeyInput = () => screen.queryByLabelText(/API key$/);
const submitForm = () => fireEvent.submit(screen.getByRole('form', { name: 'Judge settings' }));
const STORED_XAI: JudgeConfig = { configured: true, provider: 'grok', model: 'grok-4.6', keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT };
const providerSelect = () => screen.getByLabelText('Provider');
const modelRadio = (model: string) => screen.getByRole('radio', { name: new RegExp(`^${model.replaceAll('.', String.raw`\.`)}( |$)`) });
const modelValues = () => screen.getAllByRole('radio').map((radio) => (radio as HTMLInputElement).value);

function submitWithKey(key: string) {
  fireEvent.change(keyInput(), { target: { value: key } });
  fireEvent.submit(screen.getByRole('form', { name: 'Judge settings' }));
}

function chooseAndSubmit(provider: string, model: string, key: string) {
  fireEvent.change(providerSelect(), { target: { value: provider } });
  fireEvent.click(modelRadio(model));
  submitWithKey(key);
}

function enterOtherAndSubmit(provider: string, model: string, key: string) {
  fireEvent.change(providerSelect(), { target: { value: provider } });
  fireEvent.click(screen.getByRole('radio', { name: 'Other model id' }));
  fireEvent.change(screen.getByLabelText('Model id'), { target: { value: model } });
  submitWithKey(key);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('JudgeSettingsPage', () => {
  it('saves the provider, model and key, then shows only the masked preview', async () => {
    const { sent } = startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    chooseAndSubmit('anthropic', MODEL, PROVIDER_KEY);

    await screen.findByText(KEY_PREVIEW);
    expect(sent).toEqual([{ method: 'PUT', body: { provider: 'anthropic', model: MODEL, apiKey: PROVIDER_KEY } }]);
    expect(document.body.textContent).not.toContain(PROVIDER_KEY);
    // The provider now has a key, so the field is gone until it is asked for.
    await waitFor(() => expect(queryKeyInput()).toBeNull());
    expect(screen.getByRole('button', { name: 'Replace key' })).toBeInTheDocument();
  });

  it('masks the key as it is typed', async () => {
    startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    expect(keyInput()).toHaveAttribute('type', 'password');
  });

  it('shows the stored key under its provider, not its model', async () => {
    startFakeWorker({ initial: STORED_XAI });
    renderPage();

    expect((await screen.findByText('xAI key', { selector: 'dt' })).nextElementSibling).toHaveTextContent(KEY_PREVIEW);
    expect(screen.getByText('Active model', { selector: 'dt' }).nextElementSibling).toHaveTextContent('grok-4.6');
  });

  it('changes the model on the stored provider without asking for or sending a key', async () => {
    const { sent } = startFakeWorker({ initial: STORED_XAI });
    renderPage();
    await screen.findByText('A key is stored for xAI. Choosing another model keeps it.');

    expect(providerSelect()).toHaveValue('grok');
    expect(queryKeyInput()).toBeNull();
    fireEvent.click(modelRadio('grok-4.20'));
    submitForm();

    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', body: { provider: 'grok', model: 'grok-4.20' } }]));
  });

  it('shows the key field after Replace key, and sends the new key', async () => {
    const { sent } = startFakeWorker({ initial: STORED_XAI });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Replace key' }));
    expect(screen.getByText(/Saving replaces the stored xAI key/)).toBeInTheDocument();
    fireEvent.click(modelRadio('grok-4.6'));
    submitWithKey(PROVIDER_KEY);

    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', body: { provider: 'grok', model: 'grok-4.6', apiKey: PROVIDER_KEY } }]));
    await waitFor(() => expect(queryKeyInput()).toBeNull());
  });

  it('asks for a key for a provider that has none, and says which stored key it replaces', async () => {
    const { sent } = startFakeWorker({ initial: STORED_XAI });
    renderPage();
    await screen.findByText('A key is stored for xAI. Choosing another model keeps it.');

    fireEvent.change(providerSelect(), { target: { value: 'anthropic' } });

    expect(keyInput()).toBeInTheDocument();
    expect(screen.getByText(/One key is held at a time: saving replaces the stored xAI key/)).toBeInTheDocument();
    fireEvent.click(modelRadio(MODEL));
    submitForm();
    expect(await screen.findByRole('alert')).toHaveTextContent('Paste the provider');
    expect(sent).toEqual([]);
  });

  it('saves an xAI judge under the grok provider', async () => {
    const { sent } = startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    chooseAndSubmit('grok', 'grok-4.6', PROVIDER_KEY);

    await screen.findByText(KEY_PREVIEW);
    expect(sent).toEqual([{ method: 'PUT', body: { provider: 'grok', model: 'grok-4.6', apiKey: PROVIDER_KEY } }]);
    expect(screen.getByText('Provider', { selector: 'dt' }).nextElementSibling).toHaveTextContent('xAI');
  });

  it('fills the model list from the chosen provider only, priced, without retired models', async () => {
    startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    expect(Array.from(providerSelect().querySelectorAll('option'), (option) => option.textContent)).toEqual(['Anthropic', 'OpenAI', 'xAI']);
    expect(modelValues()).toContain(MODEL);
    expect(modelValues()).not.toContain('claude-3-opus');
    expect(modelValues()).not.toContain('grok-4.6');
    expect(modelRadio(MODEL)).toHaveAccessibleName(/^claude-haiku-5-5 \$\d/);

    fireEvent.change(providerSelect(), { target: { value: 'grok' } });

    expect(modelValues()).toContain('grok-4.6');
    expect(modelValues()).not.toContain(MODEL);
    expect(modelValues()).toContain('__other__');
    expect(screen.queryByLabelText('Model id')).toBeNull();
  });

  it('clears the chosen model when the provider changes', async () => {
    const { sent } = startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    fireEvent.click(modelRadio(MODEL));
    fireEvent.change(providerSelect(), { target: { value: 'openai' } });
    submitWithKey(PROVIDER_KEY);

    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a provider and a model');
    expect(sent).toEqual([]);
  });

  it('sends nothing when no model is chosen', async () => {
    const { sent } = startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    submitWithKey(PROVIDER_KEY);

    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a provider and a model');
    expect(sent).toEqual([]);
  });

  it('refuses a malformed model id without sending anything, and still clears the key', async () => {
    const { sent } = startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    enterOtherAndSubmit('anthropic', 'Claude Haiku', PROVIDER_KEY);

    expect(await screen.findByRole('alert')).toHaveTextContent('model id');
    expect(sent).toEqual([]);
    expect((keyInput() as HTMLInputElement).value).toBe('');
  });

  it('shows the worker\'s refusal', async () => {
    startFakeWorker({ refuseWith: HttpStatus.Forbidden });
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    chooseAndSubmit('anthropic', MODEL, PROVIDER_KEY);

    expect(await screen.findByRole('alert')).toHaveTextContent(FORBIDDEN_MESSAGE);
  });

  it('removes the key after confirmation', async () => {
    const { sent } = startFakeWorker({ initial: { configured: true, provider: 'anthropic', model: MODEL, keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Remove key' }));

    await screen.findByText('No judge key is stored for this organization.');
    expect(sent).toEqual([{ method: 'DELETE', body: undefined }]);
  });

  describe('model marks', () => {
    // Only Date is faked, so react-query's timers and waitFor still run; the catalog's prices and
    // retirements are then read at a fixed day.
    const NOW = new Date('2026-12-17T12:00:00Z');
    const HAIKU_VERIFIED_AT = MODEL_PRICING[MODEL]?.verifiedAt ?? MODEL_PRICING_METADATA.lastUpdated;
    const pinNow = (now: Date) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now);
    };
    const STORED_ANTHROPIC: JudgeConfig = { configured: true, provider: 'anthropic', model: MODEL, keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT };
    const UNSCHEDULED = /saved but does not run in the scheduled pipeline/;

    afterEach(() => { vi.useRealTimers(); });

    it('marks an Anthropic model as not run on schedule, in words, and says why', async () => {
      pinNow(NOW);
      startFakeWorker();
      renderPage();
      await screen.findByText('No judge key is stored for this organization.');

      expect(modelRadio(MODEL)).toHaveAccessibleName(/Saved, but not run on schedule/);
      expect(screen.getByRole('group', { name: 'Model' })).toHaveAccessibleDescription(UNSCHEDULED);
      expect(screen.getByText(/until batches on a stored key are supported for Anthropic/)).toBeInTheDocument();
    });

    it('marks an xAI model as run on schedule, with no warning', async () => {
      pinNow(NOW);
      startFakeWorker();
      renderPage();
      await screen.findByText('No judge key is stored for this organization.');

      fireEvent.change(providerSelect(), { target: { value: 'grok' } });

      expect(modelRadio('grok-4.6')).toHaveAccessibleName(/Runs on schedule/);
      expect(modelRadio('grok-4.6')).not.toHaveAccessibleName(/not run on schedule/);
      expect(screen.queryByText(UNSCHEDULED)).toBeNull();
    });

    it('shows a per-request estimate beside the rates, and the request size it assumes', async () => {
      pinNow(NOW);
      startFakeWorker();
      renderPage();
      await screen.findByText('No judge key is stored for this organization.');

      const estimate = formatJudgeRequestEstimate(listJudgeModelGroups(NOW).flatMap((group) => group.options).find((option) => option.id === MODEL) ?? fail(MODEL));
      expect(modelRadio(MODEL)).toHaveAccessibleName(new RegExp(`per 1M tokens, ${estimate.replaceAll('$', String.raw`\$`).replaceAll('.', String.raw`\.`)}`));
      expect(screen.getByRole('group', { name: 'Model' })).toHaveAccessibleDescription(/about 4,000 input and 1,920 output tokens/);
    });

    it('notes a stale price on its row and keeps the model', async () => {
      pinNow(new Date(new Date(`${HAIKU_VERIFIED_AT}T12:00:00Z`).getTime() + (MODEL_PRICING_METADATA.staleThresholdDays + 1) * MS_PER_DAY));
      startFakeWorker();
      renderPage();
      await screen.findByText('No judge key is stored for this organization.');

      expect(modelRadio(MODEL)).toHaveAccessibleName(new RegExp(`price last verified ${formatJudgePriceDate(HAIKU_VERIFIED_AT)}`));
    });

    it('adds no note to a fresh price', async () => {
      pinNow(new Date(`${HAIKU_VERIFIED_AT}T12:00:00Z`));
      startFakeWorker();
      renderPage();
      await screen.findByText('No judge key is stored for this organization.');

      expect(modelRadio(MODEL)).not.toHaveAccessibleName(/price last verified/);
    });

    it('warns that a stored judge on a model that cannot batch will not run on schedule', async () => {
      startFakeWorker({ initial: STORED_ANTHROPIC });
      renderPage();

      const note = await screen.findByRole('note');
      expect(note).toHaveTextContent('Not run on schedule');
      expect(note).toHaveTextContent(UNSCHEDULED);
    });

    it('does not warn for a stored judge whose model batches', async () => {
      startFakeWorker({ initial: STORED_XAI });
      renderPage();
      await screen.findByText('xAI key', { selector: 'dt' });

      expect(screen.queryByRole('note')).toBeNull();
    });
  });

  it('sends nothing when the removal is not confirmed', async () => {
    const { sent } = startFakeWorker({ initial: { configured: true, provider: 'anthropic', model: MODEL, keyPreview: null, updatedAt: UPDATED_AT } });
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Remove key' }));

    await waitFor(() => expect(screen.getByText('stored')).toBeInTheDocument());
    expect(sent).toEqual([]);
  });
});
