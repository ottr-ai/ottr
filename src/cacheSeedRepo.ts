// Helpers shared by the seed commands (src/cacheSeedFetch.ts maven, src/cacheSeedGradle.ts gradle).
// A separate module because cacheSeedFetch.ts dispatches to cacheSeedGradle.ts, and the reverse
// import would be an import cycle.

import { chmodSync, mkdirSync } from "node:fs";
import { join, relative } from "node:path";

import { retryAfterMs } from "./githubRetry.ts";

/** A repository URL from the command line: http or https, without trailing slashes. */
export function repoUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error(`bad repository URL ${JSON.stringify(value)}`);
	}
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new Error(
			`repository URL must be http or https: ${JSON.stringify(value)}`,
		);
	return value.replace(/\/+$/, "");
}

/** The failure reason of a non-2xx answer; a 429 names its Retry-After time as an ISO time. */
export function statusReason(repo: string, res: Response): string {
	if (res.status !== 429) return `${repo}: HTTP ${res.status}`;
	const header = res.headers.get("retry-after");
	const now = Date.now();
	const ms = header === null ? null : retryAfterMs(header, now);
	if (ms === null) return `${repo}: HTTP 429`;
	return `${repo}: HTTP 429, Retry-After ${new Date(now + ms).toISOString()}`;
}

export function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Creates `dir` and its missing parents with mode 0755, whatever the umask. */
export function mkdirs(dir: string): void {
	const first = mkdirSync(dir, { recursive: true, mode: 0o755 });
	if (first === undefined) return;
	let current = first;
	chmodSync(current, 0o755);
	for (const segment of relative(first, dir)
		.split("/")
		.filter((s) => s !== "")) {
		current = join(current, segment);
		chmodSync(current, 0o755);
	}
}
