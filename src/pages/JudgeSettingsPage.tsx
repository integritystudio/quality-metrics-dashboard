/**
 * The active org's specified judge (parent docs/roadmap/judge-model-tiers.md, Phase 4): which
 * provider and model judge its turns, on a key the org supplies. The org may store one key per
 * vendor; the active selection names the vendor and model that judge its turns. Keys are
 * write-only: a key is sent once in the save request, cleared from state at once, and never
 * shown again; the page displays only the last four characters AI Gateway returns as the preview.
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
  formatJudgeBatchPrice,
  formatJudgeModelPrice,
  formatJudgePriceDate,
  formatJudgeRequestEstimate,
  listJudgeModelGroups,
  type JudgeModelOption,
} from '../lib/judge-model-options.js';
import { CONTENT_TYPE_HEADER, ContentType } from '../lib/http-constants.js';
import {
  JUDGE_CONFIG_API_PATH,
  JUDGE_KEY_API_PATH,
  JUDGE_PROVIDERS,
  JudgeConfigViewSchema,
  MAX_JUDGE_API_KEY_LENGTH,
  SetJudgeConfigRequestSchema,
  SetJudgeKeyRequestSchema,
  type JudgeConfigView,
  type JudgeKeyRecord,
  type JudgeProvider,
  type JudgeVendorId,
} from '../lib/validation/judge-config-schemas.js';

const JUDGE_QUERY_KEY = ['admin', 'judge'] as const;

const PROVIDER_LABELS: Record<JudgeProvider, string> = { anthropic: 'Anthropic', openai: 'OpenAI', grok: 'xAI' };
const VENDOR_LABELS: Record<JudgeVendorId, string> = { anthropic: 'Anthropic', openai: 'OpenAI', x_ai: 'xAI' };
/** The gateway provider slug for a vendor id: the reverse of the worker's VENDOR_OF_PROVIDER map. */
const PROVIDER_OF_VENDOR: Record<JudgeVendorId, JudgeProvider> = { anthropic: 'anthropic', openai: 'openai', x_ai: 'grok' };
const MODEL_PLACEHOLDERS: Record<JudgeProvider, string> = { anthropic: 'claude-haiku-5-5', openai: 'gpt-5.1', grok: 'grok-4.6' };

const ERR_NETWORK = 'Network error';
const ERR_SAVE_FAILED = 'Saving the judge settings failed';
const ERR_REMOVE_FAILED = 'Removing the judge key failed';
const ERR_INVALID_FORM = 'Choose a provider and a model (or enter a model id: lowercase letters, digits, dots, colons, hyphens).';
const ERR_KEY_REQUIRED = 'Paste the provider\'s API key.';
const OTHER_MODEL = '__other__';
const NO_MODEL = '';
const OTHER_MODEL_LABEL = 'Other model id';
const MODEL_PRICE_NOTICE = `Prices are list prices in USD per 1M tokens from the model catalog. A request estimate assumes ${describeJudgeEstimateRequest()}: one turn with tool results, scored on every criterion. The scheduled pipeline always batches, so it pays the batch price: the catalog's batch discount off the list price.`;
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

/**
 * The marks beside one model: its per-request estimate, then its batch discount and batched estimate when its
 * scheduled judge can batch, or that it will not run on schedule when it cannot, and a stale price.
 */
function ModelOptionDetails({ option }: { option: JudgeModelOption }) {
  return (
    <>
      <span className="text-muted">{formatJudgeModelPrice(option)}, {formatJudgeRequestEstimate(option)}</span>{' '}
      {option.batchesOnStoredKey
        ? <span className="text-secondary">{formatJudgeBatchPrice(option)}</span>
        : <span className="text-warning">{BATCH_MARK_SKIPPED}</span>}
      {option.priceIsStale && <>{' '}<span className="text-warning">price last verified {formatJudgePriceDate(option.priceVerifiedAt)}</span></>}
    </>
  );
}

const CONFIRM_REMOVE = (vendor: JudgeVendorId): string =>
  `Remove the ${VENDOR_LABELS[vendor]} key? Judging on it stops at once; nothing falls back to another key.`;
const KEY_NOTICE = 'The key is stored in the gateway and never shown again.';
const NO_PREVIEW = 'stored';

/** The worker's `{ error }` message, or `fallback`. */
async function failureMessage(res: Response, fallback: string): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  if (typeof body !== 'object' || body === null || !('error' in body)) return fallback;
  const { error } = body;
  return typeof error === 'string' && error !== '' ? error : fallback;
}

/**
 * A mutation that invalidates the judge query on settle. `path` is the fetch URL; `method` and an
 * optional JSON body are passed through. On a non-ok response the worker's error message is thrown.
 */
function useJudgeMutation<T>(path: string, method: string, fallback: string) {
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
        res = await apiFetch(path, token, activeOrgId, {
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

/** The active selection, or a note that no judge is configured. */
function ActiveJudge({ active }: { active: JudgeConfigView['active'] }) {
  if (!active) {
    return <div className="card mb-4 text-secondary text-xs">No active judge is set for this organization.</div>;
  }
  return (
    <div className="card mb-4">
      <dl className="text-xs">
        <div><dt className="field-label text-muted">Active provider</dt><dd>{VENDOR_LABELS[active.vendor]}</dd></div>
        <div className="mt-2"><dt className="field-label text-muted">Active model</dt><dd className="mono">{active.model}</dd></div>
      </dl>
      {!batchesOnStoredKey(active.model) && (
        <div className="mt-2" role="note">
          <IssueCallout severity="warning" title={UNSCHEDULED_TITLE}>
            {unscheduledNotice(PROVIDER_OF_VENDOR[active.vendor])}
          </IssueCallout>
        </div>
      )}
    </div>
  );
}

/** One stored key row: vendor label, masked preview, updated date, and remove / replace buttons. */
function StoredKeyRow({ keyRecord, onReplace }: { keyRecord: JudgeKeyRecord; onReplace: (vendor: JudgeVendorId) => void }) {
  const remove = useJudgeMutation<undefined>(`${JUDGE_KEY_API_PATH}/${keyRecord.vendor}`, 'DELETE', ERR_REMOVE_FAILED);

  function handleRemove() {
    if (!window.confirm(CONFIRM_REMOVE(keyRecord.vendor))) return;
    remove.mutate(undefined);
  }

  return (
    <div className="card mb-2">
      <dl className="text-xs">
        <div><dt className="field-label text-muted">Provider</dt><dd>{VENDOR_LABELS[keyRecord.vendor]}</dd></div>
        <div className="mt-2">
          <dt className="field-label text-muted">{VENDOR_LABELS[keyRecord.vendor]} key</dt>
          <dd className="mono">{keyRecord.keyPreview ?? NO_PREVIEW}</dd>
        </div>
        <div className="mt-2"><dt className="field-label text-muted">Stored</dt><dd>{format(new Date(keyRecord.updatedAt), 'PPp')}</dd></div>
      </dl>
      <div className="mt-2 flex gap-1">
        <button className="btn-sm" onClick={() => onReplace(keyRecord.vendor)} disabled={remove.isPending}>Replace key</button>
        <button className="btn-sm" onClick={handleRemove} disabled={remove.isPending}>Remove key</button>
      </div>
      {remove.error && <div className="text-xs text-critical mt-1" role="alert">{remove.error.message}</div>}
    </div>
  );
}

/** Inline form to replace one vendor's API key (the active model is not changed). */
function ReplaceKeyForm({ vendor, onCancel }: { vendor: JudgeVendorId; onCancel: () => void }) {
  const save = useJudgeMutation<{ apiKey: string }>(`${JUDGE_KEY_API_PATH}/${vendor}`, 'PUT', ERR_SAVE_FAILED);
  const [apiKey, setApiKey] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const baseId = useId();
  const keyId = `${baseId}-key`;

  function handleSubmit(event: SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = apiKey.trim();
    setApiKey('');
    const parsed = SetJudgeKeyRequestSchema.safeParse({ apiKey: key });
    if (!parsed.success) {
      setFormError(ERR_KEY_REQUIRED);
      return;
    }
    setFormError(null);
    save.mutate(parsed.data, { onSuccess: () => onCancel() });
  }

  const error = formError ?? save.error?.message ?? null;

  return (
    <div className="card mb-2">
      <form className="settings-form" onSubmit={handleSubmit} aria-label={`Replace ${VENDOR_LABELS[vendor]} key`}>
        <div className="settings-form__field text-xs">
          <label htmlFor={keyId} className="field-label text-muted">{VENDOR_LABELS[vendor]} API key</label>
          <input
            id={keyId}
            className="form-input mono"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            maxLength={MAX_JUDGE_API_KEY_LENGTH}
            autoComplete="off"
            spellCheck={false}
            disabled={save.isPending}
          />
          <span className="text-muted">{KEY_NOTICE} Saving replaces the stored {VENDOR_LABELS[vendor]} key.</span>
        </div>
        <div className="flex gap-1">
          <button className="btn-sm" type="submit" disabled={save.isPending}>Save key</button>
          <button className="btn-sm" type="button" onClick={onCancel} disabled={save.isPending}>Cancel</button>
        </div>
        {error && <div className="text-xs text-critical mt-1" role="alert">{error}</div>}
      </form>
    </div>
  );
}

/**
 * All the org's stored keys, with inline replace forms. When there are none, a note says so.
 * When `replacingVendor` is set, that vendor's row shows the replace form instead.
 */
function StoredKeys({ keys, replacingVendor, onReplace, onCancelReplace }: {
  keys: JudgeKeyRecord[];
  replacingVendor: JudgeVendorId | undefined;
  onReplace: (vendor: JudgeVendorId) => void;
  onCancelReplace: () => void;
}) {
  if (keys.length === 0) {
    return <div className="card mb-4 text-secondary text-xs">No judge key is stored for this organization.</div>;
  }
  return (
    <div className="mb-4">
      {keys.map((key) =>
        replacingVendor === key.vendor
          ? <ReplaceKeyForm key={key.vendor} vendor={key.vendor} onCancel={onCancelReplace} />
          : <StoredKeyRow key={key.vendor} keyRecord={key} onReplace={onReplace} />,
      )}
    </div>
  );
}

/** The vendor id for a provider slug, for the key-presence check in the model form. */
function vendorOfProvider(p: JudgeProvider): JudgeVendorId {
  return p === 'grok' ? 'x_ai' : p;
}

/** The notice about a provider's key given the full list of stored vendors. */
function keyNotice(provider: JudgeProvider, storedVendors: JudgeVendorId[], replacingKey: boolean): string {
  const hasKey = storedVendors.includes(vendorOfProvider(provider));
  if (hasKey && replacingKey) return `${KEY_NOTICE} Saving replaces the stored ${PROVIDER_LABELS[provider]} key.`;
  if (hasKey) return KEY_NOTICE;
  const otherStored = storedVendors.find((v) => PROVIDER_OF_VENDOR[v] !== provider);
  if (!otherStored) return KEY_NOTICE;
  return `${KEY_NOTICE} Saving adds a ${PROVIDER_LABELS[provider]} key; the ${VENDOR_LABELS[otherStored]} key is not changed.`;
}

/**
 * Form to set the active judge model and, when the provider has no stored key, store one too.
 * Defaults to the active vendor's provider so the model list opens on the current judge's vendor.
 * When a key is already stored for the chosen provider, only the model is sent; use the stored
 * key card's "Replace key" button to replace the key independently of the model selection.
 */
function JudgeKeyForm({ storedVendors, activeVendor }: { storedVendors: JudgeVendorId[]; activeVendor: JudgeVendorId | undefined }) {
  const save = useJudgeMutation<unknown>(JUDGE_CONFIG_API_PATH, 'PUT', ERR_SAVE_FAILED);
  const groups = useMemo(() => listJudgeModelGroups(), []);
  const [choice, setChoice] = useState(NO_MODEL);
  const initialProvider = activeVendor ? PROVIDER_OF_VENDOR[activeVendor] : JUDGE_PROVIDERS[0];
  const [provider, setProvider] = useState<JudgeProvider>(initialProvider);
  const [customModel, setCustomModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const baseId = useId();
  const ids = { choice: `${baseId}-choice`, provider: `${baseId}-provider`, model: `${baseId}-model`, key: `${baseId}-key`, keyNotice: `${baseId}-key-notice`, priceNotice: `${baseId}-price-notice`, batchNotice: `${baseId}-batch-notice` };
  const isOther = choice === OTHER_MODEL;
  const hasStoredKey = storedVendors.includes(vendorOfProvider(provider));
  // The key field is shown only when the provider has no stored key: for key replacement, use the
  // stored key card's inline form, which keeps the active model intact.
  const showKey = !hasStoredKey;
  const providerOptions = groups.find((group) => group.provider === provider)?.options ?? [];
  const hasUnscheduledModel = providerOptions.some((option) => !option.batchesOnStoredKey);
  const modelListNotices = modelListNoticeIds(ids, hasUnscheduledModel);

  function handleProviderChange(next: JudgeProvider) {
    setProvider(next);
    setChoice(NO_MODEL);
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
    save.mutate(parsed.data, { onSuccess: () => { setChoice(NO_MODEL); setCustomModel(''); } });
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
          <span id={ids.keyNotice} className="text-muted">{keyNotice(provider, storedVendors, false)}</span>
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
  const [replacingVendor, setReplacingVendor] = useState<JudgeVendorId | undefined>(undefined);
  const { data, isLoading, error } = useApiQuery<unknown, JudgeConfigView>(JUDGE_QUERY_KEY, () => JUDGE_CONFIG_API_PATH, {
    select: (raw) => JudgeConfigViewSchema.parse(raw),
  });

  const storedVendors = data?.keys.map((k) => k.vendor) ?? [];

  return (
    <PageShell isLoading={isLoading} error={error} skeletonHeight={SKELETON_HEIGHT_MD}>
      <DetailPageHeader title="Judge Model" />
      {data && <ActiveJudge active={data.active} />}
      {data && (
        <StoredKeys
          keys={data.keys}
          replacingVendor={replacingVendor}
          onReplace={setReplacingVendor}
          onCancelReplace={() => setReplacingVendor(undefined)}
        />
      )}
      {data && <JudgeKeyForm key={storedVendors.join(',')} storedVendors={storedVendors} activeVendor={data.active?.vendor} />}
    </PageShell>
  );
}
