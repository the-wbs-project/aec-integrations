#!/usr/bin/env node
/**
 * SQLite-only SQL ratchet (AECI-2601, epic AECI-2594, ADR 0065).
 *
 * The app database is moving from D1 (SQLite) to Postgres. Every SQLite-only construct in
 * shipped API code must be ported or moved behind `apps/api/src/db/dialect.ts` before the
 * flip. This gate stops the count from growing while that work runs.
 *
 * What it reads: the text of every string literal, template literal and regular-expression
 * literal in `apps/api/src/**\/*.ts`, parsed with the TypeScript compiler, so code and
 * comments never match. Regular expressions count since AECI-2606, because the abort
 * detectors matched D1's error text with `/malformed JSON/i`. Specs (`*.spec.ts`) and the test harness (`src/test/**`) are skipped. They run on
 * the SQLite harness until the flip rewrites them (AECI-2623 to AECI-2628).
 *
 * What it bans: the tokens in `SQLITE_ONLY_TOKENS`, matched case-insensitively.
 *
 * Two files are exempt: `db/dialect.ts`, the home of SQLite-only SQL, and `db/batch.ts`,
 * whose abort helpers emit D1's `json()` abort and read `changes()` (AECI-2604).
 *
 * The allowlist (`sqlite-only-sql-allowlist.json`) records, per file and per token, how many
 * uses existed when the gate landed. A file fails when it holds more uses than its entry.
 * A file also fails when it holds FEWER uses than its entry, so the entry must shrink in the
 * same change that ports the code. The list can shrink and never needs to grow: a new use
 * goes in `db/dialect.ts`, which is exempt.
 *
 * A second rule bans a `db.batch(` call (any receiver whose name ends in `db`) outside
 * `db/batch.ts`. AECI-2603 turned it on once every site called `runBatch`.
 *
 * A third rule (AECI-2607) bans SQLite constraint error text (`constraint failed`) in a
 * string, template or regex literal outside `db/errors.ts`. Postgres reports a SQLSTATE,
 * not that text, so every unique, foreign-key, check or not-null test asks the classifier.
 *
 * Run: `node scripts/check-sqlite-only-sql.mjs` from `apps/api` (part of its `lint`).
 * `--write-allowlist` regenerates the allowlist from the tree. Use it only to shrink.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');

/** Paths are relative to `apps/api`, with forward slashes. */
export const DIALECT_FILE = 'src/db/dialect.ts';
export const BATCH_FILE = 'src/db/batch.ts';

/** On since AECI-2603 moved every site to `runBatch`. */
export const BAN_DB_BATCH = true;

// ─── AECI-2607: SQLite constraint error text lives in the classifier only ───────────

/** The one file that may read SQLite constraint error text. */
export const ERRORS_FILE = 'src/db/errors.ts';

/** SQLite's constraint failure text: `UNIQUE constraint failed`, `FOREIGN KEY …` and the rest. */
export const CONSTRAINT_TEXT = /constraint failed/i;

/**
 * The SQLite-only tokens. `pattern` is tested against each string literal's text.
 * Word boundaries keep `rowid` from matching `growid` and `hex(` from matching `reindex(`.
 */
export const SQLITE_ONLY_TOKENS = [
  { id: 'json_each', pattern: /\bjson_each\b/i },
  { id: 'json_extract', pattern: /\bjson_extract\b/i },
  { id: 'json_valid', pattern: /\bjson_valid\b/i },
  { id: 'json_type', pattern: /\bjson_type\b/i },
  { id: 'json_object', pattern: /\bjson_object\b/i },
  { id: 'json_array', pattern: /\bjson_array\b/i },
  { id: 'json(', pattern: /\bjson\s*\(/i },
  { id: 'group_concat', pattern: /\bgroup_concat\b/i },
  { id: 'strftime', pattern: /\bstrftime\b/i },
  { id: 'julianday', pattern: /\bjulianday\b/i },
  { id: 'changes()', pattern: /\bchanges\s*\(\s*\)/i },
  { id: 'rowid', pattern: /\browid\b/i },
  { id: 'sqlite_master', pattern: /\bsqlite_master\b/i },
  { id: 'ifnull', pattern: /\bifnull\b/i },
  { id: 'collate nocase', pattern: /\bcollate\s+nocase\b/i },
  { id: 'randomblob(', pattern: /\brandomblob\s*\(/i },
  { id: 'hex(', pattern: /\bhex\s*\(/i },
  { id: 'instr(', pattern: /\binstr\s*\(/i },
  { id: 'random()', pattern: /\brandom\s*\(\s*\)/i },
  // Not SQL: the text D1 gives a guard's abort. Only `isAbortError` in db/batch.ts may
  // read it, so every abort detector goes through the one helper (AECI-2606).
  { id: 'malformed JSON', pattern: /\bmalformed\s+JSON\b/i },
];

/** True when the gate reads this file. `rel` is relative to `apps/api`. */
export function isScanned(rel) {
  return (
    rel.startsWith('src/') &&
    rel.endsWith('.ts') &&
    !rel.endsWith('.d.ts') &&
    !rel.endsWith('.spec.ts') &&
    !rel.startsWith('src/test/') &&
    rel !== DIALECT_FILE &&
    rel !== BATCH_FILE
  );
}

/**
 * Count each banned token in one file's string literals, find `db.batch(` calls, and
 * find literals holding SQLite constraint error text. Pure, so the spec exercises the
 * real rule.
 *
 * @returns {{ tokens: Record<string, number>, batchLines: number[], constraintTextLines: number[] }}
 */
export function scanSource(rel, contents) {
  const source = ts.createSourceFile(rel, contents, ts.ScriptTarget.Latest, true);
  const tokens = {};
  const batchLines = [];
  const constraintTextLines = [];
  const lineOf = (node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node) => {
    if (
      (ts.isRegularExpressionLiteral(node) ||
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      CONSTRAINT_TEXT.test(node.text)
    ) {
      constraintTextLines.push(lineOf(node));
    }
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isRegularExpressionLiteral(node)
    ) {
      const text = node.text;
      for (const token of SQLITE_ONLY_TOKENS) {
        const global = new RegExp(token.pattern.source, 'gi');
        const n = (text.match(global) ?? []).length;
        if (n > 0) tokens[token.id] = (tokens[token.id] ?? 0) + n;
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'batch' &&
      /db$/i.test(node.expression.expression.getText(source).replace(/[!?]+$/, ''))
    ) {
      batchLines.push(lineOf(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { tokens, batchLines, constraintTextLines };
}

/**
 * Compare one file's counts with its allowlist entry.
 *
 * @param {Record<string, number>} found
 * @param {Record<string, number> | undefined} allowed
 * @returns {string[]} one message per problem
 */
export function compareToAllowlist(rel, found, allowed = {}) {
  const problems = [];
  const ids = new Set([...Object.keys(found), ...Object.keys(allowed)]);
  for (const id of [...ids].sort()) {
    const have = found[id] ?? 0;
    const may = allowed[id] ?? 0;
    if (have > may) {
      problems.push(
        `${rel}: ${have} use(s) of \`${id}\`, allowlist has ${may}. Put new SQLite-only SQL in ${DIALECT_FILE}.`,
      );
    } else if (have < may) {
      problems.push(
        `${rel}: ${have} use(s) of \`${id}\`, allowlist has ${may}. Shrink the allowlist entry to ${have}.`,
      );
    }
  }
  return problems;
}

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function main() {
  const apiRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
  const allowlistPath = join(apiRoot, 'scripts', 'sqlite-only-sql-allowlist.json');
  const files = walk(join(apiRoot, 'src'), [])
    .map((f) => relative(apiRoot, f).split(sep).join('/'))
    .filter(isScanned)
    .sort();

  const counts = {};
  const problems = [];
  for (const rel of files) {
    const { tokens, batchLines, constraintTextLines } = scanSource(
      rel,
      readFileSync(join(apiRoot, rel), 'utf8'),
    );
    if (Object.keys(tokens).length > 0) counts[rel] = tokens;
    if (BAN_DB_BATCH && rel !== BATCH_FILE) {
      for (const line of batchLines) {
        problems.push(`${rel}:${line}: call runBatch from ${BATCH_FILE}, not db.batch.`);
      }
    }
    if (rel !== ERRORS_FILE) {
      for (const line of constraintTextLines) {
        problems.push(
          `${rel}:${line}: SQLite constraint error text. Ask ${ERRORS_FILE} (isUniqueViolation, isForeignKeyViolation) instead.`,
        );
      }
    }
  }

  if (process.argv.includes('--write-allowlist')) {
    writeFileSync(allowlistPath, `${JSON.stringify(counts, null, 2)}\n`);
    console.log(`Wrote ${Object.keys(counts).length} allowlist entries.`);
    return;
  }

  const allowlist = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  for (const rel of new Set([...Object.keys(counts), ...Object.keys(allowlist)])) {
    problems.push(...compareToAllowlist(rel, counts[rel] ?? {}, allowlist[rel]));
  }

  if (problems.length > 0) {
    console.error(`SQLite-only SQL ratchet (AECI-2601): ${problems.length} problem(s).`);
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  const total = Object.values(counts).reduce(
    (sum, t) => sum + Object.values(t).reduce((a, b) => a + b, 0),
    0,
  );
  console.log(
    `SQLite-only SQL ratchet: ${total} allowlisted use(s) in ${Object.keys(counts).length} file(s), none new.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
