/**
 * local-pg.ts: the shared local Postgres server and the per-workspace database
 * (AECI-2631, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
 *
 * ONE SERVER PER MACHINE, ONE DATABASE PER WORKSPACE (ADR 0065 §7.1 item 4).
 *
 *   - The server is the `embedded-postgres` binary from this workspace's node_modules,
 *     started on demand with `pg_ctl`, so it outlives the command that started it. Its
 *     data directory is under the user's cache, never in a repo:
 *     `~/Library/Caches/aeci/local-pg/<major>/` on macOS, `$XDG_CACHE_HOME/aeci/local-pg/
 *     <major>/` (default `~/.cache/...`) elsewhere. `AECI_LOCAL_PG_HOME` moves it.
 *   - It listens on 127.0.0.1 only, on `AECI_LOCAL_PG_PORT` (default 54320), or on a free
 *     port when that one is taken by something else. `server.json` in the data home records
 *     the port, so every workspace finds the same server.
 *   - Each workspace gets its own database, named from the workspace's real path:
 *     `aeci_<folder>_<hash>`, for example `aeci_lahore_3f2a9c1d`. Two workspaces never
 *     share one, so they boot side by side with no clash. The database comment holds the
 *     workspace path, so `prune` can drop the databases of deleted workspaces.
 *
 * AN EXTERNAL SERVER WINS. When `AECI_PG_URL_LOCAL_MIGRATOR` is already set (CI's
 * `.github/actions/local-postgres` sets it), nothing here starts a server or picks a
 * name: the env vars pass through unchanged.
 *
 * The connection strings name a throwaway local server with a fixed local password. They
 * are not secrets. Node tooling only, never imported by Worker code.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { arch, homedir, platform } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import pg from 'pg';

import { createDatabaseOptions, INITDB_FLAGS } from '../../src/db/pg-locale';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The repo root of this workspace: `apps/api/scripts/lib` is four levels down. */
export const REPO_ROOT = realpathSync(resolve(HERE, '..', '..', '..', '..'));

export const LOCAL_PG_USER = 'postgres';
/** A fixed password for a server that listens on 127.0.0.1 only. Not a secret. */
export const LOCAL_PG_PASSWORD = 'aeci-local';
export const DEFAULT_LOCAL_PG_PORT = 54320;

/** The API Worker's Hyperdrive binding name (`apps/api/wrangler.jsonc`). */
export const HYPERDRIVE_BINDING = 'HYPERDRIVE';
export const HYPERDRIVE_LOCAL_ENV = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${HYPERDRIVE_BINDING}`;

/** The env vars a local run needs: the three script roles and wrangler's Hyperdrive string. */
export const LOCAL_PG_ENV_VARS = [
  'AECI_PG_URL_LOCAL_MIGRATOR',
  'AECI_PG_URL_LOCAL_APP',
  'AECI_PG_URL_LOCAL_READONLY',
  HYPERDRIVE_LOCAL_ENV,
] as const;

type Env = Readonly<Record<string, string | undefined>>;

/** The Postgres major version `embedded-postgres` ships, from its package version. */
export function embeddedPgMajor(): string {
  const require = createRequire(import.meta.url);
  const pkgPath = join(dirname(require.resolve('embedded-postgres')), '..', 'package.json');
  const version = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version: string }).version;
  return version.split('.')[0]!;
}

/** Where the shared server keeps its data, log and state, per major version. */
export function localPgHome(env: Env = process.env, major = embeddedPgMajor()): string {
  if (env.AECI_LOCAL_PG_HOME) return join(resolve(env.AECI_LOCAL_PG_HOME), major);
  const cache =
    platform() === 'darwin'
      ? join(homedir(), 'Library', 'Caches')
      : env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cache, 'aeci', 'local-pg', major);
}

/** The workspace's database: `aeci_<folder>_<8 hex of the path's sha256>`, 63 bytes max. */
export function workspaceDatabaseName(workspacePath: string = REPO_ROOT): string {
  const real = existsSync(workspacePath) ? realpathSync(workspacePath) : resolve(workspacePath);
  const hash = createHash('sha256').update(real).digest('hex').slice(0, 8);
  const folder =
    basename(real)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'workspace';
  return `aeci_${folder}_${hash}`;
}

export function localPgUrl(port: number, database: string): string {
  return `postgres://${LOCAL_PG_USER}:${LOCAL_PG_PASSWORD}@127.0.0.1:${port}/${database}`;
}

/** The env var map for one connection string: every role and Hyperdrive share it locally. */
export function localPgEnvFor(url: string): Record<(typeof LOCAL_PG_ENV_VARS)[number], string> {
  return {
    AECI_PG_URL_LOCAL_MIGRATOR: url,
    AECI_PG_URL_LOCAL_APP: url,
    AECI_PG_URL_LOCAL_READONLY: url,
    [HYPERDRIVE_LOCAL_ENV]: url,
  } as Record<(typeof LOCAL_PG_ENV_VARS)[number], string>;
}

interface ServerState {
  port: number;
  dataDir: string;
  startedAt: string;
}

interface Paths {
  home: string;
  dataDir: string;
  state: string;
  log: string;
  lock: string;
}

function paths(env: Env = process.env): Paths {
  const home = localPgHome(env);
  return {
    home,
    dataDir: join(home, 'data'),
    state: join(home, 'server.json'),
    log: join(home, 'server.log'),
    lock: join(home, 'start.lock'),
  };
}

function readState(p: Paths): ServerState | null {
  try {
    return JSON.parse(readFileSync(p.state, 'utf8')) as ServerState;
  } catch {
    return null;
  }
}

/** True when a Postgres server answers `SELECT 1` on `port` with the local credentials. */
export async function serverAnswers(port: number, timeoutMs = 2000): Promise<boolean> {
  const client = new pg.Client({
    connectionString: localPgUrl(port, 'postgres'),
    connectionTimeoutMillis: timeoutMs,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const srv = createServer();
    srv.once('error', () => resolvePort(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolvePort(true)));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

/** The `pg_ctl` of this workspace's `embedded-postgres` platform package, symlinks hydrated. */
async function pgCtlBinary(): Promise<string> {
  const require = createRequire(import.meta.url);
  const fromEmbedded = createRequire(require.resolve('embedded-postgres'));
  const pkg = `@embedded-postgres/${platform()}-${arch()}`;
  let entry: string;
  try {
    entry = fromEmbedded.resolve(pkg);
  } catch {
    throw new Error(`No ${pkg} binaries. Run pnpm install in this workspace.`);
  }
  const root = resolve(dirname(entry), '..');
  // The package's dylib symlinks come from its postinstall, which pnpm may skip.
  const hydrate = join(root, 'scripts', 'hydrate-symlinks.js');
  if (existsSync(hydrate)) {
    const mod = (await import(pathToFileURL(hydrate).href)) as {
      hydrateSymlinks?: () => Promise<void>;
    };
    await mod.hydrateSymlinks?.();
  }
  return join(root, 'native', 'bin', 'pg_ctl');
}

/** Take the start lock (an atomic mkdir). A lock older than two minutes is stale. */
async function withStartLock<T>(p: Paths, fn: () => Promise<T>): Promise<T> {
  mkdirSync(p.home, { recursive: true });
  const deadline = Date.now() + 120_000;
  for (;;) {
    try {
      mkdirSync(p.lock);
      break;
    } catch {
      try {
        if (Date.now() - statSync(p.lock).mtimeMs > 120_000) {
          rmSync(p.lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${p.lock}.`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(p.lock, { recursive: true, force: true });
  }
}

export interface EnsureServerOptions {
  env?: Env;
  log?: (line: string) => void;
}

/**
 * Make sure the shared server runs, and return its port. Initialises the data directory on
 * first use, then starts the server with `pg_ctl`, detached, so it keeps running after this
 * process exits. Safe to call from several workspaces at once.
 */
export async function ensureServer(opts: EnsureServerOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  const p = paths(env);
  const known = readState(p);
  if (known && (await serverAnswers(known.port))) return known.port;

  return withStartLock(p, async () => {
    const again = readState(p);
    if (again && (await serverAnswers(again.port))) return again.port;

    if (!existsSync(join(p.dataDir, 'PG_VERSION'))) {
      log(`[local-pg] initialising the shared server's data in ${p.dataDir}`);
      rmSync(p.dataDir, { recursive: true, force: true });
      const { default: EmbeddedPostgres } = await import('embedded-postgres');
      const init = new EmbeddedPostgres({
        databaseDir: p.dataDir,
        user: LOCAL_PG_USER,
        password: LOCAL_PG_PASSWORD,
        authMethod: 'scram-sha-256',
        persistent: true,
        initdbFlags: [...INITDB_FLAGS],
        onLog: () => {},
        onError: () => {},
      });
      await init.initialise();
    }

    const pgCtl = await pgCtlBinary();
    // A server may still run on the recorded port under another state (a crash between
    // start and write). pg_ctl status tells.
    const status = spawnSync(pgCtl, ['-D', p.dataDir, 'status'], { encoding: 'utf8' });
    if (status.status === 0 && again && (await serverAnswers(again.port, 5000))) return again.port;
    if (status.status === 0) {
      // Running but not answering on the recorded port: stop it and start clean.
      spawnSync(pgCtl, ['-D', p.dataDir, '-m', 'fast', '-w', 'stop'], { encoding: 'utf8' });
    }

    const preferred = Number(env.AECI_LOCAL_PG_PORT || DEFAULT_LOCAL_PG_PORT);
    const port = (await portFree(preferred)) ? preferred : await freePort();
    if (port !== preferred) log(`[local-pg] port ${preferred} is taken; using ${port}`);
    const options = [
      `-p ${port}`,
      '-c listen_addresses=127.0.0.1',
      // TCP only: no socket file in /tmp to clash with another server.
      "-c unix_socket_directories=''",
      '-c max_connections=200',
      // A crash may lose the last commits, never corrupt the data. Local dev only.
      '-c synchronous_commit=off',
    ].join(' ');
    log(`[local-pg] starting the shared Postgres server on 127.0.0.1:${port}`);
    const started = spawnSync(
      pgCtl,
      ['-D', p.dataDir, '-l', p.log, '-w', '-t', '60', '-o', options, 'start'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (started.status !== 0) {
      throw new Error(
        `pg_ctl could not start the shared server (exit ${started.status}). Log: ${p.log}\n${started.stderr ?? ''}`,
      );
    }
    const state: ServerState = { port, dataDir: p.dataDir, startedAt: new Date().toISOString() };
    writeFileSync(p.state, `${JSON.stringify(state, null, 2)}\n`);
    if (!(await serverAnswers(port, 10_000))) {
      throw new Error(`The shared server started but does not answer on ${port}. Log: ${p.log}`);
    }
    return port;
  });
}

/** Stop the shared server, if it runs. Every workspace loses its connection. */
export async function stopServer(env: Env = process.env): Promise<boolean> {
  const p = paths(env);
  if (!existsSync(join(p.dataDir, 'PG_VERSION'))) return false;
  const pgCtl = await pgCtlBinary();
  const status = spawnSync(pgCtl, ['-D', p.dataDir, 'status'], { encoding: 'utf8' });
  if (status.status !== 0) return false;
  const stopped = spawnSync(pgCtl, ['-D', p.dataDir, '-m', 'fast', '-w', 'stop'], {
    encoding: 'utf8',
  });
  if (stopped.status !== 0) throw new Error(`pg_ctl stop failed: ${stopped.stderr}`);
  return true;
}

export interface ServerInfo {
  home: string;
  dataDir: string;
  log: string;
  port: number | null;
  running: boolean;
}

export async function serverInfo(env: Env = process.env): Promise<ServerInfo> {
  const p = paths(env);
  const state = readState(p);
  const running = state ? await serverAnswers(state.port) : false;
  return { home: p.home, dataDir: p.dataDir, log: p.log, port: state?.port ?? null, running };
}

/** The recorded port of a running shared server, or null. Never starts anything. */
export async function runningServerPort(env: Env = process.env): Promise<number | null> {
  const info = await serverInfo(env);
  return info.running ? info.port : null;
}

export async function withServerAdmin<T>(
  port: number,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({ connectionString: localPgUrl(port, 'postgres') });
  client.on('error', () => {});
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

function quoteLiteral(s: string): string {
  return `'${s.split("'").join("''")}'`;
}

/** Create the workspace database if missing, with the configured locale. True when created. */
export async function ensureWorkspaceDatabase(
  port: number,
  name: string,
  workspacePath: string = REPO_ROOT,
): Promise<boolean> {
  return withServerAdmin(port, async (admin) => {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount) return false;
    try {
      await admin.query(`CREATE DATABASE "${name}" ${createDatabaseOptions()}`);
    } catch (error) {
      if ((error as { code?: string }).code !== '42P04') throw error; // a sibling made it
      return false;
    }
    await admin.query(
      `COMMENT ON DATABASE "${name}" IS ${quoteLiteral(`aeci workspace: ${workspacePath}`)}`,
    );
    return true;
  });
}

/** Drop a workspace database. True when it existed. */
export async function dropWorkspaceDatabase(port: number, name: string): Promise<boolean> {
  if (!/^aeci_[a-z0-9_]+$/.test(name))
    throw new Error(`Refusing to drop "${name}": not a workspace database.`);
  return withServerAdmin(port, async (admin) => {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!found.rowCount) return false;
    await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    return true;
  });
}

export interface WorkspaceDatabase {
  name: string;
  workspace: string | null;
  workspaceExists: boolean;
}

/** Every workspace database on the server, with the workspace path its comment records. */
export async function listWorkspaceDatabases(port: number): Promise<WorkspaceDatabase[]> {
  return withServerAdmin(port, async (admin) => {
    const { rows } = await admin.query<{ datname: string; comment: string | null }>(
      `SELECT datname, shobj_description(oid, 'pg_database') AS comment
         FROM pg_database WHERE datname LIKE 'aeci\\_%' ORDER BY datname`,
    );
    return rows.map((r) => {
      const workspace = r.comment?.startsWith('aeci workspace: ')
        ? r.comment.slice('aeci workspace: '.length)
        : null;
      return {
        name: r.datname,
        workspace,
        workspaceExists: workspace ? existsSync(workspace) : false,
      };
    });
  });
}

export interface ResolvedLocalPg {
  /** `external` when the env already named a server (CI); `shared` for the shared server. */
  mode: 'external' | 'shared';
  env: Record<string, string>;
  database: string;
  port: number | null;
}

/**
 * The local connection env for this workspace. With `AECI_PG_URL_LOCAL_MIGRATOR` already set
 * it passes the four vars through, filling any missing one from the migrator string. Else it
 * starts the shared server if needed and creates the workspace database.
 */
export async function resolveLocalPg(
  opts: EnsureServerOptions & { createDatabase?: boolean } = {},
): Promise<ResolvedLocalPg> {
  const env = opts.env ?? process.env;
  const external = env.AECI_PG_URL_LOCAL_MIGRATOR?.trim();
  if (external) {
    const out: Record<string, string> = {};
    for (const name of LOCAL_PG_ENV_VARS) out[name] = env[name]?.trim() || external;
    const database = decodeURIComponent(new URL(external).pathname.replace(/^\//, ''));
    return { mode: 'external', env: out, database, port: null };
  }
  const port = await ensureServer(opts);
  const database = workspaceDatabaseName();
  if (opts.createDatabase !== false) {
    const created = await ensureWorkspaceDatabase(port, database);
    if (created) opts.log?.(`[local-pg] created database ${database}`);
  }
  return { mode: 'shared', env: localPgEnvFor(localPgUrl(port, database)), database, port };
}

/** `resolveLocalPg`, then copy the vars into `process.env` for this process and its children. */
export async function applyLocalPgEnv(opts: EnsureServerOptions = {}): Promise<ResolvedLocalPg> {
  const resolved = await resolveLocalPg(opts);
  Object.assign(process.env, resolved.env);
  return resolved;
}
