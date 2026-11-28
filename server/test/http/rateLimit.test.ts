import { beforeEach, describe, expect, it } from 'vitest';
import { requireUser } from '../../src/auth/currentUser.js';
import { loadConfig, type Config } from '../../src/config.js';
import { hitRateLimit, rateLimitSubject, userRateLimit } from '../../src/http/rateLimit.js';
import { body } from '../../src/http/validate.js';
import { z } from 'zod';
import { client, testApp } from '../helpers/client.js';
import { resetDb, testSql, USER_A_ID } from '../helpers/db.js';

const sql = testSql();
beforeEach(() => resetDb(sql));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const USER = { id: USER_A_ID, email: 'a@x.dev', display_name: null };

describe('rate limit config (ports test_rate_limit_config.py)', () => {
  it('RATE_LIMIT_REPLIES_PER_DAY defaults to 60', () => {
    expect(loadConfig({}).rateLimits.reply).toBe(60);
  });
  it('RATE_LIMIT_PERSONA_DM_PER_DAY defaults to 60', () => {
    expect(loadConfig({}).rateLimits.persona_dm).toBe(60);
  });
  it('generation_limit_per_day was removed', () => {
    const cfg = loadConfig({}) as unknown as Record<string, unknown>;
    expect('generationLimitPerDay' in cfg).toBe(false);
    expect('generation_limit_per_day' in (cfg.rateLimits as object)).toBe(false);
  });
});

describe('hitRateLimit', () => {
  it('20 concurrent hits on one key count exactly 1..20', async () => {
    const counts = await Promise.all(Array.from({ length: 20 }, () => hitRateLimit(sql, 'k', 60)));
    expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('window is fixed from the first hit and resets after expiry', async () => {
    expect(await hitRateLimit(sql, 'w', 1)).toBe(1);
    await sleep(600);
    expect(await hitRateLimit(sql, 'w', 1)).toBe(2); // a later hit does not extend the window
    await sleep(600); // 1.2s since the first hit
    expect(await hitRateLimit(sql, 'w', 1)).toBe(1);
  });
});

function limitedApp(config: Partial<Config>) {
  const app = testApp({ user: USER, config });
  app.post('/_limited', requireUser, userRateLimit('feed_generation'), (c) => c.json({ ok: true }));
  return app;
}

describe('userRateLimit', () => {
  it('429 "Rate limit exceeded: 20 feed_generation per 24h. Try again later." on the 21st', async () => {
    const c = client(limitedApp({ authProvider: 'basic' }));
    for (let i = 0; i < 20; i++) expect((await c.post('/_limited')).status).toBe(200);
    const r = await c.post('/_limited');
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ detail: 'Rate limit exceeded: 20 feed_generation per 24h. Try again later.' });
    const [row] = await sql`SELECT count FROM rate_limits WHERE key = ${`ratelimit:feed_generation:${USER_A_ID}`}`;
    expect(row.count).toBe(21); // keeps counting while blocked
  });

  it('is skipped under AUTH_PROVIDER=none', async () => {
    const c = client(limitedApp({ authProvider: 'none' }));
    for (let i = 0; i < 25; i++) expect((await c.post('/_limited')).status).toBe(200);
    expect(await sql`SELECT 1 FROM rate_limits`).toHaveLength(0);
  });
});

describe('rateLimitSubject', () => {
  it.each([
    ['9.9.9.9', '9.9.9.9'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:0:0:0:ffff', '2001:db8:1:2::/64'],
    ['2001:db8::', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::ffff:9.9.9.9', '9.9.9.9'],
    ['::FFFF:9.9.9.9', '9.9.9.9'],
    ['::ffff:909:909', '9.9.9.9'],
    ['0:0:0:0:0:ffff:0909:0909', '9.9.9.9'],
    ['2001:db8:1:2:3:4:9.9.9.9', '2001:db8:1:2::/64'],
    ['unknown', 'unknown'],
  ])('%s -> %s', (ip, subject) => {
    expect(rateLimitSubject(ip)).toBe(subject);
  });
});

describe('ipRateLimit', () => {
  // 172.18.0.5 stands in for the web nginx on the compose network: a private address, trusted by default.
  const NGINX = '172.18.0.5';
  const login = (c: ReturnType<typeof client>, ip: string, peer = NGINX) =>
    c.post('/auth/login', { email: 'nobody@x.dev', password: 'pw' }, { headers: { 'x-real-ip': ip }, peer });

  it('keys on trimmed X-Real-IP from a trusted proxy; login 6th attempt in 900s is 429', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    for (let i = 0; i < 5; i++) expect((await login(c, ' 9.9.9.9 ')).status).toBe(401);
    const r = await login(c, '9.9.9.9');
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ detail: 'Too many login attempts. Try again later.' });
    expect((await login(c, '8.8.8.8')).status).toBe(401); // another IP is unaffected
    const [row] = await sql`SELECT count FROM rate_limits WHERE key = 'ratelimit:login:ip:9.9.9.9'`;
    expect(row.count).toBe(6);
  });

  it('IPv6 clients share one counter per /64: rotating the low 64 bits still hits 429 on the 6th login', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    for (let i = 1; i <= 5; i++) expect((await login(c, `2001:db8:1:2:${i}:${i}:${i}:${i}`)).status).toBe(401);
    const r = await login(c, '2001:db8:1:2:ffff:ffff:ffff:fffe');
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ detail: 'Too many login attempts. Try again later.' });
    expect((await login(c, '2001:db8:1:3::1')).status).toBe(401); // the neighbouring /64 is another client
    const rows = await sql`SELECT key, count FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%' ORDER BY key`;
    expect(rows.map((r) => [r.key, r.count])).toEqual([
      ['ratelimit:login:ip:2001:db8:1:2::/64', 6],
      ['ratelimit:login:ip:2001:db8:1:3::/64', 1],
    ]);
  });

  it('an IPv6 socket peer (no proxy) is keyed on its /64 too', async () => {
    const c = client(testApp({ config: { authProvider: 'basic', trustedProxies: [] } }));
    for (let i = 1; i <= 5; i++) expect((await login(c, '9.9.9.9', `2001:db8:5:6::${i}`)).status).toBe(401);
    expect((await login(c, '9.9.9.9', '2001:db8:5:6::99')).status).toBe(429);
  });

  it('registration keys IPv6 clients on their /64: the 4th from one /64 in an hour is 429', async () => {
    const c = client(testApp({ config: { authProvider: 'basic', allowRegistration: true } }));
    const reg = (i: number) =>
      c.post('/auth/register', { email: `r${i}@x.dev`, password: 'correct horse battery' }, { headers: { 'x-real-ip': `2001:db8:7:8::${i}` }, peer: NGINX });
    for (let i = 1; i <= 3; i++) expect((await reg(i)).status).toBe(201);
    const r = await reg(4);
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ detail: 'Too many register attempts. Try again later.' });
  });

  it('an IPv4-mapped X-Real-IP shares the plain IPv4 counter, in dotted or hex form', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    await login(c, '9.9.9.9');
    await login(c, '::ffff:9.9.9.9');
    await login(c, '::ffff:909:909');
    const rows = await sql`SELECT key, count FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%'`;
    expect(rows.map((r) => [r.key, r.count])).toEqual([['ratelimit:login:ip:9.9.9.9', 3]]);
  });

  it('ignores X-Real-IP from an untrusted peer: rotating it still hits 429 on the 6th attempt', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    for (let i = 0; i < 5; i++) expect((await login(c, `9.9.9.${i}`, '203.0.113.7')).status).toBe(401);
    expect((await login(c, '9.9.9.99', '203.0.113.7')).status).toBe(429);
    const rows = await sql`SELECT key, count FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%'`;
    expect(rows.map((r) => [r.key, r.count])).toEqual([['ratelimit:login:ip:203.0.113.7', 6]]);
  });

  it('TRUSTED_PROXIES decides which peers may set the client IP', async () => {
    const c = client(testApp({ config: { authProvider: 'basic', trustedProxies: ['203.0.113.0/24'] } }));
    await login(c, '9.9.9.1', '203.0.113.7'); // listed: header used
    await login(c, '9.9.9.2', NGINX); // a private address no longer trusted once the list is set
    const keys = (await sql`SELECT key FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%' ORDER BY key`).map((r) => r.key);
    expect(keys).toEqual([`ratelimit:login:ip:${NGINX}`, 'ratelimit:login:ip:9.9.9.1']);
  });

  it('an empty TRUSTED_PROXIES list (none) always uses the peer', async () => {
    const c = client(testApp({ config: { authProvider: 'basic', trustedProxies: [] } }));
    await login(c, '9.9.9.1', '127.0.0.1');
    const [row] = await sql`SELECT key FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%'`;
    expect(row.key).toBe('ratelimit:login:ip:127.0.0.1');
  });

  it('reads an IPv4-mapped IPv6 peer as IPv4, in the trust check and the key', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    await login(c, '9.9.9.1', '::ffff:172.18.0.5'); // trusted as 172.18.0.5
    await login(c, '9.9.9.2', '::ffff:203.0.113.7'); // untrusted: keyed on the plain IPv4 peer
    const keys = (await sql`SELECT key FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%' ORDER BY key`).map((r) => r.key);
    expect(keys).toEqual(['ratelimit:login:ip:203.0.113.7', 'ratelimit:login:ip:9.9.9.1']);
  });

  it('a trusted proxy header that is not an IP address is ignored for the peer', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    await login(c, 'not-an-ip', NGINX);
    const [row] = await sql`SELECT key FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%'`;
    expect(row.key).toBe(`ratelimit:login:ip:${NGINX}`);
  });

  it('a trusted proxy without X-Real-IP is keyed on its own address', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    await c.post('/auth/login', { email: 'n@x.dev', password: 'pw' }, { peer: NGINX });
    const [row] = await sql`SELECT key FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%'`;
    expect(row.key).toBe(`ratelimit:login:ip:${NGINX}`);
  });

  it('falls back to "unknown" without a socket, even with X-Real-IP (no peer to trust)', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    await c.post('/auth/login', { email: 'n@x.dev', password: 'pw' });
    await c.post('/auth/login', { email: 'n@x.dev', password: 'pw' }, { headers: { 'x-real-ip': '9.9.9.9' } });
    const rows = await sql`SELECT key, count FROM rate_limits WHERE key LIKE 'ratelimit:login:ip:%'`;
    expect(rows.map((r) => [r.key, r.count])).toEqual([['ratelimit:login:ip:unknown', 2]]);
  });

  it('is active under AUTH_PROVIDER=none (on a route using it)', async () => {
    const { ipRateLimit } = await import('../../src/http/rateLimit.js');
    const app = testApp({ config: { authProvider: 'none' } });
    app.post('/_ip', ipRateLimit('login', 1, 60), (c) => c.json({ ok: true }));
    const c = client(app);
    expect((await c.post('/_ip')).status).toBe(200);
    expect((await c.post('/_ip')).status).toBe(429);
  });

  it('a 422-invalid request still consumes a slot (rate limit runs before validation)', async () => {
    const c = client(testApp({ config: { authProvider: 'basic' } }));
    for (let i = 0; i < 3; i++) {
      const r = await c.post('/auth/register', { email: 'x@y.dev' }, { headers: { 'x-real-ip': '7.7.7.7' }, peer: NGINX });
      expect(r.status).toBe(422);
    }
    const r = await c.post('/auth/register', { email: 'x@y.dev', password: 'correct horse battery' }, { headers: { 'x-real-ip': '7.7.7.7' }, peer: NGINX });
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual({ detail: 'Too many register attempts. Try again later.' });
  });

  it('user limit also runs before validators', async () => {
    const app = testApp({ user: USER, config: { authProvider: 'basic', rateLimits: { ...loadConfig({}).rateLimits, feed_generation: 1 } } });
    app.post('/_v', requireUser, userRateLimit('feed_generation'), body(z.object({ a: z.string() })), (c) => c.json({ ok: true }));
    const c = client(app);
    expect((await c.post('/_v', {})).status).toBe(422);
    expect((await c.post('/_v', { a: 'x' })).status).toBe(429);
  });
});
