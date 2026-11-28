import type postgres from 'postgres';
import type { Sql } from '../db/sql.js';
import {
  MAX_PREFERENCES_BYTES,
  MAX_SETTING_VALUE_BYTES,
  STORED_SETTING_KEYS,
  storedSettingValue,
} from './validate.js';

/** Largest legacy string-encoded row the reader parses; a larger one reads as `{}`. */
const MAX_STRING_ROW_BYTES = MAX_PREFERENCES_BYTES + STORED_SETTING_KEYS.length * MAX_SETTING_VALUE_BYTES;

function isDict(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The one reader of `user_settings.settings`. Only the setting keys and `preferences` are loaded, each only when its
 * `jsonb` text is within `MAX_SETTING_VALUE_BYTES` (`MAX_PREFERENCES_BYTES` for `preferences`), and a value that
 * breaks its rule is dropped (`storedSettingValue`), so what a read loads and returns is bounded whatever the row holds
 * (deliberate change 38). `__proto__`, `constructor` and `prototype` are never setting keys. A non-object value, or a
 * string that does not JSON-parse to a plain object, becomes `{}`.
 * Pass a transaction handle as `sql` to read inside it (with `lock` for `FOR UPDATE`).
 */
export async function loadStoredSettings(
  sql: Sql | postgres.TransactionSql,
  userId: string,
  opts: { lock?: boolean } = {},
): Promise<Record<string, unknown>> {
  const rows = await sql`
    SELECT CASE jsonb_typeof(settings)
      WHEN 'object' THEN (
        SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
        FROM jsonb_each(settings) AS e
        WHERE (e.key = ANY(${STORED_SETTING_KEYS as string[]}::text[])
               AND octet_length(e.value::text) <= ${MAX_SETTING_VALUE_BYTES})
           OR (e.key = 'preferences' AND octet_length(e.value::text) <= ${MAX_PREFERENCES_BYTES}))
      WHEN 'string' THEN CASE WHEN octet_length(settings #>> '{}') <= ${MAX_STRING_ROW_BYTES} THEN settings END
    END AS settings
    FROM user_settings WHERE user_id = ${userId}
    ${opts.lock ? sql`FOR UPDATE` : sql``}`;
  let stored: unknown = rows[0]?.settings;
  if (typeof stored === 'string') {
    try {
      stored = JSON.parse(stored);
    } catch {
      return {};
    }
  }
  if (!isDict(stored)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(stored)) {
    const kept = storedSettingValue(k, v);
    if (kept !== undefined) out[k] = kept;
  }
  return out;
}
