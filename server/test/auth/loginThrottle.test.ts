import { beforeEach, describe, expect, it } from 'vitest';
import { ACCOUNT_LOGIN_MAX_FAILURES, ACCOUNT_LOGIN_WINDOW_SEC } from '../../src/auth/loginThrottle.js';
import { client, testApp } from '../helpers/client.js';
import { resetDb, testSql } from '../helpers/db.js';

const sql = testSql();
beforeEach(() => resetDb(sql));

const PW = 'correct horse battery';
// python3 -c "import bcrypt;print(bcrypt.hashpw(b'correct horse battery', bcrypt.gensalt(12)).decode())"
const HASH = '$2b$12$bU7Om8eA7GCA7gahHt.7PenRP9ed4V0N2FT2CTugrxk7QfBfA1NTi';
const NGINX = '172.18.0.5'; // a trusted proxy (private address)
const LOCKED = { detail: 'Too many login attempts. Try again later.' };

const app = () => client(testApp({ config: { authProvider: 'basic' } }), { csrf: false });
// Each n is its own client: a distinct IPv6 /64, so the per-client limit (5 per 15 min) never applies.
const login = (c: ReturnType<typeof app>, n: number, email: string, password: string) =>
  c.post('/auth/login', { email, password }, { headers: { 'x-real-ip': `2001:db8:${n.toString(16)}::1` }, peer: NGINX });

async function seed() {
  await sql`INSERT INTO users (email, password_hash) VALUES ('l@x.dev', ${HASH})`;
}
const accountRows = () => sql`SELECT key, count, window_ends_at FROM rate_limits WHERE key LIKE 'ratelimit:login:account:%'`;

// Each login runs bcrypt (cost 12); a test makes up to two dozen.
describe('per-account failed-login limit', { timeout: 30_000 }, () => {
  it('the defaults are 10 failures per 15 minutes', () => {
    expect(ACCOUNT_LOGIN_MAX_FAILURES).toBe(10);
    expect(ACCOUNT_LOGIN_WINDOW_SEC).toBe(900);
  });

  it('failures from many clients lock the account: the 11th attempt is 429, even with the right password', async () => {
    await seed();
    const c = app();
    for (let i = 1; i <= 10; i++) expect((await login(c, i, 'l@x.dev', `wrong guess ${i}`)).status).toBe(401);
    const r = await login(c, 11, 'l@x.dev', PW);
    expect(r.status).toBe(429);
    expect(await r.json()).toEqual(LOCKED);
    expect(r.headers.getSetCookie().some((l) => l.startsWith('ficino_session='))).toBe(false);
    expect((await login(c, 12, 'other@x.dev', 'nope')).status).toBe(401); // another account is unaffected
  });

  it('an unknown email is counted and refused exactly like a real one (no account enumeration)', async () => {
    await seed();
    const c = app();
    const statuses = async (email: string, base: number) => {
      const out: number[] = [];
      for (let i = 0; i < 12; i++) {
        const r = await login(c, base + i, email, 'wrong wrong wrong');
        out.push(r.status);
      }
      return out;
    };
    const real = await statuses('l@x.dev', 0x100);
    const unknown = await statuses('ghost@x.dev', 0x200);
    expect(unknown).toEqual(real);
    expect(real).toEqual([...Array(10).fill(401), 429, 429]);
  });

  it('keys on the trimmed, lower-cased email and never stores the email itself', async () => {
    await seed();
    const c = app();
    for (let i = 1; i <= 5; i++) await login(c, i, 'L@X.dev', 'wrong');
    for (let i = 6; i <= 10; i++) await login(c, i, ' l@x.DEV ', 'wrong');
    expect((await login(c, 11, 'l@x.dev', PW)).status).toBe(429);
    const rows = await accountRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.key).toMatch(/^ratelimit:login:account:[0-9a-f]{64}$/);
    expect(rows[0]!.key).not.toContain('x.dev');
  });

  it('the lock is bounded: attempts while locked do not extend it, and it lifts when the window ends', async () => {
    await seed();
    const c = app();
    for (let i = 1; i <= 10; i++) await login(c, i, 'l@x.dev', 'wrong');
    const [before] = await accountRows();
    const ends = new Date(before!.window_ends_at).getTime();
    expect(ends - Date.now()).toBeLessThanOrEqual(ACCOUNT_LOGIN_WINDOW_SEC * 1000);
    for (let i = 11; i <= 20; i++) expect((await login(c, i, 'l@x.dev', 'wrong')).status).toBe(429);
    const [during] = await accountRows();
    expect(new Date(during!.window_ends_at).getTime()).toBe(ends);

    await sql`UPDATE rate_limits SET window_ends_at = now() - interval '1 second' WHERE key LIKE 'ratelimit:login:account:%'`;
    const r = await login(c, 21, 'l@x.dev', PW);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'logged_in', user_id: expect.any(String) });
  });

  it('a fresh window after the reset allows 10 more failures, not more', async () => {
    await seed();
    const c = app();
    for (let i = 1; i <= 11; i++) await login(c, i, 'l@x.dev', 'wrong');
    await sql`UPDATE rate_limits SET window_ends_at = now() - interval '1 second' WHERE key LIKE 'ratelimit:login:account:%'`;
    const out: number[] = [];
    for (let i = 12; i <= 22; i++) out.push((await login(c, i, 'l@x.dev', 'wrong')).status);
    expect(out).toEqual([...Array(10).fill(401), 429]);
  });

  it('successful logins do not use up the budget', async () => {
    await seed();
    const c = app();
    for (let i = 1; i <= 9; i++) expect((await login(c, i, 'l@x.dev', 'wrong')).status).toBe(401);
    for (let i = 10; i <= 12; i++) expect((await login(c, i, 'l@x.dev', PW)).status).toBe(200);
    const [row] = await accountRows();
    expect(row!.count).toBe(9);
    expect((await login(c, 13, 'l@x.dev', 'wrong')).status).toBe(401); // the 10th failure
    expect((await login(c, 14, 'l@x.dev', 'wrong')).status).toBe(429);
  });

  it('concurrent guesses cannot overshoot the limit', async () => {
    await seed();
    const c = app();
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => login(c, i + 1, 'l@x.dev', `guess ${i}`)));
    const statuses = res.map((r) => r.status).sort();
    expect(statuses).toEqual([...Array(10).fill(401), ...Array(10).fill(429)]);
  });

  it('a client that signed in to the account before can still sign in while it is locked', async () => {
    await seed();
    const c = app();
    const home = (password: string) =>
      c.post('/auth/login', { email: 'l@x.dev', password }, { headers: { 'x-real-ip': '2001:db8:aaaa:1::5' }, peer: NGINX });
    expect((await home(PW)).status).toBe(200);
    for (let i = 1; i <= 10; i++) await login(c, i, 'l@x.dev', 'wrong');
    expect((await login(c, 11, 'l@x.dev', PW)).status).toBe(429); // a new client is locked out

    // Same /64, another address: still the known client.
    const r = await c.post('/auth/login', { email: 'l@x.dev', password: PW }, { headers: { 'x-real-ip': '2001:db8:aaaa:1::77' }, peer: NGINX });
    expect(r.status).toBe(200);
    // Its wrong guesses are still only bounded by the per-client limit, and are still counted.
    expect((await home('wrong')).status).toBe(401);
    expect((await login(c, 12, 'l@x.dev', PW)).status).toBe(429);
  });

  it('a known client is per account: it does not bypass the lock on another account', async () => {
    await seed();
    await sql`INSERT INTO users (email, password_hash) VALUES ('m@x.dev', ${HASH})`;
    const c = app();
    const home = (email: string) =>
      c.post('/auth/login', { email, password: PW }, { headers: { 'x-real-ip': '2001:db8:aaaa:1::5' }, peer: NGINX });
    expect((await home('l@x.dev')).status).toBe(200);
    for (let i = 1; i <= 10; i++) await login(c, i, 'm@x.dev', 'wrong');
    expect((await home('m@x.dev')).status).toBe(429);
  });

  it('runs after validation: a malformed body does not count against the account', async () => {
    await seed();
    const c = app();
    for (let i = 1; i <= 12; i++) {
      const r = await c.post('/auth/login', { email: 'l@x.dev' }, { headers: { 'x-real-ip': `2001:db8:${i}::1` }, peer: NGINX });
      expect(r.status).toBe(422);
    }
    expect(await accountRows()).toHaveLength(0);
    expect((await login(c, 13, 'l@x.dev', PW)).status).toBe(200);
  });
});
