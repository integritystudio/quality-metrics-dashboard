/**
 * The active org's specified judge (parent docs/roadmap/judge-model-tiers.md, Phase 4): which
 * provider and model judge its turns, on a key the org supplies. The key belongs to the provider,
 * not the model: the key field shows only for a provider with no stored key, or after "Replace
 * key", and a model change on the stored provider is saved without one. The field is write-only:
 * the key is sent once in the save request, cleared from state as soon as it is submitted, and
 * never shown again; the page displays only the masked preview AI Gateway returns.
 */
import { useId, useMemo, useState, type SyntheticEvent } from 'react';
import { format } from 'date-fns';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useApiQuery } from '../hooks/useApiQuery.js';
import { useAuth } from '../contexts/AuthContext.js';
import { useOrgOptional } from '../contexts/OrgContext.js';
import { apiFetch } from '../lib/api-client.js';
import { DetailPageHeader } from '../components/DetailPageHeader.js';
import { PageShell } from '../components/PageShell.js';
import { SKELETON_HEIGHT_MD } from '../lib/constants.js';
import { IssueCallout } from '../components/IssueCallout.js';
import {
  batchesOnStoredKey,
  describeJudgeEstimateRequest,
  formatJudgeModelPrice,
  formatJudgePriceDate,
  formatJudgeRequestEstimate,
  listJudgeModelGroups,
  type JudgeModelOption,
} from '../lib/judge-model-options.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../lib/http-constants.js';
import {
  JUDGE_CONFIG_API_PATH,
  JUDGE_PROVIDERS,
  JudgeConfigSchema,
  MAX_JUDGE_API_KEY_LENGTH,
  SetJudgeConfigRequestSchema,
  type JudgeConfig,
  type JudgeProvider,
} from '../lib/validation/judge-config-schemas.js';

const JUDGE_QUERY_KEY = ['admin', 'judge'] as const;

const PROVIDER_LABELS: Record<JudgeProvider, string> = { anthropic: 'Anthropic', openai: 'OpenAI', grok: 'xAI' };
const MODEL_PLACEHOLDERS: Record<JudgeProvider, string> = { anthropic: 'claude-haiku-5-5', openai: 'gpt-5.1', grok: 'grok-4.6' };

const ERR_NETWORK = 'Network error';
const ERR_SAVE_FAILED = 'Saving the judge settings failed';
const ERR_REMOVE_FAILED = 'Removing the judge key failed';
const ERR_INVALID_FORM = 'Choose a provider and a model (or enter a model id: lowercase letters, digits, dots, colons, hyphens).';
const ERR_KEY_REQUIRED = 'Paste the provider\'s API key.';
const OTHER_MODEL = '__other__';
const NO_MODEL = '';
const OTHER_MODEL_LABEL = 'Other model id';
const MODEL_PRICE_NOTICE = `Prices are list prices in USD per 1M tokens from the model catalog. A request estimate assumes ${describeJudgeEstimateRequest()}: one turn with tool results, scored on every criterion.`;
const BATCH_MARK_RUNS = 'Runs on schedule';
const BATCH_MARK_SKIPPED = 'Saved, but not run on schedule';
const UNSCHEDULED_TITLE = 'Not run on schedule';

/**
 * Why a model of `provider` is marked: the pipeline's judge always batches, and this provider's
 * batches do not yet run on a key an org stores, so a judge on it is saved and skipped every run.
 */
function unscheduledNotice(provider: JudgeProvider): string {
  return `A judge on a ${PROVIDER_LABELS[provider]} model is saved but does not run in the scheduled pipeline, which always sends its requests in batches, until batches on a stored key are supported for ${PROVIDER_LABELS[provider]}.`;
}

/** The model list's explanation of the "not run on schedule" mark, when any listed model carries it. */
function UnscheduledListNotice({ id, provider, shown }: { id: string; provider: JudgeProvider; shown: boolean }) {
  if (!shown) return null;
  return <span id={id} className="text-warning">{unscheduledNotice(provider)}</span>;
}

/** The model list's `aria-describedby`: the price notice, and the batch notice when it is shown. */
function modelListNoticeIds(ids: { priceNotice: string; batchNotice: string }, hasUnscheduledModel: boolean): string {
  return hasUnscheduledModel ? `${ids.priceNotice} ${ids.batchNotice}` : ids.priceNotice;
}

/** The marks beside one model: its per-request estimate, whether it runs on schedule, and a stale price. */
function ModelOptionDetails({ option }: { option: JudgeModelOption }) {
  return (
    <>
      <span className="text-muted">{formatJudgeModelPrice(option)}, {formatJudgeRequestEstimate(option)}</span>{' '}
      {option.batchesOnStoredKey
        ? <span className="text-secondary">{BATCH_MARK_RUNS}</span>
        : <span className="text-warning">{BATCH_MARK_SKIPPED}</span>}
      {option.priceIsStale && <>{' '}<span className="text-warning">price last verified {formatJudgePriceDate(option.priceVerifiedAt)}</span></>}
    </>
  );
}
const CONFIRM_REMOVE = 'Remove this organization\'s judge key? Judging on it stops at once; nothing falls back to another key.';
const KEY_NOTICE = 'The key is stored in the gateway and never shown again.';
const NO_PREVIEW = 'stored';

/** The worker's `{ error }` message, or `fallback`. */
async function failureMessage(res: Response, fallback: string): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  if (typeof body !== 'object' || body === null || !('error' in body)) return fallback;
  const { error } = body;
  return typeof error === 'string' && error !== '' ? error : fallback;
}

/** A mutation against the judge route that throws the worker's message on failure, then refetches the config. */
function useJudgeMutation<T>(method: string, fallback: string) {
  const { getAccessToken } = useAuth();
  const queryClient = useQueryClient();
  const activeOrgId = useOrgOptional()?.activeOrgId ?? null;
  return useMutation({
    // A confirmed removal or save must fail with ERR_NETWORK offline, not wait for reconnect.
    networkMode: 'always',
    mutationFn: async (body: T) => {
      const token = await getAccessToken();
      let res: Response;
      try {
        res = await apiFetch(JUDGE_CONFIG_API_PATH, token, activeOrgId, {
          method,
          headers: { [CONTENT_TYPE_HEADER]: ContentType.Json },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      } catch {
        throw new Error(ERR_NETWORK);
      }
      if (!res.ok) throw new Error(await failureMessage(res, fallback));
    },
    onSettled: async () => queryClient.invalidateQueries({ queryKey: [activeOrgId, ...JUDGE_QUERY_KEY] }),
  });
}

function CurrentJudge({ config }: { config: JudgeConfig }) {
  const remove = useJudgeMutation<undefined>('DELETE', ERR_REMOVE_FAILED);

  if (!config.configured) {
    return <div className="card mb-4 text-secondary text-xs">No judge key is stored for this organization.</div>;
  }

  function handleRemove() {
    if (!window.confirm(CONFIRM_REMOVE)) return;
    remove.mutate(undefined);
  }

  return (
    <div className="card mb-4">
      <dl className="text-xs">
        <div><dt className="field-label text-muted">Provider</dt><dd>{PROVIDER_LABELS[config.provider]}</dd></div>
        <div className="mt-2"><dt className="field-label text-muted">{PROVIDER_LABELS[config.provider]} key</dt><dd className="mono">{config.keyPreview ?? NO_PREVIEW}</dd></div>
        <div className="mt-2"><dt className="field-label text-muted">Active model</dt><dd className="mono">{config.model}</dd></div>
        <div className="mt-2"><dt className="field-label text-muted">Updated</dt><dd>{format(new Date(config.updatedAt), 'PPp')}</dd></div>
      </dl>
      {!batchesOnStoredKey(config.model) && (
        <div className="mt-2" role="note">
          <IssueCallout severity="warning" title={UNSCHEDULED_TITLE}>{unscheduledNotice(config.provider)}</IssueCallout>
        </div>
      )}
      <button className="btn-sm mt-2" onClick={handleRemove} disabled={remove.isPending}>Remove key</button>
      {remove.error && <div className="text-xs text-critical mt-1" role="alert">{remove.error.message}</div>}
    </div>
  );
}

/** What saving a key for `provider` does to the key the org already holds, if any. */
function keyNotice(provider: JudgeProvider, storedProvider: JudgeProvider | null): string {
  if (storedProvider === null) return KEY_NOTICE;
  if (provider === storedProvider) return `${KEY_NOTICE} Saving replaces the stored ${PROVIDER_LABELS[provider]} key.`;
  return `${KEY_NOTICE} One key is held at a time: saving replaces the stored ${PROVIDER_LABELS[storedProvider]} key.`;
}

/** `storedProvider`: the provider the org holds a key for, or null when it holds none. */
function JudgeKeyForm({ storedProvider }: { storedProvider: JudgeProvider | null }) {
  const save = useJudgeMutation<unknown>('PUT', ERR_SAVE_FAILED);
  const groups = useMemo(() => listJudgeModelGroups(), []);
  const [choice, setChoice] = useState(NO_MODEL);
  const [provider, setProvider] = useState<JudgeProvider>(storedProvider ?? JUDGE_PROVIDERS[0]);
  const [replacingKey, setReplacingKey] = useState(false);
  const [customModel, setCustomModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const baseId = useId();
  const ids = { choice: `${baseId}-choice`, provider: `${baseId}-provider`, model: `${baseId}-model`, key: `${baseId}-key`, keyNotice: `${baseId}-key-notice`, priceNotice: `${baseId}-price-notice`, batchNotice: `${baseId}-batch-notice` };
  const isOther = choice === OTHER_MODEL;
  const hasStoredKey = provider === storedProvider;
  const showKey = !hasStoredKey || replacingKey;
  const providerOptions = groups.find((group) => group.provider === provider)?.options ?? [];
  const hasUnscheduledModel = providerOptions.some((option) => !option.batchesOnStoredKey);
  const modelListNotices = modelListNoticeIds(ids, hasUnscheduledModel);

  function handleProviderChange(next: JudgeProvider) {
    setProvider(next);
    setChoice(NO_MODEL);
    setReplacingKey(false);
    setApiKey('');
  }

  function handleSubmit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = apiKey.trim();
    const parsed = SetJudgeConfigRequestSchema.safeParse({ provider, model: isOther ? customModel : choice, ...(showKey && key !== '' && { apiKey: key }) });
    // The key leaves component state at once, whether or not the request is sent.
    setApiKey('');
    if (!parsed.success) {
      setFormError(ERR_INVALID_FORM);
      return;
    }
    if (showKey && parsed.data.apiKey === undefined) {
      setFormError(ERR_KEY_REQUIRED);
      return;
    }
    setFormError(null);
    save.mutate(parsed.data, { onSuccess: () => { setChoice(NO_MODEL); setCustomModel(''); setReplacingKey(false); } });
  }

  const error = formError ?? save.error?.message ?? null;

  return (
    <div className="card">
      <form className="settings-form" onSubmit={handleSubmit} aria-label="Judge settings">
        <div className="settings-form__field text-xs">
          <label htmlFor={ids.provider} className="field-label text-muted">Provider</label>
          <select id={ids.provider} className="form-select" value={provider} onChange={(e) => handleProviderChange(e.target.value as JudgeProvider)} disabled={save.isPending}>
            {JUDGE_PROVIDERS.map((p) => <option key={p} value={p}>{PROVIDER_LABELS[p]}</option>)}
          </select>
        </div>
        {!showKey && (
          <div className="settings-form__field text-xs">
            <span className="field-label text-muted">{PROVIDER_LABELS[provider]} API key</span>
            <span>A key is stored for {PROVIDER_LABELS[provider]}. Choosing another model keeps it.</span>
            <div><button className="btn-sm" type="button" onClick={() => setReplacingKey(true)} disabled={save.isPending}>Replace key</button></div>
          </div>
        )}
        {showKey && <div className="settings-form__field text-xs">
          <label htmlFor={ids.key} className="field-label text-muted">{PROVIDER_LABELS[provider]} API key</label>
          <input
            id={ids.key}
            className="form-input mono"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            maxLength={MAX_JUDGE_API_KEY_LENGTH}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={ids.keyNotice}
            disabled={save.isPending}
          />
          <span id={ids.keyNotice} className="text-muted">{keyNotice(provider, storedProvider)}</span>
        </div>}
        <fieldset className="settings-form__field model-list text-xs" aria-describedby={modelListNotices} disabled={save.isPending}>
          <legend className="field-label text-muted">Model</legend>
          <div className="model-list__items">
            {providerOptions.map((option) => (
              <label key={option.id} className="model-list__item">
                <input type="radio" name={ids.choice} value={option.id} checked={choice === option.id} onChange={() => setChoice(option.id)} />
                <span className="mono">{option.id}</span>{' '}
                <span><ModelOptionDetails option={option} /></span>
              </label>
            ))}
            <label className="model-list__item">
              <input type="radio" name={ids.choice} value={OTHER_MODEL} checked={isOther} onChange={() => setChoice(OTHER_MODEL)} />
              <span>{OTHER_MODEL_LABEL}</span>
            </label>
          </div>
          <span id={ids.priceNotice} className="text-muted">{MODEL_PRICE_NOTICE}</span>
          <UnscheduledListNotice id={ids.batchNotice} provider={provider} shown={hasUnscheduledModel} />
        </fieldset>
        {isOther && (
          <div className="settings-form__field text-xs">
            <label htmlFor={ids.model} className="field-label text-muted">Model id</label>
            <input
              id={ids.model}
              className="form-input mono"
              value={customModel}
              onChange={(e) => setCustomModel(e.target.value)}
              placeholder={MODEL_PLACEHOLDERS[provider]}
              autoComplete="off"
              spellCheck={false}
              disabled={save.isPending}
            />
          </div>
        )}
        <div>
          <button className="btn-sm" type="submit" disabled={save.isPending}>Save</button>
        </div>
        {error && <div className="text-xs text-critical" role="alert">{error}</div>}
      </form>
    </div>
  );
}

export function JudgeSettingsPage() {
  const { data, isLoading, error } = useApiQuery<unknown, JudgeConfig>(JUDGE_QUERY_KEY, () => JUDGE_CONFIG_API_PATH, {
    select: (raw) => JudgeConfigSchema.parse(raw),
  });

  return (
    <PageShell isLoading={isLoading} error={error} skeletonHeight={SKELETON_HEIGHT_MD}>
      <DetailPageHeader title="Judge Model" />
      {data && <CurrentJudge config={data} />}
      {data && <JudgeKeyForm key={data.configured ? data.provider : NO_MODEL} storedProvider={data.configured ? data.provider : null} />}
    </PageShell>
  );
}
