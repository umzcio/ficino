import { describe, expect, it } from 'vitest';
import { buildDefaults } from '../../src/settings/schema.js';
import {
  checkSettingValue,
  SETTING_SPECS,
  SettingValueError,
  storedSettingValue,
} from '../../src/settings/validate.js';

describe('settings value rules (security review)', () => {
  it('cover exactly the default keys, and every default passes its rule', () => {
    const d = buildDefaults({});
    expect(Object.keys(SETTING_SPECS).sort()).toEqual(Object.keys(d).sort());
    for (const [k, v] of Object.entries(d)) {
      if (SETTING_SPECS[k]!.kind === 'number') continue;
      expect(checkSettingValue(k, v), k).toEqual(v);
      expect(storedSettingValue(k, v), k).toEqual(v);
    }
  });

  it.each([
    ['theme', 'blue'],
    ['theme', { a: 1 }],
    ['llm_provider', ['ollama']],
    ['claude_model', 'm'.repeat(201)],
    ['claude_model', 'line\nbreak'],
    ['anthropic_api_key', 'k'.repeat(513)],
    ['user_display_name', 'n'.repeat(101)],
    ['auto_generate_on_upload', 'true'],
    ['personas_enabled', { skeptic: 'no' }],
    ['personas_enabled', { 'bad key': false }],
    ['personas_enabled', Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, true]))],
    ['personas_enabled', [true]],
    ['post_type_weights', { post: 2 }],
    ['post_type_weights', { other: 0.5 }],
    ['post_type_weights', { post: '0.5' }],
  ])('%s = %j is refused', (k, v) => {
    expect(() => checkSettingValue(k, v)).toThrow(SettingValueError);
  });

  it('accepts what the settings page sends', () => {
    expect(checkSettingValue('personas_enabled', { skeptic: false, archivist: true })).toEqual({ skeptic: false, archivist: true });
    expect(checkSettingValue('post_type_weights', { post: 0.35, figure: 0 })).toEqual({ post: 0.35, figure: 0 });
    expect(checkSettingValue('ollama_vision_model', '')).toBe('');
    expect(checkSettingValue('user_handle', '@someone_1')).toBe('@someone_1');
    expect(checkSettingValue('anthropic_api_key', '')).toBe('');
  });

  it('the reader drops ill-typed values and keeps the well-formed members of object values', () => {
    expect(storedSettingValue('theme', 'blue')).toBeUndefined();
    expect(storedSettingValue('theme', 'light')).toBe('light');
    expect(storedSettingValue('posts_per_generation', 60)).toBe(60);
    expect(storedSettingValue('posts_per_generation', '6')).toBeUndefined();
    expect(storedSettingValue('custom_key', 1)).toBeUndefined();
    expect(storedSettingValue('constructor', 'x')).toBeUndefined();
    expect(storedSettingValue('personas_enabled', { skeptic: false, x: 'y', 'bad key': true })).toEqual({ skeptic: false });
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`p${i}`, true]));
    expect(Object.keys(storedSettingValue('personas_enabled', many) as object)).toHaveLength(64);
    expect(storedSettingValue('post_type_weights', { post: 0.5, junk: 1, thread: 9 })).toEqual({ post: 0.5 });
    expect(storedSettingValue('preferences', { a: 1 })).toEqual({ a: 1 });
    expect(storedSettingValue('preferences', { a: 'x'.repeat(300_000) })).toBeUndefined();
  });
});
