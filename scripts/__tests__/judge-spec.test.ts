import { describe, it, expect } from 'vitest';

import { CliArgError } from '../cli-args.js';
import { HAIKU_MODEL, LEGACY_HAIKU_MODEL } from '../judge-criteria.js';
import { JUDGE_METHODS, JUDGE_PROMPT_VERSIONS } from 'observability-toolkit-judge-provider/evaluation-record';
import { DEFAULT_JUDGE_SPEC, JUDGE_MODEL_ENV, JUDGE_PROVIDER_ENV, resolveJudgeSpec, routedJudgeSpec } from '../judge-spec.js';

const UNPRICED_MODEL = 'no-such-model-0';
/** Priced only through the family-prefix fallback, at claude-haiku-5-5's rate. */
const FAMILY_TYPO_MODEL = `${HAIKU_MODEL}-x`;
/** An OpenAI row in MODEL_PRICING. */
const OTHER_PROVIDER_MODEL = 'gpt-5.5';
const LOCAL_MLX_MODEL = 'mlx/mlx-community/gemma-4-12B-it-qat-4bit';
/** An xAI row in MODEL_PRICING: xAI has no batch adapter yet. */
const XAI_MODEL = 'grok-4.3';

describe('resolveJudgeSpec', () => {
  it('is the default spec when nothing names a judge', () => {
    expect(resolveJudgeSpec({ cli: {}, env: {}, batch: false })).toEqual(DEFAULT_JUDGE_SPEC);
  });

  it('takes its mode from --batch', () => {
    expect(resolveJudgeSpec({ cli: {}, env: {}, batch: true }).mode).toBe('batch');
  });

  it('carries the prompt version of the method the run asks by, consolidated unless told', () => {
    expect(resolveJudgeSpec({ cli: {}, env: {}, batch: false })).toMatchObject({ method: JUDGE_METHODS.CONSOLIDATED, promptVersion: JUDGE_PROMPT_VERSIONS.consolidated });
    expect(resolveJudgeSpec({ cli: {}, env: {}, batch: false, method: JUDGE_METHODS.PER_CRITERION }))
      .toMatchObject({ method: JUDGE_METHODS.PER_CRITERION, promptVersion: JUDGE_PROMPT_VERSIONS.per_criterion });
  });

  it('prefers the flag over the environment, and the environment over the default', () => {
    const env = { [JUDGE_MODEL_ENV]: LEGACY_HAIKU_MODEL };

    expect(resolveJudgeSpec({ cli: {}, env, batch: false }).model).toBe(LEGACY_HAIKU_MODEL);
    expect(resolveJudgeSpec({ cli: { model: HAIKU_MODEL }, env, batch: false }).model).toBe(HAIKU_MODEL);
  });

  it('treats an empty variable as unset, as Doppler passes an emptied secret through', () => {
    const env = { [JUDGE_MODEL_ENV]: '', [JUDGE_PROVIDER_ENV]: '' };

    expect(resolveJudgeSpec({ cli: {}, env, batch: false })).toEqual(DEFAULT_JUDGE_SPEC);
  });

  it('refuses a provider with no adapter before anything is spent', () => {
    expect(() => resolveJudgeSpec({ cli: { provider: 'workers-ai' }, env: {}, batch: false })).toThrow(CliArgError);
    expect(() => resolveJudgeSpec({ cli: {}, env: { [JUDGE_PROVIDER_ENV]: 'google' }, batch: false })).toThrow(/not supported/);
  });

  it('refuses a model it cannot price, rather than reporting the run at $0', () => {
    expect(() => resolveJudgeSpec({ cli: { model: UNPRICED_MODEL }, env: {}, batch: false })).toThrow(CliArgError);
  });

  it('refuses a model priced only by its family, so a typo is not priced at the family rate', () => {
    expect(() => resolveJudgeSpec({ cli: { model: FAMILY_TYPO_MODEL }, env: {}, batch: false })).toThrow(/no pricing row of its own/);
  });

  it('accepts a dated snapshot whose undated family row prices it, as the catalog folded those rows', () => {
    expect(resolveJudgeSpec({ cli: { model: LEGACY_HAIKU_MODEL }, env: {}, batch: false }).model).toBe(LEGACY_HAIKU_MODEL);
  });

  it('refuses a tagged or padded id, which the lookup would match but the API would refuse', () => {
    for (const model of [`${HAIKU_MODEL}[1m]`, ` ${HAIKU_MODEL} `]) {
      expect(() => resolveJudgeSpec({ cli: { model }, env: {}, batch: false })).toThrow(/no pricing row of its own/);
    }
  });

  it('refuses a model another provider prices, which every call to this provider would fail', () => {
    expect(() => resolveJudgeSpec({ cli: { model: OTHER_PROVIDER_MODEL }, env: {}, batch: false })).toThrow(/priced for openai, not anthropic/);
  });

  it('takes a shared vendor priced for it in the catalog', () => {
    expect(resolveJudgeSpec({ cli: { provider: 'openai', model: OTHER_PROVIDER_MODEL }, env: {}, batch: false }))
      .toMatchObject({ provider: 'openai', model: OTHER_PROVIDER_MODEL, mode: 'sync' });
  });

  it('takes a local runtime model unpriced, but only under its own runtime', () => {
    expect(resolveJudgeSpec({ cli: { provider: 'mlx', model: LOCAL_MLX_MODEL }, env: {}, batch: false }).provider).toBe('mlx');
    expect(() => resolveJudgeSpec({ cli: { provider: 'ollama', model: LOCAL_MLX_MODEL }, env: {}, batch: false })).toThrow(/not a ollama model/);
  });

  it('takes --batch for a vendor the registry says batches, and refuses it for one that does not', () => {
    expect(resolveJudgeSpec({ cli: { provider: 'openai', model: OTHER_PROVIDER_MODEL }, env: {}, batch: true }).mode).toBe('batch');
    expect(resolveJudgeSpec({ cli: { provider: 'x_ai', model: XAI_MODEL }, env: {}, batch: true }).mode).toBe('batch');
    expect(() => resolveJudgeSpec({ cli: { provider: 'mlx', model: LOCAL_MLX_MODEL }, env: {}, batch: true })).toThrow(/no batch API/);
  });
});

describe('routedJudgeSpec', () => {
  it('names the route\'s provider by model prefix, batched', () => {
    expect(routedJudgeSpec(OTHER_PROVIDER_MODEL)).toMatchObject({ provider: 'openai', tier: 'specified', mode: 'batch' });
    expect(routedJudgeSpec(HAIKU_MODEL)).toMatchObject({ provider: 'anthropic', mode: 'batch' });
  });
});
