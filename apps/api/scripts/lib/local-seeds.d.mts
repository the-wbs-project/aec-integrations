/** Types for `local-seeds.mjs`, so the TypeScript seed scripts and specs typecheck. */
export declare const LOCAL_SEED_FILES: string[];
export declare const OPT_IN_SEED_FILES: string[];
export declare function buildSeedSql(seedDir: string, files?: readonly string[]): string;
