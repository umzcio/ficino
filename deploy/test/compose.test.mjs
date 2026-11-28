// Invariants of the tracked, generic docker-compose.yml (no published ports, kept names, pg18).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { REPO, composeConfig } from './helpers.mjs';

const base = () => composeConfig(['docker-compose.yml']);
const volumePairs = (s) =>
  (s.volumes ?? []).map((v) => `${v.source}:${v.target}`).sort();

test('base compose has the four services under their kept names', async () => {
  const c = await base();
  assert.deepEqual(Object.keys(c.services).sort(), ['api', 'postgres', 'web', 'worker']);
  assert.equal(c.services.postgres.container_name, 'ficino-postgres');
  assert.equal(c.services.api.container_name, 'ficino-api');
  assert.equal(c.services.worker.container_name, 'ficino-worker');
  assert.equal(c.services.web.container_name, 'ficino-web');
  assert.equal(c.networks['ficino-network'].name, 'ficino-network');
  assert.equal(c.name, 'ficino');
});

test('no service publishes a port', async () => {
  const c = await base();
  for (const [n, s] of Object.entries(c.services)) assert.equal(s.ports, undefined, n);
});

test('postgres is pgvector pg18 with the volume on /var/lib/postgresql', async () => {
  const pg = (await base()).services.postgres;
  assert.equal(pg.image, 'pgvector/pgvector:pg18');
  assert.equal(pg.volumes.length, 1);
  assert.equal(pg.volumes[0].type, 'volume');
  assert.equal(pg.volumes[0].source, 'pgdata');
  assert.equal(pg.volumes[0].target, '/var/lib/postgresql');
  assert.ok(pg.healthcheck.test.join(' ').includes('pg_isready'));
  for (const v of pg.volumes) assert.doesNotMatch(String(v.source), /\.sql$/);
  assert.equal(pg.environment.POSTGRES_PASSWORD, undefined, 'the password comes only from env_file');
});

test('api and worker share one image and the three data volumes', async () => {
  const { api, worker } = (await base()).services;
  const expected = ['figures:/app/figures', 'media:/app/media', 'uploads:/app/uploads'];
  for (const [n, s] of Object.entries({ api, worker })) {
    assert.equal(s.image, 'ficino-server:local', n);
    assert.deepEqual(volumePairs(s), expected, n);
    for (const v of s.volumes) assert.equal(v.type, 'volume', n);
  }
  assert.match(api.build.context, /\/server$/);
  assert.equal(worker.build, undefined);
  assert.equal(worker.pull_policy, 'never');
});

test('worker runs its own entry without the image healthcheck', async () => {
  const { worker } = (await base()).services;
  assert.deepEqual(worker.command, ['node', 'dist/worker/main.js']);
  assert.equal(worker.healthcheck?.disable, true);
  assert.equal(worker.stop_grace_period, '45s');
});

test('api healthcheck probes /health with a start period', async () => {
  const { api } = (await base()).services;
  assert.ok(api.healthcheck.test.join(' ').includes('http://127.0.0.1:8000/health'));
  assert.equal(api.healthcheck.start_period, '30s');
  assert.equal(api.healthcheck.interval, '10s');
  assert.equal(api.stop_grace_period, '20s');
});

test('api and worker map host.docker.internal to the host gateway', async () => {
  const { api, worker } = (await base()).services;
  for (const [n, s] of Object.entries({ api, worker })) {
    assert.ok(s.extra_hosts.includes('host.docker.internal=host-gateway'), n);
  }
});

test('web is the stock frontend build and waits for a healthy api', async () => {
  const { web } = (await base()).services;
  assert.match(web.build.context, /\/frontend$/);
  assert.equal(web.image, 'ficino-web:local');
  assert.equal(web.depends_on.api.condition, 'service_healthy');
});

test('only api and worker read the app env file; postgres reads only postgres.env', async () => {
  const s = (await base()).services;
  assert.equal(s.web.env_file, undefined);
  for (const n of ['api', 'worker']) {
    assert.equal(s[n].env_file.length, 1, n);
    assert.match(s[n].env_file[0].path, /\/\.env$/, n);
    assert.equal(s[n].env_file[0].required, false, n);
  }
  // .env holds the app's secrets (SIGNED_URL_KEY, provider keys); Postgres needs only its password.
  assert.equal(s.postgres.env_file.length, 1);
  assert.match(s.postgres.env_file[0].path, /\/postgres\.env$/);
  assert.equal(s.postgres.env_file[0].required, false);
});

test('api and worker wait for a healthy postgres', async () => {
  const { api, worker } = (await base()).services;
  assert.equal(api.depends_on.postgres.condition, 'service_healthy');
  assert.equal(worker.depends_on.postgres.condition, 'service_healthy');
});

test('every service is on the ficino network', async () => {
  const c = await base();
  for (const [n, s] of Object.entries(c.services)) assert.deepEqual(Object.keys(s.networks), ['ficino-network'], n);
});

test('every built service names its image, never a legacy name', async () => {
  const c = await base();
  for (const [n, s] of Object.entries(c.services)) {
    if (s.build) assert.match(s.image ?? '', /^ficino-(server|web):/, n);
  }
});

test('the tracked compose interpolates no required variable', () => {
  const raw = readFileSync(join(REPO, 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(raw, /\$\{[A-Z0-9_]+:\?/);
});

test('the server image healthcheck has interval and start period', () => {
  const df = readFileSync(join(REPO, 'server/Dockerfile'), 'utf8');
  assert.match(
    df,
    /HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 CMD wget -qO- http:\/\/127\.0\.0\.1:8000\/health/,
  );
});

test('both web nginx configs pass the browser Host to the api (its DNS-rebinding host check reads it)', () => {
  for (const f of ['frontend/nginx.conf', 'deploy/web/tailnet/default.conf.template']) {
    const conf = readFileSync(join(REPO, f), 'utf8');
    const api = conf.slice(conf.indexOf('location /ficino/api/'));
    assert.match(api, /^\s*proxy_set_header Host \$host;$/m, f);
  }
  // The dev server's proxy keeps the browser's Host too (changeOrigin would send the container name).
  assert.match(readFileSync(join(REPO, 'frontend/vite.config.ts'), 'utf8'), /changeOrigin: false/);
});

const SERVER_ENV_SOURCES = ['server/src/config.ts', 'server/src/settings/schema.ts', 'server/src/api/main.ts', 'server/src/logger.ts'];
const envKeys = (raw) => [...raw.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);

test('the env example names only variables the server reads, and every one it reads', () => {
  const raw = readFileSync(join(REPO, '.env.example'), 'utf8');
  const keys = envKeys(raw);
  assert.ok(keys.includes('SIGNED_URL_KEY'));
  assert.ok(!keys.includes('POSTGRES_PASSWORD'), 'the password lives in postgres.env, which only postgres reads');
  const src = SERVER_ENV_SOURCES.map((f) => readFileSync(join(REPO, f), 'utf8')).join('\n');
  for (const k of keys) {
    assert.ok(src.includes(`'${k}'`) || src.includes(`env.${k}`), `${k} is not read by the server`);
  }
  // Every setting is documented: each name the server reads (`'NAME'` literals, `env.NAME`) is in the file.
  const read = new Set([...src.matchAll(/'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'|env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1] ?? m[2]));
  for (const k of read) assert.ok(keys.includes(k), `${k} is read by the server but missing from .env.example`);
  // A commented default must not carry a trailing comment: compose would read `KEY=  # note` as `# note`.
  assert.doesNotMatch(raw, /^#?[ \t]*[A-Z][A-Z0-9_]*=[^\n]*[ \t]#/m);
  for (const k of keys) assert.doesNotMatch(k, /REDIS|CELERY|SUPABASE|RAILWAY|POOL_MIN_SIZE/);
  assert.doesNotMatch(raw, /ficino\.(app|ai)\b/);
  assert.equal(existsSync(join(REPO, '.env.secrets.example')), false);
});

// The api answers to the hostnames of CORS_ORIGINS and ALLOWED_HOSTS (its DNS-rebinding guard), so an install made
// from the unchanged example must name only loopback hosts there.
test('the env example puts only loopback names on the api Host allow-list', () => {
  const raw = readFileSync(join(REPO, '.env.example'), 'utf8');
  const active = (k) => [...raw.matchAll(new RegExp(`^${k}=(.*)$`, 'gm'))].map((m) => m[1]);
  const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
  const cors = active('CORS_ORIGINS');
  assert.equal(cors.length, 1, 'CORS_ORIGINS is set once, uncommented');
  for (const origin of cors[0].split(',').map((s) => s.trim()).filter(Boolean)) {
    assert.ok(loopback.has(new URL(origin).hostname), `${origin} is not a loopback origin`);
  }
  for (const v of active('ALLOWED_HOSTS')) assert.equal(v.trim(), '', 'ALLOWED_HOSTS stays empty in the example');
  assert.doesNotMatch(raw, /^CORS_ORIGINS=.*\.example\b/m);
});

test('the postgres env example holds only the password', () => {
  const raw = readFileSync(join(REPO, 'postgres.env.example'), 'utf8');
  assert.deepEqual(envKeys(raw), ['POSTGRES_PASSWORD']);
  assert.match(raw, /^POSTGRES_PASSWORD=$/m);
});
