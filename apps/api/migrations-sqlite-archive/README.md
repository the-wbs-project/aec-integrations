# SQLite migrations: read-only archive

These 164 files built the Cloudflare D1 (SQLite) application database from
`0000_init.sql` through the Postgres flip (ADR 0065 §2.2 item 7, AECI-2619).

- Nothing applies them any more. The app database is Postgres, built from the baseline in
  `apps/api/migrations-pg/`.
- They are history. Do not edit, rename or add a file here.
- Their drizzle-kit snapshots (`meta/`) were deleted, because drizzle-kit now tracks the
  Postgres schema. Read an old snapshot from git history if you need one.
- The per-migration specs that replayed them are retired by AECI-2629.
