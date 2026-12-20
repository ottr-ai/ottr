export type PruneAction = "none" | "cold" | "kept" | "pruned";

export interface PruneResult {
	action: PruneAction;
	reason?: string;
	droppedFiles: string[];
	droppedTestFiles: string[];
	env: string;
	hashes: Map<string, string | null>;
}

export const ENV_ROOT_FILES: readonly string[];
export const GUARD_MODULES: readonly string[];

export function incrementalCache(
	name: string,
	configUrl: string | URL,
): { incremental: true; incrementalFile: string };

export function sidecarFile(incrementalFile: string): string;

export function envFingerprint(root: string, configFile: string): string;

export function importClosure(
	root: string,
	relFile: string,
	read?: (abs: string) => string,
): string[];

export function preloadFiles(root: string): string[];

export function pruneIncrementalCache(options: {
	root: string;
	incrementalFile: string;
	configFile: string;
	env?: string;
	hashes?: Map<string, string | null>;
}): PruneResult;

export function writeSidecarAfterRun(options: {
	root: string;
	incrementalFile: string;
	env: string;
	hashes: Map<string, string | null>;
	startedAtMs: number;
}): boolean;
