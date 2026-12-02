/**
 * `observability/posthog/apply.sh --verify`, run by the scheduled `posthog-config-verify`
 * workflow (AECI-1958). Runs under `node --test` from root `pnpm test:scripts`.
 *
 * The check must never write to PostHog, and it must go red when the live project lacks
 * something committed. A fake `curl` goes first on PATH. It logs every request's method
 * and path, answers each GET from FAKE_LIVE (a JSON map of path prefix to body), and
 * answers 200 with `{}` to anything else, so a write that slipped through would show in
 * the log rather than fail quietly.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const APPLY = join(process.cwd(), 'observability', 'posthog', 'apply.sh');
const DIR = join(process.cwd(), 'observability', 'posthog');
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const FAKE_CURL = `#!/usr/bin/env bash
out="" method="GET" url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift; out="$1" ;;
    -X) shift; method="$1" ;;
    -w|-H|--max-time|--data-binary) shift ;;
    http*) url="$1" ;;
  esac
  shift
done
path="\${url#https://us.posthog.com}"
echo "$method \${path%%\\?*}" >>"$FAKE_LOG"
body='{}'
if [ "$method" = "GET" ]; then
  body=$(node -e '
    const live = JSON.parse(process.env.FAKE_LIVE || "{}");
    const p = process.argv[1];
    const hit = Object.keys(live).filter((k) => p.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    process.stdout.write(JSON.stringify(hit ? live[hit] : { results: [] }));
  ' "$path")
fi
printf '%s' "$body" >"$out"
printf '200'
`;

function run(args, env = {}, script = APPLY) {
  const root = mkdtempSync(join(tmpdir(), 'posthog-verify-'));
  roots.push(root);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'curl'), FAKE_CURL);
  chmodSync(join(root, 'bin', 'curl'), 0o755);
  const log = join(root, 'requests.log');
  writeFileSync(log, '');
  const res = spawnSync('bash', [typeof script === 'function' ? script(root) : script, ...args], {
    env: {
      ...process.env,
      PATH: `${join(root, 'bin')}:${process.env.PATH}`,
      FAKE_LOG: log,
      POSTHOG_PERSONAL_API_KEY: 'phx_test',
      POSTHOG_CLI_API_KEY: '',
      ...env,
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
  const requests = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  return { status: res.status, out: `${res.stdout}${res.stderr}`, requests };
}

const committed = JSON.parse(readFileSync(join(DIR, 'alerts.json'), 'utf8')).alerts;

test('--verify against an empty project reports every committed object MISSING and never writes', () => {
  const r = run(['--verify', '--only', 'prod']);
  assert.equal(r.status, 1, r.out);
  assert.ok(r.requests.length > 0, 'it made no requests');
  assert.deepEqual(
    r.requests.filter((line) => !line.startsWith('GET ')),
    [],
    'a --verify run sent a write',
  );
  assert.match(r.out, /RESULT: \d+ failure\(s\)/);
  for (const alert of committed) {
    assert.ok(
      r.out.includes(`alert '${alert.name}'`) || r.out.includes(alert.name),
      `${alert.key} was not reported`,
    );
  }
  assert.match(r.out, /MISSING on the live project/);
});

test('--verify with no key exits 2 and says which secret the scheduled check reads', () => {
  const r = run(['--verify'], { POSTHOG_PERSONAL_API_KEY: '', POSTHOG_CLI_API_KEY: '' });
  assert.equal(r.status, 2);
  assert.deepEqual(r.requests, []);
  assert.match(r.out, /POSTHOG_CONFIG_VERIFY_KEY/);
});

test('--dry-run makes no request at all', () => {
  const r = run(['--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.requests, []);
});

/** A copy of apply.sh that tries one write as soon as it starts, before any MODE branch. */
function withStrayWrite(root) {
  const dir = join(root, 'posthog');
  mkdirSync(dir);
  for (const f of ['project-config.json', 'insights.json', 'alerts.json']) {
    copyFileSync(join(DIR, f), join(dir, f));
  }
  const marker = 'echo "AECi PostHog observability applier — mode: ${MODE}"';
  const src = readFileSync(APPLY, 'utf8');
  assert.ok(src.includes(marker), 'the injection point moved');
  writeFileSync(
    join(dir, 'apply.sh'),
    src.replace(
      marker,
      `${marker}\nstray="$(api POST "/api/projects/1/stray/")"; echo "stray write status: $stray"`,
    ),
  );
  return join(dir, 'apply.sh');
}

test('--verify refuses a write even from a code path that forgot to check the mode', () => {
  const r = run(['--verify', '--only', 'prod'], {}, withStrayWrite);
  assert.match(r.out, /stray write status: RO!/);
  assert.deepEqual(
    r.requests.filter((line) => !line.startsWith('GET ')),
    [],
  );
});

test('apply mode still writes, so the guard is not a blanket block', () => {
  const r = run(['--only', 'prod'], {}, withStrayWrite);
  assert.match(r.out, /stray write status: 200/);
  assert.ok(r.requests.includes('POST /api/projects/1/stray/'));
});
