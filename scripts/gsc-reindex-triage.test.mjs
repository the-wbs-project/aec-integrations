// AECI-1941, AECI-2636: --from-db reads the worklist from production Postgres as the
// readonly role, needs --allow-production, and stops when the database it reached is
// not live. A throwaway embedded Postgres (apps/api's devDependency) stands in for
// production, so nothing reaches PlanetScale, Cloudflare or Google.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'gsc-reindex-triage.mjs');
const apiRequire = createRequire(join(HERE, '..', 'apps', 'api', 'package.json'));
const pg = apiRequire('pg');
const PASSWORD = 'triage-s3cret';

let server;
let serverDir;
let url;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function sql(text, values) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(text, values);
  } finally {
    await client.end();
  }
}

before(async () => {
  const { default: EmbeddedPostgres } = await import(apiRequire.resolve('embedded-postgres'));
  const port = await freePort();
  serverDir = mkdtempSync(join(process.env.AECI_PG_TEST_TMPDIR || tmpdir(), 'gsc-triage-pg-'));
  server = new EmbeddedPostgres({
    databaseDir: join(serverDir, 'data'),
    port,
    user: 'postgres',
    password: PASSWORD,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
    onError: () => {},
  });
  await server.initialise();
  await server.start();
  url = `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres`;
  await sql(`CREATE TABLE job_runs (id serial PRIMARY KEY, started_at text NOT NULL)`);
  await sql(`CREATE TABLE gsc_recrawl_queue (
    id integer PRIMARY KEY, url text NOT NULL, priority integer NOT NULL, reason text NOT NULL,
    source text NOT NULL, queued_at text NOT NULL, last_changed_at text,
    last_crawl_at text, inspect_reason text)`);
});

after(async () => {
  try {
    await server?.stop();
  } finally {
    if (serverDir) rmSync(serverDir, { recursive: true, force: true });
  }
});

let dir;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gsc-triage-test-'));
  await sql('DELETE FROM job_runs');
  await sql('DELETE FROM gsc_recrawl_queue');
});

function run(env, extraArgs = ['--allow-production'], flag = '--from-db') {
  const childEnv = { ...process.env };
  for (const k of ['AECI_PG_URL_PRODUCTION_READONLY', 'AECI_ADMIN_TOKEN', 'AECI_ADMIN_COOKIE']) {
    delete childEnv[k];
  }
  Object.assign(childEnv, { GSC_TRIAGE_DIR: join(dir, 'triage'), ...env });
  const res = spawnSync(
    process.execPath,
    [SCRIPT, flag, ...extraArgs, '--out', join(dir, 'r.json')],
    { env: childEnv, encoding: 'utf8' },
  );
  rmSync(dir, { recursive: true, force: true });
  return res;
}

test('reads the worklist from the database the readonly env var names', async () => {
  await sql('INSERT INTO job_runs (started_at) VALUES ($1)', [new Date().toISOString()]);
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: url });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Worklist: 0 rows/);
  assert.doesNotMatch(`${res.stdout}${res.stderr}`, new RegExp(PASSWORD));
});

test('refuses to read production without --allow-production', () => {
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: url }, []);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--allow-production/);
});

test('--from-d1 is still accepted as the old name', async () => {
  await sql('INSERT INTO job_runs (started_at) VALUES ($1)', [new Date().toISOString()]);
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: url }, ['--allow-production'], '--from-d1');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Worklist: 0 rows/);
});

test('--priority narrows the read to one tier', async () => {
  await sql('INSERT INTO job_runs (started_at) VALUES ($1)', [new Date().toISOString()]);
  await sql(
    `INSERT INTO gsc_recrawl_queue (id, url, priority, reason, source, queued_at)
     VALUES (1, 'https://x.test/a', 1, 'r', 's', '2026-12-01T00:00:00.000Z'),
            (2, 'https://x.test/b', 2, 'r', 's', '2026-12-01T00:00:00.000Z'),
            (3, 'https://x.test/c', 2, 'r', 's', '2026-12-02T00:00:00.000Z')`,
  );
  // --limit 0 inspects nothing, so no Search Console key is needed.
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: url }, [
    '--allow-production',
    '--priority',
    '2',
    '--limit',
    '0',
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Worklist: 2 rows\. Inspecting 0\./);
});

test('a database with no recent job_runs row stops the run before the queue read', async () => {
  const stale = new Date(Date.now() - 46 * 24 * 3600e3).toISOString();
  await sql('INSERT INTO job_runs (started_at) VALUES ($1)', [stale]);
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: url });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /does not reach the live production database/);
});

test('a database with no job_runs rows at all stops the run', () => {
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: url });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /newest job_runs row is missing/);
});

test('an unset connection string names the env var', () => {
  const res = run({});
  assert.equal(res.status, 1);
  assert.match(res.stderr, /AECI_PG_URL_PRODUCTION_READONLY/);
});

test('a failed login is reported without the password', () => {
  const bad = url.replace(PASSWORD, 'wrong-Pa55word');
  const res = run({ AECI_PG_URL_PRODUCTION_READONLY: bad });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--from-db read failed/);
  assert.doesNotMatch(res.stderr, /wrong-Pa55word/);
});
