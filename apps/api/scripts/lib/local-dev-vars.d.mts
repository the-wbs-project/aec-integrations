/**
 * Types for `local-dev-vars.mjs`, so a TypeScript script that a spec imports
 * (`stack-employer-delete.ts`, AECI-2220) typechecks without an implicit `any`.
 */
export declare const PACKAGE_ROOT: string;
export declare const LOCAL_DATABASE: string;
export declare const UUID_RE: RegExp;
export declare function wranglerBin(): string;
export declare function readDevVar(name: string): string;
