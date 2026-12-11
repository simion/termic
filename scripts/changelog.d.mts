/** Types for changelog.mjs, so the unit test can import it. */
export function isBeta(v: string): boolean;
export function stripBetas(md?: string): string;
export function pendingBetaSections(md?: string): Map<string, string[]>;
export function slimEntries(md?: string, opts?: { betas?: boolean }): { version: string; date: string; summary: string }[];
