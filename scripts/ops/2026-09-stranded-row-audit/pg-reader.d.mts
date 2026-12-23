// Types for `pg-reader.mjs`, so the specs that import it typecheck
// (`apps/api/src/test/strand-pg-reader.spec.ts`, `retraction-consumer-run.spec.ts`).
type Env = Readonly<Record<string, string | undefined>>;
export declare const PG_AUDIT_TIERS: readonly string[];
export declare const PG_ROLES: readonly string[];
export declare const TRANSACTION_ATTEMPTS: number;
export declare function pgUrlEnvVar(tier: string, role: string): string;
export declare function readonlyUrlEnvVar(tier: string): string;
export declare function redact(text: string, connectionString: string): string;
export declare function pgConnectionString(tier: string, role: string, env?: Env): string;
export declare function readonlyConnectionString(tier: string, env?: Env): string;
export declare function vendorHeldSelectSql(alias: string): string;
export interface PgSession {
  rows(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  transaction(statements: readonly string[]): Promise<void>;
  end(): Promise<void>;
}
export declare function openPgSession(
  tier: string,
  opts: {
    role: string;
    env?: Env;
    applicationName?: string;
    readOnly?: boolean;
    rawJson?: boolean;
  },
): Promise<PgSession>;
export interface AuditReader {
  rows(sql: string): Promise<Record<string, unknown>[]>;
  end(): Promise<void>;
}
export declare function openAuditReader(tier: string, env?: Env): Promise<AuditReader>;
