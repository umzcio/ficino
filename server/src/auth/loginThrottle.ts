import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import type { Sql } from '../db/sql.js';
import { HttpError } from '../http/errors.js';
import { hitRateLimit } from '../http/rateLimit.js';

/**
 * Failed logins allowed per account per window, from all clients together. The per-client limit (5 per 15 min per
 * IPv4 address or IPv6 /64) does not bound guesses spread over many clients; this does.
 */
export const ACCOUNT_LOGIN_MAX_FAILURES = 10;
/** Fixed from the first failure and not extended by later attempts, so a lock always ends within this. */
export const ACCOUNT_LOGIN_WINDOW_SEC = 900;
/** How long a client (IPv4 address or IPv6 /64) that signed in to an account may still sign in to it while locked. */
export const KNOWN_CLIENT_TTL_SEC = 30 * 86400;

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
/** The account as the throttle sees it: trimmed and lower-cased, hashed so the table never holds an email. */
const accountId = (email: string) => hash(email.trim().toLowerCase());
const failuresKey = (account: string) => `ratelimit:login:account:${account}`;
const knownKey = (account: string, subject: string) => `ratelimit:login:known:${hash(`${account}\n${subject}`)}`;

export interface LoginAttempt {
  /** Call after the password matched: the attempt is not a failure, and the client is remembered for the account. */
  succeeded(): Promise<void>;
}

/**
 * Counts this attempt against the account before the password is checked (so concurrent guesses cannot overshoot)
 * and refuses it with the per-client 429 message once the account has more than ACCOUNT_LOGIN_MAX_FAILURES in the
 * window. Unknown emails are counted the same way, so the answer does not say whether an account exists. A client
 * that signed in to this account within KNOWN_CLIENT_TTL_SEC is still let through to the password check, so a lock
 * set off by someone else does not keep the owner out of their usual network; its own guesses stay under the
 * per-client limit. `subject` is the per-client key (rateLimitSubject).
 */
export async function beginLoginAttempt(sql: Sql, logger: Logger, email: string, subject: string): Promise<LoginAttempt> {
  const account = accountId(email);
  const key = failuresKey(account);
  const count = await hitRateLimit(sql, key, ACCOUNT_LOGIN_WINDOW_SEC);
  if (count > ACCOUNT_LOGIN_MAX_FAILURES) {
    const known =
      subject !== 'unknown' &&
      (await sql`SELECT 1 FROM rate_limits WHERE key = ${knownKey(account, subject)} AND window_ends_at > now()`).length > 0;
    if (!known) {
      logger.warn({ action: 'login', limit: ACCOUNT_LOGIN_MAX_FAILURES }, 'account_login_limit_exceeded');
      throw new HttpError(429, 'Too many login attempts. Try again later.');
    }
  }
  return {
    async succeeded() {
      await sql`
        UPDATE rate_limits SET count = count - 1
        WHERE key = ${key} AND count > 0 AND window_ends_at > now()`;
      if (subject === 'unknown') return;
      await sql`
        INSERT INTO rate_limits (key, count, window_ends_at)
        VALUES (${knownKey(account, subject)}, 1, now() + make_interval(secs => ${KNOWN_CLIENT_TTL_SEC}))
        ON CONFLICT (key) DO UPDATE SET window_ends_at = EXCLUDED.window_ends_at`;
    },
  };
}
