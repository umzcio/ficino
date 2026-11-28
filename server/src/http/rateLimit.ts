import { BlockList, isIP } from 'node:net';
import type { Context, MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { AppEnv } from '../app.js';
import type { Config } from '../config.js';
import type { Sql } from '../db/sql.js';
import { HttpError } from './errors.js';

const USER_WINDOW_SEC = 86400;

/**
 * Fixed-window counter: one statement, so concurrent hits can't lose increments. The window starts at
 * the first hit and is not extended by later ones. Returns the count after this hit.
 */
export async function hitRateLimit(sql: Sql, key: string, windowSec: number): Promise<number> {
  const [row] = await sql`
    INSERT INTO rate_limits AS r (key, count, window_ends_at)
    VALUES (${key}, 1, now() + make_interval(secs => ${windowSec}))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN r.window_ends_at <= now() THEN 1 ELSE r.count + 1 END,
      window_ends_at = CASE WHEN r.window_ends_at <= now() THEN now() + make_interval(secs => ${windowSec}) ELSE r.window_ends_at END
    RETURNING count`;
  return Number(row.count);
}

/** `::ffff:a.b.c.d` (an IPv4 peer on a dual-stack socket) as `a.b.c.d`; anything else unchanged. */
function unmapIpv4(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? m[1]! : ip;
}

/** The eight 16-bit groups of an IPv6 address (a zone id is dropped), or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  const pct = ip.indexOf('%');
  let s = pct >= 0 ? ip.slice(0, pct) : ip;
  if (isIP(s) !== 6) return null;
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s); // an embedded IPv4 tail is the last two groups
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = `${s.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const gap = s.indexOf('::');
  const part = (t: string) => (t ? t.split(':') : []);
  let groups: string[];
  if (gap < 0) groups = part(s);
  else {
    const head = part(s.slice(0, gap));
    const tail = part(s.slice(gap + 2));
    groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  }
  return groups.map((g) => parseInt(g, 16));
}

/**
 * Who a per-client limit counts: an IPv4 address as it is, an IPv6 address as its /64 (`2001:db8:1:2::/64`), since
 * one subscriber is normally given at least a /64 and can send from any address in it. An IPv4-mapped IPv6 address
 * (dotted or hex) is its IPv4 address. Anything else (`unknown`) is returned unchanged.
 */
export function rateLimitSubject(ip: string): string {
  if (isIP(ip) === 4) return ip;
  const g = ipv6Groups(ip);
  if (!g) return ip;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff].join('.');
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}

const trustLists = new WeakMap<string[], BlockList>();

/** The BlockList for one config's `trustedProxies` (`address/prefix` entries, validated by loadConfig). */
function trustList(cidrs: string[]): BlockList {
  let list = trustLists.get(cidrs);
  if (!list) {
    list = new BlockList();
    for (const cidr of cidrs) {
      const slash = cidr.lastIndexOf('/');
      const address = cidr.slice(0, slash);
      list.addSubnet(address, Number(cidr.slice(slash + 1)), isIP(address) === 6 ? 'ipv6' : 'ipv4');
    }
    trustLists.set(cidrs, list);
  }
  return list;
}

/**
 * The client's address: the socket peer, or the X-Real-IP it sends when the peer is in TRUSTED_PROXIES (the web
 * nginx sets it to $remote_addr) and the header is an IP address. Null without a socket (app.request in tests),
 * whatever the headers say. Never X-Forwarded-For.
 */
export function clientIp(c: Context<AppEnv>): string | null {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    return null; // no socket (app.request in tests)
  }
  if (!peer) return null;
  peer = unmapIpv4(peer);
  const family = isIP(peer);
  if (family === 0 || !trustList(c.var.deps.config.trustedProxies).check(peer, family === 6 ? 'ipv6' : 'ipv4')) return peer;
  const real = unmapIpv4(c.req.header('x-real-ip')?.trim() ?? '');
  return isIP(real) ? real : peer;
}

/**
 * Spends one unit of a user's daily budget (`ratelimit:<prefix>:<user id>`, the bucket every route charges) and says
 * whether the user was still within it. Always true, and nothing is counted, under AUTH_PROVIDER=none. For work a
 * user starts outside a request, such as the worker's generation after an upload.
 */
export async function spendUserBudget(
  sql: Sql,
  config: Pick<Config, 'authProvider' | 'rateLimits'>,
  userId: string,
  prefix: keyof Config['rateLimits'],
): Promise<boolean> {
  if (config.authProvider === 'none') return true;
  const count = await hitRateLimit(sql, `ratelimit:${prefix}:${userId}`, USER_WINDOW_SEC);
  return count <= config.rateLimits[prefix];
}

/** Imperative per-user charge. No-op under AUTH_PROVIDER=none. Needs c.var.user. */
export async function chargeUserRateLimit(c: Context<AppEnv>, prefix: keyof Config['rateLimits']): Promise<void> {
  const { sql, config, logger } = c.var.deps;
  const userId = c.var.user.id;
  if (await spendUserBudget(sql, config, userId, prefix)) return;
  const max = config.rateLimits[prefix];
  logger.warn({ user_id: userId, action: prefix, limit: max }, 'rate_limit_exceeded');
  throw new HttpError(429, `Rate limit exceeded: ${max} ${prefix} per ${Math.floor(USER_WINDOW_SEC / 3600)}h. Try again later.`);
}

/** Compose after requireUser and BEFORE validators. */
export function userRateLimit(prefix: keyof Config['rateLimits']): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await chargeUserRateLimit(c, prefix);
    await next();
  };
}

/**
 * Always active. Compose BEFORE validators so an invalid request still uses up a slot. Counts per client: an IPv4
 * address, or an IPv6 /64 (see rateLimitSubject).
 */
export function ipRateLimit(prefix: 'login' | 'register', max: number, windowSec: number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { sql, logger } = c.var.deps;
    const ip = clientIp(c) ?? 'unknown';
    const subject = rateLimitSubject(ip);
    const count = await hitRateLimit(sql, `ratelimit:${prefix}:ip:${subject}`, windowSec);
    if (count > max) {
      logger.warn({ ip, subject, action: prefix, limit: max }, 'ip_rate_limit_exceeded');
      throw new HttpError(429, `Too many ${prefix} attempts. Try again later.`);
    }
    await next();
  };
}
