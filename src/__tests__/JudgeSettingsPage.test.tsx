/**
 * JudgeSettingsPage against the real useApiQuery + react-query + apiFetch stack. Substituted:
 * `useAuth`, `window.confirm`, and `fetch`, backed by an in-memory fake of `/api/admin/judge`
 * and `/api/admin/judge/keys/:vendor` that keeps the view a mutation writes, so the page's
 * refetch shows what the worker would.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { JudgeSettingsPage } from '../pages/JudgeSettingsPage.js';
import { JUDGE_CONFIG_API_PATH, JUDGE_HISTORY_API_PATH, JUDGE_HISTORY_LIMIT, JUDGE_KEY_API_PATH, type JudgeConfigView, type JudgeHistoryEntry } from '../lib/validation/judge-config-schemas.js';
import { TEST_ACCESS_TOKEN, jsonResponse, makeQueryWrapper } from './support/query-harness.js';
import { HttpStatus } from '../lib/http-constants.js';
import { MODEL_PRICING, MODEL_PRICING_METADATA } from 'observability-toolkit-model-catalog';
import { formatJudgeBatchPrice, formatJudgePriceDate, formatJudgeRequestEstimate, listJudgeModelGroups } from '../lib/judge-model-options.js';

const MS_PER_DAY = 86_400_000;

function fail(what: string): never {
  throw new Error(`${what} is not offered`);
}

const REGEXP_SPECIAL_CHARACTERS = /[.*+?^${}()|[\]\\]/g;

function escapeRegExp(text: string): string {
  return text.replaceAll(REGEXP_SPECIAL_CHARACTERS, String.raw`\$&`);
}

const getAccessToken = () => Promise.resolve(TEST_ACCESS_TOKEN);

const signedIn = vi.hoisted(() => ({ role: 'owner' }));
vi.mock('../contexts/AuthContext.js', () => ({
  useAuth: () => ({ session: { role: signedIn.role }, getAccessToken }),
}));

const PROVIDER_KEY = 'sk-ant-org-provider-key';
const KEY_PREVIEW = 'sk-...-key';
const MODEL = 'claude-haiku-5-5';
const UPDATED_AT = '2026-11-22T10:00:00.000000+00:00';
const FORBIDDEN_MESSAGE = 'Only an org owner may change the judge';

type Sent = { method: string; url: string; body: unknown };

const UNCONFIGURED: JudgeConfigView = { active: null, keys: [] };

type FakeWorkerOptions = { initial?: JudgeConfigView; refuseWith?: number; changes?: JudgeHistoryEntry[]; historyFails?: () => boolean };

function startFakeWorker({ initial = UNCONFIGURED, refuseWith, changes = [], historyFails = () => false }: FakeWorkerOptions = {}) {
  let view: JudgeConfigView = initial;
  const sent: Sent[] = [];

  const keyRoute = (url: string, method: string, body: unknown): Response => {
    const vendor = url.slice(JUDGE_KEY_API_PATH.length + 1) as 'anthropic' | 'openai' | 'x_ai';
    sent.push({ method, url, body });
    if (refuseWith) return jsonResponse({ error: FORBIDDEN_MESSAGE }, refuseWith);
    if (method === 'PUT') {
      // Replace key for this vendor
      view = {
        ...view,
        keys: view.keys.some((k) => k.vendor === vendor)
          ? view.keys.map((k) => k.vendor === vendor ? { ...k, keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT } : k)
          : [...view.keys, { vendor, keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT, lastRejectedAt: null }],
      };
      return jsonResponse(view);
    }
    if (method === 'DELETE') {
      view = { active: view.active?.vendor === vendor ? null : view.active, keys: view.keys.filter((k) => k.vendor !== vendor) };
      return new Response(null, { status: HttpStatus.NoContent });
    }
    return jsonResponse({ error: 'not found' }, HttpStatus.NotFound);
  };

  const configRoute = (url: string, method: string, body: unknown): Response => {
    sent.push({ method, url, body });
    if (refuseWith) return jsonResponse({ error: FORBIDDEN_MESSAGE }, refuseWith);
    if (method === 'PUT') {
      const { provider, model } = body as { provider: 'anthropic' | 'openai' | 'grok'; model: string };
      const vendor = provider === 'grok' ? 'x_ai' : provider;
      view = {
        active: { vendor, model },
        keys: view.keys.some((k) => k.vendor === vendor)
          ? view.keys
          : [...view.keys, { vendor, keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT, lastRejectedAt: null }],
      };
      return jsonResponse(view);
    }
    if (method === 'DELETE') {
      view = { active: null, keys: view.keys };
      return new Response(null, { status: HttpStatus.NoContent });
    }
    return jsonResponse({ error: 'not found' }, HttpStatus.NotFound);
  };

  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (method === 'GET' && url === JUDGE_CONFIG_API_PATH) return Promise.resolve(jsonResponse(view));
    if (url === JUDGE_HISTORY_API_PATH) return Promise.resolve(historyFails() ? jsonResponse({ error: 'boom' }, HttpStatus.InternalServerError) : jsonResponse({ changes }));
    if (url.startsWith(`${JUDGE_KEY_API_PATH}/`)) return Promise.resolve(keyRoute(url, method, body));
    if (url === JUDGE_CONFIG_API_PATH) return Promise.resolve(configRoute(url, method, body));
    return Promise.resolve(jsonResponse({ error: 'not found' }, HttpStatus.NotFound));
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

const STORED_XAI_KEY: JudgeConfigView['keys'][number] = { vendor: 'x_ai', keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT, lastRejectedAt: null };
const STORED_XAI: JudgeConfigView = {
  active: { vendor: 'x_ai', model: 'grok-4.6' },
  keys: [STORED_XAI_KEY],
};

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

describe('JudgeSettingsPage', () => {
  it('saves the provider, model and key, then shows only the masked preview', async () => {
    const { sent } = startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    chooseAndSubmit('anthropic', MODEL, PROVIDER_KEY);

    await screen.findByText(KEY_PREVIEW);
    expect(sent).toEqual([{ method: 'PUT', url: JUDGE_CONFIG_API_PATH, body: { provider: 'anthropic', model: MODEL, apiKey: PROVIDER_KEY } }]);
    expect(document.body.textContent).not.toContain(PROVIDER_KEY);
    // The provider now has a key, so the field is gone. The stored key card shows Replace key.
    await waitFor(() => expect(queryKeyInput()).toBeNull());
    // Replace key is now on the stored key card only (no longer in the model form).
    expect(screen.getAllByRole('button', { name: 'Replace key' })).toHaveLength(1);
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

  it('says when the provider last refused a stored key', async () => {
    startFakeWorker({ initial: { ...STORED_XAI, keys: [{ ...STORED_XAI_KEY, lastRejectedAt: UPDATED_AT }] } });
    renderPage();

    expect((await screen.findByText('Refused by provider', { selector: 'dt' })).nextElementSibling).toHaveTextContent('replace the key');
  });

  it('shows no refusal for a key the provider never refused', async () => {
    startFakeWorker({ initial: STORED_XAI });
    renderPage();

    await screen.findByText('xAI key', { selector: 'dt' });
    expect(screen.queryByText('Refused by provider')).toBeNull();
  });

  it('changes the model on the stored provider without asking for or sending a key', async () => {
    const { sent } = startFakeWorker({ initial: STORED_XAI });
    renderPage();
    // The model form defaults to the active vendor's provider (xAI → grok).
    await screen.findByText('A key is stored for xAI. Choosing another model keeps it.');

    expect(providerSelect()).toHaveValue('grok');
    expect(queryKeyInput()).toBeNull();
    fireEvent.click(modelRadio('grok-4.20'));
    submitForm();

    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', url: JUDGE_CONFIG_API_PATH, body: { provider: 'grok', model: 'grok-4.20' } }]));
  });

  it('shows the Replace key button on the stored key card, not in the model form', async () => {
    // The model form no longer shows "Replace key"; only the stored key card does.
    // Key replacement and model selection are now separate operations.
    startFakeWorker({ initial: STORED_XAI });
    renderPage();

    // The stored key card has a Replace key button.
    expect(await screen.findByRole('button', { name: 'Replace key' })).toBeInTheDocument();
    // The model form does not show a key input (there is a key stored for grok / xAI).
    expect(queryKeyInput()).toBeNull();
    // The model form shows "A key is stored for xAI".
    expect(screen.getByText('A key is stored for xAI. Choosing another model keeps it.')).toBeInTheDocument();
  });

  it('replaces one vendor\'s key inline via the Replace key button on its stored key card', async () => {
    const { sent } = startFakeWorker({ initial: STORED_XAI });
    renderPage();

    // The stored key card has the only "Replace key" button (the model form no longer has one).
    fireEvent.click(await screen.findByRole('button', { name: 'Replace key' }));

    // The inline replace form appears.
    const replaceForm = await screen.findByRole('form', { name: 'Replace xAI key' });
    const keyField = replaceForm.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.change(keyField, { target: { value: PROVIDER_KEY } });
    fireEvent.submit(replaceForm);

    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', url: `${JUDGE_KEY_API_PATH}/x_ai`, body: { apiKey: PROVIDER_KEY } }]));
  });

  it('asks for a key for a provider that has none, and says the other key is not changed', async () => {
    const { sent } = startFakeWorker({ initial: STORED_XAI });
    renderPage();
    // Model form starts at xAI (the active vendor) showing no key input.
    await screen.findByText('A key is stored for xAI. Choosing another model keeps it.');

    // Switching to anthropic (no key stored) shows the key input.
    fireEvent.change(providerSelect(), { target: { value: 'anthropic' } });

    expect(keyInput()).toBeInTheDocument();
    expect(screen.getByText(/Saving adds a Anthropic key; the xAI key is not changed/)).toBeInTheDocument();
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
    expect(sent).toEqual([{ method: 'PUT', url: JUDGE_CONFIG_API_PATH, body: { provider: 'grok', model: 'grok-4.6', apiKey: PROVIDER_KEY } }]);
    expect(screen.getByText('Active provider', { selector: 'dt' }).nextElementSibling).toHaveTextContent('xAI');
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

  it('confirms a saved key and names the new active judge, after the form remounts', async () => {
    startFakeWorker({ initial: STORED_XAI });
    renderPage();
    await screen.findByText('A key is stored for xAI. Choosing another model keeps it.');

    chooseAndSubmit('anthropic', MODEL, PROVIDER_KEY);

    await screen.findByText('A key is stored for Anthropic. Choosing another model keeps it.');
    expect(screen.getByText('Anthropic key saved')).toBeInTheDocument();
    expect(screen.getByText(`The active judge is now ${MODEL} (Anthropic).`)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('confirms a model change without claiming a key was saved', async () => {
    startFakeWorker({ initial: STORED_XAI });
    renderPage();
    await screen.findByText('A key is stored for xAI. Choosing another model keeps it.');

    fireEvent.click(modelRadio('grok-4.20'));
    submitForm();

    expect(await screen.findByText('Judge model saved')).toBeInTheDocument();
    expect(screen.queryByText(/key saved/)).toBeNull();
  });

  it('switches the active provider from a stored key, keeping both keys', async () => {
    const { sent } = startFakeWorker({ initial: { ...STORED_XAI, keys: [{ ...STORED_XAI_KEY, vendor: 'anthropic' }, STORED_XAI_KEY] } });
    renderPage();
    // Only the inactive key offers the switch.
    fireEvent.click(await screen.findByRole('button', { name: 'Make Anthropic the active provider' }));
    expect(screen.queryByRole('button', { name: 'Make xAI the active provider' })).toBeNull();

    expect(providerSelect()).toHaveValue('anthropic');
    expect(providerSelect()).toHaveFocus();
    fireEvent.click(modelRadio(MODEL));
    submitForm();

    expect(await screen.findByRole('button', { name: 'Make xAI the active provider' })).toBeInTheDocument();
    expect(sent).toEqual([{ method: 'PUT', url: JUDGE_CONFIG_API_PATH, body: { provider: 'anthropic', model: MODEL } }]);
    expect(screen.getByText('Active provider', { selector: 'dt' }).nextElementSibling).toHaveTextContent('Anthropic');
    expect(screen.getByText(`The active judge is now ${MODEL} (Anthropic).`)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Replace key' })).toHaveLength(2);
  });

  it('confirms a replaced key on its card', async () => {
    startFakeWorker({ initial: STORED_XAI });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Replace key' }));
    const replaceForm = await screen.findByRole('form', { name: 'Replace xAI key' });
    fireEvent.change(keyInput(), { target: { value: PROVIDER_KEY } });
    fireEvent.submit(replaceForm);

    expect(await screen.findByText('xAI key replaced')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Replace xAI key' })).toBeNull();
  });

  it('names the key that failed to save, even after another provider is chosen', async () => {
    startFakeWorker({ refuseWith: HttpStatus.Conflict });
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');

    chooseAndSubmit('openai', listJudgeModelGroups().find((group) => group.provider === 'openai')?.options[0]?.id ?? fail('an OpenAI model'), PROVIDER_KEY);

    expect(await screen.findByRole('alert')).toHaveTextContent('Saving the OpenAI key failed');
    expect(screen.queryByText(/key saved/)).toBeNull();
    fireEvent.change(providerSelect(), { target: { value: 'grok' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Saving the OpenAI key failed');
  });

  it('says the key is being checked while the save runs', async () => {
    startFakeWorker();
    renderPage();
    await screen.findByText('No judge key is stored for this organization.');
    const answer = globalThis.fetch;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') await held;
      return answer(url, init);
    });

    chooseAndSubmit('anthropic', MODEL, PROVIDER_KEY);

    expect(await screen.findByText(/Checking the key with Anthropic/)).toBeInTheDocument();
    release();
    // The refetch remounts the form; the confirmation must outlive the one that sent the save.
    await screen.findByText('A key is stored for Anthropic. Choosing another model keeps it.');
    expect(screen.getByText('Anthropic key saved')).toBeInTheDocument();
    expect(screen.queryByText(/Checking the key/)).toBeNull();
  });

  it('removes a vendor\'s key after confirmation', async () => {
    const { sent } = startFakeWorker({ initial: { active: { vendor: 'anthropic', model: MODEL }, keys: [{ vendor: 'anthropic', keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT, lastRejectedAt: null }] } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Remove key' }));

    await screen.findByText('No judge key is stored for this organization.');
    expect(sent).toEqual([{ method: 'DELETE', url: `${JUDGE_KEY_API_PATH}/anthropic`, body: undefined }]);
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
    const STORED_ANTHROPIC: JudgeConfigView = {
      active: { vendor: 'anthropic', model: MODEL },
      keys: [{ vendor: 'anthropic', keyPreview: KEY_PREVIEW, updatedAt: UPDATED_AT, lastRejectedAt: null }],
    };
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

    it('shows an xAI model\'s batch discount from the catalog, with no warning', async () => {
      pinNow(NOW);
      startFakeWorker();
      renderPage();
      await screen.findByText('No judge key is stored for this organization.');

      fireEvent.change(providerSelect(), { target: { value: 'grok' } });

      const grok = listJudgeModelGroups(NOW).flatMap((group) => group.options).find((option) => option.id === 'grok-4.6') ?? fail('grok-4.6');
      expect(modelRadio('grok-4.6')).toHaveAccessibleName(new RegExp(escapeRegExp(formatJudgeBatchPrice(grok))));
      expect(modelRadio('grok-4.6')).toHaveAccessibleName(/batch: \d+% off/);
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
      expect(screen.getByRole('group', { name: 'Model' })).toHaveAccessibleDescription(/about 9,500 input and 1,920 output tokens for Anthropic/);

      fireEvent.change(providerSelect(), { target: { value: 'openai' } });
      expect(screen.getByRole('group', { name: 'Model' })).toHaveAccessibleDescription(/about 6,000 input and 1,920 output tokens for OpenAI/);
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
    const { sent } = startFakeWorker({ initial: { active: { vendor: 'anthropic', model: MODEL }, keys: [{ vendor: 'anthropic', keyPreview: null, updatedAt: UPDATED_AT, lastRejectedAt: null }] } });
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Remove key' }));

    await waitFor(() => expect(screen.getByText('stored')).toBeInTheDocument());
    expect(sent).toEqual([]);
  });
});

describe('JudgeSettingsPage for an admin who is not an owner', () => {
  afterEach(() => { signedIn.role = 'owner'; });

  it('shows the judge, its keys and its history, and offers no way to change them', async () => {
    signedIn.role = 'admin';
    startFakeWorker({ initial: STORED_XAI, changes: [change({ vendor: 'x_ai' })] });
    renderPage();

    expect(await screen.findByText('Only an organization owner can change the judge.')).toBeInTheDocument();
    expect(screen.getByText('grok-4.6')).toBeInTheDocument();
    expect(await screen.findByText('Replaced the xAI key')).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toEqual([]);
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
  });
});

const ACTOR = { id: 'user-1', email: 'dana@acme.example' };
const REMOVED_AT = '2026-12-22T14:05:00.000000+00:00';

function change(over: Partial<JudgeHistoryEntry> = {}): JudgeHistoryEntry {
  return { action: 'key_replaced', vendor: 'openai', model: null, actor: ACTOR, changedAt: UPDATED_AT, ...over };
}

const ACTIVE_KEY_REMOVED = [
  change({ action: 'model_cleared', model: 'gpt-5.1', changedAt: REMOVED_AT }),
  change({ action: 'key_removed', changedAt: REMOVED_AT }),
  change({ action: 'model_set', model: 'gpt-5.1' }),
];

describe('Recent changes', () => {
  const changesTable = async () => within(await screen.findByRole('table'));

  it('lists each change with who made it, a removed key and the judge it cleared as one', async () => {
    startFakeWorker({ changes: [...ACTIVE_KEY_REMOVED, change({ action: 'key_stored', actor: null })] });
    renderPage();

    const rows = (await changesTable()).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell').slice(1).map((cell) => cell.textContent));
    expect(rows).toEqual([
      ['Removed the OpenAI key; active judge cleared', ACTOR.email],
      ['Set the active judge to gpt-5.1 (OpenAI)', ACTOR.email],
      ['Stored an OpenAI key', 'No name recorded'],
    ]);
  });

  it('says who stopped judging, in place of the neutral note', async () => {
    startFakeWorker({ changes: ACTIVE_KEY_REMOVED });
    renderPage();

    expect(await screen.findByText('Judging is stopped')).toBeInTheDocument();
    expect(screen.getByText(/dana@acme\.example removed the OpenAI key on Dec 22, 2026\. New turns are not judged until an owner chooses a judge\./)).toBeInTheDocument();
    expect(screen.queryByText('No active judge is set for this organization.')).not.toBeInTheDocument();
  });

  it.each([
    ['no judge was ever chosen', UNCONFIGURED, [change({ action: 'key_stored' })]],
    ['a judge is active again', STORED_XAI, ACTIVE_KEY_REMOVED],
  ])('does not say judging is stopped when %s', async (_when, initial, changes) => {
    startFakeWorker({ initial, changes });
    renderPage();

    await changesTable();
    expect(screen.queryByText('Judging is stopped')).not.toBeInTheDocument();
  });

  it('says there are no changes yet', async () => {
    startFakeWorker();
    renderPage();

    expect(await screen.findByText('No changes yet. Key and model changes will appear here.')).toBeInTheDocument();
  });

  it('says a failed read failed, not that there are no changes, and reads again on request', async () => {
    let failing = true;
    startFakeWorker({ changes: [change()], historyFails: () => failing });
    renderPage();

    expect(await screen.findByText(/Could not load recent changes/)).toBeInTheDocument();
    expect(screen.queryByText(/No changes yet/)).not.toBeInTheDocument();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Replaced the OpenAI key')).toBeInTheDocument();
  });

  it('says so when the list holds only the latest changes', async () => {
    startFakeWorker({ changes: Array.from({ length: JUDGE_HISTORY_LIMIT }, (_, at) => change({ changedAt: new Date(Date.parse(UPDATED_AT) - at * MS_PER_DAY).toISOString() })) });
    renderPage();

    expect(await screen.findByText(`Showing the latest ${JUDGE_HISTORY_LIMIT} changes.`)).toBeInTheDocument();
  });
});
