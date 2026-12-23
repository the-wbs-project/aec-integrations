/**
 * `scripts/dev-launch.sh`, the `pnpm dev:agent` launcher (AECI-2014, port locks AECI-2007). Runs
 * under `node --test` from root `pnpm test:scripts`.
 *
 * The real script runs from a copy in a temp directory, so its `cd "$(dirname "$0")/.."` lands
 * there and its log and cache paths never touch the repo. Fake `pnpm` and `lsof` binaries go first
 * on PATH. The fake `lsof` reports the ports in FAKE_BUSY as listening. The fake `pnpm dev:bound`
 * records the pair it was given, fails with wrangler's bind message for the first FAKE_FAIL_TIMES
 * calls, and then succeeds, fails another way, or hangs with a child process (FAKE_MODE). It also
 * records which port locks exist at each launch. Each run gets its own lock directory. The fake
 * `pnpm --filter @aeci/api exec ... local-pg.ts env` prints one Hyperdrive export line
 * (AECI-2631), and the fake `pnpm dev:bound` records the value it was given.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const SCRIPT = join(process.cwd(), 'scripts', 'dev-launch.sh');
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const FAKE_LSOF = `#!/usr/bin/env bash
for arg in "$@"; do
  case "$arg" in -iTCP:*) port="\${arg#-iTCP:}" ;; esac
done
for busy in \${FAKE_BUSY:-}; do
  [ "$busy" = "$port" ] && exit 0
done
exit 1
`;

const FAKE_PNPM = `#!/usr/bin/env bash
state="$FAKE_STATE"
if [ "$1" = "--filter" ] && [ "$2" = "@aeci/api" ]; then
  echo "$*" >>"$state/pg"
  [ -n "\${FAKE_PG_FAIL:-}" ] && exit 1
  echo "export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE='postgres://fake/db'"
  exit 0
fi
if [ "$1" = "--filter" ]; then
  echo build >>"$state/calls"
  exit 0
fi
echo "$CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE" >>"$state/hyperdrive"
n=$(( $(cat "$state/count" 2>/dev/null || echo 0) + 1 ))
echo "$n" >"$state/count"
echo "bound $AECI_WEB_PORT $AECI_API_PORT" >>"$state/calls"
echo "$(ls "$AECI_DEV_LOCK_DIR" | sort -n | tr '\\n' ' ')" >>"$state/locks"
readlink "$AECI_DEV_LOCK_DIR/$AECI_WEB_PORT" >>"$state/owner"
if [ "$n" -le "\${FAKE_FAIL_TIMES:-0}" ]; then
  echo "apps/api dev:preview: ✘ [ERROR] Address already in use. Please check that you are not already running a server on this address or specify a different port with --port."
  exit 1
fi
case "\${FAKE_MODE:-ok}" in
  other) echo "apps/api dev:preview: ✘ [ERROR] something else broke"; exit 7 ;;
  hang) sleep 300 & echo "$!" >"$state/grandchild"; wait ;;
  *) echo "apps/web dev:preview: Ready on http://localhost:$AECI_WEB_PORT" ;;
esac
`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dev-launch-'));
  roots.push(root);
  for (const dir of ['scripts', 'bin', 'state', 'locks']) mkdirSync(join(root, dir));
  copyFileSync(SCRIPT, join(root, 'scripts', 'dev-launch.sh'));
  writeFileSync(join(root, 'bin', 'lsof'), FAKE_LSOF);
  writeFileSync(join(root, 'bin', 'pnpm'), FAKE_PNPM);
  chmodSync(join(root, 'bin', 'lsof'), 0o755);
  chmodSync(join(root, 'bin', 'pnpm'), 0o755);
  return root;
}

function envFor(root, extra) {
  const env = {
    ...process.env,
    PATH: `${join(root, 'bin')}:${process.env.PATH}`,
    FAKE_STATE: join(root, 'state'),
    AECI_DEV_LOCK_DIR: join(root, 'locks'),
    ...extra,
  };
  for (const key of [
    'AECI_WEB_PORT',
    'AECI_API_PORT',
    'AECI_DEV_RETRIES',
    'DEV_SKIP_BUILD',
    'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE',
  ]) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

/** Seed a port lock owned by `pid`, as another launcher in `workspace` would leave it. */
function seedLock(root, port, pid, workspace = '/work/other') {
  symlinkSync(`${pid}@${workspace}`, join(root, 'locks', String(port)));
}

const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []);

function run(extra = {}, seed = () => {}, { viaSymlink = false } = {}) {
  const root = fixture();
  seed(root);
  // viaSymlink launches through a symlink to the workspace, so the launcher's logical $PWD differs
  // from its physical path, as a Conductor workspace or macOS /var -> /private/var does.
  let home = root;
  if (viaSymlink) {
    home = `${root}-link`;
    symlinkSync(root, home);
    roots.push(home);
  }
  const res = spawnSync('bash', [join(home, 'scripts', 'dev-launch.sh')], {
    env: envFor(root, extra),
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    root,
    status: res.status,
    out: `${res.stdout}${res.stderr}`,
    calls: lines(join(root, 'state', 'calls')),
    pg: lines(join(root, 'state', 'pg')),
    hyperdrive: lines(join(root, 'state', 'hyperdrive')),
    locksAtLaunch: lines(join(root, 'state', 'locks')).map((l) => l.trim()),
    locksAfter: readdirSync(join(root, 'locks')),
  };
}

/** A pid that is certainly dead: a process that has already exited. */
function deadPid() {
  return spawnSync('true').pid;
}

test('a free first pair boots once on 8790/8789', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8790 8789']);
  assert.match(r.out, /▶ dev:agent → SSR http:\/\/localhost:8790 {2}· {2}API :8789/);
  assert.doesNotMatch(r.out, /↻/);
});

test('the scan skips a busy pair', () => {
  const r = run({ FAKE_BUSY: '8789' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8792 8791']);
});

test('a lost bind race retries on the next pair without rebuilding', () => {
  const r = run({ FAKE_FAIL_TIMES: '1' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8790 8789', 'bound 8792 8791']);
  assert.match(
    r.out,
    /↻ dev:agent — Address already in use on SSR :8790 \/ API :8789 during boot; retrying from the next pair \(attempt 2\/3\)/,
  );
  assert.match(r.out, /▶ dev:agent → SSR http:\/\/localhost:8792 .*\(attempt 2\/3\)/);
});

test('the retry re-scans and skips a pair that became busy', () => {
  const r = run({ FAKE_FAIL_TIMES: '1', FAKE_BUSY: '8792' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8790 8789', 'bound 8794 8793']);
});

test('it gives up after AECI_DEV_RETRIES attempts', () => {
  const r = run({ FAKE_FAIL_TIMES: '99', AECI_DEV_RETRIES: '2' });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ['build', 'bound 8790 8789', 'bound 8792 8791']);
  assert.match(
    r.out,
    /✘ dev:agent — Address already in use on SSR :8792 \/ API :8791; gave up after 2 attempt\(s\)/,
  );
});

test('the default bound is three attempts', () => {
  const r = run({ FAKE_FAIL_TIMES: '99' });
  assert.equal(r.status, 1);
  assert.equal(r.calls.filter((c) => c.startsWith('bound')).length, 3);
});

test('a pinned pair never retries', () => {
  const r = run({ FAKE_FAIL_TIMES: '1', AECI_WEB_PORT: '8900', AECI_API_PORT: '8899' });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, ['build', 'bound 8900 8899']);
  assert.match(r.out, /pinned port is taken/);
});

test('a failure that is not a bind error exits with its own code and no retry', () => {
  const r = run({ FAKE_MODE: 'other' });
  assert.equal(r.status, 7);
  assert.deepEqual(r.calls, ['build', 'bound 8790 8789']);
  assert.doesNotMatch(r.out, /↻/);
});

test('the launcher exports the local Postgres env before the stack boots (AECI-2631)', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.deepEqual(r.pg, ['--filter @aeci/api exec tsx scripts/local-pg.ts env']);
  assert.deepEqual(r.hyperdrive, ['postgres://fake/db']);
});

test('a local Postgres that will not start stops the launch before the build', () => {
  const r = run({ FAKE_PG_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, []);
  assert.match(r.out, /could not start the local Postgres server/);
});

test('DEV_SKIP_BUILD skips the rebuild', () => {
  const r = run({ DEV_SKIP_BUILD: '1' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['bound 8790 8789']);
});

// AECI-2007: a free port is not a claimed one. Each launcher claims its pair with a lock first.

test('the launcher holds its pair while the stack runs and releases it on exit', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.deepEqual(r.locksAtLaunch, ['8789 8790']);
  assert.deepEqual(r.locksAfter, []);
});

test('a lock names the owning launcher and its workspace', () => {
  const r = run();
  assert.equal(r.status, 0);
  const [owner] = lines(join(r.root, 'state', 'owner'));
  assert.match(owner, /^\d+@/);
  assert.equal(owner.slice(owner.indexOf('@') + 1), realpathSync(r.root));
});

test('a lock names the physical workspace path when launched through a symlink', () => {
  const r = run({}, () => {}, { viaSymlink: true });
  assert.equal(r.status, 0);
  const [owner] = lines(join(r.root, 'state', 'owner'));
  assert.equal(owner.slice(owner.indexOf('@') + 1), realpathSync(r.root));
  assert.doesNotMatch(owner, /-link$/);
});

test('the scan skips a pair another live launcher has claimed, though nothing listens yet', () => {
  const r = run({}, (root) => seedLock(root, 8790, process.pid));
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8792 8791']);
  assert.match(
    r.out,
    /· dev:agent — SSR :8790 \/ API :8789 is claimed by another dev:agent \(pid \d+, \/work\/other\); trying the next pair\./,
  );
  // The other launcher's claim is left alone.
  assert.deepEqual(r.locksAfter, ['8790']);
  assert.equal(readlinkSync(join(r.root, 'locks', '8790')), `${process.pid}@/work/other`);
});

test('a claim on the API port alone also skips the pair, and gives back the SSR port', () => {
  const r = run({}, (root) => seedLock(root, 8789, process.pid));
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8792 8791']);
  assert.deepEqual(r.locksAtLaunch, ['8789 8791 8792']);
  assert.deepEqual(r.locksAfter, ['8789']);
});

test('a claim whose launcher is dead is taken over', () => {
  const r = run({}, (root) => {
    seedLock(root, 8790, deadPid());
    seedLock(root, 8789, deadPid());
  });
  assert.equal(r.status, 0);
  assert.deepEqual(r.calls, ['build', 'bound 8790 8789']);
  assert.deepEqual(r.locksAtLaunch, ['8789 8790']);
  assert.deepEqual(r.locksAfter, []);
  assert.doesNotMatch(r.out, /claimed by another/);
});

test('a lost bind race gives back the old pair before it claims the next', () => {
  const r = run({ FAKE_FAIL_TIMES: '1' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.locksAtLaunch, ['8789 8790', '8791 8792']);
  assert.deepEqual(r.locksAfter, []);
});

test('a pinned pair another live launcher holds fails loudly before the build', () => {
  const r = run({ AECI_WEB_PORT: '8900', AECI_API_PORT: '8899' }, (root) =>
    seedLock(root, 8900, process.pid, '/work/sibling'),
  );
  assert.equal(r.status, 1);
  assert.deepEqual(r.calls, []);
  assert.match(
    r.out,
    /✘ dev:agent — pinned pair SSR :8900 \/ API :8899 is claimed by another dev:agent \(pid \d+, \/work\/sibling\)/,
  );
  assert.deepEqual(r.locksAfter, ['8900']);
});

test('a pinned pair takes the lock too', () => {
  const r = run({ AECI_WEB_PORT: '8900', AECI_API_PORT: '8899' });
  assert.equal(r.status, 0);
  assert.deepEqual(r.locksAtLaunch, ['8899 8900']);
  assert.deepEqual(r.locksAfter, []);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} to the launcher stops the whole stack`, async () => {
    const root = fixture();
    const child = spawn('bash', [join(root, 'scripts', 'dev-launch.sh')], {
      env: envFor(root, { FAKE_MODE: 'hang', DEV_SKIP_BUILD: '1' }),
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    const pidFile = join(root, 'state', 'grandchild');
    assert.ok(
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== ''),
      'stack never started',
    );
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(alive(grandchild));

    child.kill(signal);
    assert.equal(await exited, 130);
    assert.ok(
      await until(() => !alive(grandchild)),
      'a process the stack started outlived the launcher',
    );
    assert.deepEqual(readdirSync(join(root, 'locks')), [], 'the launcher kept its port claim');
  });
}

test('two launchers started together never get the same pair', async () => {
  const shared = mkdtempSync(join(tmpdir(), 'dev-launch-locks-'));
  roots.push(shared);
  const launchers = [];
  for (let i = 0; i < 4; i++) {
    const root = fixture();
    const child = spawn('bash', [join(root, 'scripts', 'dev-launch.sh')], {
      env: envFor(root, { FAKE_MODE: 'hang', DEV_SKIP_BUILD: '1', AECI_DEV_LOCK_DIR: shared }),
      stdio: 'ignore',
    });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    launchers.push({ root, child, exited });
  }
  const pidFile = (root) => join(root, 'state', 'grandchild');
  const started = (root) => existsSync(pidFile(root)) && readFileSync(pidFile(root), 'utf8').trim();
  try {
    assert.ok(await until(() => launchers.every((l) => started(l.root))), 'a stack never started');
    const pairs = launchers.map((l) => lines(join(l.root, 'state', 'calls'))[0]);
    assert.equal(new Set(pairs).size, launchers.length, `shared a pair: ${pairs.join(', ')}`);
  } finally {
    for (const l of launchers) l.child.kill('SIGTERM');
    await Promise.all(launchers.map((l) => l.exited));
  }
  assert.ok(await until(() => readdirSync(shared).length === 0), 'a claim outlived its launcher');
});
