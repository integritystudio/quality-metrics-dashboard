/**
 * The active org's specified judge (parent docs/roadmap/judge-model-tiers.md, Phase 4): which
 * provider and model judge its turns, on a key the org supplies. The org may store one key per
 * vendor; the active selection names the vendor and model that judge its turns. Keys are
 * write-only: a key is sent once in the save request, cleared from state at once, and never
 * shown again; the page displays only the last four characters AI Gateway returns as the preview.
 */
import { useEffect, useId, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { format } from 'date-fns';
import { useApiMutation } from '../hooks/useApiMutation.js';
import { useApiQuery } from '../hooks/useApiQuery.js';
import { useAuth } from '../contexts/AuthContext.js';
import { useOrgOptional } from '../contexts/OrgContext.js';
import { DetailPageHeader } from '../components/DetailPageHeader.js';
import { PageShell } from '../components/PageShell.js';
import { SKELETON_HEIGHT_MD } from '../lib/constants.js';
import { FieldList, FieldRow } from '../components/FieldList.js';
import { IssueCallout } from '../components/IssueCallout.js';
import { JudgeChanges } from '../components/JudgeChanges.js';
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
import { actorLabel, judgeEvents, judgingStoppedBy, VENDOR_LABELS, type JudgeEvent } from '../lib/judge-history.js';
import { providerOfVendor, vendorOfProvider } from '../lib/judge-vendors.js';
import { JUDGE_HISTORY_QUERY_KEY, JUDGE_QUERY_KEY } from '../lib/query-keys.js';
import {
  JUDGE_CONFIG_API_PATH,
  JUDGE_HISTORY_API_PATH,
  JUDGE_HISTORY_LIMIT,
  JUDGE_KEY_API_PATH,
  JUDGE_PROVIDERS,
  JudgeConfigViewSchema,
  JudgeHistoryViewSchema,
  MAX_JUDGE_API_KEY_LENGTH,
  SetJudgeConfigRequestSchema,
  SetJudgeKeyRequestSchema,
  type JudgeConfigView,
  type JudgeHistoryView,
  type JudgeKeyRecord,
  type JudgeProvider,
  type JudgeVendorId,
  type SetJudgeConfigRequest,
} from '../lib/validation/judge-config-schemas.js';

const NOT_AN_OWNER = 'Only an organization owner can change the judge.';
const SOMEONE = 'Someone whose name was not recorded';
const MODEL_PLACEHOLDERS: Record<JudgeProvider, string> = { anthropic: 'claude-haiku-5-5', openai: 'gpt-5.1', grok: 'grok-4.6' };

function providerLabel(provider: JudgeProvider): string {
  return VENDOR_LABELS[vendorOfProvider(provider)];
}

const ERR_NETWORK = 'Network error: no answer from the server, so the change may not have been saved. Check your connection, then try again.';
const ERR_SAVE_FAILED = 'Saving the judge settings failed';
const ERR_REMOVE_FAILED = 'Removing the judge key failed';
const ERR_INVALID_FORM = 'Choose a provider and a model (or enter a model id: lowercase letters, digits, dots, colons, hyphens).';
const ERR_KEY_REQUIRED = 'Paste the provider\'s API key.';
const OTHER_MODEL = '__other__';
const NO_MODEL = '';
const OTHER_MODEL_LABEL = 'Other model id';
const BATCH_MARK_SKIPPED = 'Saved, but not run on schedule';
const UNSCHEDULED_TITLE = 'Not run on schedule';

/**
 * Why a model of `provider` is marked: the pipeline's judge always batches, and this provider's
 * batches do not yet run on a key an org stores, so a judge on it is saved and skipped every run.
 */
function unscheduledNotice(provider: JudgeProvider): string {
  return `A judge on a ${providerLabel(provider)} model is saved but does not run in the scheduled pipeline, which always sends its requests in batches, until batches on a stored key are supported for ${providerLabel(provider)}.`;
}

/** What the model list's prices and request estimates assume, for the chosen provider. */
function modelPriceNotice(provider: JudgeProvider): string {
  return `Prices are list prices in USD per 1M tokens from the model catalog. A request estimate assumes ${describeJudgeEstimateRequest(provider)} for ${providerLabel(provider)}: one turn with tool results, scored on every criterion. The scheduled pipeline always batches, so it pays the batch price: the catalog's batch discount off the list price.`;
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

/** Where a save was made: the model form, or one vendor's Replace key form. Its confirmation shows there. */
type SaveSource = 'judge' | JudgeVendorId;
/** The last successful save. */
type SavedNotice = { source: SaveSource; title: string; detail: string };
/** A stored key's "Make active" click: opens the model form on that vendor. `click` tells repeated clicks apart. */
type ActivateRequest = { vendor: JudgeVendorId; click: number };
type SavedMessage = Pick<SavedNotice, 'title' | 'detail'>;

/** The confirmation for a model save. It never says the provider accepted the key: a save whose key check was inconclusive also succeeds. */
function judgeSavedMessage({ provider, model, apiKey }: SetJudgeConfigRequest): SavedMessage {
  return {
    title: apiKey === undefined ? 'Judge model saved' : `${providerLabel(provider)} key saved`,
    detail: `The active judge is now ${model} (${providerLabel(provider)}).`,
  };
}

function keyReplacedMessage(vendor: JudgeVendorId): SavedMessage {
  return { title: `${VENDOR_LABELS[vendor]} key replaced`, detail: 'The new key is stored. The active judge is not changed.' };
}

function saveFailedTitle(label: string, sentKey: boolean): string {
  return sentKey ? `Saving the ${label} key failed` : 'Saving the judge model failed';
}

function savingText(label: string, sentKey: boolean): string {
  return sentKey ? `Checking the key with ${label} and saving it. This can take about 10 seconds.` : 'Saving the judge model.';
}

/** The outcome of a save, beside its button: in progress, failed and why, or saved. */
function SaveStatus({ pending, failure, saved }: {
  pending: string | null;
  failure: { title: string; message: string } | null;
  saved: SavedMessage | null;
}) {
  return (
    <>
      <div role="status">
        {pending && <span className="text-xs text-secondary">{pending}</span>}
        {!pending && saved && <IssueCallout severity="healthy" title={saved.title}>{saved.detail}</IssueCallout>}
      </div>
      {!pending && failure && (
        <div role="alert">
          <IssueCallout severity="critical" title={failure.title}>{failure.message}</IssueCallout>
        </div>
      )}
    </>
  );
}

/** A judge change that reloads the judge view when it settles. */
function useJudgeMutation<T>(path: string, method: 'PUT' | 'DELETE', failureMessage: string, { onStart, onSaved }: {
  onStart: () => void;
  onSaved?: (body: T) => void;
}) {
  return useApiMutation<T>({
    request: (body) => ({ path, method, body, failureMessage }),
    networkMessage: ERR_NETWORK,
    readResponse: () => undefined,
    onStart,
    onSuccess: (_data, body) => { onSaved?.(body); },
    invalidates: [JUDGE_QUERY_KEY],
  });
}

/** The change that left the org with no judge, until one is chosen again. */
function JudgingStopped({ event: { action, vendor, actor, changedAt } }: { event: JudgeEvent }) {
  return (
    <IssueCallout severity="warning" title="Judging is stopped">
      {actorLabel(actor, SOMEONE)} {action === 'key_removed' ? `removed the ${VENDOR_LABELS[vendor]} key` : 'cleared the active judge'} on {format(new Date(changedAt), 'PP')}. New turns are not judged until an owner chooses a judge.
    </IssueCallout>
  );
}

/** The active selection, what stopped judging, or a note that no judge is configured. */
function ActiveJudge({ active, stoppedBy }: { active: JudgeConfigView['active']; stoppedBy: JudgeEvent | undefined }) {
  if (stoppedBy) return <JudgingStopped event={stoppedBy} />;
  if (!active) {
    return <div className="card mb-4 text-secondary text-xs">No active judge is set for this organization.</div>;
  }
  return (
    <div className="card mb-4">
      <FieldList>
        <FieldRow label="Active provider">{VENDOR_LABELS[active.vendor]}</FieldRow>
        <FieldRow label="Active model" mono>{active.model}</FieldRow>
      </FieldList>
      {!batchesOnStoredKey(active.model) && (
        <div className="mt-2" role="note">
          <IssueCallout severity="warning" title={UNSCHEDULED_TITLE}>
            {unscheduledNotice(providerOfVendor(active.vendor))}
          </IssueCallout>
        </div>
      )}
    </div>
  );
}

/** One stored key row: vendor label, masked preview, updated date, and, for an owner, remove / replace buttons. */
function StoredKeyRow({ keyRecord, isActive, canEdit, saved, onActivate, onReplace, onStart }: {
  keyRecord: JudgeKeyRecord;
  isActive: boolean;
  canEdit: boolean;
  onActivate: (vendor: JudgeVendorId) => void;
  saved: SavedMessage | null;
  onReplace: (vendor: JudgeVendorId) => void;
  onStart: () => void;
}) {
  const remove = useJudgeMutation<undefined>(`${JUDGE_KEY_API_PATH}/${keyRecord.vendor}`, 'DELETE', ERR_REMOVE_FAILED, { onStart });

  function handleRemove() {
    if (!window.confirm(CONFIRM_REMOVE(keyRecord.vendor))) return;
    remove.mutate(undefined);
  }

  return (
    <div className="card mb-2">
      <FieldList>
        <FieldRow label="Provider">{VENDOR_LABELS[keyRecord.vendor]}</FieldRow>
        <FieldRow label={`${VENDOR_LABELS[keyRecord.vendor]} key`} mono>{keyRecord.keyPreview ?? NO_PREVIEW}</FieldRow>
        <FieldRow label="Stored">{format(new Date(keyRecord.updatedAt), 'PPp')}</FieldRow>
        {keyRecord.lastRejectedAt && (
          <FieldRow label="Refused by provider">{format(new Date(keyRecord.lastRejectedAt), 'PPp')}; replace the key</FieldRow>
        )}
      </FieldList>
      {canEdit && <div className="mt-2 flex gap-1">
        {!isActive && (
          <button className="btn-sm" onClick={() => onActivate(keyRecord.vendor)} disabled={remove.isPending} aria-label={`Make ${VENDOR_LABELS[keyRecord.vendor]} the active provider`}>Make active</button>
        )}
        <button className="btn-sm" onClick={() => onReplace(keyRecord.vendor)} disabled={remove.isPending}>Replace key</button>
        <button className="btn-sm" onClick={handleRemove} disabled={remove.isPending}>Remove key</button>
      </div>}
      <SaveStatus pending={null} failure={null} saved={saved} />
      {remove.error && <div className="text-xs text-critical mt-1" role="alert">{remove.error.message}</div>}
    </div>
  );
}

/** Inline form to replace one vendor's API key (the active model is not changed). */
function ReplaceKeyForm({ vendor, onClose, onStart, onSaved }: {
  vendor: JudgeVendorId;
  onClose: () => void;
  onStart: () => void;
  onSaved: (source: SaveSource, message: SavedMessage) => void;
}) {
  const save = useJudgeMutation<{ apiKey: string }>(`${JUDGE_KEY_API_PATH}/${vendor}`, 'PUT', ERR_SAVE_FAILED, {
    onStart,
    onSaved: () => {
      onSaved(vendor, keyReplacedMessage(vendor));
      onClose();
    },
  });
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
    save.mutate(parsed.data);
  }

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
          <button className="btn-sm" type="button" onClick={onClose} disabled={save.isPending}>Cancel</button>
        </div>
        {formError && <div className="text-xs text-critical mt-1" role="alert">{formError}</div>}
        <SaveStatus
          pending={save.isPending ? savingText(VENDOR_LABELS[vendor], true) : null}
          failure={!formError && save.error ? { title: saveFailedTitle(VENDOR_LABELS[vendor], true), message: save.error.message } : null}
          saved={null}
        />
      </form>
    </div>
  );
}

/**
 * All the org's stored keys, with inline replace forms. When there are none, a note says so.
 * When `replacingVendor` is set, that vendor's row shows the replace form instead.
 */
function StoredKeys({ keys, activeVendor, canEdit, replacingVendor, saved, onActivate, onReplace, onCloseReplace, onStart, onSaved }: {
  keys: JudgeKeyRecord[];
  activeVendor: JudgeVendorId | undefined;
  canEdit: boolean;
  replacingVendor: JudgeVendorId | undefined;
  onActivate: (vendor: JudgeVendorId) => void;
  onReplace: (vendor: JudgeVendorId) => void;
  onCloseReplace: () => void;
  saved: SavedNotice | null;
  onStart: () => void;
  onSaved: (source: SaveSource, message: SavedMessage) => void;
}) {
  if (keys.length === 0) {
    return <div className="card mb-4 text-secondary text-xs">No judge key is stored for this organization.</div>;
  }
  return (
    <div className="mb-4">
      {keys.map((key) =>
        replacingVendor === key.vendor
          ? <ReplaceKeyForm key={key.vendor} vendor={key.vendor} onClose={onCloseReplace} onStart={onStart} onSaved={onSaved} />
          : <StoredKeyRow key={key.vendor} keyRecord={key} isActive={activeVendor === key.vendor} canEdit={canEdit} onActivate={onActivate} saved={saved?.source === key.vendor ? saved : null} onReplace={onReplace} onStart={onStart} />,
      )}
    </div>
  );
}

/** The notice about a provider's key given the full list of stored vendors. */
function keyNotice(provider: JudgeProvider, storedVendors: JudgeVendorId[], replacingKey: boolean): string {
  const hasKey = storedVendors.includes(vendorOfProvider(provider));
  if (hasKey && replacingKey) return `${KEY_NOTICE} Saving replaces the stored ${providerLabel(provider)} key.`;
  if (hasKey) return KEY_NOTICE;
  const otherStored = storedVendors.find((v) => providerOfVendor(v) !== provider);
  if (!otherStored) return KEY_NOTICE;
  return `${KEY_NOTICE} Saving adds a ${providerLabel(provider)} key; the ${VENDOR_LABELS[otherStored]} key is not changed.`;
}

/**
 * The model form's outcome: a form error, or the state of the last save. It names what was sent,
 * not what the form shows now: the provider can be changed after a failed save.
 */
function JudgeSaveStatus({ sent, isPending, error, formError, saved }: {
  sent: SetJudgeConfigRequest | undefined;
  isPending: boolean;
  error: Error | null;
  formError: string | null;
  saved: SavedMessage | null;
}) {
  if (formError) return <div className="text-xs text-critical" role="alert">{formError}</div>;
  if (!sent) return <SaveStatus pending={null} failure={null} saved={saved} />;
  const label = providerLabel(sent.provider);
  const sentKey = sent.apiKey !== undefined;
  return (
    <SaveStatus
      pending={isPending ? savingText(label, sentKey) : null}
      failure={error && { title: saveFailedTitle(label, sentKey), message: error.message }}
      saved={saved}
    />
  );
}

/** The free-text model id, for a model the list does not offer. */
function CustomModelField({ id, provider, value, onChange, disabled }: {
  id: string;
  provider: JudgeProvider;
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}) {
  return (
    <div className="settings-form__field text-xs">
      <label htmlFor={id} className="field-label text-muted">Model id</label>
      <input
        id={id}
        className="form-input mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={MODEL_PLACEHOLDERS[provider]}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
      />
    </div>
  );
}

/**
 * Form to set the active judge model and, when the provider has no stored key, store one too.
 * Defaults to the active vendor's provider so the model list opens on the current judge's vendor,
 * or to `activating`, the stored key the user asked to make active; the form then takes focus.
 * When a key is already stored for the chosen provider, only the model is sent; use the stored
 * key card's "Replace key" button to replace the key independently of the model selection.
 */
function JudgeKeyForm({ storedVendors, activeVendor, activating, saved, onStart, onSaved }: {
  storedVendors: JudgeVendorId[];
  activeVendor: JudgeVendorId | undefined;
  activating: JudgeVendorId | undefined;
  saved: SavedMessage | null;
  onStart: () => void;
  onSaved: (source: SaveSource, message: SavedMessage) => void;
}) {
  const save = useJudgeMutation<SetJudgeConfigRequest>(JUDGE_CONFIG_API_PATH, 'PUT', ERR_SAVE_FAILED, {
    onStart,
    onSaved: (body) => onSaved('judge', judgeSavedMessage(body)),
  });
  const groups = useMemo(() => listJudgeModelGroups(), []);
  const [choice, setChoice] = useState(NO_MODEL);
  const initialVendor = activating ?? activeVendor;
  const initialProvider = initialVendor ? providerOfVendor(initialVendor) : JUDGE_PROVIDERS[0];
  const providerRef = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    if (activating) providerRef.current?.focus();
  }, [activating]);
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

  return (
    <div className="card">
      <h2 className="text-lg mb-3">Set the active provider and model</h2>
      <p className="text-xs text-secondary mb-2">Choose a provider and one of its models, then save. Every stored key is kept, so you can switch back at any time.</p>
      <form className="settings-form" onSubmit={handleSubmit} aria-label="Judge settings">
        <div className="settings-form__field text-xs">
          <label htmlFor={ids.provider} className="field-label text-muted">Provider</label>
          <select ref={providerRef} id={ids.provider} className="form-select" value={provider} onChange={(e) => handleProviderChange(e.target.value as JudgeProvider)} disabled={save.isPending}>
            {JUDGE_PROVIDERS.map((p) => <option key={p} value={p}>{providerLabel(p)}</option>)}
          </select>
        </div>
        {!showKey && (
          <div className="settings-form__field text-xs">
            <span className="field-label text-muted">{providerLabel(provider)} API key</span>
            <span>A key is stored for {providerLabel(provider)}. Choosing another model keeps it.</span>
          </div>
        )}
        {showKey && <div className="settings-form__field text-xs">
          <label htmlFor={ids.key} className="field-label text-muted">{providerLabel(provider)} API key</label>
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
          <span id={ids.priceNotice} className="text-muted">{modelPriceNotice(provider)}</span>
          <UnscheduledListNotice id={ids.batchNotice} provider={provider} shown={hasUnscheduledModel} />
        </fieldset>
        {isOther && <CustomModelField id={ids.model} provider={provider} value={customModel} onChange={setCustomModel} disabled={save.isPending} />}
        <div>
          <button className="btn-sm" type="submit" disabled={save.isPending}>Save as active judge</button>
        </div>
        <JudgeSaveStatus sent={save.variables} isPending={save.isPending} error={save.error} formError={formError} saved={saved} />
      </form>
    </div>
  );
}

/** The loaded page. Keyed by org, so a confirmation or an open form never carries over to another org. Read-only unless `canEdit`. */
function JudgeSettings({ view, canEdit }: { view: JudgeConfigView; canEdit: boolean }) {
  const history = useApiQuery<unknown, JudgeHistoryView>(JUDGE_HISTORY_QUERY_KEY, () => JUDGE_HISTORY_API_PATH, {
    select: (raw) => JudgeHistoryViewSchema.parse(raw),
  });
  const events = useMemo(() => history.data && judgeEvents(history.data.changes), [history.data]);
  const [replacingVendor, setReplacingVendor] = useState<JudgeVendorId | undefined>(undefined);
  const [saved, setSaved] = useState<SavedNotice | null>(null);
  const [activating, setActivating] = useState<ActivateRequest | null>(null);
  const activeVendor = view.active?.vendor;
  const storedVendors = view.keys.map((k) => k.vendor);
  const clearSaved = () => setSaved(null);
  const showSaved = (source: SaveSource, message: SavedMessage) => setSaved({ source, ...message });
  const activate = (vendor: JudgeVendorId) => {
    clearSaved();
    setActivating((last) => ({ vendor, click: (last?.click ?? 0) + 1 }));
  };

  return (
    <>
      <ActiveJudge active={view.active} stoppedBy={judgingStoppedBy(view.active, events ?? [])} />
      <StoredKeys
        keys={view.keys}
        activeVendor={activeVendor}
        canEdit={canEdit}
        replacingVendor={replacingVendor}
        onActivate={activate}
        onReplace={setReplacingVendor}
        onCloseReplace={() => setReplacingVendor(undefined)}
        saved={saved}
        onStart={clearSaved}
        onSaved={showSaved}
      />
      {!canEdit && <p className="text-xs text-muted">{NOT_AN_OWNER}</p>}
      {canEdit && <JudgeKeyForm
        key={`${storedVendors.join(',')}:${activating?.click ?? 0}`}
        storedVendors={storedVendors}
        activeVendor={activeVendor}
        activating={activating?.vendor}
        saved={saved?.source === 'judge' ? saved : null}
        onStart={clearSaved}
        onSaved={showSaved}
      />}
      <JudgeChanges
        events={events}
        isTruncated={history.data?.changes.length === JUDGE_HISTORY_LIMIT}
        isError={history.isError}
        onRetry={() => void history.refetch()}
      />
    </>
  );
}

export function JudgeSettingsPage() {
  const { session } = useAuth();
  const orgId = useOrgOptional()?.activeOrgId ?? null;
  const { data, isLoading, error } = useApiQuery<unknown, JudgeConfigView>(JUDGE_QUERY_KEY, () => JUDGE_CONFIG_API_PATH, {
    select: (raw) => JudgeConfigViewSchema.parse(raw),
  });

  return (
    <PageShell isLoading={isLoading} error={error} skeletonHeight={SKELETON_HEIGHT_MD}>
      <DetailPageHeader title="Judge Model" />
      {data && <JudgeSettings key={orgId} view={data} canEdit={session?.role === 'owner'} />}
    </PageShell>
  );
}
