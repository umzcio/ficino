// Per-key value rules for the settings row (security review, deliberate change 38). PUT /settings checks every value
// it stores against them, and the reader drops a stored value that breaks them, so the row has a fixed upper bound
// however it was written and every read of it costs the same.
import { pyLen } from '../shared/pystr.js';
import { buildDefaults } from './schema.js';

export class SettingValueError extends Error {}

/** Longest model name, API key, profile field and avatar URL, in code points. */
export const MAX_MODEL_CHARS = 200;
export const MAX_API_KEY_CHARS = 512;
export const MAX_PROFILE_CHARS = 100;
export const MAX_URL_CHARS = 2048;

/** Most members `personas_enabled` holds, and the persona key shape (`skeptic`, `gradstudent`, ...). */
export const MAX_PERSONA_FLAGS = 64;
const PERSONA_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The post types `post_type_weights` can weigh. */
export const POST_TYPES: readonly string[] = ['post', 'thread', 'quote', 'reply', 'figure'];

/** Bytes of one stored value as `jsonb` text that the reader loads at most; `preferences` (worker-written) gets more. */
export const MAX_SETTING_VALUE_BYTES = 8192;
export const MAX_PREFERENCES_BYTES = 262_144;

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

type Spec =
  | { kind: 'enum'; values: readonly string[] }
  | { kind: 'text'; max: number }
  | { kind: 'bool' }
  | { kind: 'number' }
  | { kind: 'flags' }
  | { kind: 'weights' };

const enumOf = (...values: string[]): Spec => ({ kind: 'enum', values });
const text = (max: number): Spec => ({ kind: 'text', max });
const MODEL = text(MAX_MODEL_CHARS);
const API_KEY = text(MAX_API_KEY_CHARS);
const BOOL: Spec = { kind: 'bool' };
const NUMBER: Spec = { kind: 'number' };

/** The rule for every key of the defaults (a test checks they cover the defaults exactly and that each passes). */
export const SETTING_SPECS: Readonly<Record<string, Spec>> = {
  llm_provider: enumOf('ollama', 'api'),
  embed_provider: enumOf('ollama', 'voyage', 'openai'),
  vision_provider: enumOf('ollama', 'api'),
  claude_model: MODEL,
  ollama_llm_model: MODEL,
  ollama_embed_model: MODEL,
  ollama_vision_model: MODEL,
  voyage_embed_model: MODEL,
  anthropic_api_key: API_KEY,
  openai_api_key: API_KEY,
  voyage_api_key: API_KEY,
  cohere_api_key: API_KEY,
  rerank_provider: enumOf('none', 'local', 'voyage', 'cohere'),
  rerank_local_model: MODEL,
  rerank_voyage_model: MODEL,
  rerank_cohere_model: MODEL,
  context_provider: enumOf('none', 'ollama', 'anthropic'),
  context_anthropic_model: MODEL,
  context_ollama_model: MODEL,
  figure_detect_provider: enumOf('none', 'ollama', 'anthropic'),
  figure_detect_ollama_model: MODEL,
  figure_detect_anthropic_model: MODEL,
  openai_embed_model: MODEL,
  personas_enabled: { kind: 'flags' },
  persona_temperature: NUMBER,
  posts_per_generation: NUMBER,
  post_type_weights: { kind: 'weights' },
  auto_generate_on_upload: BOOL,
  extraction_mode: enumOf('auto', 'pymupdf', 'vision'),
  chunk_max_tokens: NUMBER,
  user_display_name: text(MAX_PROFILE_CHARS),
  user_handle: text(MAX_PROFILE_CHARS),
  user_avatar_url: text(MAX_URL_CHARS),
  show_extraction_badge: BOOL,
  theme: enumOf('dark', 'light'),
  font_size: enumOf('small', 'normal', 'large'),
  post_spacing: enumOf('compact', 'comfortable'),
};

/** The keys a stored row may hold: every default key plus the worker's `preferences`. */
export const STORED_SETTING_KEYS: readonly string[] = Object.keys(buildDefaults({}));

function isDict(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isWeight = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

function message(key: string, spec: Spec): string {
  switch (spec.kind) {
    case 'enum':
      return `${key} must be one of: ${spec.values.join(', ')}`;
    case 'text':
      return `${key} must be a single-line string of at most ${spec.max} characters`;
    case 'bool':
      return `${key} must be true or false`;
    case 'number':
      return `${key} must be a number`;
    case 'flags':
      return `${key} must be an object of at most ${MAX_PERSONA_FLAGS} persona keys, each true or false`;
    case 'weights':
      return `${key} must be an object mapping ${POST_TYPES.join(', ')} to numbers between 0 and 1`;
  }
}

function scalarOk(spec: Spec, v: unknown): boolean {
  switch (spec.kind) {
    case 'enum':
      return typeof v === 'string' && spec.values.includes(v);
    case 'text':
      return typeof v === 'string' && pyLen(v) <= spec.max && !CONTROL_RE.test(v);
    case 'bool':
      return typeof v === 'boolean';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    default:
      return false;
  }
}

function specOf(key: string): Spec | undefined {
  return Object.hasOwn(SETTING_SPECS, key) ? SETTING_SPECS[key] : undefined;
}

/**
 * The value PUT /settings stores for `key` (a default key other than the numeric ones, which keep their own coercion
 * and messages), or `SettingValueError` naming the rule. An object key takes only well-formed members, so the merge
 * with the stored object stays within the same rule (`checkMergedSetting`).
 */
export function checkSettingValue(key: string, value: unknown): unknown {
  const spec = specOf(key);
  if (!spec) throw new SettingValueError(`${key} is not a setting`);
  if (spec.kind === 'flags') {
    const ok =
      isDict(value) &&
      Object.keys(value).length <= MAX_PERSONA_FLAGS &&
      Object.entries(value).every(([k, v]) => PERSONA_KEY_RE.test(k) && typeof v === 'boolean');
    if (!ok) throw new SettingValueError(message(key, spec));
    return { ...value };
  }
  if (spec.kind === 'weights') {
    const ok = isDict(value) && Object.entries(value).every(([k, v]) => POST_TYPES.includes(k) && isWeight(v));
    if (!ok) throw new SettingValueError(message(key, spec));
    return { ...value };
  }
  if (!scalarOk(spec, value)) throw new SettingValueError(message(key, spec));
  return value;
}

/** The object a PUT would store after merging with the stored one; `personas_enabled` keeps its member limit. */
export function checkMergedSetting(key: string, merged: unknown): void {
  const spec = specOf(key);
  if (spec?.kind === 'flags' && isDict(merged) && Object.keys(merged).length > MAX_PERSONA_FLAGS) {
    throw new SettingValueError(message(key, spec));
  }
}

/**
 * A stored value as the reader keeps it, or undefined to drop it (the default then applies). Scalars must follow
 * their rule (a stored number need only be finite: the numeric keys' ranges are applied where they are used, as
 * before); object keys keep their well-formed members, at most `MAX_PERSONA_FLAGS` of them; `preferences` must be an
 * object within `MAX_PREFERENCES_BYTES`. Any other key is dropped.
 */
export function storedSettingValue(key: string, value: unknown): unknown {
  if (key === 'preferences') {
    return isDict(value) && Buffer.byteLength(JSON.stringify(value)) <= MAX_PREFERENCES_BYTES ? value : undefined;
  }
  const spec = specOf(key);
  if (!spec) return undefined;
  if (spec.kind === 'flags' || spec.kind === 'weights') {
    if (!isDict(value)) return undefined;
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value)) {
      if (n >= (spec.kind === 'flags' ? MAX_PERSONA_FLAGS : POST_TYPES.length)) break;
      const ok = spec.kind === 'flags' ? PERSONA_KEY_RE.test(k) && typeof v === 'boolean' : POST_TYPES.includes(k) && isWeight(v);
      if (ok) {
        out[k] = v;
        n++;
      }
    }
    return out;
  }
  return scalarOk(spec, value) ? value : undefined;
}
