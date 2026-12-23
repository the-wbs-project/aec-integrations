// Types for `pg-reader.mjs`, so `apps/api/src/test/strand-pg-reader.spec.ts` typechecks.
export declare const PG_AUDIT_TIERS: readonly string[];
export declare function readonlyUrlEnvVar(tier: string): string;
export declare function redact(text: string, connectionString: string): string;
export declare function readonlyConnectionString(
  tier: string,
  env?: Readonly<Record<string, string | undefined>>,
): string;
export declare function vendorHeldSelectSql(alias: string): string;
export interface AuditReader {
  rows(sql: string): Promise<Record<string, unknown>[]>;
  end(): Promise<void>;
}
export declare function openAuditReader(
  tier: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<AuditReader>;
