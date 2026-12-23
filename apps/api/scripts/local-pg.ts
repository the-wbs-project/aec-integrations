/**
 * local-pg.ts: the local Postgres for this workspace, from the command line (AECI-2631,
 * DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
 *
 * One shared server per machine, one database per workspace. `scripts/lib/local-pg.ts`
 * holds the rules; docs/local-dev.md §1a is the operator guide.
 *
 * Commands (run from apps/api, or with `pnpm --filter @aeci/api exec tsx scripts/local-pg.ts`):
 *   setup              start the server if needed, create this workspace's database, apply
 *                      the migrations, then run `db:seed:local` (seeds and grants).
 *                      `db:setup:local` and every dev boot run this
 *   migrate            the same, migrations only
 *   env                print `export NAME='value'` lines for the four local env vars.
 *                      `scripts/dev-launch.sh` evals them
 *   url [--role r]     print one connection string (default role readonly)
 *   query [--role r] <sql> [params...]  run one parameterized statement ($1, $2, ...) and
 *                      print its rows as JSON (default role readonly). The local e2e suite
 *                      reads the database this way, so apps/web needs no Postgres driver
 *   exec -- <cmd...>   run a command with the four env vars set (wraps `wrangler dev`)
 *   psql [args...]     open psql on this workspace's database
 *   status             where the server lives, whether it runs, and this workspace's database
 *   list               every workspace database, and whether its workspace still exists
 *   drop [--workspace <path>]  drop a workspace's database (default this one).
 *                      `scripts/conductor-archive.sh` runs it when a workspace is archived
 *   prune              drop the databases whose workspace folder no longer exists
 *   reset              drop and set up this workspace's database again
 *   start | stop       start or stop the shared server. Stop affects every workspace
 *
 * With `AECI_PG_URL_LOCAL_MIGRATOR` already set (CI) every command uses that server
 * instead, and `drop`, `prune`, `start` and `stop` refuse: they manage the shared server only.
 */
import { spawn, spawnSync } from 'node:child_process';

import pg from 'pg';

import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import { main as grantAdmin } from './grant-local-admin';
import { main as grantVendor } from './grant-local-vendor';
import {
  applyLocalPgEnv,
  dropWorkspaceDatabase,
  ensureServer,
  listWorkspaceDatabases,
  LOCAL_PG_ENV_VARS,
  REPO_ROOT,
  resolveLocalPg,
  serverInfo,
  stopServer,
  workspaceDatabaseName,
} from './lib/local-pg';
import { main as migrate } from './pg-migrate';
import { main as seedLocal } from './seed-local';

const log = (line: string): void => console.log(line);

function shellQuote(s: string): string {
  return `'${s.split("'").join(`'\\''`)}'`;
}

function refuseExternal(command: string): boolean {
  if (process.env.AECI_PG_URL_LOCAL_MIGRATOR) {
    console.error(
      `[local-pg] ${command} manages the shared local server only. AECI_PG_URL_LOCAL_MIGRATOR is set, so this shell uses another server.`,
    );
    return true;
  }
  return false;
}

async function runMigrations(): Promise<number> {
  await applyLocalPgEnv({ log });
  return migrate(['--local', '--create-database', '--apply', '--no-seeds']);
}

async function setup(): Promise<number> {
  const code = await runMigrations();
  if (code !== 0) return code;
  const seeded = await seedLocal([]);
  if (seeded !== 0) return seeded;
  await grantAdmin([]);
  await grantVendor([]);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  const [command, ...rest] = args;
  switch (command) {
    case 'setup':
      return setup();
    case 'migrate':
      return runMigrations();
    case 'env': {
      // stdout is eval'd by the launcher, so progress goes to stderr.
      const resolved = await resolveLocalPg({ log: (l) => console.error(l) });
      for (const name of LOCAL_PG_ENV_VARS) {
        process.stdout.write(`export ${name}=${shellQuote(resolved.env[name]!)}\n`);
      }
      return 0;
    }
    case 'url': {
      const i = rest.indexOf('--role');
      const role = (i >= 0 ? rest[i + 1] : 'readonly')?.toUpperCase();
      const resolved = await resolveLocalPg({ log: (l) => console.error(l) });
      const value = resolved.env[`AECI_PG_URL_LOCAL_${role}`];
      if (!value) {
        console.error('[local-pg] --role is app, migrator or readonly.');
        return 2;
      }
      process.stdout.write(`${value}\n`);
      return 0;
    }
    case 'query': {
      const i = rest.indexOf('--role');
      const role = (i >= 0 ? rest[i + 1] : 'readonly')?.toUpperCase();
      const [sql, ...params] = i >= 0 ? [...rest.slice(0, i), ...rest.slice(i + 2)] : rest;
      if (!sql) {
        console.error('[local-pg] query needs a statement: query [--role r] <sql> [params...]');
        return 2;
      }
      const resolved = await resolveLocalPg({ log: (l) => console.error(l) });
      const url = resolved.env[`AECI_PG_URL_LOCAL_${role}`];
      if (!url) {
        console.error('[local-pg] --role is app, migrator or readonly.');
        return 2;
      }
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const result = await client.query(sql, params);
        process.stdout.write(`${JSON.stringify(result.rows)}\n`);
      } finally {
        await client.end();
      }
      return 0;
    }
    case 'exec': {
      const cmd = rest[0] === '--' ? rest.slice(1) : rest;
      if (!cmd.length) {
        console.error('[local-pg] exec needs a command: exec -- <cmd...>');
        return 2;
      }
      await applyLocalPgEnv({ log });
      const child = spawn(cmd[0]!, cmd.slice(1), { stdio: 'inherit', env: process.env });
      for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
        process.on(sig, () => child.kill(sig));
      }
      return new Promise((resolveCode) => {
        child.on('exit', (code, signal) => resolveCode(code ?? (signal ? 1 : 0)));
        child.on('error', (err) => {
          console.error(`[local-pg] ${err.message}`);
          resolveCode(1);
        });
      });
    }
    case 'psql': {
      const resolved = await resolveLocalPg({ log });
      const r = spawnSync('psql', [resolved.env.AECI_PG_URL_LOCAL_MIGRATOR!, ...rest], {
        stdio: 'inherit',
      });
      if (r.error) {
        console.error(`[local-pg] psql: ${r.error.message}. Install the Postgres client (libpq).`);
        return 1;
      }
      return r.status ?? 1;
    }
    case 'status': {
      if (process.env.AECI_PG_URL_LOCAL_MIGRATOR) {
        log(
          '[local-pg] AECI_PG_URL_LOCAL_MIGRATOR is set: this shell uses that server, not the shared one.',
        );
        return 0;
      }
      const info = await serverInfo();
      log(`server home:  ${info.home}`);
      log(`data dir:     ${info.dataDir}`);
      log(`log:          ${info.log}`);
      log(`port:         ${info.port ?? 'none recorded'}`);
      log(`running:      ${info.running ? 'yes' : 'no'}`);
      log(`workspace:    ${REPO_ROOT}`);
      log(`database:     ${workspaceDatabaseName()}`);
      return 0;
    }
    case 'list': {
      if (refuseExternal('list')) return 1;
      const port = await ensureServer({ log });
      const dbs = await listWorkspaceDatabases(port);
      for (const d of dbs) {
        log(
          `${d.name}  ${d.workspace ?? '(no workspace recorded)'}${d.workspaceExists ? '' : '  [workspace gone]'}`,
        );
      }
      if (!dbs.length) log('[local-pg] no workspace databases.');
      return 0;
    }
    case 'drop': {
      if (refuseExternal('drop')) return 1;
      const i = rest.indexOf('--workspace');
      const workspace = i >= 0 ? rest[i + 1] : REPO_ROOT;
      if (!workspace) {
        console.error('[local-pg] --workspace needs a path.');
        return 2;
      }
      const name = workspaceDatabaseName(workspace);
      const port = await ensureServer({ log });
      const dropped = await dropWorkspaceDatabase(port, name);
      log(dropped ? `[local-pg] dropped ${name}` : `[local-pg] ${name} does not exist`);
      return 0;
    }
    case 'prune': {
      if (refuseExternal('prune')) return 1;
      const port = await ensureServer({ log });
      let n = 0;
      for (const d of await listWorkspaceDatabases(port)) {
        if (d.workspace && !d.workspaceExists) {
          await dropWorkspaceDatabase(port, d.name);
          log(`[local-pg] dropped ${d.name} (${d.workspace} is gone)`);
          n++;
        }
      }
      log(`[local-pg] pruned ${n} database(s).`);
      return 0;
    }
    case 'reset': {
      if (!process.env.AECI_PG_URL_LOCAL_MIGRATOR) {
        const port = await ensureServer({ log });
        await dropWorkspaceDatabase(port, workspaceDatabaseName());
      } else {
        console.error(
          '[local-pg] reset drops the shared server database only. Recreate the external one yourself.',
        );
        return 1;
      }
      return setup();
    }
    case 'start': {
      if (refuseExternal('start')) return 1;
      const port = await ensureServer({ log });
      log(`[local-pg] the shared server runs on 127.0.0.1:${port}`);
      return 0;
    }
    case 'stop': {
      if (refuseExternal('stop')) return 1;
      log(
        (await stopServer())
          ? '[local-pg] stopped the shared server.'
          : '[local-pg] the shared server was not running.',
      );
      return 0;
    }
    default:
      console.error(
        'Usage: local-pg.ts setup|migrate|env|url|query|exec|psql|status|list|drop|prune|reset|start|stop',
      );
      return 2;
  }
}

if (isEntryPoint(import.meta.url)) {
  // exitCode, not exit(): embedded-postgres registers an exit hook on first initialise and
  // warns on a forced exit. Every client is closed by then, so the process ends on its own.
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(`[local-pg] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
